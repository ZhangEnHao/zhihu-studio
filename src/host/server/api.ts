/**
 * HTTP API。
 *
 * 全部接口都是「薄壳」：真正的工作在 TaskManager / WorkspaceStore / 引擎包里。
 * 界面只依赖这里定义的形状，所以内部换实现（比如换爬取脚本）不影响调用方。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import type {
  AppSettings,
  DataItemRow,
  DataOverview,
  ItemRecord,
  OutputRecord,
  PackInfo,
  ServerInfo,
  TaskConfig,
} from '../../shared/contracts.js';
import { STAGE_ORDER, STAGE_TITLE } from '../../shared/contracts.js';
import type { ConfigStore } from '../config.js';
import { readAppVersion, checkWritableDir } from '../config.js';
import type { EventBus } from '../events.js';
import type { LogBus } from '../logbus.js';
import type { TaskManager } from '../jobs/manager.js';
import { loadPacks, probePack } from '../engine/packs.js';
import { fail, ok, Router } from './http.js';
import { WorkspaceStore } from '../workspace/store.js';
import { walkSizeSync } from '../util/fsx.js';

export interface ApiDeps {
  config: ConfigStore;
  logs: LogBus;
  events: EventBus;
  tasks: TaskManager;
  desktop: boolean;
  webDir: string;
}

export function buildRouter(deps: ApiDeps): Router {
  const router = new Router();
  const { config, logs, events, tasks } = deps;

  // ---------------------------------------------------------------- 基础信息
  router.get('/api/info', () => {
    const settings = config.get();
    const packs = listPacks(deps);
    const info: ServerInfo = {
      version: readAppVersion(),
      dataDir: config.paths.dataDir,
      outputDir: config.paths.outputDir,
      packs,
      settings,
      platform: `${process.platform} ${process.arch}`,
      node: process.version,
      desktop: deps.desktop,
    };
    return ok(info);
  });

  router.get('/api/packs', () => ok(listPacks(deps)));

  router.get('/api/settings', () => ok(config.get()));

  router.post('/api/settings', async (ctx) => {
    const patch = await ctx.json<Partial<AppSettings>>();
    // dataDir 改动需要重启；outputDir 立即生效（会建目录并校验可写）
    const result = config.update(patch);
    logs.append('info', `设置已保存（产物目录：${result.paths.outputDir}）`, { source: 'ui' });
    if (result.requiresRestart) {
      logs.append('warn', `数据目录已改为 ${result.paths.dataDir}，重启工作台后生效`, { source: 'ui' });
    }
    return ok(result);
  });

  /** 校验自定义目录是否可用（设置页「检查」按钮）。 */
  router.post('/api/settings/check-dir', async (ctx) => {
    const body = await ctx.json<{ targetPath?: string; kind?: 'data' | 'output' }>();
    const target = (body?.targetPath ?? '').trim();
    if (!target) return fail('BAD_PATH', '目录不能为空');
    const problem = checkWritableDir(target);
    if (problem) return fail('DIR_NOT_WRITABLE', `目录不可用：${problem}`);
    return ok({ path: path.resolve(target), writable: true });
  });

  router.get('/api/engine/status', () => ok(tasks.engineStatus()));

  router.post('/api/engine/login', async (ctx) => {
    const body = await ctx.json<{ timeoutMs?: number }>();
    const result = await tasks.login(body ?? {});
    return ok(result);
  });

  router.get('/api/engine/auth-status', async () => {
    const result = await tasks.authStatus();
    return ok(result);
  });

  router.post('/api/engine/selftest', async () => ok(await tasks.selftest()));

  // ---------------------------------------------------------------- 任务
  router.get('/api/tasks', () => ok(tasks.snapshot()));

  router.post('/api/tasks', async (ctx) => {
    const body = await ctx.json<Partial<TaskConfig> & { id?: string }>();
    const saved = await tasks.save(body ?? {});
    return ok(saved);
  });

  router.delete('/api/tasks/:id', async (ctx) => {
    await tasks.remove(ctx.params.id as string);
    return ok({ removed: true });
  });

  router.post('/api/tasks/:id/run', async (ctx) => {
    const result = await tasks.start(ctx.params.id as string);
    return ok(result);
  });

  router.post('/api/tasks/:id/cancel', async (ctx) => {
    const cancelled = tasks.cancel(ctx.params.id as string);
    return cancelled ? ok({ cancelled: true }) : fail('NOT_RUNNING', '该任务没有在运行');
  });

  router.post('/api/tasks/:id/recognize', async (ctx) => {
    const task = tasks.get(ctx.params.id as string);
    const body = await ctx.json<{ target?: string }>();
    const target = body?.target ?? task?.target ?? '';
    if (!target) return fail('BAD_TARGET', '请先填写知乎链接或昵称');
    const profile = await tasks.recognize(target);
    return ok(profile);
  });

  router.post('/api/tasks/:id/preview', async (ctx) => {
    const result = await tasks.preview(ctx.params.id as string);
    return ok(result);
  });

  /** 离线重排版：用工作区已有数据重跑分类/排序/成书。 */
  router.post('/api/tasks/:id/rebuild', async (ctx) => {
    const body = await ctx.json<{ force?: boolean; sort?: TaskConfig['sort'] }>();
    const result = await tasks.start(ctx.params.id as string, {
      offline: true,
      force: Boolean(body?.force),
      ...(body?.sort ? { sort: body.sort } : {}),
    });
    return ok(result);
  });

  /**
   * 打开这个任务的产物目录（任务行「打开目录」）。
   *
   * 目录由 TaskManager 解析（最近一次产物 / 按 target 精确匹配的工作区），
   * 这里只负责「存在才打开」——还没生成过就明确告诉用户，而不是打开个空目录。
   */
  router.post('/api/tasks/:id/open', async (ctx) => {
    const dir = await tasks.outputDirFor(ctx.params.id as string);
    if (!dir) return fail('NOT_FOUND', '这个任务还没有产物目录，先点「开始」生成一次');
    openPath(dir);
    logs.append('info', `已打开产物目录：${dir}`, { source: 'ui' });
    return ok({ opened: true, path: dir });
  });

  // ---------------------------------------------------------------- 数据浏览
  router.get('/api/tasks/:id/data', async (ctx) => {
    const store = await tasks.workspaceFor(ctx.params.id as string);
    if (!store) {
      const empty: DataOverview = {
        itemCount: 0,
        withComments: 0,
        imageCount: 0,
        imageBytes: 0,
        topics: [],
        kinds: {},
        hasStore: false,
      };
      return ok(empty);
    }
    const overview = await store.overview();
    await store.flushIndex();
    return ok(overview);
  });

  router.get('/api/tasks/:id/items', async (ctx) => {
    const store = await tasks.workspaceFor(ctx.params.id as string);
    if (!store) return ok({ rows: [], total: 0 });
    const rows = filterRows(await store.loadIndex(), ctx.url.searchParams);
    const page = Math.max(1, Number(ctx.url.searchParams.get('page') ?? '1'));
    // 允许小页（预览/调试），上限 500 条防一次拉太大
    const pageSize = Math.min(500, Math.max(5, Number(ctx.url.searchParams.get('pageSize') ?? '50')));
    return ok({ rows: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageSize });
  });

  router.get('/api/tasks/:id/item', async (ctx) => {
    const store = await tasks.workspaceFor(ctx.params.id as string);
    if (!store) return fail('NO_STORE', '该任务还没有本地数据');
    const kind = ctx.url.searchParams.get('kind') ?? 'answer';
    const id = ctx.url.searchParams.get('id') ?? '';
    const item = await store.loadItem(kind as ItemRecord['kind'], id);
    if (!item) return fail('NOT_FOUND', '这篇内容不在工作区里');
    return ok(item);
  });

  router.get('/api/tasks/:id/topics', async (ctx) => {
    const store = await tasks.workspaceFor(ctx.params.id as string);
    if (!store) return ok({ topics: {} });
    return ok({ topics: await store.readTopics() });
  });

  /** 手改分类：保存 _topics.json，随后可一键离线重排。 */
  router.post('/api/tasks/:id/topics', async (ctx) => {
    const store = await tasks.workspaceFor(ctx.params.id as string);
    if (!store) return fail('NO_STORE', '该任务还没有本地数据');
    const body = await ctx.json<{ topics?: Record<string, string[]> }>();
    const topics = body?.topics ?? {};
    const normalized: Record<string, string[]> = {};
    for (const [name, ids] of Object.entries(topics)) {
      if (!name || name.startsWith('_')) continue;
      normalized[name] = (ids ?? []).map((id) => String(id));
    }
    await fsp.writeFile(path.join(store.root, '_topics.json'), JSON.stringify(normalized, null, 2), 'utf8');
    logs.append('info', `分类表已保存（${Object.keys(normalized).length} 个主题）`, { source: 'ui' });
    return ok({ saved: true, topics: Object.keys(normalized).length });
  });

  router.get('/api/outputs', async () => {
    const records: OutputRecord[] = [];
    let entries: string[] = [];
    try {
      entries = await fsp.readdir(config.paths.outputDir);
    } catch {
      return ok({ records });
    }
    for (const name of entries) {
      const root = path.join(config.paths.outputDir, name);
      const store = new WorkspaceStore(root);
      const builds = await store.readBuilds().catch(() => [] as OutputRecord[]);
      records.push(...builds);
    }
    records.sort((a, b) => b.createdAt - a.createdAt);
    return ok({ records: records.slice(0, 200) });
  });

  router.get('/api/books', async () => {
    const books: Array<{ root: string; name: string; overview: DataOverview; bytes: number }> = [];
    let entries: string[] = [];
    try {
      entries = await fsp.readdir(config.paths.outputDir);
    } catch {
      return ok({ books });
    }
    for (const name of entries.sort()) {
      const root = path.join(config.paths.outputDir, name);
      const store = new WorkspaceStore(root);
      const source = await store.readSource();
      if (!source) continue;
      books.push({
        root,
        name,
        overview: await store.overview(),
        bytes: walkSizeSync(root).bytes,
      });
    }
    return ok({ books });
  });

  // ---------------------------------------------------------------- 日志
  router.get('/api/logs', (ctx) => {
    const query = ctx.url.searchParams;
    const entries = logs.query({
      sinceSeq: Number(query.get('sinceSeq') ?? '0'),
      limit: Number(query.get('limit') ?? '2000'),
      minLevel: (query.get('minLevel') as 'debug' | 'info' | 'warn' | 'error') ?? undefined,
      source: query.get('source') ?? undefined,
      runId: query.get('runId') ?? undefined,
      taskId: query.get('taskId') ?? undefined,
      text: query.get('text') ?? undefined,
    });
    return ok({ entries, lastSeq: logs.lastSeq(), stats: logs.stats(), stages: STAGE_ORDER.map((id) => ({ id, title: STAGE_TITLE[id] })) });
  });

  router.post('/api/logs/clear', () => {
    logs.clear();
    return ok({ cleared: true });
  });

  /** 导出诊断信息（设置 + 任务 + 包探测 + 最近日志），排错时发给别人看。 */
  router.post('/api/diagnostics', async () => {
    const dir = path.join(config.paths.dataDir, 'diagnostics');
    await fsp.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = path.join(dir, `diag-${stamp}.json`);
    const payload = {
      generatedAt: new Date().toISOString(),
      platform: `${process.platform} ${process.arch}`,
      versions: { node: process.version, app: readAppVersion(), os: `${os.type()} ${os.release()}` },
      settings: config.get(),
      tasks: tasks.list(),
      packs: listPacks(deps).map((pack) => ({ id: pack.id, version: pack.version, available: pack.available, probe: pack.probe })),
      engine: tasks.engineStatus(),
      logs: logs.query({ limit: 4000 }),
    };
    await fsp.writeFile(target, JSON.stringify(payload, null, 2), 'utf8');
    logs.append('info', `诊断信息已导出：${target}`, { source: 'ui' });
    return ok({ path: target });
  });

  // ---------------------------------------------------------------- 打开本地路径
  router.post('/api/open', async (ctx) => {
    const body = await ctx.json<{ targetPath?: string }>();
    const target = body?.targetPath ?? '';
    if (!target) return fail('BAD_PATH', '缺少路径');
    const exists = fs.existsSync(target);
    if (!exists) return fail('NOT_FOUND', `路径不存在：${target}`);
    const base = config.paths.dataDir;
    const output = config.paths.outputDir;
    const normalized = path.resolve(target);
    if (!normalized.startsWith(path.resolve(base)) && !normalized.startsWith(path.resolve(output))) {
      return fail('FORBIDDEN', '只允许打开数据目录内的路径');
    }
    openPath(normalized);
    return ok({ opened: true });
  });

  // ---------------------------------------------------------------- SSE
  router.get('/api/events', (ctx) => {
    const res = ctx.res;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write(`retry: 2000\n\n`);
    const write = (kind: string, payload: unknown): void => {
      if (res.writableEnded) return;
      res.write(`event: ${kind}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    // 首包直接推一次快照，避免界面刚连上时一片空白
    write('state', tasks.snapshot());
    write('log', logs.query({ sinceSeq: Number(ctx.url.searchParams.get('sinceSeq') ?? '0'), limit: 800 }));

    const unsubscribe = events.subscribe(write);
    const heartbeat = setInterval(() => {
      if (res.writableEnded) return;
      res.write(`: ping\n\n`);
    }, 25000);
    ctx.req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      res.end();
    });
    return undefined;
  });

  return router;
}

function listPacks(deps: ApiDeps): PackInfo[] {
  const settings = deps.config.get();
  const packs = loadPacks([deps.config.paths.packsDir, deps.config.paths.userPacksDir]);
  return packs.map((pack) => probePack(pack, settings));
}

function filterRows(rows: DataItemRow[], query: URLSearchParams): DataItemRow[] {
  const text = (query.get('q') ?? '').trim().toLowerCase();
  const topic = query.get('topic') ?? '';
  const kind = query.get('kind') ?? '';
  const minVote = Number(query.get('minVote') ?? '0');
  let out = rows.filter((row) => {
    if (kind && row.kind !== kind) return false;
    if (topic && row.topic !== topic) return false;
    if (minVote && row.voteup < minVote) return false;
    if (text && !`${row.title} ${row.id}`.toLowerCase().includes(text)) return false;
    return true;
  });
  const sort = query.get('sort') ?? 'voteup';
  const direction = query.get('dir') === 'asc' ? 1 : -1;
  const keyOf = (row: DataItemRow): number | string => {
    if (sort === 'createdAt') return row.createdAt;
    if (sort === 'comments') return row.commentCount;
    if (sort === 'title') return row.title;
    return row.voteup;
  };
  out = out.sort((a, b) => {
    const left = keyOf(a);
    const right = keyOf(b);
    if (typeof left === 'string' || typeof right === 'string') {
      return String(left).localeCompare(String(right)) * direction;
    }
    return (left - right) * direction;
  });
  return out;
}

function openPath(target: string): void {
  const platform = process.platform;
  const command = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open';
  try {
    const child = spawn(command, [target], { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
  } catch {
    /* 打开失败不影响主流程 */
  }
}
