import assert from 'node:assert/strict';
import test from 'node:test';

import { SERIES_LABELS, type SeriesLabelCase } from './fixtures/numbered-series-labels.js';
import { aggregateSeries, normalizeSeriesTitle, seriesMatch } from '../host/book/series-agg.js';
import { loadClassifyRules, resetClassifyRules, seriesMinCount } from '../host/book/classify.js';
import type { ItemRecord } from '../shared/contracts.js';

/** 把夹具条目变成 ItemRecord（id 取出处里的 item id，构造条目用序号补一个）。 */
function itemOf(entry: Pick<SeriesLabelCase, 'source' | 'title' | 'series' | 'key'>, index: number): ItemRecord {
  const id = entry.source === 'constructed' ? `c${index}` : (entry.source.split('#')[1] as string);
  return {
    id,
    kind: 'answer',
    title: entry.title,
    url: `https://www.zhihu.com/question/1/answer/${id}`,
    author: '作者',
    createdAt: 0,
    voteup: 0,
    commentCount: 0,
    bodyMd: '',
    images: [],
    fetchedAt: Date.now(),
  } as ItemRecord;
}

/** 取夹具里属于某个连载、且层级键深度为 depth 的那些条。 */
function labelled(series: string, depth?: number): SeriesLabelCase[] {
  return SERIES_LABELS.filter(
    (entry) => entry.series === series && (depth === undefined || (entry.key ?? []).length === depth),
  );
}

function itemsOf(entries: SeriesLabelCase[]): ItemRecord[] {
  return entries.map((entry, index) => itemOf(entry, index));
}

test('连载聚合：一级编号 XXX一 / XXX二 / XXX三 / XXX四 聚成一簇，且按序号排', () => {
  const entries = labelled('副业实验', 1);
  assert.equal(entries.length, 4, '夹具里应有一级编号的四篇');

  const clusters = aggregateSeries(itemsOf(entries), 3);
  assert.equal(clusters.size, 1, `应只聚出一簇，实际 ${clusters.size} 簇`);
  const cluster = [...clusters.values()][0];
  assert.equal(cluster?.name, '副业实验');
  assert.deepEqual(
    cluster?.members.map((member) => member.title),
    ['副业实验一、先算清楚账', '副业实验二、再谈进货', '副业实验三、最后说复购', '副业实验四'],
    '簇内成员应按序号从一到四',
  );
});

test('连载聚合：单篇也能认出序号，但 1 篇不成簇（回落题材分类）', () => {
  const [entry] = labelled('副业实验', 1);
  const match = seriesMatch((entry as SeriesLabelCase).title);
  assert.deepEqual(match, { name: '副业实验', key: [1] });

  const clusters = aggregateSeries(itemsOf([entry as SeriesLabelCase]), 3);
  assert.equal(clusters.size, 0, '只有 1 篇时不许单独成类');
});

test('连载聚合：两级编号 XXX三1 / XXX三2 解析成层级键，顺序是 三 < 三1 < 三2 < 四', () => {
  // 两级形态：三1 是「三」下面的第 1 篇。按字典序 "三2" < "四" 会有歧义，
  // 所以必须解析成数字层级键 [3,1] / [3,2] / [4]，再逐级比较整数。
  assert.deepEqual(seriesMatch('副业实验三1、先算平台费'), { name: '副业实验', key: [3, 1] });
  assert.deepEqual(seriesMatch('副业实验三2、再算物流费'), { name: '副业实验', key: [3, 2] });

  const entries = labelled('副业实验');
  assert.equal(entries.length, 6, '夹具里应有 副业实验 的六篇（一/二/三/三1/三2/四）');
  const clusters = aggregateSeries(itemsOf(entries), 3);
  assert.equal(clusters.size, 1);
  assert.deepEqual(
    [...clusters.values()][0]?.members.map((member) => member.title),
    [
      '副业实验一、先算清楚账',
      '副业实验二、再谈进货',
      '副业实验三、最后说复购',
      '副业实验三1、先算平台费',
      '副业实验三2、再算物流费',
      '副业实验四',
    ],
    '三1、三2 要排在 三 之后、四 之前',
  );
});

test('连载归一化：全角半角括号 / 中英文冒号 / 空格都归一', () => {
  // 归一化是识别的前置步骤：不先归一，同一连载会被拆成两簇
  assert.equal(normalizeSeriesTitle('副业实验三1（先算平台费）'), '副业实验三1(先算平台费)');
  assert.equal(normalizeSeriesTitle('副业实验三1：先算平台费'), '副业实验三1:先算平台费');
  assert.equal(normalizeSeriesTitle('副业实验 三1 、 先算平台费'), '副业实验三1、先算平台费');
  assert.equal(normalizeSeriesTitle('副业实验三2（再算物流费）'), '副业实验三2(再算物流费)');
});

test('连载归一化：括号写法混用不许把同一连载拆成两簇', () => {
  // 同一位作者手写全角 / 半角括号混用（真实归档里 知乎三部曲之二(1) 与 （2） 就是这种混用）
  const titles = ['（副业实验）一、先算清楚账', '(副业实验)二、再谈进货', '（副业实验）三、最后说复购'];
  const items = titles.map((title, index) => itemOf({ source: 'constructed', title, series: '（副业实验）' }, index));
  const clusters = aggregateSeries(items, 3);
  assert.equal(clusters.size, 1, `括号写法不同被拆成了 ${clusters.size} 簇`);
  const cluster = [...clusters.values()][0];
  assert.deepEqual(
    cluster?.members.map((member) => member.key),
    [[1], [2], [3]],
  );
});

test('连载聚合：日常序号词 问题一 / 方案二 / 第一 不许聚成连载', () => {
  // 用户点名的误合并：这些「一 / 二 / 三」是日常序号词，不是连载序号。
  // 每族给够 3 篇 —— 光靠「不足阈值」挡不住，必须是识别阶段就拒绝。
  const families = [
    ['问题一：为什么一上线就崩', '问题二：为什么第二天就没人来', '问题三：为什么没人复购'],
    ['方案二：先做流量再谈变现', '方案一：先把账算清楚', '方案三：先做内容再谈转化'],
    ['第一：先说结论', '第二：再说成本', '第三：最后总结'],
  ];
  for (const titles of families) {
    for (const title of titles) {
      assert.equal(seriesMatch(title), null, `「${title}」不该被认成连载`);
    }
    const items = titles.map((title, index) => itemOf({ source: 'constructed', title, series: null }, index));
    assert.equal(aggregateSeries(items, 3).size, 0, `「${titles[0]}」这一族不该聚成连载`);
  }

  // 反向对照：同样的形状，但前缀是真连载名时，必须照旧聚起来（防止把守卫写成「一律拒绝」）
  const real = ['副业复盘一、先算清楚账', '副业复盘二、再谈进货', '副业复盘三、最后说复购'];
  const clusters = aggregateSeries(real.map((title, index) => itemOf({ source: 'constructed', title, series: '副业复盘' }, index)), 3);
  assert.equal(clusters.size, 1);
});

test('连载识别：归档里真实的「之N」「第N回」「（第N天）」三种形态', () => {
  // 连载名用**原标题**（用户拍板）：全角标点保留，不归一成半角
  assert.deepEqual(seriesMatch('如果自媒体还能赚钱，那我就用100天做一次真实实验（第4天）'), {
    name: '如果自媒体还能赚钱，那我就用100天做一次真实实验',
    key: [4],
  });
  assert.deepEqual(seriesMatch('如果自媒体还能赚钱，那我就用100天做一次真实实验（第30天·月度复盘版）'), {
    name: '如果自媒体还能赚钱，那我就用100天做一次真实实验',
    key: [30],
  });
  assert.deepEqual(seriesMatch('《楼层的另一边》第十回：明知病在偏偏难医，空议一场场又散场'), {
    name: '楼层的另一边',
    key: [10],
  });
  assert.deepEqual(seriesMatch('《楼层的另一边》第十一回：新头目上任空有印，老蟑螂离心各谋生'), {
    name: '楼层的另一边',
    key: [11],
  });
  // 旧的之N 写法（unit-classify-order 里已有断言）必须继续认得出，名字剥掉书名号
  assert.deepEqual(seriesMatch('《副业笔记》之一：从摆摊开始'), { name: '副业笔记', key: [1] });
});

test('连载识别：之N 后面带括号小序号时算两级（知乎三部曲之二(1) / 之二（2））', () => {
  assert.deepEqual(seriesMatch('知乎三部曲之第一部，2026年年底了，我为什么推荐你做知乎'), {
    name: '知乎三部曲',
    key: [1],
  });
  // 括号里的小序号是「层级键的第二级」，不是前缀的一部分：
  // 若按「前缀更长的胜」把 之二 吸进名字，这三篇会被拆成 1 篇 + 2 篇，
  // 两簇都不够阈值，整个连载就没了（实验测出来的结论）
  assert.deepEqual(seriesMatch('知乎三部曲之二(1)，知乎到底怎么做。'), { name: '知乎三部曲', key: [2, 1] });
  assert.deepEqual(seriesMatch('知乎三部曲之二（2），知乎到底怎么做'), { name: '知乎三部曲', key: [2, 2] });
});

test('夹具全量：50 条人工标注全部兑现', () => {
  // 逐条核对人工标注：属于哪个连载、层级键是多少。
  // absorbed 的成员（开篇这类）标题里没有序号，seriesMatch 认不出它们，
  // 它们是靠「同前缀」被并进簇的，所以只在成簇结果里核对。
  for (const entry of SERIES_LABELS) {
    const match = seriesMatch(entry.title);
    if (entry.series === null) {
      assert.equal(match, null, `「${entry.title}」标注为不属于任何连载，实际 ${JSON.stringify(match)}`);
      continue;
    }
    if (entry.absorbed) continue;
    assert.equal(match?.name, entry.series, `「${entry.title}」连载名不对`);
    assert.deepEqual(match?.key, entry.key, `「${entry.title}」层级键不对`);
  }

  // 成簇结果：只有标注过的四个连载，成员数也要对
  const clusters = aggregateSeries(SERIES_LABELS.map(itemOf), 3);
  const summary = [...clusters.values()]
    .map((cluster) => `${cluster.name}:${cluster.members.length}`)
    .sort();
  assert.deepEqual(summary, [
    `副业实验:6`,
    `如果自媒体还能赚钱，那我就用100天做一次真实实验:13`,
    `楼层的另一边:6`,
    `知乎三部曲:3`,
  ]);
  // 开篇（无序号那篇）真的进了簇，而且排最前
  const journal = clusters.get('如果自媒体还能赚钱，那我就用100天做一次真实实验');
  assert.equal(journal?.members[0]?.title, '如果自媒体还能赚钱，那我就用100天做一次真实实验', '开篇应排第一');
});

test('连载阈值是规则文件里的数据：默认 3 篇，2 篇不算连载，1 篇永远不算', () => {
  resetClassifyRules();
  const rules = loadClassifyRules();
  assert.equal(seriesMinCount(rules), 3, '默认阈值应为 3 篇');

  // 覆盖成 2 篇：同样的两篇就该成连载了（证明阈值真的从规则里读）
  const two = [
    itemOf({ source: 'constructed', title: '旧城记事一、搬家', series: '旧城记事', key: [1] }, 0),
    itemOf({ source: 'constructed', title: '旧城记事二、邻居', series: '旧城记事', key: [2] }, 1),
  ];
  assert.equal(aggregateSeries(two, 3).size, 0, '3 篇门槛下，两篇不成连载');
  assert.equal(aggregateSeries(two, 2).size, 1, '2 篇门槛下，两篇成连载');

  // 只有 1 篇时必须回落题材分类 —— 阈值再低也不许单独成类
  const one = [itemOf({ source: 'constructed', title: '旧城记事一、搬家', series: '旧城记事', key: [1] }, 0)];
  assert.equal(aggregateSeries(one, 1).size, 0, '只有 1 篇时，阈值给 1 也不许成簇');
  assert.equal(seriesMinCount({ ...rules, series: { minCount: 1 } }), 2, '规则里写 1 也要抬到 2');
});

// ---------------------------------------------------------------- 没序号但同前缀的并进连载（用户拍板）
const JOURNAL = '如果自媒体还能赚钱，那我就用100天做一次真实实验';

test('连载聚合：没序号的开篇 / 番外也并进连载，开篇排最前、番外排最后', () => {
  const titles = [
    '如果自媒体还能赚钱，那我就用100天做一次真实实验（第4天）',
    '如果自媒体还能赚钱，那我就用100天做一次真实实验',
    '如果自媒体还能赚钱，那我就用100天做一次真实实验（第5天）',
    '如果自媒体还能赚钱，那我就用100天做一次真实实验（第6天）',
    '如果自媒体还能赚钱，那我就用100天做一次真实实验（番外）',
  ];
  const items = titles.map((title, index) => itemOf({ source: 'constructed', title, series: JOURNAL }, index));
  const clusters = aggregateSeries(items, 3);
  assert.equal(clusters.size, 1, `应只有一簇，实际 ${clusters.size}`);
  const cluster = [...clusters.values()][0];
  assert.deepEqual(
    cluster?.members.map((member) => member.title),
    [titles[1], titles[0], titles[2], titles[3], titles[4]],
    '开篇（无序号）排最前，番外（无序号）排最后',
  );
  // 开篇自己没有序号：seriesMatch 认不出它，它是被「同前缀」并进去的
  assert.equal(seriesMatch(titles[1] as string), null);

  // 前缀相同但后面跟的不是短括号后缀的，不许并（防止把顺嘴提到的标题吸进来）
  const intruder = '如果自媒体还能赚钱，那我就用100天做一次真实实验的另一面';
  const withIntruder = aggregateSeries(
    [...titles.slice(0, 4), intruder].map((title, index) => itemOf({ source: 'constructed', title, series: JOURNAL }, index)),
    3,
  );
  assert.equal(withIntruder.get(JOURNAL)?.members.length, 4, '同前缀但带长尾的标题不许被吸进连载（4 = 三篇有编号 + 开篇）');
  const intruderMembers = withIntruder.get(JOURNAL)?.members.map((member) => member.title) ?? [];
  assert.ok(!intruderMembers.includes(intruder), '带长尾的标题不该出现在成员里');
});
test('连载名用原标题：全角标点保留；成员写法全半角不一仍聚成一簇', () => {
  // 显示名保留原标题里的全角标点（目录名里看到「，」是预期行为）
  assert.deepEqual(seriesMatch('如果自媒体还能赚钱，那我就用100天做一次真实实验（第4天）'), {
    name: '如果自媒体还能赚钱，那我就用100天做一次真实实验',
    key: [4],
  });

  // 同一连载、三篇名字里逗号写法不一（全角 / 半角 / 全角）：
  // 成簇靠归一化（不拆簇），显示名取排序第一篇（key 最小）的原名
  const items = [
    '人生，下半场一、开场',
    '人生,下半场二、中场',
    '人生，下半场三、终场',
  ].map((title, index) => itemOf({ source: 'constructed', title, series: '人生，下半场' }, index));
  const clusters = aggregateSeries(items, 3);
  assert.equal(clusters.size, 1, '归一化保证不因标点写法不同拆成两簇');
  const cluster = [...clusters.values()][0];
  assert.equal(cluster?.name, '人生，下半场', '显示名取排序第一篇的原名（全角逗号）');
});