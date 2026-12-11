/**
 * 成书落盘，拆成两个可独立替换的阶段：
 * - `emitText`：Markdown 目录树 + 多页 HTML + 单文件 HTML
 * - `emitEpub`：EPUB3 打包与结构自检
 *
 * 分卷计划只在 `emitText` 里算一次，结果通过 EmitContext 传给 `emitEpub`，
 * 所以两阶段永远不会对「第几卷装哪些篇」产生分歧。
 */
import path from 'node:path';
import fsp from 'node:fs/promises';

import type { BookMeta, ItemRecord, RankRow, TaskConfig } from '../../shared/contracts.js';
import type { TopicDraft } from '../book/classify.js';
import { buildRanking } from '../book/order.js';
import { articleMarkdown, buildHtmlPages, buildSingleFileHtml, indexMarkdown, type HtmlPage, type RenderContext } from '../book/render.js';
import { buildEpubBuffer, checkEpubBuffer, type EpubImage } from '../book/epub.js';
import { ensureDir, writeBufferAtomic, writeTextAtomic } from '../util/fsx.js';
import { buildFilename, formatBytes, numberSuffix, sanitizeComponent } from '../util/text.js';
import type { WorkspaceStore } from '../workspace/store.js';
import { AVATAR_FILE, COVER_FILE } from '../workspace/store.js';
import type { ScopedLogger } from '../logbus.js';
import { planVolumes, type VolumePlan } from './volumes.js';

export interface EmitRun {
  store: WorkspaceStore;
  task: TaskConfig;
  meta: BookMeta;
  topics: TopicDraft[];
  itemsById: Map<string, ItemRecord>;
  keepImages: boolean;
  logger: ScopedLogger;
  onProgress?: (done: number, total: number, message: string) => void;
}

export interface VolumeOutput {
  plan: VolumePlan;
  meta: BookMeta;
  renderCtx: RenderContext;
  dir: string;
  relPaths: Map<string, string>;
  indexMd: string;
  htmlPages: string[];
}

export interface EmitContext {
  run: EmitRun;
  volumes: VolumeOutput[];
  images: EpubImage[];
  imageByFile: Map<string, EpubImage>;
  writtenMd: Set<string>;
  textBytes: number;
}

export interface EmitTextResult {
  ctx: EmitContext;
  markdownIndex: string;
  html: string[];
  bytes: number;
  volumes: number;
  itemCount: number;
}

export interface EmitEpubResult {
  epub: string[];
  bytes: number;
  warnings: string[];
  volumes: number;
}

function mediaTypeForFile(file: string): string {
  const lower = file.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return 'image/jpeg';
}

/** 读取本书用到的图片字节（EPUB 与单文件 HTML 都要）。 */
async function loadImages(store: WorkspaceStore, items: ItemRecord[]): Promise<EpubImage[]> {
  const wanted = new Set<string>();
  for (const item of items) for (const image of item.images ?? []) if (image.file) wanted.add(image.file);
  // 头像与封面图是常驻资源：正文里没有 <img> 引用它们，但 EPUB 的封面要用
  for (const file of [AVATAR_FILE, COVER_FILE]) {
    if (await store.assetExists(file)) wanted.add(file);
  }

  const out: EpubImage[] = [];
  await Promise.all(
    [...wanted].map(async (file) => {
      try {
        const bytes = await fsp.readFile(store.assetPath(file));
        out.push({ file, bytes, mediaType: mediaTypeForFile(file) });
      } catch {
        /* 图片缺失时正文里保留原链接，属于可接受的降级 */
      }
    }),
  );
  return out;
}

function toDataUrl(image: EpubImage | undefined): string | null {
  if (!image) return null;
  return `data:${image.mediaType};base64,${Buffer.from(image.bytes).toString('base64')}`;
}

export async function emitText(run: EmitRun): Promise<EmitTextResult> {
  const { store, task, topics, itemsById, logger } = run;
  const plans = planVolumes(topics, itemsById, task.volumeLimit);
  const allItems = [...itemsById.values()];
  // 图片字节：正文图片只在保留图片时装载；头像与封面图是常驻资源，任何时候都要装
  // （早前无图模式下一并跳过了，导致封面页的头像成了破图、封面图也进不了书）
  const images = await loadImages(store, run.keepImages ? allItems : []);
  const imageByFile = new Map(images.map((image) => [image.file, image]));
  const dataUrls = new Map<string, { dataUrl: string }>();
  for (const [file, image] of imageByFile) {
    const url = toDataUrl(image);
    if (url) dataUrls.set(file, { dataUrl: url });
  }

  const volumes: VolumeOutput[] = [];
  const writtenMd = new Set<string>();
  const htmlPaths: string[] = [];
  let markdownIndex = '';
  let bytes = 0;
  let done = 0;
  const totalItems = plans.reduce((sum, plan) => sum + plan.items.length, 0);
  const totalWork = totalItems * 2 + plans.length * 3;

  for (const plan of plans) {
    const meta = makeVolumeMeta(run.meta, plan, itemsById);
    const dir = plan.dirName ? ensureDir(path.join(store.root, plan.dirName)) : store.root;
    const relPaths = new Map<string, string>();
    const takenByTopic = new Map<string, Set<string>>();

    for (const topic of plan.topics) {
      const topicDir = ensureDir(path.join(dir, ...topic.dir.split('/')));
      const taken = takenByTopic.get(topic.dir) ?? new Set<string>();
      takenByTopic.set(topic.dir, taken);
      const imagePrefix = `${path.relative(topicDir, store.assetsDir).split(path.sep).join('/')}/`;
      for (const id of topic.items) {
        const item = itemsById.get(id);
        if (!item) continue;
        const filename = buildFilename(item.createdAt, item.title, taken);
        taken.add(filename);
        const absolute = path.join(topicDir, filename);
        const content = articleMarkdown(item, { keepImages: run.keepImages, imagePrefix });
        await writeTextAtomic(absolute, content);
        writtenMd.add(path.resolve(absolute));
        bytes += Buffer.byteLength(content, 'utf8');
        relPaths.set(id, path.relative(store.root, absolute).split(path.sep).join('/'));
        done += 1;
        run.onProgress?.(done, totalWork, `写 Markdown ${done} / ${totalItems}`);
      }
    }

    // 排行/目录里的链接都从本卷出发
    const volumeItems = new Map<string, ItemRecord>();
    for (const topic of plan.topics) {
      for (const id of topic.items) {
        const item = itemsById.get(id);
        if (!item) continue;
        volumeItems.set(id, { ...item, relPath: relPaths.get(id) ?? '' } as ItemRecord & { relPath: string });
      }
    }
    const stripVolume = (rel: string): string =>
      plan.dirName && rel.startsWith(`${plan.dirName}/`) ? rel.slice(plan.dirName.length + 1) : rel;
    const ranking: RankRow[] = buildRanking([...volumeItems.values()], task.sort, relPaths).map((row) => ({
      ...row,
      relPath: stripVolume(relPaths.get(row.id) ?? row.relPath),
    }));

    const renderCtx: RenderContext = {
      meta: { ...meta, ranking },
      topics: plan.topics,
      itemsById: volumeItems,
      keepImages: run.keepImages,
      volumeIndex: plan.index,
      volumeCount: plan.count,
    };

    const indexText = indexMarkdown(renderCtx);
    const indexPath = path.join(dir, '00_目录.md');
    await writeTextAtomic(indexPath, indexText);
    bytes += Buffer.byteLength(indexText, 'utf8');
    if (plan.index === 1) markdownIndex = indexPath;
    done += 1;

    const htmlDir = ensureDir(path.join(dir, 'html'));
    const assetsPrefix = `${path.relative(htmlDir, store.assetsDir).split(path.sep).join('/')}/`;
    const pages: HtmlPage[] = buildHtmlPages(renderCtx, assetsPrefix);
    for (const page of pages) {
      const target = path.join(htmlDir, page.file);
      await writeTextAtomic(target, page.html);
      bytes += Buffer.byteLength(page.html, 'utf8');
      done += 0.2;
    }
    htmlPaths.push(path.join(htmlDir, 'index.html'));
    done += 1;

    const single = buildSingleFileHtml(renderCtx, dataUrls);
    const singleDir = ensureDir(path.join(dir, '单文件版'));
    const singlePath = path.join(singleDir, `${sanitizeComponent(meta.bookTitle, 60)}.html`);
    await writeTextAtomic(singlePath, single);
    bytes += Buffer.byteLength(single, 'utf8');
    htmlPaths.push(singlePath);
    done += 1;
    run.onProgress?.(Math.round(done), totalWork, `HTML ${pages.length + 1} 页`);

    volumes.push({ plan, meta, renderCtx, dir, relPaths, indexMd: indexPath, htmlPages: htmlPaths.slice() });
    logger.info(
      `第 ${plan.index}/${plan.count} 卷：${plan.items.length} 篇 · ${plan.topics.length} 个主题 · Markdown + HTML 完成`,
      { volume: plan.index },
    );
  }

  return {
    ctx: { run, volumes, images, imageByFile, writtenMd, textBytes: bytes },
    markdownIndex,
    html: htmlPaths,
    bytes,
    volumes: plans.length,
    itemCount: allItems.length,
  };
}

export async function emitEpub(ctx: EmitContext): Promise<EmitEpubResult> {
  const { run } = ctx;
  const warnings: string[] = [];
  const epubPaths: string[] = [];
  let bytes = 0;
  const hasAvatar = ctx.imageByFile.has(AVATAR_FILE);
  const hasCover = ctx.imageByFile.has(COVER_FILE);

  for (const volume of ctx.volumes) {
    const buffer = buildEpubBuffer({
      ctx: volume.renderCtx,
      images: ctx.images,
      hasAvatar,
      hasCover,
    });
    const check = checkEpubBuffer(buffer);
    if (!check.ok) {
      for (const problem of check.problems) {
        warnings.push(`第 ${volume.plan.index} 卷 EPUB 校验：${problem}`);
        run.logger.warn(`EPUB 校验：${problem}`, { volume: volume.plan.index });
      }
    } else {
      run.logger.info(`EPUB 校验通过（第 ${volume.plan.index} 卷）`, { volume: volume.plan.index });
    }
    const suffix = volume.plan.count > 1 ? numberSuffix(volume.plan.index) : '';
    const epubPath = path.join(volume.dir, `${sanitizeComponent(volume.meta.bookTitle, 60)}${suffix}.epub`);
    await writeBufferAtomic(epubPath, buffer);
    epubPaths.push(epubPath);
    bytes += buffer.length;
    run.logger.info(
      `第 ${volume.plan.index}/${volume.plan.count} 卷 EPUB：${path.basename(epubPath)} · ${formatBytes(buffer.length)} · ${
        volume.plan.items.length
      } 篇`,
      { volume: volume.plan.index },
    );
  }

  const staleRemoved = await pruneStaleMarkdown(run.store.root, ctx.writtenMd);
  if (staleRemoved) run.logger.info(`清理旧产物 ${staleRemoved} 个`);

  return { epub: epubPaths, bytes, warnings, volumes: ctx.volumes.length };
}

export function makeVolumeMeta(meta: BookMeta, plan: VolumePlan, itemsById: Map<string, ItemRecord>): BookMeta {
  const counts = { answer: 0, article: 0, other: 0 };
  const topicCounts: Array<{ name: string; count: number }> = [];
  let totalVoteup = 0;
  let totalComments = 0;
  let keptComments = 0;
  let latestAt = 0;
  let earliestAt = 0;
  const years = new Set<string>();

  for (const topic of plan.topics) {
    topicCounts.push({ name: topic.name, count: topic.items.length });
    for (const id of topic.items) {
      const item = itemsById.get(id);
      if (!item) continue;
      if (item.kind === 'answer') counts.answer += 1;
      else if (item.kind === 'article') counts.article += 1;
      else counts.other += 1;
      totalVoteup += Number(item.voteup ?? 0);
      totalComments += Number(item.commentCount ?? 0);
      keptComments += Number(item.commentsKept ?? item.comments?.length ?? 0);
      if (item.createdAt) {
        latestAt = Math.max(latestAt, item.createdAt);
        earliestAt = earliestAt && item.createdAt ? Math.min(earliestAt, item.createdAt) : item.createdAt;
        years.add(String(new Date(item.createdAt).getFullYear()));
      }
    }
  }

  const yearList = [...years].sort();
  const titleSuffix = plan.count > 1 ? `（第 ${plan.index} 卷）` : '';
  return {
    ...meta,
    bookTitle: `${meta.bookTitle}${titleSuffix}`,
    subtitle: `共 ${plan.items.length} 篇 · ${plan.topics.length} 个主题`,
    articleCount: plan.items.length,
    answerCount: counts.answer,
    postCount: counts.article,
    topicCount: plan.topics.length,
    years: yearList.length > 1 ? `${yearList[0]}–${yearList[yearList.length - 1]}` : (yearList[0] ?? ''),
    totalVoteup,
    totalComments,
    keptComments,
    latestAt,
    earliestAt,
    topics: topicCounts,
    volume: plan.index,
    volumeCount: plan.count,
  };
}

/**
 * 清理旧一轮留下的 Markdown（分类改名/改序后目录会变）。
 *
 * 只处理「主题目录」里带 `YYYY-MM-DD-` 前缀的 .md 产物，跳过 `_`/`.` 开头的目录，
 * 所以用户自己往里写的笔记不会被误删。
 */
async function pruneStaleMarkdown(root: string, written: Set<string>): Promise<number> {
  const pattern = /^\d{4}-\d{2}-\d{2}-.*\.md$/;
  let removed = 0;

  async function walk(dir: string): Promise<void> {
    let entries: Array<import('node:fs').Dirent>;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('_') || entry.name.startsWith('.') || entry.name === 'html') continue;
        await walk(full);
        try {
          const rows = await fsp.readdir(full);
          if (rows.length === 0 && full !== root) await fsp.rmdir(full);
        } catch {
          /* ignore */
        }
        continue;
      }
      if (!pattern.test(entry.name)) continue;
      if (written.has(path.resolve(full))) continue;
      try {
        await fsp.rm(full);
        removed += 1;
      } catch {
        /* ignore */
      }
    }
  }

  await walk(root);
  return removed;
}
