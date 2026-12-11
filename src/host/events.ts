/**
 * 事件总线：把日志与状态变化推给界面（SSE）。
 *
 * 合并推送是刻意设计的：抓 300 篇时每秒可能产生几十条日志，
 * 一条一个 SSE 事件会把浏览器主线程刷满，界面反而卡。这里统一 120ms 一批。
 */
import type { LogEntry } from '../shared/contracts.js';

export type EventKind = 'log' | 'state' | 'progress' | 'toast';

export interface BusEvent {
  kind: EventKind;
  payload: unknown;
}

interface Subscriber {
  id: number;
  send: (kind: EventKind, payload: unknown) => void;
}

export class EventBus {
  private subscribers = new Map<number, Subscriber>();
  private nextId = 1;
  private pendingLogs: LogEntry[] = [];
  private pendingState: unknown[] = [];
  private pendingProgress: unknown[] = [];
  private timer: NodeJS.Timeout | null = null;

  subscribe(send: (kind: EventKind, payload: unknown) => void): () => void {
    const id = this.nextId;
    this.nextId += 1;
    this.subscribers.set(id, { id, send });
    return () => {
      this.subscribers.delete(id);
    };
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  log(entries: LogEntry[]): void {
    if (!this.subscribers.size) return;
    this.pendingLogs.push(...entries);
    this.schedule();
  }

  state(payload: unknown): void {
    if (!this.subscribers.size) return;
    this.pendingState.push(payload);
    this.schedule();
  }

  progress(payload: unknown): void {
    if (!this.subscribers.size) return;
    this.pendingProgress.push(payload);
    this.schedule();
  }

  toast(message: string, level: 'info' | 'warn' | 'error' = 'info'): void {
    this.broadcast('toast', { message, level, at: Date.now() });
  }

  private broadcast(kind: EventKind, payload: unknown): void {
    for (const subscriber of this.subscribers.values()) {
      try {
        subscriber.send(kind, payload);
      } catch {
        /* 断开的连接自己会退订 */
      }
    }
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 120);
  }

  private flush(): void {
    if (this.pendingLogs.length) {
      const batch = this.pendingLogs;
      this.pendingLogs = [];
      this.broadcast('log', batch);
    }
    if (this.pendingProgress.length) {
      // 进度只保留最后一条，中间态对界面没有意义
      const last = this.pendingProgress[this.pendingProgress.length - 1];
      this.pendingProgress = [];
      this.broadcast('progress', last);
    }
    if (this.pendingState.length) {
      const last = this.pendingState[this.pendingState.length - 1];
      this.pendingState = [];
      this.broadcast('state', last);
    }
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.subscribers.clear();
  }
}
