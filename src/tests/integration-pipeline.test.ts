/**
 * 端到端集成测试：用离线演示引擎跑完整流水线。
 *
 * 覆盖：列清单 → 取正文 → 评论 → 除重 → 分类 → 排序 → Markdown/HTML/EPUB →
 * 增量重跑 → 离线重排版。全程不联网、不需要登录。
 */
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
import { readZip } from '../host/book/zip.js';
import { checkEpubBuffer } from '../host/book/epub.js';
import { WorkspaceStore } from '../host/workspace/store.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 主题数（_topics.json 的键）。 */
function overviewTopicCount(topics: Record<string, string[]>): number {
  return Object.keys(topics).filter((name) => !name.startsWith('_')).length;
}

interface Harness {
  dir: string;
  config: ConfigStore;
  logs: LogBus;
  events: EventBus;
  tasks: TaskManager;
}

function makeHarness(): Harness {
  const dir = tempDir('zhihu-studio-it-');
  const config = new ConfigStore(dir);
  config.update({ activePackId: 'demo-offline', detailConcurrency: 1, requestDelay: 0.2 });
  const logs = new LogBus(config.paths.logsDir);
  const events = new EventBus();
  const tasks = new TaskManager(config, logs, events);
  return { dir, config, logs, events, tasks };
}

async function waitForTerminal(tasks: TaskManager, taskId: string, timeoutMs = 90000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const runtime = tasks.runtimeOf(taskId);
    if (['success', 'partial', 'failure', 'cancelled'].includes(runtime.status)) return runtime.status;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('等待任务结束超时');
}

test('完整流水线：抓取 → 分类 → 排序 → 三种产物', { timeout: 120000 }, async () => {
  const harness = makeHarness();
  try {
    const task = await harness.tasks.save({
      target: 'https://www.zhihu.com/people/demo-author',
      name: '集成测试文集',
      kinds: ['answer', 'article'],
      sort: [{ field: 'voteup', direction: 'desc' }],
      withComments: true,
      imageMode: 'hd',
    });
    await harness.tasks.start(task.id);
    const status = await waitForTerminal(harness.tasks, task.id);
    assert.equal(status, 'success', harness.logs.query({ minLevel: 'warn' }).map((e) => e.msg).join('\n'));

    const store = await harness.tasks.workspaceFor(task.id);
    assert.ok(store, '应该能找到工作区');
    const workspace = store as WorkspaceStore;

    // ---------- 工作区数据
    const source = await workspace.readSource();
    assert.equal(source?.profile.screenName, '示例作者');
    const items = await workspace.loadAllItems();
    // 12 条样例里有 1 条与其它重复，除重后剩 11 条
    assert.equal(items.length, 12, '磁盘上按抓取结果保存 12 条（除重只影响成书）');

    const index = await workspace.loadIndex();
    assert.equal(index.length, 11, '索引里应只剩下除重后的 11 条');
    assert.ok(index.every((row) => Boolean(row.topic)), '每条都应有主题');

    // ---------- 产物
    const root = workspace.root;
    const indexMd = path.join(root, '00_目录.md');
    assert.ok(fs.existsSync(indexMd));
    const mdFiles = fs.readdirSync(root, { recursive: true }).filter((name) => String(name).endsWith('.md'));
    assert.ok(mdFiles.length >= 12, `Markdown 文件数应包含 11 篇正文 + 目录，实际 ${mdFiles.length}`);

    const epubPath = path.join(root, '集成测试文集.epub');
    assert.ok(fs.existsSync(epubPath), `EPUB 应该存在：${epubPath}`);
    const epubBuffer = fs.readFileSync(epubPath);
    const check = checkEpubBuffer(epubBuffer);
    assert.deepEqual(check.problems, []);
    const entries = readZip(epubBuffer);
    const textPages = entries.filter((entry) => entry.name.startsWith('OEBPS/text/'));
    // 前言 + 每篇正文（分类标题写在该类第一篇页首，不再单独占页）
    assert.equal(textPages.length, 1 + 11);
    // 每个主题各有一篇页首带分类标题
    const sectionHeads = textPages.filter((entry) =>
      entry.data.toString('utf8').includes('<h1 class="cat-title">'),
    );
    assert.equal(sectionHeads.length, overviewTopicCount(await workspace.readTopics()), '每个主题一个分类标题');

    // HTML：多页 + 单文件版
    assert.ok(fs.existsSync(path.join(root, 'html', 'index.html')));
    const singleFiles = fs.readdirSync(path.join(root, '单文件版'));
    assert.equal(singleFiles.length, 1);

    // 目录文件里应该有排行与主题分组
    const indexText = fs.readFileSync(indexMd, 'utf8');
    assert.match(indexText, /## 按赞排行/);
    assert.ok(indexText.includes('副业笔记'), '系列主题名应出现在目录里');

    // 评论被写进正文
    const withComments = fs
      .readdirSync(root, { recursive: true })
      .map((name) => path.join(root, String(name)))
      .filter((file) => file.endsWith('.md'))
      .some((file) => fs.readFileSync(file, 'utf8').includes('## 评论区'));
    assert.equal(withComments, true, '应至少有一篇带评论区');

    // 输出历史
    const builds = await workspace.readBuilds();
    assert.equal(builds.length, 1);
    assert.equal(builds[0]?.status, 'success');

    // ---------- 增量重跑：正文全部命中缓存
    harness.logs.clear();
    await harness.tasks.start(task.id);
    const secondStatus = await waitForTerminal(harness.tasks, task.id);
    assert.equal(secondStatus, 'success');
    const cacheHit = harness.logs.query({ minLevel: 'info' }).some((entry) => entry.msg.includes('缓存'));
    assert.equal(cacheHit, true, '增量重跑应命中缓存');

    // ---------- 离线重排版：不联网也能出新书
    harness.logs.clear();
    await harness.tasks.start(task.id, { offline: true });
    const thirdStatus = await waitForTerminal(harness.tasks, task.id);
    assert.equal(thirdStatus, 'success');
    assert.ok(harness.logs.query().some((entry) => entry.msg.includes('离线重排版')));
    const epubAfterRebuild = fs.statSync(epubPath).mtimeMs;
    assert.ok(epubAfterRebuild > 0);
  } finally {
    await harness.tasks.shutdown();
    harness.logs.close();
    harness.events.close();
    await fsp.rm(harness.dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('排序与 Top 切片：只留赞同最高 N 篇（文章不占名额）', { timeout: 120000 }, async () => {
  const harness = makeHarness();
  try {
    const task = await harness.tasks.save({
      target: 'https://www.zhihu.com/people/demo-author-demo',
      name: 'Top 切片测试',
      kinds: ['answer', 'article'],
      sort: [{ field: 'voteup', direction: 'desc' }],
      top: 3,
      withComments: false,
      imageMode: 'none',
    });
    await harness.tasks.start(task.id);
    assert.equal(await waitForTerminal(harness.tasks, task.id), 'success');
    const store = (await harness.tasks.workspaceFor(task.id)) as WorkspaceStore;
    const topics = await store.readTopics();
    const kept = Object.values(topics).flat();
    const items = await store.loadAllItems();
    const byId = new Map(items.map((item) => [item.id, item]));
    const answers = kept.filter((id) => byId.get(id)?.kind === 'answer');
    // Top 3 回答按赞同取到 1284 / 1180 / 986；其中 1284 与 1180 是同一篇的重复粘贴，
    // 除重后只留赞同更高的 1284 → 2 篇回答 + 4 篇文章
    assert.equal(answers.length, 2);
    assert.equal(kept.length, 6);
    const votes = answers.map((id) => byId.get(id)?.voteup ?? 0).sort((a, b) => a - b);
    assert.deepEqual(votes, [986, 1284]);
  } finally {
    await harness.tasks.shutdown();
    harness.logs.close();
    harness.events.close();
    await fsp.rm(harness.dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('平铺模式 + 分卷：不分类且按卷切分', { timeout: 120000 }, async () => {
  const harness = makeHarness();
  try {
    const task = await harness.tasks.save({
      target: 'https://www.zhihu.com/people/demo-author-volume',
      name: '分卷测试',
      kinds: ['answer', 'article'],
      flat: true,
      volumeLimit: 4,
      imageMode: 'none',
    });
    await harness.tasks.start(task.id);
    assert.equal(await waitForTerminal(harness.tasks, task.id), 'success');
    const store = (await harness.tasks.workspaceFor(task.id)) as WorkspaceStore;
    const topics = await store.readTopics();
    assert.deepEqual(Object.keys(topics), ['全部文章']);
    const volumes = fs.readdirSync(store.root).filter((name) => name.startsWith('第') && name.endsWith('卷'));
    assert.ok(volumes.length >= 3, `应该切出多卷，实际 ${volumes.join(',')}`);
    for (const volume of volumes) {
      const epubs = fs.readdirSync(path.join(store.root, volume)).filter((name) => name.endsWith('.epub'));
      assert.equal(epubs.length, 1, `${volume} 应该有一本 EPUB`);
    }
  } finally {
    await harness.tasks.shutdown();
    harness.logs.close();
    harness.events.close();
    await fsp.rm(harness.dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('分类表接管分类后离线重排生效', { timeout: 120000 }, async () => {
  const harness = makeHarness();
  try {
    const task = await harness.tasks.save({
      target: 'https://www.zhihu.com/people/demo-author-taxonomy',
      name: '分类表测试',
      kinds: ['answer', 'article'],
      imageMode: 'none',
    });
    await harness.tasks.start(task.id);
    assert.equal(await waitForTerminal(harness.tasks, task.id), 'success');
    const store = (await harness.tasks.workspaceFor(task.id)) as WorkspaceStore;
    // 从「已除重后的索引」里挑，避免挑到重复粘贴的另一份（那份不会进书）
    const index = await store.loadIndex();
    assert.ok(index.length >= 3, '书里至少应有 3 篇');
    const chosen = index.slice(0, 3).map((row) => String(row.id));

    // 手写分类表（模拟界面里改分类）
    await fsp.writeFile(
      path.join(store.root, '_taxonomy.json'),
      JSON.stringify({ 我的专属主题: chosen }, null, 2),
      'utf8',
    );
    await harness.tasks.start(task.id, { offline: true, force: true, useTaxonomy: true });
    assert.equal(await waitForTerminal(harness.tasks, task.id), 'success');
    const topics = await store.readTopics();
    assert.deepEqual(new Set((topics['我的专属主题'] ?? []).sort()), new Set(chosen.sort()));
  } finally {
    await harness.tasks.shutdown();
    harness.logs.close();
    harness.events.close();
    await fsp.rm(harness.dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('离线重排：某个类型没缓存就跳过它，而不是整轮失败', { timeout: 120000 }, async () => {
  const harness = makeHarness();
  try {
    const task = await harness.tasks.save({
      target: 'https://www.zhihu.com/people/demo-author-offline-partial',
      name: '离线缺类型测试',
      kinds: ['answer', 'article'],
      imageMode: 'none',
    });
    await harness.tasks.start(task.id);
    assert.equal(await waitForTerminal(harness.tasks, task.id), 'success');
    const store = (await harness.tasks.workspaceFor(task.id)) as WorkspaceStore;

    // 模拟「只抓过回答、没抓过文章」：删掉文章清单缓存
    await fsp.rm(path.join(store.storeDir, 'lists', 'article.json'), { force: true });

    await harness.tasks.start(task.id, { offline: true });
    const status = await waitForTerminal(harness.tasks, task.id);
    assert.equal(status, 'success', '缺一个类型的缓存不该让重排版失败');
    // 书仍然产出，且只有回答
    const epubs = fs.readdirSync(store.root).filter((name) => name.endsWith('.epub'));
    assert.equal(epubs.length, 1, '离线重排应照常出书');
    const index = await store.loadIndex();
    assert.ok(index.length >= 1, '回答仍在书里');
    assert.ok(index.every((row) => row.kind === 'answer'), '文章清单缺失，书里不该混进文章');
  } finally {
    await harness.tasks.shutdown();
    harness.logs.close();
    harness.events.close();
    await fsp.rm(harness.dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
