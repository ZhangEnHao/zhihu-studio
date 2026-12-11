/**
 * 「1000 条以上回答」回归测试 —— 这是用户实际使用时踩到的坑。
 *
 * 旧实现的失败方式（zhihuhelp 的 author_answer.ts）：
 *   按 answer_count 一次性把所有 offset 丢进并发池 → 1000 条 = 50 个并发列表请求
 *   → 深 offset 被知乎拦/返回空 → 大批失败 → 整任务失败。
 *
 * 现在验证三件事：
 * 1. 游标分页（paging.next + is_end）能把 1200 条**全部**拿回来；
 * 2. JSON 接口在 offset 1000 后返回空时，自动转 HTML 分页把剩下的捞回来；
 * 3. JSON 接口整体不可用（403，需要签名）时，纯 HTML 路径仍然能抓（也就是免 Chrome）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { startFakeZhihu, type FakeZhihuServer } from './helpers/fake-zhihu.js';
import { EngineSupervisor } from '../host/engine/supervisor.js';
import { probePack, loadPacks } from '../host/engine/packs.js';
import { ConfigStore, DEFAULT_SETTINGS } from '../host/config.js';
import { LogBus, ScopedLogger } from '../host/logbus.js';
import { bookRootFor } from '../host/workspace/store.js';

interface ItemRow {
  id: string;
  kind: string;
  url: string;
  title: string;
  createdAt: number;
  voteup: number;
  commentCount: number;
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function withPack(
  server: FakeZhihuServer,
  driver: string,
  run: (supervisor: EngineSupervisor, logs: LogBus, dir: string) => Promise<void>,
  env: Record<string, string> = {},
): Promise<void> {
  const dir = tempDir('zhihu-studio-1000-');
  const config = new ConfigStore(dir);
  config.update({ activePackId: 'zhihu-spyder', requestDelay: 0 });
  const logs = new LogBus(config.paths.logsDir, 4000);
  const packs = loadPacks([config.paths.packsDir]);
  const pack = packs.find((candidate) => candidate.manifest.id === 'zhihu-spyder');
  assert.ok(pack, '应该找得到 zhihu-spyder 引擎包');

  const probed = probePack(pack, { ...DEFAULT_SETTINGS, dataDir: dir, pythonPath: 'python' });
  const patched = {
    ...probed,
    runtime: {
      ...probed.runtime,
      env: {
        ZHIHU_STUDIO_BASE_URL: server.baseUrl,
        ZHIHU_STUDIO_COOKIE: 'z_c0=fake; d_c0=fake-dc0',
        ZHIHU_STUDIO_DRIVER: driver,
        ZHIHU_REQUEST_DELAY: '0',
        ...env,
      },
    },
  };
  const supervisor = new EngineSupervisor({
    pack: patched,
    settings: { ...config.get(), requestDelay: 0, cookie: 'z_c0=fake; d_c0=fake-dc0', fetchDriver: driver as never },
    dataDir: dir,
    runtimeDir: config.paths.runDir,
    logger: new ScopedLogger(logs, { source: 'engine:zhihu-spyder', scope: 'test' }, false),
  });
  try {
    await run(supervisor, logs, dir);
  } finally {
    await supervisor.stop();
    logs.close();
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

test('1200 条回答：游标分页 + API 深 offset 上限，仍能全量拿回', { timeout: 300000 }, async () => {
  // JSON 接口在 offset 1000 之后返回空（真实知乎的隐式上限），HTML 分页兜底
  const server = await startFakeZhihu({ total: 1200, jsonCap: 1000, htmlPageSize: 20 });
  try {
    await withPack(server, 'http', async (supervisor, logs, dir) => {
      const client = await supervisor.ensureReady();
      const profile = await client.call<{ profile: { token: string; answersCount: number } }>('profile.resolve', {
        target: 'https://www.zhihu.com/people/fake-author',
      });
      assert.equal(profile.profile.answersCount, 1200);

      const items: ItemRow[] = [];
      const engineLogs: string[] = [];
      for await (const event of client.stream('source.list', {
        target: 'fake-author',
        kind: 'answer',
        driver: 'http',
      })) {
        if (event.t === 'item') items.push(event.item as unknown as ItemRow);
        if (event.t === 'log') engineLogs.push(event.msg);
      }

      // 关键断言：一条不少
      assert.equal(items.length, 1200, `应拿回 1200 条，实际 ${items.length}`);
      assert.equal(new Set(items.map((item) => item.id)).size, 1200, '不应有重复条目');
      const votes = items.map((item) => item.voteup);
      assert.equal(Math.max(...votes), 1200);
      assert.equal(Math.min(...votes), 1);

      // JSON 接口确实在上限处停了，HTML 兜底确实被用到
      assert.ok(server.counts.json > 0, '应该用过 JSON 接口');
      assert.ok(server.counts.html > 0, 'API 到上限后应该转 HTML 分页');
      assert.equal(
        engineLogs.some((msg) => msg.includes('深分页上限')),
        true,
        '日志里应说明 JSON 到了深分页上限并降级续抓',
      );

      // 正文抓取（SSR 路径，不需要签名）
      const first = items[0] as ItemRow;
      const detail = await client.call<{ item: { bodyMd: string; detailRoute: string } }>('item.detail', {
        kind: 'answer',
        id: first.id,
        url: first.url,
        imageMode: 'none',
        assetsDir: path.join(dir, 'assets'),
        driver: 'http',
      });
      assert.ok(detail.item.bodyMd.length > 10, '正文应该有内容');
      assert.match(detail.item.bodyMd, /这是第 1 篇的正文/);
    });
  } finally {
    await server.close();
  }
});

test('JSON 接口整体 403（需要签名）：纯 HTML 路径照样抓（免 Chrome）', { timeout: 300000 }, async () => {
  const server = await startFakeZhihu({ total: 300, jsonBlocked: true, htmlPageSize: 20 });
  try {
    await withPack(server, 'http', async (supervisor, logs) => {
      const client = await supervisor.ensureReady();
      const items: ItemRow[] = [];
      const engineLogs: string[] = [];
      for await (const event of client.stream('source.list', {
        target: 'fake-author',
        kind: 'answer',
        driver: 'http',
      })) {
        if (event.t === 'item') items.push(event.item as unknown as ItemRow);
        if (event.t === 'log') engineLogs.push(event.msg);
      }
      assert.equal(items.length, 300, `HTML 兜底应抓全 300 条，实际 ${items.length}`);
      assert.equal(server.counts.json > 0, true, '应该先试过 JSON 接口');
      assert.equal(
        engineLogs.some((msg) => msg.includes('需要签名')),
        true,
        '日志应说明 JSON 被签名拦住并降级',
      );
      void logs;
    });
  } finally {
    await server.close();
  }
});

test('中途有页面 500（偶发抖动）：重试后继续，不整任务失败', { timeout: 300000 }, async () => {
  const server = await startFakeZhihu({ total: 200, jsonCap: 1000, flakyJsonPages: [3] });
  try {
    await withPack(server, 'http', async (supervisor) => {
      const client = await supervisor.ensureReady();
      const items: ItemRow[] = [];
      const engineLogs: string[] = [];
      for await (const event of client.stream('source.list', {
        target: 'fake-author',
        kind: 'answer',
        driver: 'http',
      })) {
        if (event.t === 'item') items.push(event.item as unknown as ItemRow);
        if (event.t === 'log') engineLogs.push(event.msg);
      }
      // 第 3 页抖动一次后被重试救回，200 条应该都能拿到
      assert.equal(items.length, 200, `重试后应抓全，实际 ${items.length}`);
      assert.equal(
        engineLogs.some((msg) => msg.includes('后重试') || msg.includes('失败（连续')),
        true,
        '应有重试/失败日志',
      );
    });
  } finally {
    await server.close();
  }
});

test('生成书籍目录时，1200 条不会撞文件名/路径限制', async () => {
  // 目录与文件名规则：YYYY-MM-DD-标题.md，同名补 -2/-3
  const { buildFilename } = await import('../host/util/text.js');
  const taken = new Set<string>();
  const names: string[] = [];
  for (let index = 0; index < 1200; index += 1) {
    const name = buildFilename(Date.UTC(2021, 0, 1 + (index % 300)), '同名标题', taken);
    taken.add(name);
    names.push(name);
  }
  assert.equal(new Set(names).size, 1200, '1200 个同标题条目应得到唯一文件名');
  assert.ok(names.every((name) => name.length < 200), '文件名不应超长');
  void bookRootFor;
});
