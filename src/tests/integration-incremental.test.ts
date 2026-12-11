/**
 * 增量续爬：已经归档的内容不重抓，只补上次归档之后新发布的。
 *
 * 用假知乎跑：
 * 1. 第一次全量抓 40 条；
 * 2. 假服务器插 3 条「新发布」；
 * 3. 开增量重跑：断言列表请求只翻了第一页就停、新内容进书、旧正文没被重新取。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { startFakeZhihu } from './helpers/fake-zhihu.js';
import { ConfigStore } from '../host/config.js';
import { EventBus } from '../host/events.js';
import { LogBus } from '../host/logbus.js';
import { TaskManager } from '../host/jobs/manager.js';
import type { WorkspaceStore } from '../host/workspace/store.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitTerminal(tasks: TaskManager, taskId: string, timeoutMs = 180000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const runtime = tasks.runtimeOf(taskId);
    if (['success', 'partial', 'failure', 'cancelled'].includes(runtime.status)) return runtime.status;
    if (Date.now() > deadline) throw new Error('等待任务结束超时');
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

test('增量续爬：只补新发布的内容，旧内容不重抓', { timeout: 240000 }, async () => {
  const server = await startFakeZhihu({ total: 40, jsonCap: 1000, htmlPageSize: 20, bodyRepeat: 1 });
  const dir = tempDir('zhihu-studio-incremental-');
  const config = new ConfigStore(dir);
  config.update({
    activePackId: 'zhihu-spyder',
    cookie: 'z_c0=fake; d_c0=fake-dc0',
    fetchDriver: 'http',
    requestDelay: 0,
    detailConcurrency: 1,
    packEnv: {
      ZHIHU_STUDIO_BASE_URL: server.baseUrl,
      ZHIHU_STUDIO_COOKIE: 'z_c0=fake; d_c0=fake-dc0',
      ZHIHU_STUDIO_DRIVER: 'http',
    },
  });
  const logs = new LogBus(config.paths.logsDir, 8000);
  const events = new EventBus();
  const tasks = new TaskManager(config, logs, events);

  try {
    const task = await tasks.save({
      target: 'https://www.zhihu.com/people/fake-author',
      name: '增量续爬测试',
      kinds: ['answer'],
      imageMode: 'none',
      withComments: false,
      incremental: true,
    });

    // ---------- 第一次：全量
    await tasks.start(task.id);
    assert.equal(await waitTerminal(tasks, task.id), 'success');
    const store = (await tasks.workspaceFor(task.id)) as WorkspaceStore;
    const firstItems = await store.loadAllItems();
    assert.equal(firstItems.length, 40, `第一次应抓满 40 篇，实际 ${firstItems.length}`);
    const listRequestsFirst = server.requests.filter((url) => url.includes('/answers?')).length;
    assert.ok(listRequestsFirst >= 2, `第一次应翻多页，实际 ${listRequestsFirst} 次列表请求`);

    // ---------- 作者又发了 3 条
    const added = server.addItems(3);
    server.requests.length = 0;

    // ---------- 第二次：增量
    await tasks.start(task.id);
    assert.equal(await waitTerminal(tasks, task.id), 'success');

    const listRequestsSecond = server.requests.filter((url) => url.includes('/answers?')).length;
    // 40 条全量要翻 2 页 + 签名回落 1 次；增量应当「翻到整页旧内容即停」，
    // 即先读到 3 条新的那页、再读到一整页旧的就结束，不会一路翻到底。
    assert.ok(
      listRequestsSecond <= 3,
      `增量不该翻到底，实际翻了 ${listRequestsSecond} 次：${server.requests.join(' ')}`,
    );

    // 新内容真的进来了
    const afterItems = await store.loadAllItems();
    assert.equal(afterItems.length, 43, `增量后应有 43 篇（40 + 3），实际 ${afterItems.length}`);
    const ids = new Set(afterItems.map((item) => String(item.id)));
    for (const id of added) assert.ok(ids.has(id), `新发布的 ${id} 应进库`);
    // 旧内容仍在
    for (const item of firstItems.slice(0, 5)) {
      assert.ok(ids.has(String(item.id)), `旧内容 ${item.id} 不该丢`);
    }

    // 旧正文没有被重新抓（只抓了新增那几条的正文）
    const detailRequests = server.requests.filter((url) => /\/answer\/\d+|\/answers\/\d+/.test(url)).length;
    assert.ok(
      detailRequests <= added.length * 2,
      `只该抓新增内容的正文（≤${added.length * 2} 次请求），实际 ${detailRequests} 次`,
    );
  } finally {
    await tasks.shutdown();
    logs.close();
    events.close();
    await server.close();
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
