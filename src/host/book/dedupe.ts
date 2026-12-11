/**
 * 除重：同一篇内容既发专栏又粘成回答时只留一份。
 *
 * 判据与 zhihu-spyder 一致：
 * 1. 正文（Markdown）指纹完全相同；
 * 2. 正文去空白/标点后的开头 300 字完全相同（复粘时常有轻微改动）；
 * 3. 保留赞同更高的那条，票数相同优先留专栏原文；
 * 4. 正文没抓到、或短于 80 字的条目不参与判重（占位文字彼此相同，会比错）。
 */
import crypto from 'node:crypto';

import type { ItemRecord } from '../../shared/contracts.js';

export interface DedupeDrop {
  winnerId: string;
  loserId: string;
  winnerTitle: string;
  loserTitle: string;
  reason: string;
}

export interface DedupeResult {
  kept: ItemRecord[];
  dropped: DedupeDrop[];
}

const MIN_USABLE_LENGTH = 80;
const PREFIX_LENGTH = 300;
const PREFIX_MIN_LENGTH = 200;

function md5(text: string): string {
  return crypto.createHash('md5').update(text, 'utf8').digest('hex');
}

function isUsable(record: ItemRecord): boolean {
  const body = (record.bodyMd ?? '').trim();
  return body.length >= MIN_USABLE_LENGTH && !body.includes('正文未能抓取');
}

function prefer(a: ItemRecord, b: ItemRecord): ItemRecord {
  const left = Number(a.voteup ?? 0);
  const right = Number(b.voteup ?? 0);
  if (left !== right) return left > right ? a : b;
  if (a.kind === 'article' && b.kind !== 'article') return a;
  if (b.kind === 'article') return b;
  return a;
}

/**
 * 归一化正文开头：去掉空白、标点与符号，保留所有语言的文字。
 *
 * 注意别用 `\W`：JS 的 `\W` 是「非 ASCII 单词字符」，中文会被整段删掉
 * （Python 的 `\w` 是 unicode 语义，所以直接照抄 Python 代码会静默失效）。
 */
function normalizePrefix(body: string): string {
  return body.replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function dedupeItems(items: ItemRecord[]): DedupeResult {
  const byBody = new Map<string, ItemRecord>();
  const byPrefix = new Map<string, ItemRecord>();
  const kept: ItemRecord[] = [];
  const dropped: DedupeDrop[] = [];

  for (const item of items) {
    const body = (item.bodyMd ?? '').trim();
    const usable = isUsable(item);
    const bodyKey = usable ? md5(body) : '';
    const prefix = usable ? normalizePrefix(body).slice(0, PREFIX_LENGTH) : '';
    const prefixKey = usable && prefix.length >= PREFIX_MIN_LENGTH ? md5(prefix) : '';

    let other: ItemRecord | undefined;
    let reason = '';
    if (bodyKey) {
      const hitBody = byBody.get(bodyKey);
      if (hitBody) {
        other = hitBody;
        reason = '正文完全相同';
      } else if (prefixKey) {
        const hitPrefix = byPrefix.get(prefixKey);
        if (hitPrefix) {
          other = hitPrefix;
          reason = '开头 300 字相同';
        }
      }
    }

    if (other) {
      const winner = prefer(item, other);
      const loser = winner === item ? other : item;
      dropped.push({
        winnerId: String(winner.id),
        loserId: String(loser.id),
        winnerTitle: winner.title ?? '',
        loserTitle: loser.title ?? '',
        reason,
      });
      if (winner === item) {
        // 新来的更好：替换掉原来那条
        const index = kept.indexOf(other);
        if (index !== -1) kept[index] = winner;
        if (bodyKey) byBody.set(bodyKey, winner);
        if (prefixKey) byPrefix.set(prefixKey, winner);
      }
      continue;
    }

    kept.push(item);
    if (bodyKey) byBody.set(bodyKey, item);
    if (prefixKey) byPrefix.set(prefixKey, item);
  }

  return { kept, dropped };
}
