/**
 * 引擎客户端：一行一个 JSON 报文的 TCP 流（NDJSON over loopback）。
 *
 * 一个请求 = 一条连接。这样取消任务只要 `socket.destroy()`，
 * 引擎侧写日志时会立刻发现对端没了并自行收工，不需要额外的取消协议。
 */
import net from 'node:net';
import readline from 'node:readline';

import type { EngineCommand, EngineEvent } from '../../shared/contracts.js';

export class EngineError extends Error {
  readonly code: string;
  readonly detail?: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, detail?: string, retryable = false) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.detail = detail;
    this.retryable = retryable;
  }
}

export interface ClientOptions {
  port: number;
  token: string;
  host?: string;
}

let requestSeq = 0;

export class EngineClient {
  private readonly host: string;

  constructor(private readonly options: ClientOptions) {
    this.host = options.host ?? '127.0.0.1';
  }

  get port(): number {
    return this.options.port;
  }

  /** 一条请求：拿到最终 result（失败抛 EngineError）。 */
  async call<T>(cmd: EngineCommand, args: Record<string, unknown> = {}, options: { idleTimeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    let result: unknown;
    for await (const event of this.stream(cmd, args, options)) {
      if (event.t === 'result') result = event.data;
    }
    return result as T;
  }

  /**
   * 流式请求：引擎边跑边吐 log/progress/item 事件，最后一条是 result 或 error。
   * `idleTimeoutMs` 是「多久没有任何事件」的超时，长任务靠引擎心跳日志续命。
   */
  async *stream(
    cmd: EngineCommand,
    args: Record<string, unknown>,
    options: { idleTimeoutMs?: number; signal?: AbortSignal; onEvent?: (event: EngineEvent) => void } = {},
  ): AsyncGenerator<EngineEvent, void, unknown> {
    const id = `r${Date.now().toString(36)}${(requestSeq += 1).toString(36)}`;
    const socket = net.connect({ port: this.options.port, host: this.host });
    socket.setNoDelay(true);
    const lines = readline.createInterface({ input: socket, crlfDelay: Number.POSITIVE_INFINITY });

    const queue: EngineEvent[] = [];
    let finished = false;
    let failure: Error | null = null;
    let notify: (() => void) | null = null;
    let idleTimer: NodeJS.Timeout | null = null;

    const wake = (): void => {
      notify?.();
      notify = null;
    };
    const armIdle = (): void => {
      if (!options.idleTimeoutMs) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        failure = failure ?? new EngineError('ENGINE_TIMEOUT', `引擎 ${options.idleTimeoutMs}ms 无响应`);
        socket.destroy();
        wake();
      }, options.idleTimeoutMs);
    };

    const cleanup = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = null;
      lines.close();
      socket.destroy();
      options.signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      failure = failure ?? new EngineError('CANCELLED', '任务已取消');
      cleanup();
      wake();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ id, cmd, args, token: this.options.token })}\n`);
      armIdle();
    });
    socket.on('error', (error) => {
      if (!failure) failure = new EngineError('ENGINE_IO', error.message);
      wake();
    });
    socket.on('close', () => {
      finished = true;
      wake();
    });

    lines.on('line', (line) => {
      const text = line.trim();
      if (!text) return;
      armIdle();
      let payload: EngineEvent | null = null;
      try {
        payload = JSON.parse(text) as EngineEvent;
      } catch {
        // 引擎偶尔会把三方库的 print 混进流里，当成 debug 日志而不是解析失败
        payload = { id, t: 'log', level: 'debug', msg: text } as EngineEvent;
      }
      if (!payload) return;
      if (payload.t === 'result' || payload.t === 'error') finished = true;
      options.onEvent?.(payload);
      queue.push(payload);
      wake();
    });

    try {
      for (;;) {
        if (queue.length) {
          const event = queue.shift() as EngineEvent;
          if (event.t === 'error') {
            throw new EngineError(event.code, event.message, event.detail, event.retryable);
          }
          yield event;
          if (event.t === 'result') return;
          continue;
        }
        if (failure) throw failure;
        if (finished) return;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    } finally {
      cleanup();
    }
  }

  close(): void {
    /* 每个请求自带连接，这里无需保持长连接 */
  }
}
