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
  /** 该成员标题里读出的连载**原名**（全角标点保留），簇的显示名取排序第一篇的这个。 */
  name: string;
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

/**
 * 匹配用的文本：只去空白，**保留全半角**。
 *
 * 为什么不直接用归一化文本匹配：连载名要用原名（用户拍板），如果在归一化后的
 * 文本上取名字，全角逗号就变半角了。正则的字符类两种宽度都收，所以去空白就够。
 */
function squeezeTitle(title: string): string {
  return (title ?? '').replace(/\s+/g, '');
}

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

/**
 * 序号后面必须落在「回目标题边界」上：要么直接到结尾，要么是标点**且标点后面还有内容**。
 *
 * 为什么不许「标点 + 就结束」：`世界上最安全的国家之一吗？`、`压力最大的职业之一？`
 * 里的「之一」是「其中之一」，问号是整句的句末标点，不是连载的小标题分隔符。
 * 真实归档里这两种标题都出现过，是夹具抓出来的。
 */
const HEADING_BOUNDARY = '(?=$|[、，,：:.。；;—·\\-]\\S)';

/** 「之N」：`前缀之三` / `前缀之第三部`，可带量词（部/篇/回…），后面可再跟括号小序号 `之二(1)`。 */
const ZHI = new RegExp(
  `^(.+?)之\\s*(?:第\\s*)?([一二三四五六七八九十]{1,3})\\s*(?:部|篇|讲|章|回|集)?\\s*(?:[（(]\\s*(\\d{1,3})\\s*[)）])?${HEADING_BOUNDARY}`,
);

/** 「第N回 / 第N讲 / 第N章」：连载回目的常见写法，后面可再跟括号小序号。 */
const DI = new RegExp(
  `^(.+?)第\\s*([一二三四五六七八九十]{1,3})\\s*[回讲篇章期部集]\\s*(?:[（(]\\s*(\\d{1,3})\\s*[)）])?${HEADING_BOUNDARY}`,
);

/**
 * 结尾括号里带序号：`…（第4天）`、`…（第30天·月度复盘版）`、`…（2）`。
 *
 * 括号里除序号外还允许一小段附加说明（真实归档里就有「第30天·月度复盘版」），
 * 但说明里不许再出现括号，避免把正文里的括号当序号。
 */
const TRAILING_PAREN = /^(.+?)[（(]\s*(?:第\s*)?([一二三四五六七八九十]{1,3}|\d{1,4})\s*[^（）()]{0,12}[)）]\s*$/;

/** 名字两边要剥掉的东西：书名号、引号、标点与连接符。 */
const NAME_TRIM = /^[\s《》「」「」"'"'()（）[\]【】、,，:：;；·—\-.。]+|[\s《》「」「」"'"'()（）[\]【】、,，:：;；·—\-.。]+$/g;

function cleanName(name: string): string {
  return (name ?? '').replace(NAME_TRIM, '');
}

interface Candidate {
  name: string;
  key: number[];
  /** 规则顺序，用于最后一级并列时兜底（小的优先）。 */
  order: number;
}

/** 全部可能的读法。识别不是「哪个先命中算哪个」，而是先收齐再挑更具体的。 */
function candidatesOf(text: string): Candidate[] {
  const found: Candidate[] = [];

  const level2 = LEVEL2.exec(text);
  if (level2) {
    const outer = cnNumber(level2[2] ?? '');
    if (outer !== null) found.push({ name: cleanName(level2[1] ?? ''), key: [outer, Number(level2[3])], order: 1 });
  }

  const level1 = LEVEL1.exec(text);
  if (level1) {
    const number = cnNumber(level1[2] ?? '');
    if (number !== null) found.push({ name: cleanName(level1[1] ?? ''), key: [number], order: 2 });
  }

  for (const [regex, order] of [
    [ZHI, 3],
    [DI, 3],
  ] as const) {
    const match = regex.exec(text);
    if (!match) continue;
    const outer = cnNumber(match[2] ?? '');
    if (outer === null) continue;
    const inner = match[3] === undefined ? null : Number(match[3]);
    found.push({ name: cleanName(match[1] ?? ''), key: inner === null ? [outer] : [outer, inner], order });
  }

  const paren = TRAILING_PAREN.exec(text);
  if (paren) {
    const number = cnNumber(paren[2] ?? '');
    if (number !== null) found.push({ name: cleanName(paren[1] ?? ''), key: [number], order: 4 });
  }

  return found;
}

/**
 * 识别一篇标题的连载归属。
 *
 * 同一篇标题常有多种读法（`三1` 既能读成第 3 篇，也能读成第三部分的第 1 篇）。
 * 挑「更具体的」：**编号层级更深**的胜 —— 也就是把更多序号算进层级键，而不是塞进连载名。
 *
 * 为什么不改成「前缀更长」：真实归档里的 `知乎三部曲之二(1)` / `之二（2）`，
 * 若把 `之二` 吸进名字，就会拆成「知乎三部曲」1 篇 +「知乎三部曲之二」2 篇，
 * 两簇都够不上阈值，整个连载反而消失。这一点是用真实归档量出来的，写进了结论。
 *
 * 匹配用「去空白、保留全半角」的文本（正则的字符类两种宽度都收），
 * 返回的连载名也因此是**原标题**：全角逗号保留，不归一成半角（用户拍板）。
 * 归一化只发生在聚合成簇时（见 `aggregateSeries`）。
 */
export function seriesMatch(title: string): SeriesMatch | null {
  const text = squeezeTitle(title);
  if (!text) return null;

  const candidates = candidatesOf(text)
    .filter((candidate) => usableName(candidate.name))
    .sort((a, b) => b.key.length - a.key.length || b.name.length - a.name.length || a.order - b.order);

  const best = candidates[0];
  return best ? { name: best.name, key: best.key } : null;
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

/** 没序号成员的层级键：开篇排最前，番外 / 完结排最后。 */
const OPENER_KEY = 0;
const TAIL_KEY = Number.MAX_SAFE_INTEGER;

/** 番外 / 完结这类「连载名 + 短括号后缀」的形状（归一化后）。 */
const EXTRA_SUFFIX = /^[（(][^（）()]{0,12}[）)]$/;

/**
 * 没序号的标题能不能并进这个连载：
 * - 标题正好是连载名 → 开篇，排最前；
 * - 连载名 + 短括号后缀（番外 / 完结 / 总结）→ 排最后。
 *
 * 后面跟着长尾巴的不算 —— 防止把「顺嘴提到连载名」的标题吸进来。
 */
function absorbKey(normTitle: string, normName: string): number[] | null {
  if (normTitle === normName) return [OPENER_KEY];
  if (normTitle.startsWith(normName) && EXTRA_SUFFIX.test(normTitle.slice(normName.length))) {
    return [TAIL_KEY];
  }
  return null;
}

/**
 * 聚合：同一连载、**有编号的**成员数达到 minCount 才算连载；1 篇永远不会成簇。
 *
 * - 成簇按**归一化后的名字**分组：同一连载里「，」/「,」写法不一，不许拆成两簇。
 * - 簇的显示名用**原名**（用户拍板）：取排序第一篇（层级键最小）的名字，全角标点保留。
 * - 成簇之后，再把没序号但同前缀的开篇 / 番外并进去（用户拍板）；
 *   它们不参与成簇门槛 —— 否则一个孤零零的标题就能把门槛凑出来。
 */
export function aggregateSeries(items: ItemRecord[], minCount = 3): Map<string, SeriesCluster> {
  // 归一化名字 → 成员（成员身上带原名，最后用来当显示名）
  const buckets = new Map<string, SeriesMember[]>();
  for (const item of items) {
    const match = seriesMatch(item.title ?? '');
    if (!match) continue;
    const normName = normalizeSeriesTitle(match.name);
    const bucket = buckets.get(normName) ?? [];
    bucket.push({ id: String(item.id), title: item.title ?? '', key: match.key, name: match.name });
    buckets.set(normName, bucket);
  }

  // 满足门槛的先成形；normName 暂存在簇名位置，吸收阶段还要用它对前缀
  const clusters = new Map<string, SeriesCluster>();
  for (const [normName, members] of buckets) {
    if (members.length < Math.max(2, minCount)) continue;
    clusters.set(normName, { name: normName, members });
  }

  // 没序号但同前缀的并进已成的簇（开篇 / 番外）
  for (const item of items) {
    if (seriesMatch(item.title ?? '')) continue;
    const normTitle = normalizeSeriesTitle(item.title ?? '');
    if (!normTitle) continue;
    for (const [normName, cluster] of clusters) {
      const key = absorbKey(normTitle, normName);
      if (key === null) continue;
      cluster.members.push({
        id: String(item.id),
        title: item.title ?? '',
        key,
        // 原名就是它的整条标题（去空白、剥两端书名号/标点）
        name: cleanName(squeezeTitle(item.title ?? '')),
      });
      break;
    }
  }

  // 排序，并把簇名换成「排序第一篇的原名」
  const named = new Map<string, SeriesCluster>();
  for (const [normName, cluster] of clusters) {
    cluster.members.sort((a, b) => compareSeriesKey(a.key, b.key) || a.id.localeCompare(b.id));
    const displayName = cluster.members[0]?.name ?? normName;
    named.set(displayName, { name: displayName, members: cluster.members });
  }
  return named;
}
