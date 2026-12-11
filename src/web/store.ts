/** 前端状态容器：极简发布订阅 + 日志环形缓冲。 */
import type { LogEntry, RunProgress, ServerInfo, TaskConfig, TaskRuntime } from '../shared/contracts.js';
import type { TaskSnapshot } from './api.js';

export interface LogFilter {
  minLevel: 'debug' | 'info' | 'warn' | 'error';
  source: string;
  text: string;
  followCurrent: boolean;
}

export interface AppState {
  info?: ServerInfo;
  tasks: TaskSnapshot;
  progress: Map<string, RunProgress>;
  logs: LogEntry[];
  logCounts: Record<string, number>;
  connected: boolean;
  selectedTaskId?: string;
  filter: LogFilter;
  lastSeq: number;
  busy: boolean;
}

const LOG_CAPACITY = 6000;

export class Store {
  state: AppState = {
    tasks: { tasks: [], activeRun: null },
    progress: new Map(),
    logs: [],
    logCounts: { debug: 0, info: 0, warn: 0, error: 0 },
    connected: false,
    filter: { minLevel: 'info', source: '', text: '', followCurrent: false },
    lastSeq: 0,
    busy: false,
  };

  private listeners = new Set<(state: AppState) => void>();
  private logListeners = new Set<(entries: LogEntry[]) => void>();

  subscribe(fn: (state: AppState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onLog(fn: (entries: LogEntry[]) => void): () => void {
    this.logListeners.add(fn);
    return () => this.logListeners.delete(fn);
  }

  private emit(): void {
    for (const listener of this.listeners) listener(this.state);
  }

  set(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch };
    this.emit();
  }

  setInfo(info: ServerInfo): void {
    this.set({ info });
  }

  setTasks(snapshot: TaskSnapshot): void {
    const progress = new Map(this.state.progress);
    for (const entry of snapshot.tasks) {
      if (entry.runtime?.progress) progress.set(entry.config.id, entry.runtime.progress);
    }
    const selected = this.state.selectedTaskId ?? snapshot.tasks[0]?.config.id;
    this.set({ tasks: snapshot, progress, selectedTaskId: selected });
  }

  /**
   * 就地更新一条任务（保存/识别之后立刻反映到界面）。
   *
   * 不等下一次 `/api/tasks` 拉取：保存成功后列表标题要马上变，
   * 否则用户会看到「配置里已经改了、列表还是旧名字」——这正是之前的错位。
   */
  upsertTask(config: TaskConfig): void {
    const tasks = this.state.tasks.tasks;
    const index = tasks.findIndex((entry) => entry.config.id === config.id);
    const nextTasks =
      index === -1
        ? [...tasks, { config, runtime: { taskId: config.id, status: 'idle' as const } }]
        : tasks.map((entry, position) => (position === index ? { ...entry, config } : entry));
    this.set({
      tasks: { tasks: nextTasks, activeRun: this.state.tasks.activeRun },
      selectedTaskId: this.state.selectedTaskId ?? config.id,
    });
  }

  setProgress(taskId: string, progress: RunProgress): void {
    const next = new Map(this.state.progress);
    next.set(taskId, progress);
    this.set({ progress: next });
  }

  setConnected(connected: boolean): void {
    this.set({ connected });
  }

  /** 追加日志：环形裁剪，避免长时间跑把内存吃光。 */
  appendLogs(entries: LogEntry[]): void {
    if (!entries.length) return;
    const merged = this.state.logs.concat(entries);
    const logs = merged.length > LOG_CAPACITY ? merged.slice(merged.length - LOG_CAPACITY) : merged;
    const counts = { ...this.state.logCounts };
    for (const entry of entries) counts[entry.level] = (counts[entry.level] ?? 0) + 1;
    const lastSeq = Math.max(this.state.lastSeq, entries[entries.length - 1]?.seq ?? 0);
    this.state = { ...this.state, logs, logCounts: counts, lastSeq };
    for (const listener of this.logListeners) listener(entries);
    this.emit();
  }

  resetLogs(): void {
    this.state = { ...this.state, logs: [], logCounts: { debug: 0, info: 0, warn: 0, error: 0 } };
    this.emit();
  }

  setFilter(patch: Partial<LogFilter>): void {
    this.set({ filter: { ...this.state.filter, ...patch } });
  }

  taskConfig(taskId: string): TaskConfig | undefined {
    return this.state.tasks.tasks.find((entry) => entry.config.id === taskId)?.config;
  }

  taskRuntime(taskId: string): TaskRuntime | undefined {
    return this.state.tasks.tasks.find((entry) => entry.config.id === taskId)?.runtime;
  }

  activeTaskId(): string | undefined {
    return this.state.tasks.activeRun?.taskId;
  }

  isRunning(taskId: string): boolean {
    return this.state.tasks.activeRun?.taskId === taskId;
  }
}

export const store = new Store();
