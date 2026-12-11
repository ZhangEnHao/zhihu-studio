/** HTTP 服务组装：API + SSE + 静态前端。 */
import http from 'node:http';
import net from 'node:net';

import type { ConfigStore } from '../config.js';
import type { EventBus } from '../events.js';
import type { LogBus } from '../logbus.js';
import type { TaskManager } from '../jobs/manager.js';
import { buildRouter } from './api.js';
import { makeContext, sendJson } from './http.js';
import { serveStatic } from './static.js';

export interface ServerOptions {
  config: ConfigStore;
  logs: LogBus;
  events: EventBus;
  tasks: TaskManager;
  desktop: boolean;
  webDir: string;
  port?: number;
  host?: string;
}

export interface ServerHandle {
  url: string;
  port: number;
  close: () => Promise<void>;
}

export async function startServer(options: ServerOptions): Promise<ServerHandle> {
  const router = buildRouter({
    config: options.config,
    logs: options.logs,
    events: options.events,
    tasks: options.tasks,
    desktop: options.desktop,
    webDir: options.webDir,
  });

  const server = http.createServer((req, res) => {
    void handle(req, res);
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = req.headers.host ?? '127.0.0.1';
    const url = new URL(req.url ?? '/', `http://${host}`);
    try {
      const matched = router.match(req.method ?? 'GET', url.pathname);
      if (matched) {
        const ctx = makeContext(req, res, url, matched.params);
        const result = await matched.handler(ctx);
        if (res.writableEnded) return;
        if (result === undefined) return;
        if (result && typeof result === 'object' && 'ok' in result) {
          const status = result.ok ? 200 : statusForCode(result.error.code);
          sendJson(res, status, result);
          return;
        }
        sendJson(res, 200, { ok: true, data: result });
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `未知接口 ${url.pathname}` } });
        return;
      }
      const served = await serveStatic(options.webDir, url.pathname, res);
      if (!served) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(
          '前端资源未找到（dist/web）。请先运行 `npm run build`，或确认 dist/web/index.html 存在。',
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = (error as { code?: string }).code ?? 'INTERNAL';
      options.logs.append('error', `接口异常 ${url.pathname}：${message}`, { source: 'http' });
      if (!res.writableEnded) {
        sendJson(res, statusForCode(code), { ok: false, error: { code, message } });
      }
    }
  }

  const desired = options.port ?? options.config.get().serverPort ?? 0;
  const host = options.host ?? '127.0.0.1';
  const port = await pickPort(host, desired);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  // 端口 0（或顺延时）必须回读实际绑定的端口，否则界面/测试拿到的地址根本连不上
  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  const boundHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;

  return {
    url: `http://${boundHost}:${boundPort}`,
    port: boundPort,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        setTimeout(resolve, 1500);
      }),
  };
}

function statusForCode(code: string): number {
  if (code === 'NOT_FOUND') return 404;
  if (code === 'FORBIDDEN') return 403;
  if (code === 'BAD_TARGET' || code === 'BAD_PATH') return 400;
  if (code === 'NOT_RUNNING' || code === 'NO_STORE') return 409;
  if (code === 'AUTH_REQUIRED' || code === 'PAYWALL') return 401;
  if (code === 'PYTHON_MISSING' || code === 'NO_PACK' || code === 'ENGINE_EXITED') return 503;
  return 500;
}

/** 端口被占用时顺延几个，实在不行让系统分配。 */
async function pickPort(host: string, desired: number): Promise<number> {
  const candidates = desired && desired > 0 ? [desired, desired + 1, desired + 2, desired + 3, 0] : [0];
  for (const candidate of candidates) {
    if (await isFree(host, candidate)) {
      return candidate === 0 ? 0 : candidate;
    }
  }
  return 0;
}

function isFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, host);
  });
}
