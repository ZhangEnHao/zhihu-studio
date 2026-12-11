/** HTTP API + SSE 集成测试：界面用到的每个接口都过一遍。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ConfigStore } from '../host/config.js';
import { EventBus } from '../host/events.js';
import { LogBus } from '../host/logbus.js';
import { TaskManager } from '../host/jobs/manager.js';
import { startServer, type ServerHandle } from '../host/server/server.js';

interface ApiResult<T> {
  ok: boolean;
  data: T;
  error?: { code: string; message: string };
}

/**
 * 模块加载时就抓住真实 fetch：同一进程里跑多个测试文件时，
 * 界面冒烟测试会在 before 里替换 globalThis.fetch，这里固定用自己的引用。
 */
const realFetch: typeof fetch = globalThis.fetch.bind(globalThis);

async function call<T>(base: string, method: string, route: string, body?: unknown): Promise<T> {
  const response = await realFetch(`${base}${route}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = (await response.json()) as ApiResult<T>;
  if (!payload.ok) throw new Error(`${route}: ${payload.error?.message ?? 'unknown'}`);
  return payload.data;
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('HTTP API 全流程：信息 → 任务 → 运行 → 数据 → 产物 → 日志 → SSE', { timeout: 150000 }, async () => {
  const dir = tempDir('zhihu-studio-api-');
  const config = new ConfigStore(dir);
  config.update({ activePackId: 'demo-offline', serverPort: 0 });
  const logs = new LogBus(config.paths.logsDir);
  const events = new EventBus();
  const tasks = new TaskManager(config, logs, events);
  let server: ServerHandle | null = null;
  try {
    server = await startServer({
      config,
      logs,
      events,
      tasks,
      desktop: false,
      webDir: config.paths.webDir,
      port: 0,
    });
    const base = server.url;

    // ---------- 基础信息
    const info = await call<{ version: string; packs: Array<{ id: string; available: boolean }>; outputDir: string }>(
      base,
      'GET',
      '/api/info',
    );
    assert.ok(info.version.length > 0);
    assert.ok(info.packs.some((pack) => pack.id === 'demo-offline'));
    assert.ok(info.outputDir.endsWith('output'));

    // ---------- 静态前端
    const indexResponse = await realFetch(`${base}/`);
    assert.equal(indexResponse.status, 200);
    const indexHtml = await indexResponse.text();
    assert.match(indexHtml, /知乎文集工作台/);
    const jsResponse = await realFetch(`${base}/main.js`);
    assert.equal(jsResponse.status, 200);
    assert.match(jsResponse.headers.get('content-type') ?? '', /javascript/);
    // 前端与流水线共用的命名规则（dist/shared）挂在 /shared/ 下，必须能取到
    const sharedResponse = await realFetch(`${base}/shared/naming.js`);
    assert.equal(sharedResponse.status, 200, '/shared/ 应挂载 dist/shared');
    assert.match(sharedResponse.headers.get('content-type') ?? '', /javascript/);
    assert.match(await sharedResponse.text(), /defaultBookTitle/);

    // ---------- 设置（返回值含 requiresRestart / 路径快照）
    const saved = await call<{
      settings: { activePackId?: string; outputDir: string };
      requiresRestart: boolean;
      paths: { dataDir: string; outputDir: string };
    }>(base, 'POST', '/api/settings', { activePackId: 'demo-offline' });
    assert.equal(saved.settings.activePackId, 'demo-offline');
    assert.equal(saved.requiresRestart, false, '只改引擎包不应该要求重启');
    assert.ok(saved.paths.outputDir.endsWith('output'));

    // ---------- 任务 CRUD
    const task = await call<{ id: string; target: string }>(base, 'POST', '/api/tasks', {
      target: 'https://www.zhihu.com/people/api-demo',
      name: 'API 测试文集',
      withComments: true,
      imageMode: 'hd',
    });
    assert.ok(task.id.startsWith('task-'));

    const recognized = await call<{ screenName: string }>(base, 'POST', `/api/tasks/${task.id}/recognize`, {
      target: task.target,
    });
    assert.equal(recognized.screenName, '示例作者');

    const preview = await call<{ items: unknown[] }>(base, 'POST', `/api/tasks/${task.id}/preview`);
    assert.ok(preview.items.length >= 10);

    // ---------- SSE：连上就应该收到快照
    const controller = new AbortController();
    const sseResponse = await realFetch(`${base}/api/events`, { signal: controller.signal });
    assert.equal(sseResponse.status, 200);
    assert.match(sseResponse.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = sseResponse.body?.getReader();
    assert.ok(reader);
    const firstChunk = await reader.read();
    const sseText = new TextDecoder().decode(firstChunk.value ?? new Uint8Array());
    assert.match(sseText, /event: state/);
    controller.abort();
    await reader.cancel().catch(() => undefined);

    // ---------- 运行任务
    await call(base, 'POST', `/api/tasks/${task.id}/run`);
    let status = '';
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      const snapshot = await call<{ tasks: Array<{ config: { id: string }; runtime: { status: string } }> }>(
        base,
        'GET',
        '/api/tasks',
      );
      const current = snapshot.tasks.find((entry) => entry.config.id === task.id);
      status = current?.runtime.status ?? '';
      if (['success', 'partial', 'failure', 'cancelled'].includes(status)) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.equal(status, 'success');

    // ---------- 数据浏览
    const overview = await call<{ itemCount: number; topics: Array<{ name: string; count: number }> }>(
      base,
      'GET',
      `/api/tasks/${task.id}/data`,
    );
    assert.equal(overview.itemCount, 11);
    assert.ok(overview.topics.length >= 3);

    const items = await call<{ rows: Array<{ id: string; kind: string; title: string; topic: string }>; total: number }>(
      base,
      'GET',
      `/api/tasks/${task.id}/items?pageSize=5&sort=voteup`,
    );
    assert.equal(items.total, 11);
    assert.equal(items.rows.length, 5);
    assert.ok(items.rows[0]?.title);

    const first = items.rows[0];
    assert.ok(first);
    const detail = await call<{ id: string; bodyMd: string; images: unknown[] }>(
      base,
      'GET',
      `/api/tasks/${task.id}/item?kind=${first.kind}&id=${first.id}`,
    );
    assert.equal(detail.id, first.id);
    assert.ok(detail.bodyMd.length > 0);

    const topics = await call<{ topics: Record<string, string[]> }>(base, 'GET', `/api/tasks/${task.id}/topics`);
    assert.ok(Object.keys(topics.topics).length >= 3);

    // ---------- 保存分类
    const renamed: Record<string, string[]> = { 我的分类: Object.values(topics.topics).flat().slice(0, 2) as string[] };
    await call(base, 'POST', `/api/tasks/${task.id}/topics`, { topics: renamed });
    const reloaded = await call<{ topics: Record<string, string[]> }>(base, 'GET', `/api/tasks/${task.id}/topics`);
    assert.deepEqual(Object.keys(reloaded.topics), ['我的分类']);

    // ---------- 产物
    const outputs = await call<{ records: Array<{ bookTitle: string; epub: string[] }> }>(base, 'GET', '/api/outputs');
    assert.ok(outputs.records.length >= 1);
    const books = await call<{ books: Array<{ name: string; bytes: number; overview: { itemCount: number } }> }>(
      base,
      'GET',
      '/api/books',
    );
    assert.ok(books.books.some((book) => book.overview.itemCount === 11 && book.bytes > 0));

    // ---------- 任务产物目录（任务行「打开目录」由服务端解析，界面不拼路径）
    const taskDir = await tasks.outputDirFor(task.id);
    assert.ok(taskDir, '跑完之后应能解析出这个任务的产物目录');
    assert.equal(fs.existsSync(taskDir), true);
    assert.ok(
      path.resolve(taskDir).startsWith(path.resolve(info.outputDir)),
      `产物目录必须落在产物根目录内，实际：${taskDir}`,
    );
    // 还没生成过的任务：宁可返回 null 让界面提示「先跑一次」，也不要打开别人的书
    const fresh = await tasks.save({ target: 'https://www.zhihu.com/people/never-ran' });
    assert.equal(await tasks.outputDirFor(fresh.id), null, '没生成过的任务不该有产物目录');
    assert.equal(await tasks.outputDirFor('task-does-not-exist'), null, '不存在的任务返回 null');
    await tasks.remove(fresh.id);

    // ---------- 日志与诊断
    const logsPayload = await call<{ entries: Array<{ msg: string }>; lastSeq: number }>(
      base,
      'GET',
      '/api/logs?limit=50&minLevel=info',
    );
    assert.ok(logsPayload.entries.length > 0);
    assert.ok(logsPayload.lastSeq > 0);

    const diagnostics = await call<{ path: string }>(base, 'POST', '/api/diagnostics');
    assert.equal(fs.existsSync(diagnostics.path), true);

    await call(base, 'POST', '/api/logs/clear');
    const afterClear = await call<{ entries: unknown[] }>(base, 'GET', '/api/logs');
    assert.equal(afterClear.entries.length, 0);

    // ---------- 删除任务
    await call(base, 'DELETE', `/api/tasks/${task.id}`);
    const remaining = await call<{ tasks: unknown[] }>(base, 'GET', '/api/tasks');
    assert.equal(remaining.tasks.length, 0);
  } finally {
    await tasks.shutdown();
    await server?.close();
    logs.close();
    events.close();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('API 错误处理：未知接口与越权路径', { timeout: 60000 }, async () => {
  const dir = tempDir('zhihu-studio-api2-');
  const config = new ConfigStore(dir);
  config.update({ activePackId: 'demo-offline' });
  const logs = new LogBus(config.paths.logsDir);
  const events = new EventBus();
  const tasks = new TaskManager(config, logs, events);
  let server: ServerHandle | null = null;
  try {
    server = await startServer({ config, logs, events, tasks, desktop: false, webDir: config.paths.webDir, port: 0 });
    const base = server.url;

    const unknown = await realFetch(`${base}/api/nope`);
    assert.equal(unknown.status, 404);

    const openOutside = await realFetch(`${base}/api/open`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetPath: 'C:/Windows/System32' }),
    });
    const payload = (await openOutside.json()) as ApiResult<unknown>;
    assert.equal(payload.ok, false);
    assert.equal(payload.error?.code, 'FORBIDDEN');
  } finally {
    await tasks.shutdown();
    await server?.close();
    logs.close();
    events.close();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
