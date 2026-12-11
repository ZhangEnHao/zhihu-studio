/**
 * 流水线阶段的默认实现（每一个都可以被整体替换，见 pipeline/registry.ts）。
 *
 * 设计原则：**抓取只负责拿数据，排版只负责写文件**。
 * - `list/detail/comments` 三个阶段的全部网络行为都通过引擎协议完成，
 *   换爬取脚本 = 换引擎包，不改这里；
 * - `dedupe/classify/order/render/epub` 完全离线、纯计算，
 *   换分类规则或排版时也不需要动引擎。
 */
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { spawnSync } from 'node:child_process';

import type {
  AuthorProfile,
  BookMeta,
  CommentNode,
  EngineEvent,
  ItemRecord,
  ItemRef,
  TaskConfig,
} from '../../shared/contracts.js';
import { STAGE_TITLE } from '../../shared/contracts.js';
import { contentTypeLabel, defaultBookTitle, normalizeBookName } from '../../shared/naming.js';
import {
  applyTaxonomy,
  buildTopics,
  loadClassifyRules,
  parseTaxonomy,
  RULES_OVERRIDE_FILE,
  type TopicDraft,
} from '../book/classify.js';
import { dedupeItems } from '../book/dedupe.js';
import { applyTopLimit, DEFAULT_SORT, describeSort, flatTopic, makeComparator, sortTopics } from '../book/order.js';
import { emitEpub, emitText } from './emit.js';
import { CancelledError, type BuildState, type StageDef, type StageHooks } from './registry.js';
import { WorkspaceStore, bookRootFor, findWorkspaceByTarget, sanitizeComments, AVATAR_FILE, COVER_FILE } from '../workspace/store.js';
import { plainText, timeString } from '../util/text.js';
import { ensureDir, readJson, readJsonSync, writeJsonAtomic } from '../util/fsx.js';
import { PROJECT_ROOT } from '../config.js';
import { probePython } from '../engine/packs.js';

// ---------------------------------------------------------------- 小工具
function requireStore(state: BuildState): WorkspaceStore {
  if (!state.store) throw new Error('工作区尚未初始化（resolve 阶段未完成）');
  return state.store;
}

/** 封面上不要《》这类书名号（与技能一致：传进来也会被剥掉）。 */
function stripBookMarks(text: string): string {
  const trimmed = (text ?? '').trim();
  return trimmed.replace(/^[《「『]+/, '').replace(/[》」』]+$/, '').trim() || trimmed;
}

function requireEngine(state: BuildState): NonNullable<BuildState['engine']> {
  if (!state.engine) throw new Error('该阶段需要联网引擎，但当前没有可用引擎');
  return state.engine;
}

/** 引擎事件 → 日志/进度。引擎自己的日志文案原样保留 scope，界面能按来源过滤。 */
function bindEngineEvents(state: BuildState, hooks: StageHooks, scope: string): (event: EngineEvent) => void {
  return (event) => {
    if (event.t === 'log') {
      state.logger.write(event.level, event.msg, { scope: event.scope ?? scope, ...(event.extra ?? {}) });
      return;
    }
    if (event.t === 'progress') {
      hooks.report('progress', { done: event.done, total: event.total, message: event.msg ?? '' });
    }
  };
}

/** 有限并发映射（保持结果顺序）。 */
async function mapPool<T, R>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  return results;
}

function parseDate(value: string | null | undefined, endOfDay = false): number | null {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0);
  return date.getTime();
}

/** 时间/数量过滤（等价于 zhihu-spyder 的 `_filter_items`）。 */
function filterRefs(refs: ItemRef[], task: TaskConfig): ItemRef[] {
  const kinds = new Set(task.kinds);
  const sinceMs = parseDate(task.since) ?? (task.days ? Date.now() - task.days * 86400_000 : null);
  const untilMs = parseDate(task.until, true);
  const seen = new Set<string>();
  const out: ItemRef[] = [];
  for (const ref of refs) {
    if (!kinds.has(ref.kind as 'answer' | 'article')) continue;
    if (seen.has(ref.id)) continue;
    const created = ref.createdAt ?? 0;
    if (sinceMs && created && created < sinceMs) continue;
    if (untilMs && created && created > untilMs) continue;
    seen.add(ref.id);
    out.push(ref);
  }
  out.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id));
  if (task.limit && task.limit > 0) return out.slice(-task.limit);
  return out;
}

/** `--top N`：只作用在回答/想法上，专栏文章全留。 */
function applyTopToRefs(refs: ItemRef[], top: number | null | undefined): ItemRef[] {
  if (!top || top <= 0) return refs;
  const answers = refs.filter((ref) => ref.kind !== 'article');
  const articles = refs.filter((ref) => ref.kind === 'article');
  answers.sort((a, b) => (b.voteup ?? 0) - (a.voteup ?? 0) || a.id.localeCompare(b.id));
  return [...answers.slice(0, top), ...articles];
}

// ---------------------------------------------------------------- 阶段实现
const configStage: StageDef = {
  id: 'config',
  async run(state, hooks) {
    const task = state.task;
    if (!task.target?.trim()) throw new Error('目标为空：请填知乎主页链接、url_token 或昵称');
    if (!task.kinds?.length) task.kinds = ['answer', 'article'];
    if (!task.sort?.length) task.sort = DEFAULT_SORT.map((rule) => ({ ...rule }));
    if (task.commentScan <= 0) task.commentScan = 100;
    if (task.commentTop <= 0) task.commentTop = 50;
    if (task.commentReplies < 0) task.commentReplies = 10;
    ensureDir(state.outputDir);
    state.offline = Boolean(task.offline);
    const kindLabel = contentTypeLabel(task.kinds);
    state.logger.info(
      `任务配置：目标「${task.target}」· 抓 ${kindLabel}${task.top ? ` · 只取赞同 Top ${task.top}` : ''}${
        task.withComments ? ` · 评论区（扫 ${task.commentScan}/留 ${task.commentTop}/回复 ${task.commentReplies}）` : ' · 不抓评论'
      } · 图片 ${task.imageMode} · 排序 ${describeSort(task.sort)}${task.flat ? ' · 不分主题' : ''}${
        state.offline ? ' · 离线重排版' : ''
      }`,
    );
    hooks.report('success', { message: '配置就绪' });
  },
};

const resolveStage: StageDef = {
  id: 'resolve',
  async run(state, hooks) {
    const task = state.task;
    if (state.offline) {
      const store = await findWorkspaceByTarget(state.outputDir, task.target);
      if (!store) {
        throw new Error(`离线模式在 ${state.outputDir} 里没找到「${task.target}」对应的文集，先用联网模式跑一次`);
      }
      const source = await store.readSource();
      state.store = store;
      state.profile = source?.profile ?? undefined;
      state.logger.info(`离线重排版：${store.root}（${source?.profile?.screenName ?? '未知作者'}）`);
      hooks.report('success', { message: `复用本地数据 ${source?.profile?.screenName ?? ''}` });
      return;
    }

    const engine = requireEngine(state);
    const profile = await engine.call<{ profile?: AuthorProfile } | AuthorProfile>('profile.resolve', {
      target: task.target,
      driver: task.fetchDriver ?? state.settings.fetchDriver,
    });
    const resolved = (profile as { profile?: AuthorProfile }).profile ?? (profile as AuthorProfile);
    if (!resolved?.token) throw new Error('引擎没能解析出作者（检查链接是否有效、是否已登录）');
    const store = new WorkspaceStore(bookRootFor(state.outputDir, resolved.screenName || resolved.token));
    const previous = await store.readSource();
    await store.writeSource({
      taskId: task.id,
      target: task.target,
      token: resolved.token,
      profile: resolved,
      createdAt: previous?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
      lastListAt: previous?.lastListAt,
      lastDetailAt: previous?.lastDetailAt,
      lastBuildAt: previous?.lastBuildAt,
    });
    state.store = store;
    state.profile = resolved;
    state.logger.info(
      `作者：${resolved.screenName}（${resolved.token}）· 主页显示 回答 ${resolved.answersCount} / 文章 ${resolved.articlesCount}`,
    );
    hooks.report('success', {
      message: `${resolved.screenName} · 回答 ${resolved.answersCount} / 文章 ${resolved.articlesCount}`,
    });
  },
};

const listStage: StageDef = {
  id: 'list',
  async run(state, hooks) {
    const store = requireStore(state);
    const task = state.task;
    const profile = state.profile;
    if (!profile) throw new Error('缺少作者资料，无法列清单');

    const merged: ItemRef[] = [];
    /** 离线重排时被跳过的类型（缓存里没有），用于最后给一句人话提示。 */
    const skippedKinds: string[] = [];
    for (const kind of task.kinds) {
      const cached = await store.loadList(kind);
      if (state.offline) {
        // 离线重排版只用缓存：某个类型没抓过就跳过它，不要因此整轮失败
        // （常见情形：只抓了回答、没抓文章，重排版照样该出书）
        if (!cached.length) {
          skippedKinds.push(kind);
          state.logger.warn(`缓存里没有 ${kind} 列表，离线重排就跳过这一类`);
          continue;
        }
        state.logger.info(`${kind}：离线读取缓存 ${cached.length} 条`);
        merged.push(...cached);
        continue;
      }
      const engine = requireEngine(state);
      const byId = new Map(cached.map((ref) => [ref.id, ref]));
      const before = byId.size;
      let fresh = 0;
      hooks.report('progress', { done: 0, total: 0, message: `列出 ${kind}…` });
      const onEvent = bindEngineEvents(state, hooks, `list.${kind}`);
      const stream = engine.stream(
        'source.list',
        {
          target: profile.token,
          kind,
          maxPages: task.maxPages ?? null,
          full: task.full,
          driver: task.fetchDriver ?? state.settings.fetchDriver,
          // 增量续爬：把「已经抓过并归档」的条目 id 告诉引擎，
          // 一旦翻到的整页都是这些旧 id，就停下不再往后翻（只补新发布的）
          knownIds: state.task.incremental && !task.full ? [...byId.keys()] : [],
          stopOnKnownPage: state.task.incremental && !task.full,
        },
        {
          signal: undefined,
          onEvent,
        },
      );
      for await (const event of stream) {
        if (event.t !== 'item') continue;
        hooks.throwIfCancelled();
        const ref = normalizeRef(event.item, kind);
        if (!ref.id) continue;
        if (!byId.has(ref.id)) fresh += 1;
        byId.set(ref.id, ref);
      }
      const refs = [...byId.values()];
      await store.saveList(kind, refs);
      const source = await store.readSource();
      if (source) {
        source.lastListAt = Date.now();
        source.updatedAt = Date.now();
        await store.writeSource(source);
      }
      state.logger.info(
        `${kind}：清单 ${refs.length} 条（本次新增 ${fresh}${before ? `，原有 ${before}` : ''}）`,
      );
      merged.push(...refs);
    }

    const filtered = applyTopToRefs(filterRefs(merged, task), task.top);
    state.pending = filtered;
    const urlCount = filtered.length;
    state.logger.info(`待取正文 ${urlCount} 条（过滤后）`);
    if (!urlCount) {
      if (state.offline && skippedKinds.length) {
        throw new Error(
          `离线重排：缓存里没有任何可用的清单（缺 ${skippedKinds.join('、')}），先用联网模式跑一次`,
        );
      }
      throw new Error('没有可归档的内容（检查时间/数量过滤条件，或确认作者是否真有内容）');
    }
    if (state.offline && skippedKinds.length) {
      state.logger.info(`离线重排已跳过：${skippedKinds.join('、')}（这些类型还没抓过）`);
    }
    hooks.report('success', { done: 0, total: urlCount, message: `清单 ${urlCount} 条` });
  },
};

const detailStage: StageDef = {
  id: 'detail',
  async run(state, hooks) {
    const store = requireStore(state);
    const task = state.task;
    const engine = state.offline ? null : requireEngine(state);
    const profile = state.profile;
    const pending = state.pending;
    const total = pending.length;
    const concurrency = Math.max(1, state.settings.detailConcurrency || 1);
    let done = 0;

    hooks.report('progress', { done: 0, total, message: `开始取正文（并发 ${concurrency}）` });

    const records = await mapPool(pending, concurrency, async (ref, index) => {
      hooks.throwIfCancelled();
      const cached = await store.loadItem(ref.kind, ref.id);
      const hasBody = (cached?.bodyMd ?? '').trim().length > 0;

      // 离线重排版：只读缓存，绝不联网（缺哪篇就跳过，不编造正文）
      if (state.offline) {
        if (cached && hasBody) {
          state.stats.cached += 1;
        } else {
          state.stats.skipped += 1;
          state.logger.debug(`离线模式缺少本地正文：${ref.kind} ${ref.id}（跳过）`, { itemId: ref.id });
        }
        done += 1;
        if (done % 20 === 0 || done === total) {
          hooks.report('progress', { done, total, message: `离线读取 ${done}/${total}` });
        }
        return cached && hasBody ? cached : null;
      }

      // 增量续爬的要点：**已经归档过的正文不再重抓**。
      // 旧实现把 incremental 理解反了（「1 小时内抓过的也要重抓」），
      // 结果每次增量都把上百篇正文重打一遍，既慢又容易被风控。
      const keepCached = cached && hasBody && !task.force;
      if (keepCached) {
        state.stats.cached += 1;
        done += 1;
        if (index % 10 === 0 || done === total) {
          hooks.report('progress', { done, total, message: `缓存命中 ${state.stats.cached}` });
        }
        return cached as ItemRecord;
      }

      // 走到这里一定是联网模式（离线分支上面已经 return 了）
      const liveEngine = engine ?? requireEngine(state);
      const onEvent = bindEngineEvents(state, hooks, `detail.${ref.kind}`);
      const result = await liveEngine.call<{ item?: Partial<ItemRecord> }>('item.detail', {
        target: profile?.token ?? '',
        kind: ref.kind,
        id: ref.id,
        url: ref.url,
        title: ref.title ?? '',
        question: ref.question ?? '',
        imageMode: task.imageMode,
        assetsDir: store.assetsDir,
        driver: task.fetchDriver ?? state.settings.fetchDriver,
      }, {});
      const payload = (result?.item ?? {}) as Partial<ItemRecord>;
      const record: ItemRecord = {
        id: String(ref.id),
        kind: ref.kind,
        title: payload.title?.trim() || ref.title || `无标题${String(ref.id).slice(-4)}`,
        question: payload.question || ref.question || '',
        url: payload.url || ref.url,
        author: payload.author || profile?.screenName || '',
        authorToken: payload.authorToken || profile?.token,
        createdAt: payload.createdAt || ref.createdAt || 0,
        updatedAt: payload.updatedAt,
        voteup: Number(payload.voteup ?? ref.voteup ?? 0),
        commentCount: Number(payload.commentCount ?? ref.commentCount ?? 0),
        bodyMd: payload.bodyMd ?? '',
        images: payload.images ?? [],
        comments: (cached?.comments as CommentNode[] | undefined) ?? [],
        commentsKept: cached?.commentsKept ?? 0,
        commentNote: cached?.commentNote,
        fetchedAt: Date.now(),
        detailRoute: payload.detailRoute,
        warnings: payload.warnings,
      };
      if (!record.bodyMd.trim()) {
        record.bodyMd = '（正文未能抓取，请打开原文链接查看）';
        record.warnings = [...(record.warnings ?? []), '正文为空'];
        state.logger.warn(`正文为空：${record.kind} ${record.id}`, { itemId: record.id });
      }
      if (cached?.topic) record.topic = cached.topic;
      await store.saveItem(record);
      state.stats.fetched += 1;
      done += 1;
      if (done % 5 === 0 || done === total) {
        hooks.report('progress', { done, total, message: `${done}/${total} 篇（新抓 ${state.stats.fetched}）` });
      }
      return record;
    });

    state.items = records.filter((record): record is ItemRecord => Boolean(record));
    await store.flushIndex();
    hooks.report('success', {
      done,
      total,
      message: `正文 ${state.items.length} 篇（新抓 ${state.stats.fetched} / 缓存 ${state.stats.cached}）`,
    });
  },
};

const commentsStage: StageDef = {
  id: 'comments',
  requiresEngine: true,
  async run(state, hooks) {
    const task = state.task;
    if (!task.withComments) {
      state.logger.info('不抓评论区（默认；需要时在任务里勾选）');
      hooks.report('skip', { message: '未勾选抓评论区' });
      return;
    }
    const store = requireStore(state);
    const engine = requireEngine(state);
    const profile = state.profile;
    const targets = state.items.filter((item) => Number(item.commentCount ?? 0) > 0);
    const total = targets.length;
    if (!total) {
      hooks.report('skip', { message: '没有带评论的内容' });
      return;
    }
    let done = 0;
    hooks.report('progress', { done: 0, total, message: `开始抓评论区（${total} 篇）` });

    await mapPool(targets, 1, async (item) => {
      hooks.throwIfCancelled();
      const hasCached = (item.comments?.length ?? 0) > 0;
      if (hasCached && !task.force) {
        state.stats.commentCached += 1;
        done += 1;
        return;
      }
      const onEvent = bindEngineEvents(state, hooks, 'comments');
      try {
        const result = await engine.call<{
          comments?: CommentNode[];
          scanned?: number;
          total?: number;
          note?: string;
          authorReplies?: number;
        }>('comments.fetch', {
          kind: item.kind,
          id: item.id,
          url: item.url,
          target: profile?.token ?? '',
          scan: task.commentScan,
          top: task.commentTop,
          replies: task.commentReplies,
          driver: task.fetchDriver ?? state.settings.fetchDriver,
        }, {});
        item.comments = sanitizeComments(result?.comments ?? []);
        item.commentsKept = item.comments.length;
        item.commentNote = result?.note ?? buildCommentNote(result);
        state.stats.commentFetched += 1;
        await store.saveItem(item);
      } catch (error) {
        state.logger.warn(`评论抓取失败 ${item.kind} ${item.id}：${(error as Error).message}`, { itemId: item.id });
        state.warnings.push(`评论未抓到：${item.title}`);
      }
      done += 1;
      hooks.report('progress', { done, total, message: `${done}/${total} 篇评论区` });
    });

    await store.flushIndex();
    hooks.report('success', {
      done,
      total,
      message: `评论 ${state.stats.commentFetched} 篇新抓 / ${state.stats.commentCached} 篇缓存`,
    });
  },
};

function buildCommentNote(result: { scanned?: number; total?: number; authorReplies?: number } | undefined): string {
  const bits: string[] = [];
  if (result?.scanned) bits.push(`按赞同扫描 ${result.scanned} 条`);
  if (result?.authorReplies) bits.push(`其中答主发言 ${result.authorReplies} 条已全部保留`);
  if (result?.total && result.scanned && result.scanned < result.total) {
    bits.push(`长尾 ${result.total - result.scanned} 条未扫描`);
  }
  return bits.join('；');
}

const dedupeStage: StageDef = {
  id: 'dedupe',
  async run(state, hooks) {
    const result = dedupeItems(state.items);
    for (const drop of result.dropped) {
      state.logger.info(
        `除重（${drop.reason}）：保留「${drop.winnerTitle.slice(0, 20)}」，丢弃「${drop.loserTitle.slice(0, 20)}」`,
      );
    }
    state.items = result.kept;
    hooks.report('success', {
      message: `去掉 ${result.dropped.length} 条重复，剩 ${state.items.length} 条`,
    });
  },
};

const classifyStage: StageDef = {
  id: 'classify',
  async run(state, hooks) {
    const store = requireStore(state);
    const task = state.task;

    if (task.flat) {
      const topics = flatTopic(state.items, task.sort);
      for (const item of state.items) item.topic = topics[0]?.name ?? '全部文章';
      state.topics = topics;
      await store.writeTopics(topics);
      state.logger.info('不分主题：整本按排序规则平铺');
      hooks.report('success', { message: '平铺模式' });
      return;
    }

    // 1. 外部分类表优先（任务里指定 / 工作区 _taxonomy.json）
    if (task.useTaxonomy) {
      const raw = task.taxonomyPath
        ? await readJson<Record<string, unknown> | null>(path.resolve(task.taxonomyPath), null)
        : await readJson<Record<string, unknown> | null>(path.join(store.root, '_taxonomy.json'), null);
      if (raw) {
        const taxonomy = parseTaxonomy(raw);
        const applied = applyTaxonomy(state.items, taxonomy, true);
        state.topics = applied.topics;
        await store.writeTopics(applied.topics);
        state.logger.info(`用分类表分了 ${applied.topics.length} 个主题`);
        hooks.report('success', { message: `${applied.topics.length} 个主题（分类表）` });
        return;
      }
      state.logger.warn('任务启用了分类表，但没找到 _taxonomy.json 或指定文件，回退到自动分类');
    }

    // 2. 复用已有 _topics.json（用户手改过的分类不该被覆盖）
    const existing = await store.readTopics();
    const existingNames = Object.keys(existing).filter((name) => !name.startsWith('_'));
    if (existingNames.length && !task.force) {
      const idsInCache = new Set(existingNames.flatMap((name) => existing[name] ?? []));
      const idsNow = new Set(state.items.map((item) => String(item.id)));
      const sameSet =
        idsInCache.size === idsNow.size && [...idsNow].every((id) => idsInCache.has(id));
      if (sameSet) {
        const topics: TopicDraft[] = existingNames.map((name, index) => ({
          name,
          dir: `${String(index + 1).padStart(2, '0')}_${name.split('/').pop() ?? name}`,
          items: existing[name] ?? [],
          kind: name.startsWith('系列专题') ? 'series' : 'topic',
        }));
        for (const item of state.items) {
          const hit = topics.find((topic) => topic.items.includes(String(item.id)));
          if (hit) item.topic = hit.name;
        }
        state.topics = topics;
        state.logger.info(`复用已有分类（${topics.length} 个主题）：${path.join(store.root, '_topics.json')}`);
        hooks.report('success', { message: `${topics.length} 个主题（复用）` });
        return;
      }
      state.logger.info('内容集合变了，重新分类');
    }

    // 3. 规则分类：规则来自项目自带的 rules/classify-rules.json，
    //    某本书想用自己的规则就在书目录里放 _classify_rules.json 覆盖
    const overridePath = path.join(store.root, RULES_OVERRIDE_FILE);
    const rules = loadClassifyRules(fs.existsSync(overridePath) ? overridePath : undefined);
    if (fs.existsSync(overridePath)) {
      state.logger.info(`分类规则：使用本书目录里的覆盖规则（${RULES_OVERRIDE_FILE}）`);
    }
    const result = buildTopics(state.items, undefined, rules);
    state.topics = result.topics;
    await store.writeTopics(result.topics);
    // 分类明细：每篇落在哪个主题、得了多少分、规则文件是哪份 —— 排查「为什么分到这里」用
    await writeJsonAtomic(
      path.join(store.root, '_topics_detail.json'),
      {
        rules: {
          source: fs.existsSync(overridePath) ? RULES_OVERRIDE_FILE : 'rules/classify-rules.json',
          version: rules.version,
          minScore: rules.minScore,
          titleWeight: rules.titleWeight,
        },
        assignments: state.items.map((item) => {
          const hit = result.assignments.get(String(item.id));
          return {
            id: item.id,
            title: item.title,
            kind: item.kind,
            topic: hit?.topic ?? item.topic ?? '',
            score: hit?.score ?? 0,
            series: hit?.series,
          };
        }),
      },
      1,
    );
    state.logger.info(
      `自动分类：${result.topics.length} 个主题 -> ${result.topics
        .map((topic) => `${topic.name}(${topic.items.length})`)
        .join(', ')}`,
    );
    hooks.report('success', { message: `${result.topics.length} 个主题` });
  },
};

const orderStage: StageDef = {
  id: 'order',
  async run(state, hooks) {
    const store = requireStore(state);
    const itemsById = new Map(state.items.map((item) => [String(item.id), item]));
    state.topics = sortTopics(state.topics, itemsById, state.task.sort);
    const profile = state.profile;
    const stamps = state.items.map((item) => item.createdAt).filter((value) => value > 0);
    const years = [...new Set(stamps.map((value) => String(new Date(value).getFullYear())))].sort();
    const kindCount = { answer: 0, article: 0, other: 0 };
    for (const item of state.items) {
      if (item.kind === 'answer') kindCount.answer += 1;
      else if (item.kind === 'article') kindCount.article += 1;
      else kindCount.other += 1;
    }
    // 书名：任务里填了就用填的；留空则按「（昵称）的知乎（回答合集 / 文章合集 / 文集）」兜底
    const bookTitle = normalizeBookName(state.task.name) || defaultBookTitle(profile?.screenName, state.task.kinds);

    const meta: BookMeta = {
      bookTitle,
      subtitle: `共 ${state.items.length} 篇 · ${state.topics.length} 个主题 · ${years[0] ?? ''}${
        years.length > 1 ? `–${years[years.length - 1]}` : ''
      }`,
      author: state.task.authorName?.trim() || profile?.screenName || '知乎用户',
      screenName: profile?.screenName ?? '',
      headline: profile?.headline ?? '',
      profileUrl: profile?.profileUrl ?? '',
      archivedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
      latestAt: stamps.length ? Math.max(...stamps) : 0,
      earliestAt: stamps.length ? Math.min(...stamps) : 0,
      latestLabel: stamps.length ? timeString(Math.max(...stamps)) : '',
      sortLabel: describeSort(state.task.sort),
      articleCount: state.items.length,
      answerCount: kindCount.answer,
      postCount: kindCount.article,
      topicCount: state.topics.length,
      years: years.length > 1 ? `${years[0]}–${years[years.length - 1]}` : (years[0] ?? ''),
      totalVoteup: state.items.reduce((sum, item) => sum + Number(item.voteup ?? 0), 0),
      totalComments: state.items.reduce((sum, item) => sum + Number(item.commentCount ?? 0), 0),
      keptComments: state.items.reduce((sum, item) => sum + Number(item.commentsKept ?? item.comments?.length ?? 0), 0),
      volume: 1,
      volumeCount: 1,
      topics: state.topics.map((topic) => ({ name: topic.name, count: topic.items.length })),
      ranking: [],
      profile,
    };
    state.meta = meta;
    await store.writeMeta(meta);
    // 排序阶段才定下主题的呈现次序，这里把 _topics.json 覆写成最终顺序，
    // 免得界面/数据页看到的主题顺序与书里的次序不一致
    await store.writeTopics(state.topics);
    // 分类与排序都定了，此时重建索引：除重丢掉的条目消失，主题也写进索引
    store.reindex(state.items);
    await store.flushIndex();
    hooks.report('success', { message: `排序：${meta.sortLabel}` });
  },
};

/**
 * 离线重排版时的封面合成：不走引擎协议，直接调包里那个 `cover.py`。
 *
 * 用的是同一份模块、同一套规格（封面合成不联网，离线没理由不画）；
 * 引擎进程用文件 fd 启动是为了绕开管道限制，这里也一样——脚本把结果写成 JSON 文件再读。
 */
function renderCoverLocally(store: WorkspaceStore, state: BuildState): { width: number; height: number; style: string } | null {
  const meta = state.meta;
  if (!meta) return null;
  const coverPy = path.join(PROJECT_ROOT, 'packs', 'zhihu-spyder', 'cover.py');
  if (!fs.existsSync(coverPy)) {
    state.logger.debug('包里没有 cover.py，离线不合成封面');
    return null;
  }
  const python = probePython(state.settings.pythonPath);
  if (!python.ok) {
    state.logger.debug(`离线封面合成缺少 Python：${python.detail ?? ''}`);
    return null;
  }
  const scriptFile = path.join(store.storeDir, 'cover-render.py');
  const outFile = path.join(store.storeDir, 'cover-render.json');
  const logFile = path.join(store.storeDir, 'cover-render.log');
  const args = {
    image: store.assetPath(AVATAR_FILE),
    out: store.assetPath(COVER_FILE),
    title: stripBookMarks(meta.bookTitle),
    subtitle: meta.latestLabel || meta.archivedAt,
    style: 'blur',
  };
  const script = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(path.dirname(coverPy))})`,
    'import cover',
    `args = json.loads(${JSON.stringify(JSON.stringify(args))})`,
    'info = cover.compose_cover(args["image"], args["title"], args["subtitle"], out_path=args["out"], style=args["style"])',
    'json.dump({"width": info["size"][0], "height": info["size"][1], "style": info["style"]},',
    `          open(${JSON.stringify(outFile)}, "w", encoding="utf-8"))`,
  ].join('\n');
  try {
    fs.writeFileSync(scriptFile, script, 'utf8');
    fs.rmSync(outFile, { force: true });
    // stdio 走文件描述符而不是管道：受限环境（含本机沙箱）会拒绝管道子进程，且日志量不可控
    const fd = fs.openSync(logFile, 'w');
    let result: ReturnType<typeof spawnSync>;
    try {
      result = spawnSync(python.path as string, [scriptFile], {
        cwd: path.dirname(coverPy),
        windowsHide: true,
        timeout: 60000,
        stdio: ['ignore', fd, fd],
      });
    } finally {
      fs.closeSync(fd);
    }
    if (result.status !== 0 || !fs.existsSync(outFile)) {
      const detail = fs.existsSync(logFile)
        ? fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-2).join(' ')
        : '';
      state.logger.warn(
        `离线封面合成失败（书照出）：${detail || (result.error ? (result.error as Error).message : `退出码 ${result.status}`)}`,
      );
      return null;
    }
    return readJsonSync<{ width: number; height: number; style: string }>(outFile, { width: 0, height: 0, style: '' });
  } catch (error) {
    state.logger.warn(`离线封面合成失败（书照出）：${(error as Error).message}`);
    return null;
  } finally {
    fs.rmSync(scriptFile, { force: true });
    fs.rmSync(outFile, { force: true });
    fs.rmSync(logFile, { force: true });
  }
}

const coverStage: StageDef = {
  id: 'cover',
  optional: true,
  async run(state, hooks) {
    const store = requireStore(state);
    const profile = state.profile;

    // 1. 头像：封面的图片源。没有就退化成文字封面页，不算失败。
    if (!(await store.assetExists(AVATAR_FILE))) {
      if (!profile?.avatarUrl) {
        state.logger.debug('作者没有头像地址，封面用排版兜底');
      } else if (!state.engine || state.offline) {
        state.logger.debug('离线/无引擎：跳过头像下载');
      } else {
        try {
          await state.engine.call('asset.fetch', {
            url: profile.avatarUrl,
            dir: store.assetsDir,
            name: AVATAR_FILE,
            referer: profile.profileUrl,
          });
          state.logger.info('封面头像已下载');
        } catch (error) {
          state.logger.warn(`头像下载失败（不影响成书）：${(error as Error).message}`);
        }
      }
    } else {
      state.logger.debug('封面头像已在本地');
    }

    // 2. 合成 48:69 封面图（默认模糊延伸）；像素活儿交给引擎包的 Pillow，宿主零依赖。
    //
    // 封面合成**不联网**，所以离线重排版也要重画：副标题是「最新一篇的发表时间」，
    // 重排时就该跟着当前数据更新；磁盘上有头像就画，没有才退文字封面页。
    if (!(await store.assetExists(AVATAR_FILE))) {
      state.logger.debug('没有头像可做封面图，EPUB 用文字封面页');
      return;
    }
    if (!state.meta) {
      state.logger.debug('还没有书籍元数据，跳过封面合成');
      return;
    }
    // 离线时没有引擎进程可调；本地直接调包里的 cover.py（同一个模块、同一套规格）
    if (!state.engine || state.offline) {
      const rendered = renderCoverLocally(store, state);
      if (rendered) {
        state.logger.info(`封面已合成（离线）：${rendered.width}×${rendered.height}（${rendered.style}）`);
        hooks.report('success', { message: `封面 ${rendered.width}×${rendered.height}` });
      }
      return;
    }
    try {
      const info = await state.engine.call<{
        width: number;
        height: number;
        style: string;
        titleSize: number;
        subtitleSize: number;
      }>(
        'cover.render',
        {
          imagePath: store.assetPath(AVATAR_FILE),
          outDir: store.assetsDir,
          name: COVER_FILE,
          title: stripBookMarks(state.meta.bookTitle),
          // 副标题＝已抓到的最新一篇的发表时间；一条时间都没有就退回归档时间
          subtitle: state.meta.latestLabel || state.meta.archivedAt,
          style: 'blur',
        },
        { idleTimeoutMs: 60000 },
      );
      state.logger.info(
        `封面已合成：${info.width}×${info.height}（${info.style}，书名 ${info.titleSize}px / 副标题 ${info.subtitleSize}px）`,
      );
      hooks.report('success', { message: `封面 ${info.width}×${info.height}` });
    } catch (error) {
      // 包没有封面能力（UNKNOWN_COMMAND / COVER_UNSUPPORTED）是正常情况，不该吓人
      const code = (error as { code?: string }).code ?? '';
      const detail = (error as Error).message ?? String(error);
      if (code === 'COVER_UNSUPPORTED' || code === 'UNKNOWN_COMMAND') {
        state.logger.info(`该引擎包不支持封面合成（${code}）：EPUB 用文字封面页`);
      } else {
        state.logger.warn(`封面合成失败（书照出，用文字封面页）：${detail}`);
      }
    }
  },
};

const renderStage: StageDef = {
  id: 'render',
  async run(state, hooks) {
    const store = requireStore(state);
    if (!state.meta) throw new Error('缺少书籍元数据');
    const itemsById = new Map(state.items.map((item) => [String(item.id), item]));
    const total = state.items.length;
    const result = await emitText({
      store,
      task: state.task,
      meta: state.meta,
      topics: state.topics,
      itemsById,
      keepImages: state.task.imageMode !== 'none',
      logger: state.logger,
      onProgress: (done, totalWork, message) => {
        hooks.report('progress', { done, total: totalWork, message });
      },
    });
    state.emitCtx = result.ctx;
    state.result = {
      bookTitle: state.meta.bookTitle,
      outputDir: store.root,
      itemCount: result.itemCount,
      topicCount: state.topics.length,
      volumes: result.volumes,
      epub: [],
      html: result.html,
      markdownIndex: result.markdownIndex,
      bytes: result.bytes,
      warnings: [],
      finishedAt: Date.now(),
      durationMs: 0,
    };
    hooks.report('success', {
      done: total,
      total,
      message: `Markdown + HTML 完成（${result.html.length} 个入口页）`,
    });
  },
};

const epubStage: StageDef = {
  id: 'epub',
  async run(state, hooks) {
    if (!state.emitCtx) throw new Error('排版阶段没有产出（render 阶段被跳过？）');
    const result = await emitEpub(state.emitCtx);
    state.warnings.push(...result.warnings);
    if (state.result) {
      state.result.epub = result.epub;
      state.result.volumes = result.volumes;
      state.result.bytes += result.bytes;
      state.result.warnings = [...state.warnings];
    }
    hooks.report(result.warnings.length ? 'partial' : 'success', {
      message: `${result.epub.length} 本 EPUB${result.warnings.length ? `（${result.warnings.length} 条校验提示）` : ''}`,
    });
  },
};

const reportStage: StageDef = {
  id: 'report',
  async run(state, hooks) {
    const store = requireStore(state);
    if (!state.meta || !state.result) return;
    const statePath = path.join(store.root, '_state.json');
    await writeJsonAtomic(
      statePath,
      {
        profile: state.profile,
        bookTitle: state.meta.bookTitle,
        lastRun: new Date().toISOString(),
        articleCount: state.meta.articleCount,
        topics: state.meta.topics,
        sort: state.task.sort,
        stats: state.stats,
      },
      2,
    );
    await store.flushIndex();
    const source = await store.readSource();
    if (source) {
      source.lastBuildAt = Date.now();
      source.updatedAt = Date.now();
      if (state.profile) source.profile = state.profile;
      await store.writeSource(source);
    }
    // 清掉本次没引用到的图片（重抓后图片会重新生成）
    try {
      const referenced = new Set<string>([AVATAR_FILE, COVER_FILE]);
      for (const item of state.items) for (const image of item.images ?? []) referenced.add(image.file);
      const files = await fsp.readdir(store.assetsDir).catch(() => [] as string[]);
      let removed = 0;
      for (const file of files) {
        if (referenced.has(file)) continue;
        await fsp.rm(path.join(store.assetsDir, file), { force: true }).catch(() => undefined);
        removed += 1;
      }
      if (removed) state.logger.info(`清理未引用的图片 ${removed} 个`);
    } catch {
      /* ignore */
    }
    hooks.report('success', { message: `产物：${state.result.outputDir}` });
  },
};

export const DEFAULT_STAGES: StageDef[] = [
  configStage,
  resolveStage,
  listStage,
  detailStage,
  commentsStage,
  dedupeStage,
  classifyStage,
  orderStage,
  coverStage,
  renderStage,
  epubStage,
  reportStage,
];

export function stageTitleOf(id: keyof typeof STAGE_TITLE): string {
  return STAGE_TITLE[id];
}

function normalizeRef(raw: ItemRef | undefined, kind: string): ItemRef {
  const value = (raw ?? {}) as ItemRef;
  return {
    id: String(value.id ?? ''),
    kind: (value.kind ?? kind) as ItemRef['kind'],
    url: value.url ?? '',
    title: value.title ?? '',
    createdAt: Number(value.createdAt ?? 0),
    voteup: Number(value.voteup ?? 0),
    commentCount: Number(value.commentCount ?? 0),
    question: value.question ?? '',
  };
}

export { CancelledError, makeComparator };
