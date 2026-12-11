/**
 * 端到端：HTTP 模式（免 Chrome）跑完整流水线 → 产出真的 EPUB。
 *
 * 用假知乎服务器喂 1200 条回答（远超 1000 上限），验证：
 * 列清单 → 取正文 → 分类 → 排序 → Markdown/HTML/EPUB 全链路都能走通。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { startFakeZhihu } from './helpers/fake-zhihu.js';
import { ConfigStore } from '../host/config.js';
import { EventBus } from '../host/events.js';
import { LogBus } from '../host/logbus.js';
import { TaskManager } from '../host/jobs/manager.js';
import { WorkspaceStore } from '../host/workspace/store.js';
import { readZip } from '../host/book/zip.js';
import { checkEpubBuffer } from '../host/book/epub.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitTerminal(tasks: TaskManager, taskId: string, timeoutMs = 300000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const runtime = tasks.runtimeOf(taskId);
    if (['success', 'partial', 'failure', 'cancelled'].includes(runtime.status)) return runtime.status;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return 'timeout';
}

test('HTTP 模式全链路出书：1200 条 → 去掉重复 → 三种产物', { timeout: 420000 }, async () => {
  const server = await startFakeZhihu({ total: 1200, jsonCap: 1000, htmlPageSize: 20, bodyRepeat: 2 });
  const dir = tempDir('zhihu-studio-e2e-http-');
  const config = new ConfigStore(dir);
  config.update({
    activePackId: 'zhihu-spyder',
    cookie: 'z_c0=fake; d_c0=fake-dc0',
    fetchDriver: 'http',
    requestDelay: 0,
    detailConcurrency: 1,
    // 把包的 base URL 指到假服务器：等价于「真实知乎」，只是跑在本地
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
      name: 'HTTP 模式全链路',
      kinds: ['answer'],
      imageMode: 'none',
      withComments: false,
    });
    await tasks.start(task.id);
    const status = await waitTerminal(tasks, task.id);
    const warnLogs = logs.query({ minLevel: 'warn' }).map((entry) => entry.msg).join('\n');
    assert.equal(status, 'success', `任务应成功，实际 ${status}\n${warnLogs}`);

    const store = (await tasks.workspaceFor(task.id)) as WorkspaceStore;
    assert.ok(store, '应该能找到工作区');
    const items = await store.loadAllItems();
    assert.equal(items.length, 1200, `磁盘上应有 1200 篇，实际 ${items.length}`);
    // 每篇正文都应抓到（SSR 路径）
    const emptyBody = items.filter((item) => !item.bodyMd.trim() || item.bodyMd.includes('正文未能抓取'));
    assert.equal(emptyBody.length, 0, '不应有正文缺失的条目');

    const epubPath = path.join(store.root, 'HTTP 模式全链路.epub');
    assert.ok(fs.existsSync(epubPath), `EPUB 应存在：${epubPath}`);
    const buffer = fs.readFileSync(epubPath);
    const check = checkEpubBuffer(buffer);
    assert.deepEqual(check.problems, []);
    const entries = readZip(buffer);
    const textPages = entries.filter((entry) => entry.name.startsWith('OEBPS/text/'));
    assert.ok(textPages.length >= 1200, `EPUB 里应有 1200+ 篇正文页，实际 ${textPages.length}`);

    // 索引与目录
    const index = await store.loadIndex();
    assert.equal(index.length, 1200);
    assert.ok(index.every((row) => Boolean(row.topic)), '每条都应有主题');
    assert.ok(fs.existsSync(path.join(store.root, '00_目录.md')));
    assert.ok(fs.existsSync(path.join(store.root, 'html', 'index.html')));
  } finally {
    await tasks.shutdown();
    logs.close();
    events.close();
    await server.close();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
