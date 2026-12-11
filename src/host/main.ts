#!/usr/bin/env node
/**
 * zhihu-studio 入口。
 *
 *   node dist/host/main.js                # 启动本地服务并打开浏览器
 *   node dist/host/main.js --port 8790    # 指定端口
 *   node dist/host/main.js --data-dir D:  # 指定数据目录
 *   node dist/host/main.js --no-open      # 不自动开浏览器（Electron 外壳用）
 */
import path from 'node:path';
import { spawn } from 'node:child_process';

import { ConfigStore, readAppVersion } from './config.js';
import { EventBus } from './events.js';
import { LogBus } from './logbus.js';
import { TaskManager } from './jobs/manager.js';
import { startServer } from './server/server.js';

interface CliOptions {
  port?: number;
  dataDir?: string;
  open: boolean;
  desktop: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { open: true, desktop: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === '--port') {
      options.port = Number(argv[index + 1] ?? '0');
      index += 1;
    } else if (arg.startsWith('--port=')) {
      options.port = Number(arg.slice('--port='.length));
    } else if (arg === '--data-dir') {
      options.dataDir = argv[index + 1];
      index += 1;
    } else if (arg.startsWith('--data-dir=')) {
      options.dataDir = arg.slice('--data-dir='.length);
    } else if (arg === '--no-open') {
      options.open = false;
    } else if (arg === '--desktop') {
      options.desktop = true;
      options.open = false;
    } else if (arg === '--dev') {
      options.open = false;
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
  }
  return options;
}

function printHelp(): void {
  console.log(`zhihu-studio ${readAppVersion()} — 知乎文集工作台

用法：
  node dist/host/main.js [选项]

选项：
  --port <n>         服务端口（默认取设置里的 8790，被占用会顺延）
  --data-dir <dir>   数据目录（默认 %LOCALAPPDATA%\\zhihu-studio 或 ~/Library/Application Support/zhihu-studio）
  --no-open          不自动打开浏览器
  --desktop          以桌面外壳模式启动（不自动开浏览器）
  --help             显示本帮助
`);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const config = new ConfigStore(options.dataDir);
  const paths = config.paths;
  const logs = new LogBus(paths.logsDir);
  const events = new EventBus();
  const tasks = new TaskManager(config, logs, events);

  logs.append('info', `zhihu-studio ${readAppVersion()} 启动`, {
    source: 'host',
    extra: { dataDir: paths.dataDir, node: process.version, platform: `${process.platform} ${process.arch}` },
  });
  logs.append('info', `数据目录：${paths.dataDir}`, { source: 'host' });
  logs.append('info', `输出目录：${paths.outputDir}`, { source: 'host' });
  logs.append('info', `前端目录：${paths.webDir}`, { source: 'host' });

  const server = await startServer({
    config,
    logs,
    events,
    tasks,
    desktop: options.desktop,
    webDir: paths.webDir,
    port: options.port,
  });

  console.log('');
  console.log(`  知乎文集工作台已启动：${server.url}`);
  console.log(`  数据目录：${paths.dataDir}`);
  console.log(`  输出目录：${paths.outputDir}`);
  console.log('  按 Ctrl+C 退出');
  console.log('');

  if (options.open) openBrowser(server.url);

  const shutdown = async (signal: string): Promise<void> => {
    logs.append('info', `收到 ${signal}，正在关闭…`, { source: 'host' });
    await tasks.shutdown();
    await server.close();
    logs.close();
    events.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // 桌面外壳（Electron / 脚本拉起）通过关掉 stdin 通知退出；普通命令行模式不要监听，
  // 否则在 CI / 后台任务里（stdin 立刻 EOF）服务会被误杀。
  if (options.desktop) {
    process.stdin.on('end', () => void shutdown('stdin end'));
    process.stdin.resume();
  }
}

function openBrowser(url: string): void {
  const platform = process.platform;
  const command = platform === 'win32' ? 'cmd' : platform === 'darwin' ? 'open' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
  } catch {
    /* 打不开浏览器时用户自己复制地址即可 */
  }
}

void path;

main().catch((error) => {
  console.error('启动失败：', error);
  process.exit(1);
});
