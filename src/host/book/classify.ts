/**
 * 主题分类（规则式，**不依赖大模型**）。
 *
 * 规则就是项目自带的 `rules/classify-rules.json`：主题名 + 关键词 + 权重 + 强信号词。
 * 它是本项目的一个数据文件（能改、能评审、能测），不是某次模型输出的产物；
 * 某本书想用自己的规则，就把它放到那本书目录的 `_classify_rules.json` 里覆盖。
 *
 * 判定顺序：系列识别 → 关键词打分取最高 → 分数为 0 或低于 minScore 时归「其他」。
 * 也可以用分类表（`_taxonomy.json`）整本接管分类，未被覆盖的仍按规则补齐。
 */
import fs from 'node:fs';
import path from 'node:path';

import type { ItemRecord } from '../../shared/contracts.js';
import { PROJECT_ROOT } from '../config.js';
import { countOccurrences, plainText } from '../util/text.js';
import { aggregateSeries, type SeriesCluster } from './series-agg.js';

export const OTHER_TOPIC = '其他';
export const SERIES_TOPIC = '系列专题';
/**
 * 连载名和题材主题名撞名时，题材那个加的后缀（连载优先，题材让路）。
 *
 * 为什么需要：连载的名字来自标题前缀，完全可能与 11 个主题之一同名。
 * 两者同名时目录里会出现两个看起来一样的分类，用户无从分辨。
 */
export const NON_SERIES_SUFFIX = '（非连载）';
/** 归入具体主题所需的最低分（规则文件里的 `minScore` 才是权威值，这里只作默认）。 */
export const MIN_SCORE = 3;

/** 每本书可选的规则覆盖文件（放在该书目录下）。 */
export const RULES_OVERRIDE_FILE = '_classify_rules.json';

/**
 * 分类规则来自项目自带的 `rules/classify-rules.json`（也可被工作区里的同名文件覆盖）。
 *
 * 这样「分类规则」是本项目的一项功能而不是某次模型输出：它是仓库里的一个数据文件，
 * 能改、能评审、能测试，改完立刻生效，不需要训练、不需要联网、不调用任何大模型。
 */
export interface ClassifyRules {
  version: number;
  description?: string;
  minScore: number;
  titleWeight: number;
  bodyLimit: number;
  strongKeywords: string[];
  topics: Array<{ name: string; keywords: string[] }>;
  /** 连载（系列）识别的口径；不写就用代码里的默认值。 */
  series?: {
    /** 聚成连载所需的最少篇数，低于 2 会被抬到 2。 */
    minCount?: number;
  };
}

const RULES_FILE = 'classify-rules.json';
const RULES_DIRS = [
  path.join(PROJECT_ROOT, 'rules'),
  path.join(PROJECT_ROOT, 'dist', 'rules'),
];

let cachedRules: ClassifyRules | null = null;
let cachedOverrideStamp = '';

function readRulesFile(file: string): ClassifyRules | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as ClassifyRules;
    if (!Array.isArray(parsed?.topics) || !parsed.topics.length) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 取当前生效的分类规则。
 *
 * `overridePath` 是工作区里的覆盖文件（`<书目录>/_classify_rules.json`）：
 * 某本书想用自己的分类规则，就在那本书目录里放一份，优先级高于项目自带规则。
 */
export function loadClassifyRules(overridePath?: string): ClassifyRules {
  const stamp = overridePath ?? '';
  if (cachedRules && cachedOverrideStamp === stamp) return cachedRules;

  let rules: ClassifyRules | null = null;
  if (overridePath) rules = readRulesFile(overridePath);
  if (!rules) {
    for (const dir of RULES_DIRS) {
      rules = readRulesFile(path.join(dir, RULES_FILE));
      if (rules) break;
    }
  }
  if (!rules) {
    // 规则文件缺失时的兜底：宁可少分类，也不让整轮任务失败
    rules = { version: 1, minScore: 3, titleWeight: 4, bodyLimit: 6000, strongKeywords: [], topics: [] };
    loggerWarnOnce('分类规则文件缺失，已退化为「全部归其他」：rules/classify-rules.json');
  }
  cachedRules = rules;
  cachedOverrideStamp = stamp;
  return rules;
}

let warned = false;
function loggerWarnOnce(message: string): void {
  if (warned) return;
  warned = true;
  console.warn(`[classify] ${message}`);
}

/** 清掉缓存（改了规则文件或换了工作区时调用，测试里也用得上）。 */
export function resetClassifyRules(): void {
  cachedRules = null;
  cachedOverrideStamp = '';
}

function hits(text: string, keywords: string[], cap?: number): number {
  if (!text) return 0;
  let total = 0;
  for (const word of keywords) {
    if (!word) continue;
    const count = countOccurrences(text, word);
    if (count) total += Math.min(count, 5);
  }
  return cap ? Math.min(total, cap) : total;
}

function strongHits(text: string, strong: string[]): number {
  if (!text || !strong.length) return 0;
  let total = 0;
  for (const word of strong) {
    if (countOccurrences(text, word)) total += 1;
  }
  return total;
}

/** 各主题的得分：标题命中权重更高，强信号词再额外 ×2，正文只取前 bodyLimit 字。 */
export function angleScores(title: string, body: string, rules: ClassifyRules = loadClassifyRules()): Record<string, number> {
  const scores: Record<string, number> = {};
  const head = title ?? '';
  const tail = (body ?? '').slice(0, rules.bodyLimit || 6000);
  const strong = rules.strongKeywords ?? [];
  for (const topic of rules.topics) {
    const keywords = topic.keywords ?? [];
    const headHits = hits(head, keywords, 12);
    const strongOfTopic = strong.filter((word) => keywords.includes(word));
    const strongBoost = strongOfTopic.length ? hits(head, strongOfTopic, 6) * 2 : 0;
    scores[topic.name] = headHits * (rules.titleWeight || 4) + strongBoost + hits(tail, keywords, 8);
  }
  return scores;
}

/**
 * 返回 [主题名, 分数]。
 *
 * 策略是「能归就归」：取得分最高的主题；分数为 0（一个词都没命中）或低于规则里的
 * `minScore` 才进「其他」。早期用死门槛 6，结果情感/口语类标题整批掉进「其他」，
 * 兜底分类反而成了最大分类（实测某本 24 篇里 19 篇）。
 */
export function classifyText(
  title: string,
  body: string,
  minScore?: number,
  rules: ClassifyRules = loadClassifyRules(),
): [string, number] {
  const scores = angleScores(title, body, rules);
  const floor = minScore ?? rules.minScore ?? 3;
  let bestName = OTHER_TOPIC;
  let bestScore = 0;
  for (const topic of rules.topics) {
    const score = scores[topic.name] ?? 0;
    if (score > bestScore) {
      bestName = topic.name;
      bestScore = score;
    }
  }
  if (bestScore <= 0 || bestScore < floor) return [OTHER_TOPIC, bestScore];
  return [bestName, bestScore];
}

/** 规则里定义的主题名（按文件里的顺序）。 */
export function topicNames(rules: ClassifyRules = loadClassifyRules()): string[] {
  return rules.topics.map((topic) => topic.name);
}

/** 聚成连载所需的最少篇数（规则文件里的 `series.minCount` 才是权威值，这里只作默认）。 */
export const SERIES_MIN_COUNT = 3;

/**
 * 连载阈值：读规则文件里的 `series.minCount`。
 *
 * 为什么抬到至少 2：只有 1 篇的东西永远是「一篇」，不该单独成类；
 * 这一轮实验（1287 条真实标题）里 3 篇与 2 篇的成簇结果完全一样，
 * 所以默认保守取 3，允许某本书在 `_classify_rules.json` 里调低。
 */
export function seriesMinCount(rules: ClassifyRules = loadClassifyRules()): number {
  return Math.max(2, rules.series?.minCount ?? SERIES_MIN_COUNT);
}


// ---------------------------------------------------------------- 系列
const SERIES_BOOK = /《([^》]{2,24})》/g;
const CN_NUM: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function cnToInt(text: string): number | null {
  const value = (text ?? '').trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value);
  if (value === '十') return 10;
  if (value.includes('十')) {
    const [left, right] = value.split('十');
    const tens = left ? (CN_NUM[left] ?? 1) : 1;
    const ones = right ? (CN_NUM[right] ?? 0) : 0;
    return tens * 10 + ones;
  }
  return CN_NUM[value] ?? null;
}

/** 返回 [系列名, 册序号]；不是系列返回 [null, null]。 */
export function seriesMarker(title: string): [string | null, number | null] {
  const text = title ?? '';
  const books = [...text.matchAll(SERIES_BOOK)].map((match) => match[1] as string);
  if (books.length >= 2) return [books[0] as string, null];

  const tail = /[（(]\s*([一二三四五六七八九十百零\d]{1,4})\s*[)）]\s*$/.exec(text);
  if (tail) {
    const head = text.slice(0, tail.index).replace(SERIES_BOOK, '').replace(/^[ -—·]+|[ -—·]+$/g, '');
    return [head, cnToInt(tail[1] as string)];
  }
  const zhi = /之\s*([一二三四五六七八九十百零\d]{1,4})/.exec(text);
  if (zhi) {
    return [text.slice(0, zhi.index).replace(/^[ 《》]+|[ 《》]+$/g, ''), cnToInt(zhi[1] as string)];
  }
  const di = /第\s*([一二三四五六七八九十百零\d]{1,4})\s*[篇讲章回]/.exec(text);
  if (di) {
    return [text.slice(0, di.index).replace(/^[ 《》]+|[ 《》]+$/g, ''), cnToInt(di[1] as string)];
  }
  return [null, null];
}

export function detectSeries(items: ItemRecord[], minDocs = 3): Set<string> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const [name] = seriesMarker(item.title ?? '');
    if (name && name.length >= 2) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const series = new Set<string>();
  for (const [name, count] of counts) if (count >= minDocs) series.add(name);
  return series;
}

// ---------------------------------------------------------------- 分组
export interface TopicDraft {
  name: string;
  dir: string;
  items: string[];
  kind: 'topic' | 'series';
}

export interface ClassifyResult {
  topics: TopicDraft[];
  /** 每条内容的分主题理由，供界面展示。 */
  assignments: Map<string, { topic: string; score: number; series?: string }>;
}

/**
 * 规则分类（等价于 classify.build_topics）。
 *
 * `rules` 由调用方传入（通常是本书的规则：项目自带 + 可选的工作区覆盖），
 * 不传就用当前生效的那份，方便测试与「改完规则立即重排」。
 *
 * 顺序是**先聚合连载、再按关键词分题材**：连载里的文章不再参与关键词打分
 * （产品取舍：同一篇不在目录里出现两次）。
 */
export function buildTopics(
  items: ItemRecord[],
  minScore?: number,
  rules: ClassifyRules = loadClassifyRules(),
): ClassifyResult {
  const clusters = aggregateSeries(items, seriesMinCount(rules));
  const clusterOf = new Map<string, SeriesCluster>();
  for (const cluster of clusters.values()) {
    for (const member of cluster.members) clusterOf.set(member.id, cluster);
  }

  const byTopic = new Map<string, string[]>();
  const assignments = new Map<string, { topic: string; score: number; series?: string }>();

  for (const item of items) {
    const id = String(item.id);
    const cluster = clusterOf.get(id);
    if (cluster) {
      // 系列内容也要有主题（数据浏览、索引、EPUB 章节页都靠它）
      item.topic = `${SERIES_TOPIC}/${cluster.name}`;
      item.series = cluster.name;
      const key = cluster.members.find((member) => member.id === id)?.key;
      item.seriesNo = key?.[0] ?? null;
      assignments.set(id, { topic: item.topic, score: 0, series: cluster.name });
      continue;
    }
    const [topic, score] = classifyText(item.title ?? '', bodyOf(item), minScore, rules);
    item.topic = topic;
    assignments.set(id, { topic, score });
    const bucket = byTopic.get(topic) ?? [];
    bucket.push(id);
    byTopic.set(topic, bucket);
  }

  const topics: TopicDraft[] = [];
  for (const cluster of clusters.values()) {
    topics.push({
      name: `${SERIES_TOPIC}/${cluster.name}`,
      dir: cluster.name,
      items: cluster.members.map((member) => member.id),
      kind: 'series',
    });
  }

  // 连载名与主题名撞名时连载优先：题材那个加后缀让路，目录里才分得清
  const seriesNames = new Set([...clusters.keys()]);
  for (const [name, ids] of byTopic) {
    const finalName = seriesNames.has(name) ? `${name}${NON_SERIES_SUFFIX}` : name;
    if (finalName !== name) {
      for (const id of ids) {
        const assignment = assignments.get(id);
        if (assignment) assignment.topic = finalName;
        const item = items.find((entry) => String(entry.id) === id);
        if (item) item.topic = finalName;
      }
    }
    topics.push({ name: finalName, dir: finalName, items: ids, kind: 'topic' });
  }

  topics.sort((a, b) => {
    if ((a.kind === 'series') !== (b.kind === 'series')) return a.kind === 'series' ? -1 : 1;
    if (a.items.length !== b.items.length) return b.items.length - a.items.length;
    return a.name.localeCompare(b.name);
  });
  numberTopics(topics);
  return { topics, assignments };
}

export function numberTopics(topics: TopicDraft[]): void {
  topics.forEach((topic, index) => {
    const bare = topic.dir.includes('_') ? topic.dir.split('_').slice(1).join('_') : topic.dir;
    topic.dir = `${String(index + 1).padStart(2, '0')}_${bare || topic.name}`;
  });
}

/** 分类表解析：{"主题":[id...]} 或 {id:"主题"} 都支持。 */
export function parseTaxonomy(raw: unknown): Record<string, string[]> {
  const payload = (raw ?? {}) as Record<string, unknown>;
  const keys = Object.keys(payload).filter((key) => !key.startsWith('_'));
  const allArrays = keys.every((key) => Array.isArray(payload[key]));
  const mapping: Record<string, string[]> = {};
  if (allArrays) {
    for (const key of keys) mapping[key] = (payload[key] as unknown[]).map((id) => String(id));
    return mapping;
  }
  for (const key of keys) {
    const topic = String(payload[key]);
    const bucket = mapping[topic] ?? [];
    bucket.push(key);
    mapping[topic] = bucket;
  }
  return mapping;
}

/** 用分类表接管分类，未覆盖的按规则补齐。 */
export function applyTaxonomy(
  items: ItemRecord[],
  taxonomy: Record<string, string[]>,
  topup = true,
): ClassifyResult {
  const assigned = new Map<string, string>();
  for (const [topic, ids] of Object.entries(taxonomy)) {
    for (const id of ids) assigned.set(String(id), topic);
  }
  const groups = new Map<string, string[]>();
  const assignments = new Map<string, { topic: string; score: number }>();

  for (const item of items) {
    const id = String(item.id);
    let topic = assigned.get(id);
    let score = 0;
    if (!topic) {
      if (!topup) continue;
      const [autoTopic, autoScore] = classifyText(item.title ?? '', bodyOf(item));
      topic = autoTopic;
      score = autoScore;
    }
    item.topic = topic;
    assignments.set(id, { topic, score });
    const bucket = groups.get(topic) ?? [];
    bucket.push(id);
    groups.set(topic, bucket);
  }

  const topics: TopicDraft[] = [...groups.entries()]
    .map(([name, ids]) => ({
      name,
      dir: name.includes('/') ? (name.split('/').pop() as string) : name,
      items: ids,
      kind: 'topic' as const,
    }))
    .sort((a, b) => {
      const leftSeries = a.name.startsWith(SERIES_TOPIC);
      const rightSeries = b.name.startsWith(SERIES_TOPIC);
      if (leftSeries !== rightSeries) return leftSeries ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  numberTopics(topics);
  return { topics, assignments };
}

/** 分类打分只看标题和前 6000 字正文，避免长文拖慢整体速度。 */
function bodyOf(item: ItemRecord): string {
  return plainText(item.bodyMd ?? '', 6000);
}
