import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildFilename,
  cleanCommentText,
  dateString,
  formatBytes,
  formatDuration,
  imageFilename,
  msToDate,
  plainText,
  quoteMd,
  sanitizeComponent,
  stripBookMarks,
  timeString,
  truncate,
  yamlValue,
} from '../host/util/text.js';

test('sanitizeComponent：非法字符与长度', () => {
  assert.equal(sanitizeComponent('a/b:c*d?e"f<g>h|i'), 'a b c d e f g h i');
  assert.equal(sanitizeComponent('  前后有空格  '), '前后有空格');
  assert.equal(sanitizeComponent(''), '未命名');
  assert.equal(sanitizeComponent('x'.repeat(100), 10).length, 10);
});

test('日期与时间字符串：本地时区、毫秒/秒兼容', () => {
  const ms = new Date(2023, 3, 11, 9, 5).getTime();
  assert.equal(dateString(ms), '2023-04-11');
  assert.equal(timeString(ms), '2023-04-11 09:05');
  assert.equal(dateString(0), '0000-00-00');
  assert.equal(timeString(0), '');
  // 秒级时间戳也认
  assert.equal(dateString(Math.floor(ms / 1000)), '2023-04-11');
  assert.equal(msToDate(null), null);
});

test('buildFilename：日期前缀 + 重名补号', () => {
  const ms = new Date(2021, 5, 20, 6, 0).getTime();
  assert.equal(buildFilename(ms, '从摆摊开始'), '2021-06-20-从摆摊开始.md');
  const taken = new Set(['2021-06-20-从摆摊开始.md']);
  assert.equal(buildFilename(ms, '从摆摊开始', taken), '2021-06-20-从摆摊开始-2.md');
});

test('imageFilename：扩展名归一化', () => {
  assert.equal(imageFilename('9001', 1, 'https://pic1.zhimg.com/a.jpeg'), 'img-9001-01.jpg');
  assert.equal(imageFilename('9001', 12, 'https://pic1.zhimg.com/a.png?x=1'), 'img-9001-12.png');
  assert.equal(imageFilename('a/b', 1, 'https://pic1.zhimg.com/a'), 'img-ab-01.jpg');
});

test('cleanCommentText：表情还原成文字', () => {
  const text = '好 [[吃瓜]](https://pic1.zhimg.com/e.png) 啊 ![表情](https://pic1.zhimg.com/x.gif)';
  assert.equal(cleanCommentText(text), '好 [吃瓜] 啊');
});

test('plainText / quoteMd / yamlValue / stripBookMarks', () => {
  assert.equal(plainText('# 标题\n\n![图](https://a) 正文 [链接](https://b)'), '标题 正文 链接');
  assert.equal(quoteMd('一行\n\n二行'), '> 一行\n>\n> 二行');
  assert.equal(yamlValue('带"引号"和\\反斜杠'), '"带\\"引号\\"和\\\\反斜杠"');
  assert.equal(stripBookMarks('《书名》'), '书名');
});

test('格式化工具', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(15 * 1024 * 1024), '15 MB');
  assert.equal(formatDuration(1500), '1.5s');
  assert.equal(formatDuration(65000), '1m5s');
  assert.equal(truncate('abcdef', 3), 'abc…');
});
