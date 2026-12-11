/**
 * 排序：多规则、可升降序（对应 zhihuhelp 的「排序规则」能力，也覆盖 skill 的
 * `--sort likes|time` 与 `--flat`）。
 */
import type { ItemRecord, RankRow, SortRule } from '../../shared/contracts.js';
import { DEFAULT_SORT } from '../../shared/contracts.js';
import { stripExternalImages } from './markdown.js';
import type { TopicDraft } from './classify.js';

export { DEFAULT_SORT };

export function describeSort(rules: SortRule[]): string {
  const labels: Record<string, string> = {
    voteup: '赞同',
    createdAt: '发表时间',
    updatedAt: '更新时间',
    commentCount: '评论数',
    title: '标题',
  };
  if (!rules.length) return '保持抓取顺序';
  return rules
    .map((rule) => `${labels[rule.field] ?? rule.field}${rule.direction === 'desc' ? '降序' : '升序'}`)
    .join(' → ');
}

function compareField(a: ItemRecord, b: ItemRecord, rule: SortRule): number {
  const factor = rule.direction === 'desc' ? -1 : 1;
  switch (rule.field) {
    case 'title':
      return factor * (a.title ?? '').localeCompare(b.title ?? '', 'zh-Hans-CN');
    case 'updatedAt':
      return factor * ((a.updatedAt ?? 0) - (b.updatedAt ?? 0));
    case 'commentCount':
      return factor * ((a.commentCount ?? 0) - (b.commentCount ?? 0));
    case 'createdAt':
      return factor * ((a.createdAt ?? 0) - (b.createdAt ?? 0));
    case 'voteup':
    default:
      return factor * ((a.voteup ?? 0) - (b.voteup ?? 0));
  }
}

/** 多规则比较器；规则都相等时按 id 稳定排序（保证每次生成结果一致）。 */
export function makeComparator(rules: SortRule[]): (a: ItemRecord, b: ItemRecord) => number {
  const effective = rules.length ? rules : DEFAULT_SORT;
  return (a, b) => {
    for (const rule of effective) {
      const diff = compareField(a, b, rule);
      if (diff !== 0) return diff;
    }
    return String(a.id).localeCompare(String(b.id));
  };
}

/**
 * 主题的「呈现次序」：先实践类、再理论类、其他垫底。
 *
 * 理由：读者拿起一本集子，多半先想知道「怎么干活、怎么挣到钱」，
 * 再看「怎么想、怎么看世界」，剩下不好归类的（其他）放最后当附录，
 * 免得它占着卷首的位置却什么都没说。系列专题（同一系列的多篇）永远最前，
 * 因为它是一个整体，拆开或后置都会破坏阅读连续性。
 */
const PRACTICAL_KEYWORDS = [
  '副业', '赚钱', '投资', '财经', '职场', '成长', '科技', '互联网', '编程', '技术',
  '效率', '工具', '商业', '运营', '创业', '理财', '求职', '面试', '技能', '产品',
  '教育', '学习', '健康', '法律', '维权', '实用', '方法', '攻略', '指南',
];
const THEORY_KEYWORDS = [
  '思想', '哲学', '人文', '历史', '心理', '认知', '思维', '观念', '文化', '社会',
  '时事', '情感', '生活', '文学', '艺术', '理论', '读书', '原理', '本质', '人性',
  '影视', '娱乐', '电影', '音乐', '游戏',
];

/** 主题名 → 呈现分组：0 实践、1 理论、2 其他。 */
export function topicGroup(name: string): 0 | 1 | 2 {
  const text = (name ?? '').toLowerCase();
  if (!text.trim()) return 2;
  if (PRACTICAL_KEYWORDS.some((word) => text.includes(word))) return 0;
  if (THEORY_KEYWORDS.some((word) => text.includes(word))) return 1;
  return 2;
}

/** 主题内排序，并把主题按「系列优先 → 实践类 → 理论类 → 其他 → 篇数降序」重排编号。 */
export function sortTopics(
  topics: TopicDraft[],
  itemsById: Map<string, ItemRecord>,
  rules: SortRule[],
): TopicDraft[] {
  const comparator = makeComparator(rules);
  for (const topic of topics) {
    topic.items = topic.items
      .map((id) => itemsById.get(id))
      .filter((item): item is ItemRecord => Boolean(item))
      .sort(comparator)
      .map((item) => String(item.id));
  }
  topics.sort((a, b) => {
    // 1. 系列专题永远最前：它是一整组，后置会打断阅读
    if ((a.kind === 'series') !== (b.kind === 'series')) return a.kind === 'series' ? -1 : 1;
    // 2. 实践类 → 理论类 → 其他（其他必须垫底）
    const groupDiff = topicGroup(a.name) - topicGroup(b.name);
    if (groupDiff !== 0) return groupDiff;
    // 3. 同组内篇数多的靠前
    if (a.items.length !== b.items.length) return b.items.length - a.items.length;
    return a.name.localeCompare(b.name);
  });
  topics.forEach((topic, index) => {
    const bare = topic.dir.includes('_') ? topic.dir.split('_').slice(1).join('_') : topic.dir;
    topic.dir = `${String(index + 1).padStart(2, '0')}_${bare || topic.name}`;
  });
  return topics;
}

/** 全书排行（跨主题）。 */
export function buildRanking(
  items: ItemRecord[],
  rules: SortRule[],
  relPathById: Map<string, string>,
): RankRow[] {
  const comparator = makeComparator(rules);
  return [...items]
    .sort(comparator)
    .map((item, index) => ({
      rank: index + 1,
      id: String(item.id),
      title: item.title ?? '',
      kind: item.kind,
      voteup: Number(item.voteup ?? 0),
      comments: Number(item.commentCount ?? 0),
      commentsKept: Number(item.commentsKept ?? item.comments?.length ?? 0),
      createdAt: Number(item.createdAt ?? 0),
      relPath: relPathById.get(String(item.id)) ?? '',
    }));
}

/** 平铺模式：整本一个主题。 */
export function flatTopic(items: ItemRecord[], rules: SortRule[]): TopicDraft[] {
  const comparator = makeComparator(rules);
  const ids = [...items].sort(comparator).map((item) => String(item.id));
  return [{ name: '全部文章', dir: '01_全部文章', items: ids, kind: 'topic' }];
}

/** `--top N` 语义：只作用在回答/想法上，专栏文章体量小、全留。 */
export function applyTopLimit(items: ItemRecord[], top: number | null | undefined): ItemRecord[] {
  if (!top || top <= 0) return items;
  const answers = items.filter((item) => item.kind !== 'article');
  const articles = items.filter((item) => item.kind === 'article');
  answers.sort((a, b) => {
    const diff = Number(b.voteup ?? 0) - Number(a.voteup ?? 0);
    if (diff !== 0) return diff;
    return String(a.id).localeCompare(String(b.id));
  });
  return [...answers.slice(0, top), ...articles];
}

/** 生成条目正文（图片已替换成本地路径；没本地化的外部图片剔除）。 */
export function bodyWithLocalImages(
  bodyMd: string,
  imageMap: Record<string, string>,
  options: { keepImages: boolean },
): string {
  if (!options.keepImages) return '';
  let body = bodyMd ?? '';
  for (const [url, target] of Object.entries(imageMap)) {
    if (!url) continue;
    body = body.split(url).join(target);
  }
  for (const url of Object.keys(imageMap)) {
    void url;
  }
  return stripExternalImages(body);
}
