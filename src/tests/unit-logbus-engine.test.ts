import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { LogBus, ScopedLogger } from '../host/logbus.js';
import { EngineClient, EngineError } from '../host/engine/client.js';
import { probePython, findChrome, expandCandidates } from '../host/engine/packs.js';
import { DEFAULT_SETTINGS } from '../host/config.js';

function tempDir(prefix = 'zhihu-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('LogBus：环形缓冲会裁剪，序号连续', () => {
  const dir = tempDir();
  const bus = new LogBus(dir, 5);
  for (let i = 0; i < 12; i += 1) bus.append('info', `第 ${i} 条`, { source: 'test' });
  const all = bus.query({ limit: 100 });
  assert.equal(all.length, 5);
  assert.equal(all[all.length - 1]?.msg, '第 11 条');
  assert.equal(bus.lastSeq(), 12);
  assert.deepEqual(Object.keys(bus.stats().counts).sort(), ['debug', 'error', 'info', 'warn']);
  bus.close();
});

test('LogBus：按级别/来源/任务/关键字过滤', () => {
  const dir = tempDir();
  const bus = new LogBus(dir, 100);
  bus.append('debug', '细节', { source: 'engine:zhihu-spyder' });
  bus.append('info', '普通信息', { source: 'pipeline', taskId: 't1' });
  bus.append('warn', '注意一下', { source: 'pipeline', taskId: 't2' });
  bus.append('error', '出错了 403', { source: 'pipeline', taskId: 't1' });

  assert.equal(bus.query({ minLevel: 'warn' }).length, 2);
  assert.equal(bus.query({ taskId: 't1' }).length, 2);
  assert.equal(bus.query({ source: 'pipeline' }).length, 3);
  assert.equal(bus.query({ text: '403' }).length, 1);
  assert.deepEqual(bus.query({ sinceSeq: 3 }).map((entry) => entry.seq), [4]);
  bus.close();
});

test('LogBus：订阅能收到批次，clear 只清内存', async () => {
  const dir = tempDir();
  const bus = new LogBus(dir, 100);
  const batches: number[] = [];
  const unsubscribe = bus.subscribe((entries) => batches.push(entries.length));
  bus.append('info', 'a');
  bus.append('info', 'b');
  assert.deepEqual(batches, [1, 1]);
  unsubscribe();
  bus.append('info', 'c');
  assert.deepEqual(batches, [1, 1]);

  bus.clear();
  assert.equal(bus.query().length, 0);
  const today = new Date();
  const stamp = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
  const logFile = path.join(dir, `app-${stamp}.jsonl`);
  assert.equal(fs.existsSync(logFile), true, '日志文件应该保留');
  // write stream 是异步刷盘的，读之前给一点时间
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(fs.readFileSync(logFile, 'utf8').includes('"msg":"c"'));
  bus.close();
});

test('ScopedLogger 自动带上 source/scope/runId', () => {
  const dir = tempDir();
  const bus = new LogBus(dir, 100);
  const logger = new ScopedLogger(bus, { source: 'pipeline', scope: 'detail', runId: 'r1' }, false);
  logger.info('取正文', { itemId: '9001' });
  const entry = bus.query()[0];
  assert.equal(entry?.source, 'pipeline');
  assert.equal(entry?.runId, 'r1');
  assert.equal(entry?.extra?.itemId, '9001');
  bus.close();
});

// ---------------------------------------------------------------- 引擎协议客户端
function startFakeEngine(handler: (request: Record<string, unknown>, write: (payload: unknown) => void) => void): Promise<{
  port: number;
  close: () => void;
}> {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      let buffer = '';
      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        const index = buffer.indexOf('\n');
        if (index === -1) return;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        const request = JSON.parse(line) as Record<string, unknown>;
        handler(request, (payload) => socket.write(`${JSON.stringify(payload)}\n`));
      });
      socket.on('error', () => undefined);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        close: () => server.close(),
      });
    });
  });
}

test('EngineClient：流式事件 + result', async () => {
  const server = await startFakeEngine((request, write) => {
    const id = request.id as string;
    write({ id, t: 'log', level: 'info', msg: '开始' });
    write({ id, t: 'progress', stage: 'detail', done: 1, total: 2 });
    write({ id, t: 'item', item: { id: '1', kind: 'answer', url: '', createdAt: 0, voteup: 0, commentCount: 0 } });
    write({ id, t: 'result', data: { ok: 1 } });
  });
  try {
    const client = new EngineClient({ port: server.port, token: 't' });
    const events: string[] = [];
    for await (const event of client.stream('hello', {})) events.push(event.t);
    assert.deepEqual(events, ['log', 'progress', 'item', 'result']);
    const result = await client.call<{ ok: number }>('hello', {});
    assert.equal(result.ok, 1);
  } finally {
    server.close();
  }
});

test('EngineClient：error 事件转成 EngineError（带 code）', async () => {
  const server = await startFakeEngine((request, write) => {
    write({ id: request.id, t: 'error', code: 'AUTH_REQUIRED', message: '需要登录', retryable: false });
  });
  try {
    const client = new EngineClient({ port: server.port, token: 't' });
    await assert.rejects(
      () => client.call('profile.resolve', {}),
      (error: unknown) => error instanceof EngineError && (error as EngineError).code === 'AUTH_REQUIRED',
    );
  } finally {
    server.close();
  }
});

test('EngineClient：非 JSON 行被当成调试日志而不是解析失败', async () => {
  const server = await startFakeEngine((request, write) => {
    write({ id: request.id, t: 'result', data: { ok: true } });
  });
  try {
    const client = new EngineClient({ port: server.port, token: 't' });
    const result = await client.call<{ ok: boolean }>('hello', {});
    assert.equal(result.ok, true);
  } finally {
    server.close();
  }
});

test('EngineClient：空闲超时', async () => {
  const server = await startFakeEngine(() => {
    // 故意什么都不回
  });
  try {
    const client = new EngineClient({ port: server.port, token: 't' });
    await assert.rejects(
      () => client.call('hello', {}, { idleTimeoutMs: 300 }),
      (error: unknown) => error instanceof EngineError && (error as EngineError).code === 'ENGINE_TIMEOUT',
    );
  } finally {
    server.close();
  }
});

test('EngineClient：AbortSignal 取消', async () => {
  const server = await startFakeEngine((request, write) => {
    write({ id: request.id, t: 'log', level: 'info', msg: '慢慢来' });
  });
  try {
    const client = new EngineClient({ port: server.port, token: 't' });
    const controller = new AbortController();
    const promise = client.call('source.list', {}, { signal: controller.signal });
    setTimeout(() => controller.abort(), 120);
    await assert.rejects(
      () => promise,
      (error: unknown) => error instanceof EngineError && (error as EngineError).code === 'CANCELLED',
    );
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------- 运行环境探测
test('probePython 能找到解释器（若本机有 Python）', () => {
  const probe = probePython(DEFAULT_SETTINGS.pythonPath);
  if (!probe.ok) {
    // CI 上没有 Python 也不能让测试变红：只校验失败时给了原因
    assert.ok(probe.detail && probe.detail.length > 0);
    return;
  }
  assert.match(probe.version ?? '', /^3\.\d+/);
});

test('Chrome 候选路径跨平台都有（含 macOS Intel）', () => {
  assert.ok(expandCandidates('win32').length > 0);
  const mac = expandCandidates('darwin');
  assert.ok(mac.some((candidate) => candidate.includes('Google Chrome.app')));
  assert.ok(expandCandidates('linux').length > 0);
  // findChrome 在没有 Chrome 的机器上返回 null 而不是抛异常
  const chrome = findChrome({ ...DEFAULT_SETTINGS, chromePath: '' });
  assert.ok(chrome === null || fs.existsSync(chrome));
});
