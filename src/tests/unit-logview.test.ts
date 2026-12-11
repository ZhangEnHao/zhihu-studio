/**
 * 日志界面逻辑 + 布局不变量测试。
 *
 * 为什么用「CSS 不变量」而不是浏览器截图：
 * 这条需求的原病灶是「日志列表用像素高度把整个窗口撑高，工具栏被挤到可视区外」。
 * 只要把导致它的结构约束固定住（高度锁死 + min-height:0 链条 + 列表内部滚动 +
 * 工具栏独立行），就不会复发；而这类约束完全可以用静态断言守住。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  countByLevel,
  filterEntries,
  matchesFilter,
  shouldFollow,
  trimLogs,
  visibleRange,
} from '../web/components/logmath.js';
import type { LogEntry } from '../shared/contracts.js';
import type { LogFilter } from '../web/store.js';

function entry(seq: number, patch: Partial<LogEntry> = {}): LogEntry {
  return {
    seq,
    at: 1700000000000 + seq,
    level: 'info',
    source: 'pipeline',
    msg: `第 ${seq} 条`,
    ...patch,
  };
}

const baseFilter: LogFilter = { minLevel: 'info', source: '', text: '', followCurrent: false };

test('日志过滤：级别门槛', () => {
  const entries = [
    entry(1, { level: 'debug' }),
    entry(2, { level: 'info' }),
    entry(3, { level: 'warn' }),
    entry(4, { level: 'error' }),
  ];
  assert.equal(filterEntries(entries, { ...baseFilter, minLevel: 'debug' }).length, 4);
  assert.equal(filterEntries(entries, { ...baseFilter, minLevel: 'warn' }).length, 2);
  assert.equal(filterEntries(entries, { ...baseFilter, minLevel: 'error' }).length, 1);
});

test('日志过滤：来源与聚合项 engine', () => {
  const entries = [
    entry(1, { source: 'pipeline' }),
    entry(2, { source: 'engine:zhihu-spyder' }),
    entry(3, { source: 'engine:demo-offline' }),
    entry(4, { source: 'host' }),
  ];
  assert.equal(filterEntries(entries, { ...baseFilter, source: 'engine:zhihu-spyder' }).length, 1);
  assert.equal(filterEntries(entries, { ...baseFilter, source: 'engine' }).length, 2);
  assert.equal(filterEntries(entries, { ...baseFilter, source: 'pipeline' }).length, 1);
});

test('日志过滤：关键字命中正文/来源/条目 id', () => {
  const entries = [
    entry(1, { msg: '正文未能抓取' }),
    entry(2, { msg: '取正文', itemId: '9001' }),
    entry(3, { source: 'engine:zhihu-spyder', scope: 'detail' }),
  ];
  assert.equal(filterEntries(entries, { ...baseFilter, text: '正文' }).length, 2);
  assert.equal(filterEntries(entries, { ...baseFilter, text: '9001' }).length, 1);
  assert.equal(filterEntries(entries, { ...baseFilter, text: 'detail' }).length, 1);
  assert.equal(matchesFilter(entries[0] as LogEntry, { ...baseFilter, text: '不存在的关键字' }), false);
});

test('虚拟滚动窗口：只渲染可见片段，总高度按比例', () => {
  const count = 6000;
  const rowHeight = 22;
  const viewportHeight = 600;

  const top = visibleRange({ count, scrollTop: 0, viewportHeight, rowHeight });
  assert.equal(top.start, 0);
  assert.equal(top.totalHeight, count * rowHeight);
  // 600px 视口 ≈ 28 行 + 上下 overscan
  assert.ok(top.end - top.start <= 28 + 12, `实际渲染 ${top.end - top.start} 行`);
  assert.ok(top.end <= count);

  const middle = visibleRange({ count, scrollTop: 3000 * rowHeight, viewportHeight, rowHeight });
  assert.ok(middle.start > 2900 && middle.start < 3000);
  assert.ok(middle.end > middle.start);

  const bottom = visibleRange({ count, scrollTop: (count - 1) * rowHeight, viewportHeight, rowHeight });
  assert.equal(bottom.end, count);
  assert.ok(bottom.start < count);
});

test('虚拟滚动窗口：空列表与超界滚动不炸', () => {
  assert.deepEqual(visibleRange({ count: 0, scrollTop: 0, viewportHeight: 600, rowHeight: 22 }), {
    start: 0,
    end: 0,
    totalHeight: 0,
  });
  const overflow = visibleRange({ count: 10, scrollTop: 1e9, viewportHeight: 600, rowHeight: 22 });
  assert.ok(overflow.start >= 0 && overflow.end <= 10);
});

test('跟随最新：到底部才跟随', () => {
  assert.equal(shouldFollow(0, 600, 600), true);
  assert.equal(shouldFollow(0, 600, 132000), false);
  assert.equal(shouldFollow(131400, 600, 132000), true);
});

test('环形缓冲与计数', () => {
  const many = Array.from({ length: 7000 }, (_, index) => entry(index + 1));
  const trimmed = trimLogs(many, 6000);
  assert.equal(trimmed.length, 6000);
  assert.equal(trimmed[0]?.seq, 1001);

  const counts = countByLevel([entry(1), entry(2, { level: 'warn' }), entry(3, { level: 'error' }), entry(4, { level: 'error' })]);
  assert.deepEqual(counts, { debug: 0, info: 1, warn: 1, error: 2 });
});

// ---------------------------------------------------------------- CSS 不变量
const cssPath = path.join(process.cwd(), 'src', 'web', 'styles.css');
const css = fs.readFileSync(cssPath, 'utf8');

function block(selector: string): string {
  const index = css.indexOf(selector);
  assert.notEqual(index, -1, `样式里找不到 ${selector}`);
  const open = css.indexOf('{', index);
  const close = css.indexOf('}', open);
  return css.slice(open, close);
}

test('样式不变量：整页高度锁死，禁止整页滚动', () => {
  const htmlBody = block('html, body {');
  assert.match(htmlBody, /height:\s*100%/);
  assert.match(htmlBody, /overflow:\s*hidden/);

  const app = block('.app {');
  assert.match(app, /height:\s*100dvh/);
  assert.match(app, /grid-template-rows:\s*52px minmax\(0, 1fr\)/);
  assert.match(app, /overflow:\s*hidden/);
});

test('样式不变量：min-height:0 链条存在（缺一环滚动条就会撑高窗口）', () => {
  assert.match(block('.app-body {'), /min-height:\s*0/);
  assert.match(block('.main {'), /min-height:\s*0/);
  assert.match(block('.view {'), /min-height:\s*0/);
});

test('样式不变量：日志控制台三行网格 + 列表内部滚动 + 工具栏不参与滚动', () => {
  const consoleBlock = block('.log-console {');
  assert.match(consoleBlock, /display:\s*grid/);
  assert.match(consoleBlock, /grid-template-rows:\s*auto minmax\(0, 1fr\) auto/);
  assert.match(consoleBlock, /overflow:\s*hidden/);

  const viewport = block('.log-viewport {');
  assert.match(viewport, /min-height:\s*0/);
  assert.match(viewport, /overflow:\s*auto/);

  // 工具栏里不能再出现把高度写死的像素值（旧实现就是 height: 768 撑破了窗口）
  const toolbar = block('.log-toolbar {');
  assert.equal(/height:\s*\d+px/.test(toolbar), false);
  assert.match(toolbar, /border-bottom/);
});

test('样式不变量：日志页自身不整页滚动', () => {
  const viewLogs = block('.view-logs {');
  assert.match(viewLogs, /grid-template-rows:\s*auto minmax\(0, 1fr\)/);
  assert.match(viewLogs, /min-height:\s*0/);
});
