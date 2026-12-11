/**
 * 日志控制台的纯逻辑（可测）。
 *
 * 抽出来的原因：界面里最关键的三个行为——过滤、虚拟滚动窗口、跟随滚动——
 * 都是纯计算，用单元测试锁死比靠肉眼看界面可靠得多。
 */
import type { LogEntry, LogLevel } from '../../shared/contracts.js';
import type { LogFilter } from '../store.js';

export const LOG_LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function matchesFilter(entry: LogEntry, filter: LogFilter): boolean {
  if (LOG_LEVEL_WEIGHT[entry.level] < LOG_LEVEL_WEIGHT[filter.minLevel]) return false;
  if (filter.source) {
    if (entry.source !== filter.source) {
      // `engine` 是聚合项：匹配所有 engine:* 来源
      if (!(filter.source === 'engine' && entry.source.startsWith('engine'))) return false;
    }
  }
  if (filter.text) {
    const needle = filter.text.toLowerCase();
    const haystack = `${entry.msg} ${entry.source} ${entry.scope ?? ''} ${entry.itemId ?? ''}`.toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

export function filterEntries(entries: LogEntry[], filter: LogFilter): LogEntry[] {
  return entries.filter((entry) => matchesFilter(entry, filter));
}

export interface RangeInput {
  count: number;
  scrollTop: number;
  viewportHeight: number;
  rowHeight: number;
  overscan?: number;
}

export interface VisibleRange {
  start: number;
  end: number;
  totalHeight: number;
}

/**
 * 视口里应该渲染哪些行。
 *
 * 只渲染可见范围 + 上下各 overscan 行；因此 6000 条日志在 DOM 里始终只有几十个节点，
 * 滚动不会随日志数量变卡。
 */
export function visibleRange(input: RangeInput): VisibleRange {
  const { count, scrollTop, viewportHeight, rowHeight } = input;
  const overscan = input.overscan ?? 6;
  const totalHeight = Math.max(0, count * rowHeight);
  if (count <= 0 || rowHeight <= 0) return { start: 0, end: 0, totalHeight };
  const safeTop = Math.max(0, Math.min(scrollTop, Math.max(0, totalHeight - 1)));
  const firstVisible = Math.floor(safeTop / rowHeight);
  const visibleCount = Math.ceil(Math.max(viewportHeight, rowHeight) / rowHeight);
  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(count, firstVisible + visibleCount + overscan);
  return { start, end, totalHeight };
}

/** 是否应该继续跟随最新（用户没有手动往上滚）。 */
export function shouldFollow(scrollTop: number, clientHeight: number, scrollHeight: number, threshold = 12): boolean {
  return scrollTop + clientHeight >= scrollHeight - threshold;
}

/** 环形缓冲：只保留最近 capacity 条。 */
export function trimLogs(entries: LogEntry[], capacity: number): LogEntry[] {
  if (entries.length <= capacity) return entries;
  return entries.slice(entries.length - capacity);
}

export function countByLevel(entries: LogEntry[]): Record<string, number> {
  const counts: Record<string, number> = { debug: 0, info: 0, warn: 0, error: 0 };
  for (const entry of entries) counts[entry.level] = (counts[entry.level] ?? 0) + 1;
  return counts;
}
