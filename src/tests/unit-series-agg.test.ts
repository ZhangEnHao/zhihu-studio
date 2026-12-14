import assert from 'node:assert/strict';
import test from 'node:test';

import { SERIES_LABELS, type SeriesLabelCase } from './fixtures/numbered-series-labels.js';
import { aggregateSeries, seriesMatch } from '../host/book/series-agg.js';
import type { ItemRecord } from '../shared/contracts.js';

/** 把夹具条目变成 ItemRecord（id 取出处里的 item id，构造条目用序号补一个）。 */
function itemOf(entry: SeriesLabelCase, index: number): ItemRecord {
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
