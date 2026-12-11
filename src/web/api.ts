/** API 客户端 + SSE 订阅。 */
import type {
  ApiResult,
  AppSettings,
  AuthorProfile,
  DataItemRow,
  DataOverview,
  ItemRecord,
  ItemRef,
  LogEntry,
  OutputRecord,
  PackInfo,
  RunProgress,
  ServerInfo,
  TaskConfig,
  TaskRuntime,
} from '../shared/contracts.js';

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: { 'content-type': 'application/json' } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(url, init);
  const payload = (await response.json().catch(() => null)) as ApiResult<T> | null;
  if (!payload) throw new ApiError('BAD_RESPONSE', `接口没有返回 JSON（HTTP ${response.status}）`);
  if (!payload.ok) throw new ApiError(payload.error.code, payload.error.message, payload.error.detail);
  return payload.data;
}

export class ApiError extends Error {
  readonly code: string;
  readonly detail?: string;

  constructor(code: string, message: string, detail?: string) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.detail = detail;
  }
}

export interface TaskSnapshot {
  tasks: Array<{ config: TaskConfig; runtime: TaskRuntime }>;
  activeRun: { taskId: string; runId: string } | null;
}

export interface LogsPayload {
  entries: LogEntry[];
  lastSeq: number;
  stats: { counts: Record<string, number>; lastSeq: number; buffered: number };
  stages: Array<{ id: string; title: string }>;
}

export interface BooksPayload {
  books: Array<{ root: string; name: string; overview: DataOverview; bytes: number }>;
}

export const api = {
  info: () => request<ServerInfo>('GET', '/api/info'),
  packs: () => request<PackInfo[]>('GET', '/api/packs'),
  settings: () => request<AppSettings>('GET', '/api/settings'),
  saveSettings: (patch: Partial<AppSettings>) =>
    request<{ settings: AppSettings; requiresRestart: boolean; paths: { dataDir: string; outputDir: string } }>(
      'POST',
      '/api/settings',
      patch,
    ),
  checkDir: (targetPath: string, kind: 'data' | 'output') =>
    request<{ path: string; writable: boolean }>('POST', '/api/settings/check-dir', { targetPath, kind }),

  engineStatus: () => request<unknown>('GET', '/api/engine/status'),
  login: (timeoutMs = 300000) => request<{ loggedIn: boolean; name: string }>('POST', '/api/engine/login', { timeoutMs }),
  authStatus: () => request<{ loggedIn: boolean; name: string }>('GET', '/api/engine/auth-status'),
  selftest: () => request<{ ok: boolean; checks: Array<{ name: string; ok: boolean; detail: string }> }>(
    'POST',
    '/api/engine/selftest',
  ),

  tasks: () => request<TaskSnapshot>('GET', '/api/tasks'),
  saveTask: (task: Partial<TaskConfig>) => request<TaskConfig>('POST', '/api/tasks', task),
  removeTask: (id: string) => request<{ removed: boolean }>('DELETE', `/api/tasks/${encodeURIComponent(id)}`),
  runTask: (id: string) => request<{ runId: string }>('POST', `/api/tasks/${encodeURIComponent(id)}/run`),
  cancelTask: (id: string) => request<{ cancelled: boolean }>('POST', `/api/tasks/${encodeURIComponent(id)}/cancel`),
  recognize: (id: string, target: string) =>
    request<AuthorProfile>('POST', `/api/tasks/${encodeURIComponent(id)}/recognize`, { target }),
  preview: (id: string) =>
    request<{ items: ItemRef[]; kinds: Record<string, number> }>('POST', `/api/tasks/${encodeURIComponent(id)}/preview`),
  rebuild: (id: string, body: { force?: boolean } = {}) =>
    request<{ runId: string }>('POST', `/api/tasks/${encodeURIComponent(id)}/rebuild`, body),
  /** 打开这个任务的产物目录（服务端负责解析目录，避免界面自己拼路径）。 */
  openTaskDir: (id: string) =>
    request<{ opened: boolean; path: string }>('POST', `/api/tasks/${encodeURIComponent(id)}/open`),

  data: (id: string) => request<DataOverview>('GET', `/api/tasks/${encodeURIComponent(id)}/data`),
  items: (id: string, query: Record<string, string> = {}) => {
    const params = new URLSearchParams(query).toString();
    return request<{ rows: DataItemRow[]; total: number; page: number; pageSize: number }>(
      'GET',
      `/api/tasks/${encodeURIComponent(id)}/items${params ? `?${params}` : ''}`,
    );
  },
  item: (id: string, kind: string, itemId: string) =>
    request<ItemRecord>('GET', `/api/tasks/${encodeURIComponent(id)}/item?kind=${kind}&id=${encodeURIComponent(itemId)}`),
  topics: (id: string) => request<{ topics: Record<string, string[]> }>('GET', `/api/tasks/${encodeURIComponent(id)}/topics`),
  saveTopics: (id: string, topics: Record<string, string[]>) =>
    request<{ saved: boolean }>('POST', `/api/tasks/${encodeURIComponent(id)}/topics`, { topics }),

  outputs: () => request<{ records: OutputRecord[] }>('GET', '/api/outputs'),
  books: () => request<BooksPayload>('GET', '/api/books'),

  logs: (query: Record<string, string> = {}) =>
    request<LogsPayload>('GET', `/api/logs?${new URLSearchParams(query).toString()}`),
  clearLogs: () => request<{ cleared: boolean }>('POST', '/api/logs/clear'),
  diagnostics: () => request<{ path: string }>('POST', '/api/diagnostics'),
  openPath: (targetPath: string) => request<{ opened: boolean }>('POST', '/api/open', { targetPath }),
};

export interface EventHandlers {
  onLog?: (entries: LogEntry[]) => void;
  onState?: (snapshot: TaskSnapshot) => void;
  onProgress?: (payload: { taskId: string; runId: string; progress: RunProgress }) => void;
  onToast?: (payload: { message: string; level: string }) => void;
  onStatus?: (connected: boolean) => void;
}

/** SSE 订阅；断线自动重连（EventSource 自带 retry，这里额外做一次兜底）。 */
export function subscribeEvents(handlers: EventHandlers, sinceSeq = 0): () => void {
  let source: EventSource | null = null;
  let closed = false;
  let retryTimer: number | undefined;

  const connect = (): void => {
    if (closed) return;
    source = new EventSource(`/api/events?sinceSeq=${sinceSeq}`);
    source.addEventListener('open', () => handlers.onStatus?.(true));
    source.addEventListener('log', (event) => {
      try {
        handlers.onLog?.(JSON.parse((event as MessageEvent).data) as LogEntry[]);
      } catch {
        /* ignore */
      }
    });
    source.addEventListener('state', (event) => {
      try {
        handlers.onState?.(JSON.parse((event as MessageEvent).data) as TaskSnapshot);
      } catch {
        /* ignore */
      }
    });
    source.addEventListener('progress', (event) => {
      try {
        handlers.onProgress?.(
          JSON.parse((event as MessageEvent).data) as { taskId: string; runId: string; progress: RunProgress },
        );
      } catch {
        /* ignore */
      }
    });
    source.addEventListener('toast', (event) => {
      try {
        handlers.onToast?.(JSON.parse((event as MessageEvent).data) as { message: string; level: string });
      } catch {
        /* ignore */
      }
    });
    source.addEventListener('error', () => {
      handlers.onStatus?.(false);
      source?.close();
      if (closed) return;
      retryTimer = window.setTimeout(connect, 2500);
    });
  };

  connect();
  return () => {
    closed = true;
    if (retryTimer) window.clearTimeout(retryTimer);
    source?.close();
    source = null;
  };
}
