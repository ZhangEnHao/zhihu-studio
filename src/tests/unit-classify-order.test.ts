import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  applyTaxonomy,
  buildTopics,
  classifyText,
  detectSeries,
  loadClassifyRules,
  parseTaxonomy,
  resetClassifyRules,
  seriesMarker,
  topicNames,
  SERIES_TOPIC,
} from '../host/book/classify.js';
import {
  applyTopLimit,
  buildRanking,
  DEFAULT_SORT,
  makeComparator,
  sortTopics,
  topicGroup,
  flatTopic,
} from '../host/book/order.js';
import { dedupeItems } from '../host/book/dedupe.js';
import type { ItemRecord } from '../shared/contracts.js';

function item(patch: Partial<ItemRecord> & { id: string }): ItemRecord {
  return {
    kind: 'answer',
    title: '',
    url: `https://www.zhihu.com/question/1/answer/${patch.id}`,
    author: '作者',
    createdAt: 0,
    voteup: 0,
    commentCount: 0,
    bodyMd: '',
    images: [],
    fetchedAt: Date.now(),
    ...patch,
  } as ItemRecord;
}

test('关键词分类：命中主题', () => {
  const [topic, score] = classifyText(
    '前端工程化解决了什么问题',
    '前端 组件 算法 开源 数据库 服务器 编译器 架构 都是工程化要处理的东西',
  );
  assert.equal(topic, '科技与互联网');
  assert.ok(score >= 6, `分数 ${score} 应该达到门槛`);
});

test('关键词分类：不够门槛归「其他」', () => {
  const [topic] = classifyText('随便写写', '今天天气不错，出门走了走。');
  assert.equal(topic, '其他');
});

test('压缩「其他」：情感/口语类提问不再掉进兜底分类', () => {
  // 这些都是真实知乎标题，过去因为词表只收书面词而整批归「其他」
  const cases: Array<[string, string]> = [
    ['为什么现在的女生都不太想结婚了？', '生活与情感'],
    ['女生为什么最喜欢那种伤害她的渣男？', '生活与情感'],
    ['对已婚男人有点上头怎么办?', '生活与情感'],
    ['什么样的身材才是好身材？', '健康与心理'],
    ['知乎上发布的回答会遭到限流吗？', '科技与互联网'],
    ['2026 年央视春晚中有哪些亮点？', '影视与娱乐'],
    ['各位都是怎么度过人生的至暗时刻的？', '生活与情感'],
  ];
  for (const [title, expected] of cases) {
    const [topic] = classifyText(title, '');
    assert.equal(topic, expected, `「${title}」应归 ${expected}，实际 ${topic}`);
  }
});

test('压缩「其他」：泛词噪声仍然进「其他」，不被硬塞', () => {
  // 只沾到「喜欢」「动物」这类到处都有的词，不该被强行归类
  const [topic] = classifyText('你们最丢人的事情是什么?', '');
  assert.equal(topic, '其他');
});

test('强信号词在标题里能压过泛词', () => {
  // 「中年」是泛词，「情劫」是强信号：应当归情感而不是职场
  const [topic] = classifyText('人到中年，怎么度情劫？', '');
  assert.equal(topic, '生活与情感');
});

test('分类规则是本项目的数据文件：能加载、能覆盖、缺文件不炸', () => {
  resetClassifyRules();
  const rules = loadClassifyRules();
  assert.ok(rules.topics.length >= 10, `规则里应有足够多的主题，实际 ${rules.topics.length}`);
  assert.ok(rules.topics.some((topic) => topic.name === '生活与情感'));
  assert.ok(rules.strongKeywords.length > 0, '应有强信号词表');
  assert.ok(rules.minScore >= 0, '应有 minScore');

  // 工作区覆盖：改名一个主题 + 新增一个主题，立即可用
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'classify-rules-'));
  try {
    const override = path.join(dir, '_classify_rules.json');
    fs.writeFileSync(
      override,
      JSON.stringify({
        ...rules,
        topics: [
          ...rules.topics.filter((topic) => topic.name !== '科技与互联网'),
          { name: '平台机制', keywords: ['限流', '账号'] },
        ],
      }),
      'utf8',
    );
    resetClassifyRules();
    const custom = loadClassifyRules(override);
    assert.ok(topicNames(custom).includes('平台机制'), '覆盖规则应生效');
    const [topic] = classifyText('知乎上发布的回答会遭到限流吗？', '', undefined, custom);
    assert.equal(topic, '平台机制');
  } finally {
    resetClassifyRules();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('默认排序：评论数降序 → 点赞降序', () => {
  assert.deepEqual(DEFAULT_SORT, [
    { field: 'commentCount', direction: 'desc' },
    { field: 'voteup', direction: 'desc' },
  ]);
  // 评论多的排前面，即使点赞更少
  const a = item({ id: 'a', commentCount: 50, voteup: 10 });
  const b = item({ id: 'b', commentCount: 5, voteup: 900 });
  const sorted = [a, b].sort(makeComparator(DEFAULT_SORT));
  assert.deepEqual(sorted.map((entry) => entry.id), ['a', 'b'], '评论数优先');
  // 评论数相同才看点赞
  const c = item({ id: 'c', commentCount: 5, voteup: 100 });
  const d = item({ id: 'd', commentCount: 5, voteup: 900 });
  assert.deepEqual([c, d].sort(makeComparator(DEFAULT_SORT)).map((entry) => entry.id), ['d', 'c']);
});

test('系列识别：书名号重复 / 之N / （N）', () => {
  // 与技能实现一致：系列名会剥掉《》书名号
  assert.deepEqual(seriesMarker('《副业笔记》之一：从摆摊开始'), ['副业笔记', 1]);
  assert.deepEqual(seriesMarker('副业笔记之三'), ['副业笔记', 3]);
  assert.deepEqual(seriesMarker('复盘（2）'), ['复盘', 2]);
  assert.deepEqual(seriesMarker('系列之十'), ['系列', 10]);
  const series = detectSeries([
    item({ id: '1', title: '副业笔记之一' }),
    item({ id: '2', title: '副业笔记之二' }),
    item({ id: '3', title: '副业笔记之三' }),
  ]);
  assert.equal(series.has('副业笔记'), true);
});

test('buildTopics：系列主题排在最前，篇数降序', () => {
  const items = [
    item({ id: '1', title: '副业笔记之一：摆摊', bodyMd: '摆摊 收入 副业' }),
    item({ id: '2', title: '副业笔记之二：供应链', bodyMd: '进货 供应链 副业' }),
    item({ id: '3', title: '副业笔记之三：算账', bodyMd: '利润 收入 副业' }),
    item({ id: '4', title: '前端构建', bodyMd: '前端 构建 缓存 组件 模块化' }),
  ];
  const result = buildTopics(items);
  assert.equal(result.topics[0]?.kind, 'series');
  assert.equal(result.topics[0]?.name, `${SERIES_TOPIC}/副业笔记`);
  assert.equal(result.topics[0]?.items.length, 3);
  assert.match(result.topics[0]?.dir ?? '', /^01_/);
});

test('分类表接管：未覆盖的用规则补齐', () => {
  const items = [
    item({ id: '1', title: 'A', bodyMd: '前端 组件' }),
    item({ id: '2', title: 'B', bodyMd: '随便写写' }),
  ];
  const taxonomy = parseTaxonomy({ 我的主题: ['1'] });
  const applied = applyTaxonomy(items, taxonomy, true);
  assert.equal(applied.topics.length, 2);
  assert.deepEqual(
    applied.topics.map((topic) => `${topic.name}:${topic.items.join(',')}`).sort(),
    ['其他:2', '我的主题:1'],
  );
});

test('分类表两种写法都认', () => {
  assert.deepEqual(parseTaxonomy({ 主题A: ['1', '2'] }), { 主题A: ['1', '2'] });
  assert.deepEqual(parseTaxonomy({ 1: '主题A', 2: '主题A' }), { 主题A: ['1', '2'] });
  assert.deepEqual(parseTaxonomy({ _meta: { note: 'x' }, 主题A: ['1'] }), { 主题A: ['1'] });
});

test('排序：多规则依次比较 + 稳定兜底', () => {
  const a = item({ id: 'a', voteup: 10, createdAt: 100 });
  const b = item({ id: 'b', voteup: 10, createdAt: 200 });
  const c = item({ id: 'c', voteup: 30, createdAt: 50 });
  const sorted = [a, b, c].sort(
    makeComparator([
      { field: 'voteup', direction: 'desc' },
      { field: 'createdAt', direction: 'desc' },
    ]),
  );
  assert.deepEqual(sorted.map((entry) => entry.id), ['c', 'b', 'a']);
  const ascending = [a, b, c].sort(makeComparator([{ field: 'voteup', direction: 'asc' }]));
  assert.deepEqual(ascending.map((entry) => entry.id), ['a', 'b', 'c']);
});

test('sortTopics 给主题重新编号', () => {
  const items = new Map([
    ['1', item({ id: '1', voteup: 5 })],
    ['2', item({ id: '2', voteup: 9 })],
  ]);
  const topics = sortTopics(
    [
      { name: '甲', dir: '01_甲', items: ['1'], kind: 'topic' },
      { name: '乙', dir: '02_乙', items: ['2'], kind: 'topic' },
    ],
    items,
    [{ field: 'voteup', direction: 'desc' }],
  );
  assert.deepEqual(topics.map((topic) => topic.dir), ['01_甲', '02_乙']);
});

test('sortTopics：实践类在前、理论类在后、其他垫底', () => {
  const items = new Map<string, ReturnType<typeof item>>([
    ['1', item({ id: '1', voteup: 1 })],
    ['2', item({ id: '2', voteup: 2 })],
    ['3', item({ id: '3', voteup: 3 })],
    ['4', item({ id: '4', voteup: 4 })],
  ]);
  const topics = sortTopics(
    [
      { name: '其他', dir: '01_其他', items: ['1', '2', '3', '4'], kind: 'topic' },
      { name: '生活与情感', dir: '02_生活与情感', items: ['3'], kind: 'topic' },
      { name: '副业与赚钱', dir: '03_副业与赚钱', items: ['4'], kind: 'topic' },
    ],
    items,
    [{ field: 'voteup', direction: 'desc' }],
  );
  // 其他带着 4 篇也不许排前面：实践类 → 理论类 → 其他
  assert.deepEqual(
    topics.map((topic) => topic.name),
    ['副业与赚钱', '生活与情感', '其他'],
  );
  assert.deepEqual(
    topics.map((topic) => topic.dir),
    ['01_副业与赚钱', '02_生活与情感', '03_其他'],
  );
});

test('topicGroup：实践 / 理论 / 其他', () => {
  assert.equal(topicGroup('副业与赚钱'), 0);
  assert.equal(topicGroup('职场与成长'), 0);
  assert.equal(topicGroup('投资与财经'), 0);
  assert.equal(topicGroup('健康与心理'), 0, '看病/睡眠/减肥是行动类');
  assert.equal(topicGroup('生活与情感'), 1);
  assert.equal(topicGroup('历史与人文'), 1);
  assert.equal(topicGroup('影视与娱乐'), 1, '文化议题不算「其他」');
  assert.equal(topicGroup('其他'), 2);
  assert.equal(topicGroup(''), 2);
});


test('buildRanking 生成全书排行', () => {
  const items = [item({ id: '1', voteup: 5, title: 'A' }), item({ id: '2', voteup: 9, title: 'B' })];
  const ranking = buildRanking(items, [{ field: 'voteup', direction: 'desc' }], new Map([['2', 'x.md']]));
  assert.equal(ranking[0]?.id, '2');
  assert.equal(ranking[0]?.rank, 1);
  assert.equal(ranking[0]?.relPath, 'x.md');
});

test('flatTopic：整本一个主题', () => {
  const topics = flatTopic([item({ id: '1', voteup: 1 }), item({ id: '2', voteup: 9 })], [
    { field: 'voteup', direction: 'desc' },
  ]);
  assert.equal(topics.length, 1);
  assert.deepEqual(topics[0]?.items, ['2', '1']);
});

test('applyTopLimit：文章不占名额', () => {
  const items = [
    item({ id: 'a1', voteup: 100 }),
    item({ id: 'a2', voteup: 50 }),
    item({ id: 'a3', voteup: 10 }),
    item({ id: 'p1', kind: 'article', voteup: 0 }),
  ];
  const kept = applyTopLimit(items, 2);
  assert.deepEqual(kept.map((entry) => entry.id).sort(), ['a1', 'a2', 'p1']);
});

test('除重：正文完全相同留赞同高的', () => {
  const body = '这是一段足够长的正文，用来测试指纹判重。'.repeat(6);
  const result = dedupeItems([
    item({ id: '1', kind: 'answer', voteup: 10, bodyMd: body, title: '回答版' }),
    item({ id: '2', kind: 'article', voteup: 30, bodyMd: body, title: '专栏版' }),
  ]);
  assert.equal(result.kept.length, 1);
  assert.equal(result.kept[0]?.id, '2');
  assert.equal(result.dropped[0]?.reason, '正文完全相同');
});

test('除重：开头 300 字相同也算重复', () => {
  // 正文要明显长于 300 字，差异点才会落在前缀之外
  const prefix = '开头部分完全相同，只是结尾稍微改了一点。'.repeat(30);
  const result = dedupeItems([
    item({ id: '1', voteup: 10, bodyMd: `${prefix}结尾 A` }),
    item({ id: '2', voteup: 5, bodyMd: `${prefix}结尾 B（改过）` }),
  ]);
  assert.equal(result.kept.length, 1);
  assert.equal(result.dropped[0]?.reason, '开头 300 字相同');
});

test('除重：票数相同优先保留专栏原文', () => {
  const body = '同样长度的正文内容，用来验证平票时的偏好。'.repeat(6);
  const result = dedupeItems([
    item({ id: '1', kind: 'answer', voteup: 7, bodyMd: body }),
    item({ id: '2', kind: 'article', voteup: 7, bodyMd: body }),
  ]);
  assert.equal(result.kept[0]?.kind, 'article');
});

test('除重：短正文与占位正文不参与判重', () => {
  const result = dedupeItems([
    item({ id: '1', bodyMd: '（正文未能抓取，请打开原文链接查看）' }),
    item({ id: '2', bodyMd: '（正文未能抓取，请打开原文链接查看）' }),
    item({ id: '3', bodyMd: '短' }),
    item({ id: '4', bodyMd: '短' }),
  ]);
  assert.equal(result.kept.length, 4);
  assert.equal(result.dropped.length, 0);
});

// ---------------------------------------------------------------- 前置聚合（连载先于题材分类）
const JOURNAL = '如果自媒体还能赚钱，那我就用100天做一次真实实验';

test('buildTopics：连载先于关键词规则生效，进了连载就不再进题材分类', () => {
  // 标题里全是「副业 / 自媒体 / 赚钱」这些题材词，但它们其实是同一个连载
  const items = [
    item({ id: '1', title: '如果自媒体还能赚钱，那我就用100天做一次真实实验（第4天）', bodyMd: '副业 赚钱 自媒体' }),
    item({ id: '2', title: '如果自媒体还能赚钱，那我就用100天做一次真实实验（第5天）', bodyMd: '副业 赚钱 自媒体' }),
    item({ id: '3', title: '如果自媒体还能赚钱，那我就用100天做一次真实实验（第6天）', bodyMd: '副业 赚钱 自媒体' }),
    item({ id: '4', title: '前端构建', bodyMd: '前端 构建 缓存 组件 模块化' }),
  ];
  const result = buildTopics(items);

  const series = result.topics.filter((topic) => topic.kind === 'series');
  assert.equal(series.length, 1, `应只有一簇连载，实际 ${series.length}`);
  assert.equal(series[0]?.name, `${SERIES_TOPIC}/${JOURNAL}`);
  assert.deepEqual(series[0]?.items, ['1', '2', '3'], '簇内按序号排');

  // 进了连载就不再进题材分类：三篇都不许出现在题材主题里
  const topicItems = result.topics.filter((topic) => topic.kind === 'topic').flatMap((topic) => topic.items);
  assert.deepEqual(topicItems, ['4'], `题材分类里只该剩非连载那篇，实际 ${topicItems.join(',')}`);

  // 但每篇仍要有 topic（数据浏览、索引、EPUB 章节页都靠它）
  assert.equal(items[0]?.topic, `${SERIES_TOPIC}/${JOURNAL}`);
  assert.equal(items[0]?.series, JOURNAL);
});

test('buildTopics：连载名与主题名撞名时，连载优先、主题名让路', () => {
  const items = [
    item({ id: '1', title: '副业与赚钱一、先算清楚账', bodyMd: '副业 赚钱 收入' }),
    item({ id: '2', title: '副业与赚钱二、再谈进货', bodyMd: '副业 赚钱 收入' }),
    item({ id: '3', title: '副业与赚钱三、最后说复购', bodyMd: '副业 赚钱 收入' }),
    item({ id: '4', title: '摆摊卖了三个月，收入够付房租吗？', bodyMd: '摆摊 副业 收入 利润' }),
  ];
  const result = buildTopics(items);
  const names = result.topics.map((topic) => topic.name);
  const seriesName = `${SERIES_TOPIC}/副业与赚钱`;
  assert.ok(names.includes(seriesName), `应有一个连载叫 ${seriesName}，实际 ${names.join(' / ')}`);
  // 题材那个「副业与赚钱」必须让路，否则目录里两处同名，用户分不清
  assert.ok(!names.includes('副业与赚钱'), `题材分类不该还叫原名，实际 ${names.join(' / ')}`);
  assert.ok(
    names.some((name) => name.startsWith('副业与赚钱')),
    '题材分类应保留可读的名字，只加区分后缀',
  );
  // 目录名不许撞车
  const dirs = result.topics.map((topic) => topic.dir);
  assert.equal(new Set(dirs).size, dirs.length, `目录名重复：${dirs.join(',')}`);
});
test('buildTopics：重跑与顺序变化都不许让连载名 / 成员漂移', () => {
  const items = [
    item({ id: '1', title: '如果自媒体还能赚钱，那我就用100天做一次真实实验（第4天）', bodyMd: '副业 赚钱' }),
    item({ id: '2', title: '如果自媒体还能赚钱，那我就用100天做一次真实实验（第5天）', bodyMd: '副业 赚钱' }),
    item({ id: '3', title: '如果自媒体还能赚钱，那我就用100天做一次真实实验（第6天）', bodyMd: '副业 赚钱' }),
    item({ id: '4', title: '前端构建', bodyMd: '前端 构建 缓存 组件' }),
  ];
  const signature = (list: ReturnType<typeof item>[]) => {
    const result = buildTopics(list.map((entry) => ({ ...entry })));
    return result.topics.map((topic) => `${topic.kind}|${topic.name}|${topic.dir}|${[...topic.items].sort().join(',')}`);
  };

  const first = signature(items);
  // 1) 重跑幂等
  assert.deepEqual(signature(items), first, '同样的内容重跑，分类必须一模一样');
  // 2) 与输入顺序无关（抓取顺序会变，分类不能跟着变）
  assert.deepEqual(signature([...items].reverse()), first, '条目顺序反转后结果必须相同');
  // 3) 新增一篇同日更：老成员不许被改名或挤出去
  const extra = { ...items[0], id: '999', title: '如果自媒体还能赚钱，那我就用100天做一次真实实验（第97天）' } as ReturnType<typeof item>;
  const grown = signature([...items, extra]);
  const seriesBefore = first.find((line) => line.startsWith('series|'));
  const seriesAfter = grown.find((line) => line.startsWith('series|'));
  assert.equal(seriesAfter?.split('|')[1], seriesBefore?.split('|')[1], '连载名不许漂移');
  assert.equal(seriesAfter?.split('|')[3], '1,2,3,999', '原成员都在，新成员进同一簇');
});