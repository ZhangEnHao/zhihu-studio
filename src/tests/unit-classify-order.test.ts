import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyTaxonomy,
  buildTopics,
  classifyText,
  detectSeries,
  parseTaxonomy,
  seriesMarker,
  SERIES_TOPIC,
} from '../host/book/classify.js';
import { applyTopLimit, buildRanking, makeComparator, sortTopics, flatTopic } from '../host/book/order.js';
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
