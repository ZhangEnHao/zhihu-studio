/**
 * 自定义目录：数据目录与作品目录都可改。
 *
 * 覆盖：
 * 1. outputDir 立即生效，产物真的落到自定义目录；
 * 2. dataDir 改动返回「需重启」并预写设置/任务；
 * 3. 不可写路径被拒绝，且不会污染当前配置。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ConfigStore, checkWritableDir } from '../host/config.js';
import { EventBus } from '../host/events.js';
import { LogBus } from '../host/logbus.js';
import { TaskManager } from '../host/jobs/manager.js';
import { WorkspaceStore } from '../host/workspace/store.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitTerminal(tasks: TaskManager, taskId: string, timeoutMs = 120000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const runtime = tasks.runtimeOf(taskId);
    if (['success', 'partial', 'failure', 'cancelled'].includes(runtime.status)) return runtime.status;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return 'timeout';
}

test('默认：产物目录 = 数据目录/output', () => {
  const dir = tempDir('zhihu-dirs-');
  const config = new ConfigStore(dir);
  assert.equal(config.paths.dataDir, path.resolve(dir));
  assert.equal(config.paths.outputDir, path.join(path.resolve(dir), 'output'));
  assert.equal(config.get().outputDir, path.join(path.resolve(dir), 'output'));
});

test('自定义产物目录：立即生效、自动建目录、可写', () => {
  const dir = tempDir('zhihu-dirs-out-');
  const custom = path.join(tempDir('zhihu-custom-output-'), '我的书库');
  const config = new ConfigStore(dir);

  const result = config.update({ outputDir: custom });
  assert.equal(result.requiresRestart, false, '产物目录改动不需要重启');
  assert.equal(result.paths.outputDir, path.resolve(custom));
  assert.equal(config.paths.outputDir, path.resolve(custom));
  assert.equal(config.get().outputDir, path.resolve(custom));
  assert.equal(fs.existsSync(path.resolve(custom)), true, '目录应被自动创建');

  // 落盘后再读：重启后仍然是自定义目录
  const reopened = new ConfigStore(dir);
  assert.equal(reopened.paths.outputDir, path.resolve(custom));
});

test('自定义数据目录：提示需重启，并把设置与任务预写过去', async () => {
  const dir = tempDir('zhihu-dirs-data-');
  const newData = path.join(tempDir('zhihu-newdata-'), 'data-x');
  const config = new ConfigStore(dir);
  config.update({ requestDelay: 3 });
  const tasks = new TaskManager(config, new LogBus(config.paths.logsDir), new EventBus());
  await tasks.save({ target: 'https://www.zhihu.com/people/x', name: '迁移测试' });

  const result = config.update({ dataDir: newData });
  assert.equal(result.requiresRestart, true, '数据目录改动应要求重启');

  const settingsFile = path.join(path.resolve(newData), 'settings.json');
  const tasksFile = path.join(path.resolve(newData), 'tasks.json');
  assert.equal(fs.existsSync(settingsFile), true, '新目录应预写 settings.json');
  assert.equal(fs.existsSync(tasksFile), true, '新目录应带上 tasks.json');

  const migrated = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as { dataDir: string; requestDelay: number; outputDir: string };
  assert.equal(migrated.dataDir, path.resolve(newData));
  assert.equal(migrated.requestDelay, 3, '其他设置应一起带过去');
  assert.ok(migrated.outputDir.length > 0);

  const migratedTasks = JSON.parse(fs.readFileSync(tasksFile, 'utf8')) as Array<{ name?: string }>;
  assert.equal(migratedTasks[0]?.name, '迁移测试', '任务清单应一并迁移');

  // 用新目录重启，配置应生效
  const restarted = new ConfigStore(newData);
  assert.equal(restarted.paths.dataDir, path.resolve(newData));
  assert.equal(restarted.get().requestDelay, 3);
  await tasks.shutdown();
});

test('非法目录被拒绝且不破坏现有配置', () => {
  const dir = tempDir('zhihu-dirs-bad-');
  const config = new ConfigStore(dir);
  const before = config.paths.outputDir;

  // 用一个「已存在的文件」当目录，必然不可写
  const aFile = path.join(dir, 'not-a-dir.txt');
  fs.writeFileSync(aFile, 'x', 'utf8');

  assert.throws(() => config.update({ outputDir: aFile }), /产物目录不可用/);
  assert.equal(config.paths.outputDir, before, '失败后仍应指向原目录');

  assert.notEqual(checkWritableDir(aFile), null);
  assert.equal(checkWritableDir(path.join(dir, 'ok-dir')), null);
});

test('自定义产物目录后，整条流水线真的写在那里', { timeout: 180000 }, async () => {
  const dataDir = tempDir('zhihu-dirs-run-');
  const customOut = path.join(tempDir('zhihu-custom-run-'), 'books');
  const config = new ConfigStore(dataDir);
  config.update({ activePackId: 'demo-offline', outputDir: customOut, requestDelay: 0 });
  const logs = new LogBus(config.paths.logsDir);
  const events = new EventBus();
  const tasks = new TaskManager(config, logs, events);

  try {
    const task = await tasks.save({
      target: 'https://www.zhihu.com/people/demo-author',
      name: '自定义目录测试',
      kinds: ['answer'],
      imageMode: 'none',
    });
    await tasks.start(task.id);
    assert.equal(await waitTerminal(tasks, task.id), 'success');

    const resolvedOut = path.resolve(customOut);
    const entries = fs.readdirSync(resolvedOut);
    assert.equal(entries.length, 1, `自定义目录里应有一本书，实际 ${entries.join(',')}`);
    const bookRoot = path.join(resolvedOut, entries[0] as string);
    const store = new WorkspaceStore(bookRoot);
    assert.ok(fs.existsSync(path.join(bookRoot, '00_目录.md')), 'Markdown 目录应在自定义目录里');
    assert.ok(fs.existsSync(path.join(bookRoot, 'html', 'index.html')), 'HTML 应在自定义目录里');
    const epubs = fs.readdirSync(bookRoot).filter((name) => name.endsWith('.epub'));
    assert.equal(epubs.length, 1, 'EPUB 应在自定义目录里');

    // 默认的 output 目录可以是空的（首次启动时创建），但绝不该有书
    const defaultOut = path.join(path.resolve(dataDir), 'output');
    const defaultEntries = fs.existsSync(defaultOut) ? fs.readdirSync(defaultOut) : [];
    assert.equal(defaultEntries.length, 0, `默认 output 不应出现作品，实际 ${defaultEntries.join(',')}`);

    // 数据浏览仍然能通过任务找到这本书
    const viaTask = await tasks.workspaceFor(task.id);
    assert.ok(viaTask, '应能按任务解析到自定义目录里的工作区');
  } finally {
    await tasks.shutdown();
    logs.close();
    events.close();
    await fsp.rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    await fsp.rm(path.dirname(path.resolve(customOut)), { recursive: true, force: true }).catch(() => undefined);
  }
});
