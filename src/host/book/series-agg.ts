/**
 * 连载的前置聚合（**在题材分类之前**跑）。
 *
 * 用户要的是「按标题里的序号序列识别连载，把同一前缀的文章聚成一个独立分类」：
 * 一个作者写了一百篇《如果自媒体还能赚钱…（第4天）》，它们不该被拆到「副业与赚钱 / 科技与互联网」里，
 * 而应该是一个连载。
 *
 * 这里是占位实现（先让它编译通过），行为由 `src/tests/unit-series-agg.test.ts` 一步步逼出来。
 */
import type { ItemRecord } from '../../shared/contracts.js';

/** 一次识别结果：连载名（已归一化）+ 可比较的层级键。 */
export interface SeriesMatch {
  name: string;
  /** 层级键：[3] = 三；[3, 1] = 三1。比较大小请用 `compareSeriesKey`。 */
  key: number[];
}

export interface SeriesMember {
  id: string;
  title: string;
  key: number[];
}

export interface SeriesCluster {
  name: string;
  members: SeriesMember[];
}

const CN_DIGITS: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

/** 中文数字（1~99）转整数；认不出返回 null。 */
export function cnNumber(text: string): number | null {
  const value = (text ?? '').trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value);
  if (value === '十') return 10;
  if (value.includes('十')) {
    const [left, right] = value.split('十');
    const tens = left ? (CN_DIGITS[left] ?? null) : 1;
    const ones = right ? (CN_DIGITS[right] ?? null) : 0;
    if (tens === null || ones === null) return null;
    return tens * 10 + ones;
  }
  return CN_DIGITS[value] ?? null;
}

/**
 * 归一化标题：全角 → 半角（括号、冒号、逗号、句号、问号、字母数字），再去掉所有空白。
 *
 * 为什么必须先归一：同一位作者写同一个连载时会混用 `（2）` 和 `(2)`、
 * 全角冒号和半角冒号。不归一，同一个连载会被拆成两簇，两簇都够不上阈值，最后全落回题材分类。
 * 空白去掉是因为「副业实验 三1」和「副业实验三1」是同一个连载。
 */
export function normalizeSeriesTitle(title: string): string {
  const text = title ?? '';
  const chars: string[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    // 全角 ASCII（U+FF01..U+FF5E）整体搬到半角
    if (code >= 0xff01 && code <= 0xff5e) {
      chars.push(String.fromCodePoint(code - 0xfee0));
      continue;
    }
    const mapped = FULLWIDTH_PUNCT[char];
    if (mapped !== undefined) {
      chars.push(mapped);
      continue;
    }
    if (/\s/.test(char)) continue;
    chars.push(char);
  }
  return chars.join('');
}

/** 全角 ASCII 之外还需要单独收的几个符号（引号、破折号、省略号、不间断空格）。 */
const FULLWIDTH_PUNCT: Record<string, string> = {
  '\u3000': ' ',
  '“': '"',
  '”': '"',
  '‘': "'",
  '’': "'",
  '—': '-',
  '–': '-',
  '⋯': '…',
};

/** 两级编号：`前缀 + 三 + 1`，序号后可直接结尾，也可接顿号/逗号/冒号再接小标题。 */
const LEVEL2 = /^(.+?)\s*([一二三四五六七八九十]{1,3})\s*(\d{1,2})(?:\s*[、，,：:.。]\s*.*)?$/;

/** 一级编号：`前缀 + 一/二/三…`，序号后可直接结尾，也可接顿号/逗号/冒号再接小标题。 */
const LEVEL1 = /^(.+?)\s*([一二三四五六七八九十]{1,3})\s*(?:[、，,：:.。]\s*(.*))?$/;

/**
 * 日常序号词：这些词后面跟「一二三」时是编号列举，不是连载序号。
 *
 * 只做**整名匹配**（`问题一` 的前缀正好是 `问题` 才算），不做包含匹配：
 * `面试问题一` 的前缀是 `面试问题`，不在此列，仍可以成连载。
 */
const DAILY_ENUM_NAMES = new Set([
  '问题', '方案', '方法', '方式', '原因', '理由', '步骤', '阶段', '方面', '部分',
  '条件', '要点', '要素', '选项', '结论', '建议', '做法', '看法', '想法',
  '好处', '坏处', '优点', '缺点', '区别', '变化', '情况', '内容',
  '第', '其', '该', '这', '那', '哪', '每', '某',
]);

/** 前缀以这些字结尾时，后面的「一 / 二 / 三」是序数或代词，不是连载序号。 */
const BAD_NAME_TAIL = ['第', '之', '其', '该', '此', '这', '那', '哪', '每', '某'];

/** 前缀能不能当连载名。 */
function usableName(name: string): boolean {
  if (name.length < 2) return false;
  if (DAILY_ENUM_NAMES.has(name)) return false;
  return !BAD_NAME_TAIL.some((tail) => name.endsWith(tail));
}

/** 识别一篇标题的连载归属。 */
export function seriesMatch(title: string): SeriesMatch | null {
  const text = normalizeSeriesTitle(title).trim();
  if (!text) return null;

  // 两级先试：`三1` 若当一级解析会丢掉「1」，把 三1 / 三2 压成同一篇
  const level2 = LEVEL2.exec(text);
  if (level2) {
    const name = (level2[1] ?? '').trim();
    const outer = cnNumber(level2[2] ?? '');
    const inner = Number(level2[3]);
    if (usableName(name) && outer !== null) return { name, key: [outer, inner] };
  }

  const level1 = LEVEL1.exec(text);
  if (level1) {
    const name = (level1[1] ?? '').trim();
    const number = cnNumber(level1[2] ?? '');
    if (usableName(name) && number !== null) return { name, key: [number] };
  }
  return null;
}

/** 层级键比较：逐级比整数，缺的级按 0 补（三 < 三1 < 三2 < 四）。 */
export function compareSeriesKey(a: number[], b: number[]): number {
  const depth = Math.max(a.length, b.length);
  for (let index = 0; index < depth; index += 1) {
    const left = a[index] ?? 0;
    const right = b[index] ?? 0;
    if (left !== right) return left - right;
  }
  return 0;
}

/** 聚合：同一连载名、成员数达到 minCount 才算连载；1 篇永远不会成簇。 */
export function aggregateSeries(items: ItemRecord[], minCount = 3): Map<string, SeriesCluster> {
  const buckets = new Map<string, SeriesMember[]>();
  for (const item of items) {
    const match = seriesMatch(item.title ?? '');
    if (!match) continue;
    const bucket = buckets.get(match.name) ?? [];
    bucket.push({ id: String(item.id), title: item.title ?? '', key: match.key });
    buckets.set(match.name, bucket);
  }

  const clusters = new Map<string, SeriesCluster>();
  for (const [name, members] of buckets) {
    if (members.length < Math.max(2, minCount)) continue;
    members.sort((a, b) => compareSeriesKey(a.key, b.key) || a.id.localeCompare(b.id));
    clusters.set(name, { name, members });
  }
  return clusters;
}
