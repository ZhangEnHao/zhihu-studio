#!/usr/bin/env node
/**
 * 连载聚合实验台：拿用户真实归档量一量阈值与误合并。
 *
 * 用法：node scripts/series-lab.mjs [--min 2,3,4] [--verbose]
 *
 * 为什么要有这个东西：阈值取几、哪些写法要归一、层级键怎么编，这些不靠拍脑袋，
 * 靠在这份真实数据上把每一簇都打出来看。判定标准是「凑够阈值的簇里有没有假的」。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { aggregateSeries, seriesMatch, compareSeriesKey } from '../dist/host/book/series-agg.js';

const args = process.argv.slice(2);
const minArg = args.includes('--min') ? args[args.indexOf('--min') + 1] : '2,3,4';
const verbose = args.includes('--verbose');
const thresholds = minArg.split(',').map((value) => Number(value.trim())).filter((value) => value >= 2);

const outputRoot = path.join(
  process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'),
  'zhihu-studio',
  'output',
);

function loadBooks() {
  if (!fs.existsSync(outputRoot)) return [];
  const books = [];
  for (const name of fs.readdirSync(outputRoot)) {
    const indexFile = path.join(outputRoot, name, '_store', 'index.json');
    if (!fs.existsSync(indexFile)) continue;
    const items = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    if (!Array.isArray(items) || !items.length) continue;
    books.push({ name, items });
  }
  return books;
}

const books = loadBooks();
if (!books.length) {
  console.log(`没有找到归档：${outputRoot}`);
  process.exit(0);
}

console.log(`归档：${outputRoot}`);
console.log(`书 ${books.length} 本，条目 ${books.reduce((sum, book) => sum + book.items.length, 0)} 条\n`);

// 1) 单篇识别率：有多少标题被认成某连载的第几篇
for (const book of books) {
  const matched = book.items.filter((item) => seriesMatch(item.title ?? ''));
  console.log(
    `${book.name.padEnd(10)} ${String(book.items.length).padStart(4)} 条，能认出序号的 ${String(matched.length).padStart(3)} 条`,
  );
}

// 2) 各阈值下的簇：这是「取几」的实验依据
for (const minCount of thresholds) {
  console.log(`\n================ 阈值 ${minCount} ================`);
  let totalClusters = 0;
  let totalMembers = 0;
  for (const book of books) {
    const clusters = aggregateSeries(book.items, minCount);
    if (!clusters.size) continue;
    const absorbed = [...clusters.values()].reduce((sum, cluster) => sum + cluster.members.length, 0);
    totalClusters += clusters.size;
    totalMembers += absorbed;
    console.log(`\n【${book.name}】${clusters.size} 簇，收进 ${absorbed}/${book.items.length} 条`);
    for (const cluster of [...clusters.values()].sort((a, b) => b.members.length - a.members.length)) {
      const keys = cluster.members.map((member) => member.key);
      const span = `${JSON.stringify(keys[0])} … ${JSON.stringify(keys[keys.length - 1])}`;
      console.log(`  · ${cluster.members.length} 篇  「${cluster.name}」  键 ${span}`);
      if (!verbose) continue;
      for (const member of cluster.members.slice(0, 6)) console.log(`        ${JSON.stringify(member.key)} ${member.title}`);
      if (cluster.members.length > 6) console.log(`        … 其余 ${cluster.members.length - 6} 篇`);
    }
  }
  console.log(`\n阈值 ${minCount} 合计：${totalClusters} 簇，收进 ${totalMembers} 条`);
}

// 3) 层级键是不是真的按数字比（而不是字典序）
console.log('\n================ 层级键比较 ================');
const pairs = [
  [[3, 1], [3, 2]],
  [[3, 2], [4]],
  [[3], [3, 1]],
  [[10], [9]],
  [[2, 10], [2, 9]],
];
for (const [left, right] of pairs) {
  const result = compareSeriesKey(left, right);
  console.log(`${JSON.stringify(left)} vs ${JSON.stringify(right)} → ${result < 0 ? '<' : result > 0 ? '>' : '='}`);
}
