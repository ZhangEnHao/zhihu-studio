/**
 * 结构化日志总线。
 *
 * 设计要点（对应「日志界面不够友好」这条需求的数据侧）：
 * 1. 条目是结构化的（level / source / scope / runId / itemId），界面可以按级别、来源、
 *    任务、正文关键字过滤，而不是逼用户在一片原始文本里 Ctrl+F；
 * 2. 内存里只保留固定容量的环形缓冲，长时间跑 3000 篇也不会把浏览器/进程撑爆；
 * 3. 订阅者是「批量推送」：SSE 每 120ms 合并一次，几千行日志不会把渲染层刷死；
 * 4. 同时落 jsonl 文件，界面上清空只清显示，文件里永远留着排查依据。
 */
import fs from 'node:fs';
import path from 'node:path';

import type { LogEntry, LogLevel } from '../shared/contracts.js';
import { ensureDir } from './util/fsx.js';

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogContext {
  source?: string;
  scope?: string;
  runId?: string;
  taskId?: string;
  itemId?: string;
  extra?: Record<string, unknown>;
}

export interface LogQuery {
  sinceSeq?: number;
  limit?: number;
  minLevel?: LogLevel;
  source?: string;
  runId?: string;
  taskId?: string;
  text?: string;
}

export class LogBus {
  private readonly capacity: number;
  private ring: LogEntry[] = [];
  private seq = 0;
  private readonly subscribers = new Set<(entries: LogEntry[]) => void>();
  private readonly counts: Record<LogLevel, number> = { debug: 0, info: 0, warn: 0, error: 0 };
  private fileStream?: fs.WriteStream;
  private fileDate = '';

  constructor(private readonly logsDir: string, capacity = 20000) {
    this.capacity = capacity;
  }

  private ensureFile(): void {
    const today = new Date();
    const stamp = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(
      today.getDate(),
    ).padStart(2, '0')}`;
    if (this.fileStream && this.fileDate === stamp) return;
    try {
      this.fileStream?.end();
    } catch {
      /* ignore */
    }
    try {
      ensureDir(this.logsDir);
      this.fileDate = stamp;
      const file = path.join(this.logsDir, `app-${stamp}.jsonl`);
      // 先确保文件存在：write stream 是异步打开的，界面/测试立刻检查也会看到文件
      if (!fs.existsSync(file)) fs.writeFileSync(file, '', 'utf8');
      this.fileStream = fs.createWriteStream(file, { flags: 'a', encoding: 'utf8' });
      this.fileStream.on('error', () => {
        this.fileStream = undefined;
      });
    } catch {
      this.fileStream = undefined;
    }
  }

  append(level: LogLevel, msg: string, ctx: LogContext = {}): LogEntry {
    this.seq += 1;
    const entry: LogEntry = {
      seq: this.seq,
      at: Date.now(),
      level,
      source: ctx.source ?? 'host',
      msg,
      scope: ctx.scope,
      runId: ctx.runId,
      taskId: ctx.taskId,
      itemId: ctx.itemId,
      extra: ctx.extra,
    };
    this.push(entry);
    return entry;
  }

  private push(entry: LogEntry): void {
    this.counts[entry.level] += 1;
    this.ring.push(entry);
    if (this.ring.length > this.capacity) {
      // 一次多裁一点，避免每行都做 unshift/slice
      this.ring.splice(0, this.ring.length - this.capacity);
    }
    this.ensureFile();
    if (this.fileStream) {
      const line = JSON.stringify({
        seq: entry.seq,
        at: new Date(entry.at).toISOString(),
        level: entry.level,
        source: entry.source,
        scope: entry.scope,
        runId: entry.runId,
        taskId: entry.taskId,
        itemId: entry.itemId,
        msg: entry.msg,
        extra: entry.extra,
      });
      this.fileStream.write(`${line}\n`);
    }
    for (const subscriber of this.subscribers) {
      try {
        subscriber([entry]);
      } catch {
        /* 订阅方异常不能影响写日志 */
      }
    }
  }

  subscribe(fn: (entries: LogEntry[]) => void): () => void {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  /** 按查询条件取历史（界面首次加载 / 断线重连补齐用）。 */
  query(query: LogQuery = {}): LogEntry[] {
    const minWeight = query.minLevel ? LEVEL_WEIGHT[query.minLevel] : 0;
    const sinceSeq = query.sinceSeq ?? 0;
    const out: LogEntry[] = [];
    for (let i = this.ring.length - 1; i >= 0; i -= 1) {
      const entry = this.ring[i] as LogEntry;
      if (entry.seq <= sinceSeq) break;
      if (minWeight && LEVEL_WEIGHT[entry.level] < minWeight) continue;
      if (query.source && entry.source !== query.source) continue;
      if (query.runId && entry.runId !== query.runId) continue;
      if (query.taskId && entry.taskId !== query.taskId) continue;
      if (query.text && !entry.msg.toLowerCase().includes(query.text.toLowerCase())) continue;
      out.push(entry);
      if (query.limit && out.length >= query.limit) break;
    }
    out.reverse();
    return out;
  }

  lastSeq(): number {
    return this.seq;
  }

  stats(): { counts: Record<LogLevel, number>; lastSeq: number; buffered: number } {
    return { counts: { ...this.counts }, lastSeq: this.seq, buffered: this.ring.length };
  }

  /** 只清内存显示缓冲，文件不动。 */
  clear(): void {
    this.ring = [];
    this.counts.debug = 0;
    this.counts.info = 0;
    this.counts.warn = 0;
    this.counts.error = 0;
  }

  close(): void {
    try {
      this.fileStream?.end();
    } catch {
      /* ignore */
    }
    this.fileStream = undefined;
    this.subscribers.clear();
  }
}

/** 带上下文的小日志器：每条日志都自动带上 source/scope/runId。 */
export class ScopedLogger {
  constructor(
    private readonly bus: LogBus,
    private readonly ctx: LogContext,
    private readonly echo = true,
  ) {}

  child(patch: LogContext): ScopedLogger {
    return new ScopedLogger(this.bus, { ...this.ctx, ...patch }, this.echo);
  }

  debug(msg: string, extra?: Record<string, unknown>): LogEntry {
    return this.write('debug', msg, extra);
  }

  info(msg: string, extra?: Record<string, unknown>): LogEntry {
    return this.write('info', msg, extra);
  }

  warn(msg: string, extra?: Record<string, unknown>): LogEntry {
    return this.write('warn', msg, extra);
  }

  error(msg: string, extra?: Record<string, unknown>): LogEntry {
    return this.write('error', msg, extra);
  }

  write(level: LogLevel, msg: string, extra?: Record<string, unknown>): LogEntry {
    const entry = this.bus.append(level, msg, {
      ...this.ctx,
      extra: extra ? { ...(this.ctx.extra ?? {}), ...extra } : this.ctx.extra,
    });
    if (this.echo) {
      const line = `[${level}] ${entry.source}${entry.scope ? `/${entry.scope}` : ''} ${msg}`;
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    }
    return entry;
  }
}
