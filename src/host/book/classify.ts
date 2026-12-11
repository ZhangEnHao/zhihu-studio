/**
 * 主题分类（规则式，不依赖大模型）。
 *
 * 规则与 zhihu-spyder 的 `classify.py` 等价：命中系列 → 系列专题；否则标题点名 →
 * 该主题；否则正文关键词反复出现且领先 → 该主题；否则「其他」。
 * 想更准就写分类表（`_taxonomy.json`）接管，未被覆盖的仍按规则补齐。
 *
 * 关键词表放在同一个文件里，替换分类策略时只改这一处，不影响抓取与排版。
 */
import type { ItemRecord } from '../../shared/contracts.js';
import { countOccurrences, plainText } from '../util/text.js';

export const OTHER_TOPIC = '其他';
export const SERIES_TOPIC = '系列专题';
export const MIN_SCORE = 6;

export const TOPIC_KEYWORDS: Array<[string, string[]]> = [
  [
    '科技与互联网',
    [
      '编程', '代码', '算法', '开源', '互联网', '程序员', '前端', '后端', '数据库',
      '服务器', '芯片', '人工智能', '大模型', '机器学习', '深度学习', '神经网络',
      '云计算', '操作系统', '编译器', '软件', '硬件', '手机', '电脑', '显卡',
      '苹果', '安卓', '微软', '谷歌', 'github', 'linux', 'python', 'javascript',
      '产品经理', '用户体验', '技术栈', '架构', '分布式', 'gpu', '算力',
    ],
  ],
  [
    '职场与成长',
    [
      '职场', '工作', '面试', '简历', '跳槽', '加班', '领导', '同事', '上司',
      '升职', '加薪', '薪资', '年终奖', '内卷', '打工', '求职', '应届', '实习',
      '裁员', '裸辞', '体制内', '考公', '国企', '外企', '副业', '成长', '自律',
    ],
  ],
  [
    '副业与赚钱',
    [
      '副业', '兼职', '赚钱', '挣够', '变现', '收入', '搞钱', '创业', '小生意',
      '自媒体', '公众号', '短视频', '直播带货', '带货', '电商', '淘宝', '拼多多',
      '闲鱼', '摆摊', '地摊', '回收', '废品', '纸壳', '货源', '进货', '供应链',
      '信息差', '睡后收入', '被动收入', '私域', '流量', '客单价', '利润', '毛利',
      '加盟', '跑腿', '接单', '外包', '自由职业',
    ],
  ],
  [
    '投资与财经',
    [
      '股票', '基金', '投资', '炒股', '财报', '估值', '分红', '市盈率', '牛市',
      '熊市', '债券', '利率', '通胀', '通缩', '经济', '房价', '理财', '保险',
      '资产', '复利', '仓位', '回撤', '上市公司', 'a股', '港股', '美股', '黄金',
    ],
  ],
  [
    '教育与学习',
    [
      '高考', '考研', '考博', '保研', '大学', '中学', '小学', '老师', '学生',
      '考试', '留学', '英语', '博士', '硕士', '论文', '导师', '学习方法',
      '知识付费', '阅读', '笔记', '学校', '教育', '刷题',
    ],
  ],
  [
    '生活与情感',
    [
      '结婚', '婚姻', '恋爱', '分手', '相亲', '家庭', '妻子', '丈夫', '孩子',
      '父母', '婆婆', '亲戚', '朋友', '爱情', '情绪', '孤独', '离婚', '育儿',
      '彩礼', '买房', '租房', '装修', '生活', '异地', '暗恋',
    ],
  ],
  [
    '社会与时事',
    [
      '社会', '政策', '法律', '新闻', '舆论', '城市', '农村', '医疗', '人口',
      '疫情', '政府', '公平', '阶层', '贫富', '移民', '户籍', '社保', '养老',
      '性别', '女权', '教育公平', '热度', '热搜', '时事',
    ],
  ],
  [
    '历史与人文',
    [
      '历史', '朝代', '唐朝', '宋朝', '明朝', '清朝', '民国', '春秋', '战国',
      '三国', '战争', '文化', '哲学', '宗教', '佛教', '儒家', '文学', '诗词',
      '诗人', '古迹', '博物馆', '考古', '欧洲', '罗马', '二战',
    ],
  ],
  [
    '健康与心理',
    [
      '健康', '医院', '医生', '疾病', '癌症', '手术', '药物', '心理', '抑郁',
      '焦虑', '情绪管理', '睡眠', '失眠', '减肥', '运动', '健身', '体检',
      '营养', '熬夜', '血压', '血糖', '免疫',
    ],
  ],
  [
    '影视与娱乐',
    [
      '电影', '电视剧', '综艺', '演唱会', '明星', '演员', '导演', '游戏',
      '电竞', '动漫', '动画', '音乐', '小说', '网文', '番剧', '喜剧', '剧情',
      '票房', 'up主', '视频', '直播',
    ],
  ],
  [
    '法律与维权',
    [
      '法律', '律师', '法条', '民法典', '刑法', '起诉', '应诉', '诉讼', '判决',
      '判刑', '法院', '法官', '合同', '违约', '违法', '犯罪', '罪名', '证据',
      '赔偿', '工伤', '劳动仲裁', '仲裁', '遗嘱', '继承', '公证', '借贷',
      '欠款', '债务', '诈骗', '侵权', '维权', '起诉状', '立案', '执行',
      '刑事责任', '民事责任', '派出所', '报警', '拘留', '取保',
    ],
  ],
];

const TOPIC_ORDER = TOPIC_KEYWORDS.map(([name]) => name);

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

export function angleScores(title: string, body: string): Record<string, number> {
  const scores: Record<string, number> = {};
  const head = title ?? '';
  const tail = (body ?? '').slice(0, 6000);
  for (const [name, keywords] of TOPIC_KEYWORDS) {
    scores[name] = hits(head, keywords, 12) * 3 + hits(tail, keywords, 8);
  }
  return scores;
}

/** 返回 [主题名, 分数]；不到门槛归「其他」。 */
export function classifyText(title: string, body: string, minScore = MIN_SCORE): [string, number] {
  const scores = angleScores(title, body);
  let bestName = OTHER_TOPIC;
  let bestScore = -1;
  for (const name of TOPIC_ORDER) {
    const score = scores[name] ?? 0;
    if (score > bestScore) {
      bestName = name;
      bestScore = score;
    }
  }
  if (bestScore < minScore) return [OTHER_TOPIC, Math.max(bestScore, 0)];
  return [bestName, bestScore];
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

/** 规则分类（等价于 classify.build_topics）。 */
export function buildTopics(items: ItemRecord[], minScore = MIN_SCORE): ClassifyResult {
  const seriesNames = detectSeries(items);
  const byTopic = new Map<string, string[]>();
  const seriesBucket = new Map<string, Array<[number | null, string]>>();
  const assignments = new Map<string, { topic: string; score: number; series?: string }>();

  for (const item of items) {
    const [name, number] = seriesMarker(item.title ?? '');
    if (name && seriesNames.has(name)) {
      const bucket = seriesBucket.get(name) ?? [];
      bucket.push([number, String(item.id)]);
      seriesBucket.set(name, bucket);
      item.series = name;
      item.seriesNo = number;
      // 系列内容也要有主题（数据浏览、索引、EPUB 章节页都靠它）
      item.topic = `${SERIES_TOPIC}/${name}`;
      assignments.set(String(item.id), { topic: item.topic, score: 0, series: name });
      continue;
    }
    const [topic, score] = classifyText(item.title ?? '', bodyOf(item), minScore);
    item.topic = topic;
    assignments.set(String(item.id), { topic, score });
    const bucket = byTopic.get(topic) ?? [];
    bucket.push(String(item.id));
    byTopic.set(topic, bucket);
  }

  const topics: TopicDraft[] = [];
  for (const [name, rows] of seriesBucket) {
    rows.sort((a, b) => {
      const left = a[0] ?? 999;
      const right = b[0] ?? 999;
      if (left !== right) return left - right;
      return a[1].localeCompare(b[1]);
    });
    topics.push({
      name: `${SERIES_TOPIC}/${name}`,
      dir: name,
      items: rows.map(([, id]) => id),
      kind: 'series',
    });
  }
  for (const [name, ids] of byTopic) {
    topics.push({ name, dir: name, items: ids, kind: 'topic' });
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
