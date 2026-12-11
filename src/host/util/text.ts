/** 文本与命名工具（与 zhihu-spyder 的命名规则保持一致的移植版）。 */
import crypto from 'node:crypto';

const ILLEGAL = /[\\/:*?"<>|\r\n\t]/g;
const SPACES = /\s+/g;

export function sanitizeComponent(text: string, maxLen = 60): string {
  const cleaned = (text ?? '')
    .trim()
    .replace(ILLEGAL, ' ')
    .replace(SPACES, ' ')
    .replace(/^[ .]+|[ .]+$/g, '');
  const clipped = cleaned.length > maxLen ? cleaned.slice(0, maxLen).replace(/[ .]+$/g, '') : cleaned;
  return clipped || '未命名';
}

/** 毫秒 → 本地 Date；非毫秒值自动按秒处理。 */
export function msToDate(ms?: number | null): Date | null {
  if (!ms || !Number.isFinite(ms)) return null;
  const value = ms > 1e11 ? ms : ms * 1000;
  return new Date(value);
}

export function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

export function dateString(ms?: number | null): string {
  const d = msToDate(ms);
  if (!d) return '0000-00-00';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function timeString(ms?: number | null): string {
  const d = msToDate(ms);
  if (!d) return '';
  return `${dateString(ms)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function nowString(date = new Date()): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`;
}

/** YYYY-MM-DD-标题.md，重名补 -2/-3。 */
export function buildFilename(createdAt: number | null | undefined, title: string, taken?: Set<string>): string {
  const base = `${dateString(createdAt)}-${sanitizeComponent(title, 40)}`;
  let name = `${base}.md`;
  if (!taken) return name;
  let index = 2;
  while (taken.has(name)) {
    name = `${base}-${index}.md`;
    index += 1;
  }
  return name;
}

/** img-<条目ID>-<n>.<ext> */
export function imageFilename(key: string, index: number, url: string): string {
  const match = /\.(jpg|jpeg|png|gif|webp|bmp)(?:\?|$)/i.exec(url || '');
  let ext = '.jpg';
  if (match?.[1]) ext = `.${match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase()}`;
  const safe = String(key ?? '').replace(/[^0-9A-Za-z_-]/g, '') || 'x';
  return `img-${safe}-${String(index).padStart(2, '0')}${ext}`;
}

export function yamlValue(value: unknown): string {
  const text = String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${text}"`;
}

export function quoteMd(text: string): string {
  return (text ?? '')
    .split('\n')
    .map((line) => (line.trim() ? `> ${line}` : '>'))
    .join('\n');
}

const EMOJI_LINK = /\[\[([^\]]{0,8})\]\]\((?:https?:)?\/\/pic[0-9]*\.zhimg\.com\/[^)]*\)/g;
const EMOJI_IMG = /!\[[^\]]*\]\((?:https?:)?\/\/pic[0-9]*\.zhimg\.com\/[^)]*?\.(?:gif|png)[^)]*\)/g;

/** 评论里的知乎表情还原成 `[吃瓜]` 文字（保留方括号，跟技能文档一致）。 */
export function cleanCommentText(text: string): string {
  return (text ?? '')
    .replace(EMOJI_LINK, '[$1]')
    .replace(EMOJI_IMG, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function newId(prefix = ''): string {
  const raw = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  return prefix ? `${prefix}-${raw}` : raw;
}

/** 从标题里剥掉《》书名号。 */
export function stripBookMarks(text: string): string {
  const trimmed = (text ?? '').trim();
  const stripped = trimmed.replace(/^[《》\s]+|[《》\s]+$/g, '');
  return stripped || trimmed;
}

/** 简易毫秒格式化：用于日志与界面（如 1.2s / 3m12s）。 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds - minutes * 60);
  if (minutes < 60) return `${minutes}m${seconds}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes - hours * 60}m`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const rounded = unit === 0 || value >= 100 ? Math.round(value) : Number(value.toFixed(1));
  return `${rounded} ${units[unit]}`;
}

/** 统计子串出现次数（不重叠、大小写不敏感），分类打分用。 */
export function countOccurrences(text: string, word: string): number {
  if (!text || !word) return 0;
  const haystack = text.toLowerCase();
  const needle = word.toLowerCase();
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/** 取纯文本（去掉 Markdown 语法），分类与预览用。 */
export function plainText(markdown: string, limit?: number): string {
  const text = (markdown ?? '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^```[\s\S]*?^```/gm, ' ')
    .replace(/[#>*`~|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return limit ? text.slice(0, limit) : text;
}

export function truncate(text: string, limit: number): string {
  const value = text ?? '';
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

/** 分卷书名后缀：第 2 卷 → `-02`。 */
export function numberSuffix(index: number, width = 2): string {
  return `-${String(index).padStart(width, '0')}`;
}

/** 人类可读的时间（界面表格用）。 */
export function humanTime(ms?: number | null): string {
  if (!ms) return '—';
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`;
}
