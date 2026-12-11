/**
 * 内容类型与书名默认规则的单测。
 *
 * 锁住两件事：
 * 1. 内容类型口径对齐 zhihuhelp 的任务类型（回答 / 文章 / 混合）；
 * 2. 书名默认值是「（昵称）的知乎（回答合集 / 文章合集 / 文集）」，多种类型用「文集」。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CONTENT_TYPES,
  PENDING_CONTENT_TYPES,
  contentTypeId,
  contentTypeKinds,
  contentTypeLabel,
  contentTypeOf,
  contentTypeSuffix,
  defaultBookTitle,
  kindLabel,
  normalizeBookName,
  normalizeKinds,
} from '../shared/naming.js';

test('书名默认值：单一类型用合集，多种类型用文集', () => {
  assert.equal(defaultBookTitle('Solana', ['answer']), 'Solana的知乎回答合集');
  assert.equal(defaultBookTitle('Solana', ['article']), 'Solana的知乎文章合集');
  assert.equal(defaultBookTitle('Solana', ['answer', 'article']), 'Solana的知乎文集');
  // 顺序不影响（集合语义）
  assert.equal(defaultBookTitle('Solana', ['article', 'answer']), 'Solana的知乎文集');
});

test('书名默认值：昵称为空时用「知乎用户」兜底', () => {
  assert.equal(defaultBookTitle('', ['answer']), '知乎用户的知乎回答合集');
  assert.equal(defaultBookTitle(undefined, ['answer', 'article']), '知乎用户的知乎文集');
  assert.equal(defaultBookTitle('   ', ['article']), '知乎用户的知乎文章合集');
});

test('书名归一化：去掉《》与首尾空白，空值返回空串', () => {
  assert.equal(normalizeBookName('《我的文集》'), '我的文集');
  assert.equal(normalizeBookName('  我的文集  '), '我的文集');
  assert.equal(normalizeBookName(''), '');
  assert.equal(normalizeBookName(null), '');
  assert.equal(normalizeBookName(undefined), '');
});

test('内容类型：与 zhihuhelp 任务类型一一对应', () => {
  const labels = CONTENT_TYPES.map((option) => `${option.label}/${option.taskType}`);
  assert.deepEqual(labels, [
    '回答/用户的所有回答',
    '文章/用户发布的所有文章',
    '文集/混合类型（回答 + 文章）',
  ]);
  // 引擎暂未支持的类型只登记、不出现在可选列表里
  assert.ok(PENDING_CONTENT_TYPES.some((item) => item.taskType === '用户发布的所有想法'));
  assert.ok(!CONTENT_TYPES.some((option) => option.label === '想法'));
});

test('内容类型：kinds 与选项互转（含未知值归一化）', () => {
  assert.equal(contentTypeId(['answer']), 'answer');
  assert.equal(contentTypeId(['article']), 'article');
  assert.equal(contentTypeId(['answer', 'article']), 'mix');
  // 空 / 非法值回落成「回答 + 文章」= 文集
  assert.equal(contentTypeId([]), 'mix');
  assert.equal(contentTypeId(['pin']), 'mix');

  assert.deepEqual(contentTypeKinds('answer'), ['answer']);
  assert.deepEqual(contentTypeKinds('article'), ['article']);
  assert.deepEqual(contentTypeKinds('mix'), ['answer', 'article']);
  // 未知 id 回落默认
  assert.deepEqual(contentTypeKinds('nope'), ['answer', 'article']);
});

test('内容类型：徽标与书名后缀', () => {
  assert.equal(contentTypeLabel(['answer']), '回答');
  assert.equal(contentTypeLabel(['article']), '文章');
  assert.equal(contentTypeLabel(['answer', 'article']), '文集');
  assert.equal(contentTypeSuffix(['answer']), '回答合集');
  assert.equal(contentTypeSuffix(['article']), '文章合集');
  assert.equal(contentTypeSuffix(['answer', 'article']), '文集');
  assert.equal(contentTypeOf(['article']).id, 'article');
});

test('归一化 kinds：只留引擎支持的类型、去重、空则回落两类', () => {
  assert.deepEqual(normalizeKinds(['answer', 'answer']), ['answer']);
  assert.deepEqual(normalizeKinds(['answer', 'pin']), ['answer']);
  assert.deepEqual(normalizeKinds(['pin']), ['answer', 'article']);
  assert.deepEqual(normalizeKinds(undefined), ['answer', 'article']);
  assert.deepEqual(normalizeKinds([' article ', 'answer']), ['article', 'answer']);
});

test('kindLabel：常见内容类型的中文名', () => {
  assert.equal(kindLabel('answer'), '回答');
  assert.equal(kindLabel('article'), '文章');
  assert.equal(kindLabel('pin'), '想法');
  assert.equal(kindLabel('whatever'), 'whatever');
});
