/**
 * 引擎进程托管：启动、握手、健康检查、日志落盘、退出清理。
 *
 * 握手刻意用「端口文件 + TCP」而不是 stdout 管道：
 * 1. 某些企业策略/沙箱环境禁止子进程管道 stdio，管道方案会直接失效；
 * 2. 大日志量走 stdout 容易把管道写满导致子进程阻塞（几百篇的抓取必然遇到）；
 * 3. 引擎崩了以后 host 还能靠文件里的端口信息判断是「没起来」还是「起来过又死了」。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

import type { AppSettings, EngineCommand, EngineEvent, PackInfo } from '../../shared/contracts.js';
import { ensureDir, exists, readJsonSync } from '../util/fsx.js';
import type { ScopedLogger } from '../logbus.js';
import { EngineClient, EngineError } from './client.js';
import { findChrome, probePython } from './packs.js';

export type EngineState = 'stopped' | 'starting' | 'ready' | 'failed';

export interface EngineStatus {
  state: EngineState;
  packId: string;
  port?: number;
  pid?: number;
  startedAt?: number;
  lastError?: string;
  logFile?: string;
  capabilities?: { sources: string[]; features: string[] };
}

export interface SupervisorOptions {
  pack: PackInfo;
  settings: AppSettings;
  dataDir: string;
  runtimeDir: string;
  logger: ScopedLogger;
}

interface PortHandshake {
  port: number;
  token?: string;
  engine?: string;
}

export class EngineSupervisor {
  private child: ChildProcess | null = null;
  private client: EngineClient | null = null;
  private state: EngineState = 'stopped';
  private port?: number;
  private token = '';
  private startedAt?: number;
  private lastError?: string;
  private logFile?: string;
  private handshake?: PortHandshake;
  private starting: Promise<EngineClient> | null = null;
  private capabilities?: { sources: string[]; features: string[] };
  /** 主动停止时不要报「启动失败」。 */
  private stopping = false;

  constructor(private readonly options: SupervisorOptions) {}

  status(): EngineStatus {
    return {
      state: this.state,
      packId: this.options.pack.id,
      port: this.port,
      pid: this.child?.pid,
      startedAt: this.startedAt,
      lastError: this.lastError,
      logFile: this.logFile,
      capabilities: this.capabilities,
    };
  }

  /** 拿到可用的 client（必要时启进程）。并发调用只会启一次。 */
  async ensureReady(): Promise<EngineClient> {
    if (this.client && this.state === 'ready') return this.client;
    if (this.starting) return this.starting;
    this.starting = this.start();
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  private async start(): Promise<EngineClient> {
    const { pack, logger, runtimeDir } = this.options;
    this.state = 'starting';
    this.lastError = undefined;
    ensureDir(runtimeDir);
    const portFile = path.join(runtimeDir, `pack-${pack.id}.port`);
    try {
      fs.rmSync(portFile, { force: true });
    } catch {
      /* ignore */
    }

    const python = probePython(this.options.settings.pythonPath);
    if (!python.ok) {
      this.state = 'failed';
      this.lastError = python.detail ?? '未找到可用的 Python';
      throw new EngineError('PYTHON_MISSING', this.lastError);
    }

    const command = pack.runtime.command.map((part) =>
      part
        .replaceAll('{python}', python.path)
        .replaceAll('{node}', process.execPath)
        .replaceAll('{packDir}', pack.dir)
        .replaceAll('{dataDir}', this.options.dataDir),
    );
    const cwd = pack.runtime.cwd ? path.join(pack.dir, pack.runtime.cwd) : pack.dir;
    const token = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      PYTHONIOENCODING: 'utf-8',
      ZHIHU_STUDIO_PORTFILE: portFile,
      ZHIHU_STUDIO_TOKEN: token,
      ZHIHU_STUDIO_DATA_DIR: this.options.dataDir,
      ZHIHU_STUDIO_RUNTIME_DIR: runtimeDir,
      ZHIHU_PROFILE_DIR: path.join(this.options.dataDir, 'browser-profile'),
      ZHIHU_DEBUG_PORT: String(this.options.settings.chromeDebugPort),
    };
    const chrome = findChrome(this.options.settings);
    if (chrome) env.ZHIHU_CHROME_PATH = chrome;
    if (this.options.settings.requestDelay) env.ZHIHU_REQUEST_DELAY = String(this.options.settings.requestDelay);
    // 抓取方式与凭据（HTTP 模式免 Chrome 就靠这两项）
    if (this.options.settings.cookie?.trim()) env.ZHIHU_STUDIO_COOKIE = this.options.settings.cookie.trim();
    if (this.options.settings.signerCmd?.trim()) env.ZHIHU_STUDIO_SIGNER_CMD = this.options.settings.signerCmd.trim();
    if (this.options.settings.fetchDriver) env.ZHIHU_STUDIO_DRIVER = this.options.settings.fetchDriver;
    for (const [key, value] of Object.entries(pack.runtime.env ?? {})) {
      env[key] = value
        .replaceAll('{python}', python.path)
        .replaceAll('{packDir}', pack.dir)
        .replaceAll('{dataDir}', this.options.dataDir);
    }

    this.logFile = path.join(runtimeDir, `engine-${pack.id}.log`);
    let outFd: number | undefined;
    try {
      outFd = fs.openSync(this.logFile, 'a');
    } catch {
      outFd = undefined;
    }

    logger.info(`启动引擎包 ${pack.id}（${pack.version}）：${command[0]} ${command.slice(1).join(' ')}`, {
      cwd,
    });

    const child = spawn(command[0] as string, command.slice(1), {
      cwd,
      env,
      windowsHide: true,
      // 用文件描述符而不是管道：管道在受限环境下会被拒绝，且大日志会阻塞子进程
      stdio: ['ignore', outFd ?? 'ignore', outFd ?? 'ignore'],
    });
    this.child = child;
    this.startedAt = Date.now();

    child.on('exit', (code, signal) => {
      const wasReady = this.state === 'ready';
      const intentional = this.stopping;
      this.state = 'stopped';
      this.client?.close();
      this.client = null;
      this.child = null;
      this.stopping = false;
      if (intentional) {
        logger.debug(`引擎包 ${pack.id} 已停止（主动）`);
        return;
      }
      if (wasReady) {
        logger.warn(`引擎包 ${pack.id} 已退出（code=${code ?? '-'} signal=${signal ?? '-'}）`);
      } else {
        this.lastError = `引擎包启动后退出（code=${code ?? '-'}）`;
        logger.error(`引擎包 ${pack.id} 启动失败：${this.lastError}`);
      }
    });

    child.on('error', (error) => {
      this.state = 'failed';
      this.lastError = error.message;
      logger.error(`引擎包 ${pack.id} 启动异常：${error.message}`);
    });

    const timeoutMs = pack.runtime.startupTimeoutMs ?? 25000;
    const handshake = await this.waitForHandshake(portFile, timeoutMs);
    this.handshake = handshake;
    this.port = handshake.port;
    this.token = handshake.token || token;

    const client = new EngineClient({ port: handshake.port, token: this.token });
    try {
      const hello = await client.call<{
        engine?: { id?: string; version?: string; protocol?: number };
        capabilities?: { sources?: string[]; features?: string[] };
      }>('hello', {}, { idleTimeoutMs: 15000 });
      const id = hello.engine?.id;
      if (id && id !== pack.id) {
        logger.warn(`引擎包自报 id=${id}，与清单 ${pack.id} 不一致（继续按清单配置运行）`);
      }
      this.capabilities = {
        sources: hello.capabilities?.sources ?? pack.capabilities.sources,
        features: hello.capabilities?.features ?? pack.capabilities.features,
      };
    } catch (error) {
      this.lastError = `握手失败：${(error as Error).message}`;
      logger.error(this.lastError);
      await this.stop();
      throw new EngineError('HANDSHAKE_FAILED', this.lastError);
    }

    this.client = client;
    this.state = 'ready';
    logger.info(`引擎就绪：端口 ${handshake.port}，能力 ${this.capabilities?.sources.join(', ')}`);
    return client;
  }

  private async waitForHandshake(portFile: string, timeoutMs: number): Promise<PortHandshake> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.child && this.child.exitCode !== null) {
        throw new EngineError(
          'ENGINE_EXITED',
          `引擎进程已退出（code=${this.child.exitCode}），详见日志 ${this.logFile ?? ''}`,
        );
      }
      if (exists(portFile)) {
        const payload = readJsonSync<PortHandshake | null>(portFile, null);
        if (payload?.port && Number.isFinite(payload.port)) {
          await this.ping(payload.port).catch(() => undefined);
          return payload;
        }
      }
      await delay(120);
    }
    this.state = 'failed';
    throw new EngineError(
      'HANDSHAKE_TIMEOUT',
      `等待引擎端口超时（${timeoutMs}ms）。日志：${this.logFile ?? '无'}`,
    );
  }

  private ping(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = net.connect({ port, host: '127.0.0.1' });
      const done = (value: boolean): void => {
        socket.destroy();
        resolve(value);
      };
      socket.setTimeout(1500, () => done(false));
      socket.on('connect', () => done(true));
      socket.on('error', () => done(false));
    });
  }

  async call<T>(cmd: EngineCommand, args: Record<string, unknown> = {}): Promise<T> {
    const client = await this.ensureReady();
    return client.call<T>(cmd, args);
  }

  async *stream(
    cmd: EngineCommand,
    args: Record<string, unknown>,
    options: { signal?: AbortSignal; idleTimeoutMs?: number; onEvent?: (event: EngineEvent) => void } = {},
  ): AsyncGenerator<EngineEvent, void, unknown> {
    const client = await this.ensureReady();
    yield* client.stream(cmd, args, options);
  }

  async stop(): Promise<void> {
    if (this.client) {
      try {
        await this.client.call('shutdown', {}, { idleTimeoutMs: 3000 });
      } catch {
        /* 引擎可能已经死了 */
      }
      this.client.close();
      this.client = null;
    }
    const child = this.child;
    if (child && child.exitCode === null) {
      this.stopping = true;
      child.kill();
    }
    this.child = null;
    this.state = 'stopped';
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { EngineClient, EngineError };
