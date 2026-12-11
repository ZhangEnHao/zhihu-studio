import assert from 'node:assert/strict';
import test from 'node:test';

import { escapeHtml, renderMarkdown, stripAllImages, stripExternalImages } from '../host/book/markdown.js';
import { checkXmlBalance } from '../host/book/epub.js';

test('转义：正文里的尖括号不会破坏结构', () => {
  const html = renderMarkdown('比较 a < b 且 c > d');
  assert.equal(html, '<p>比较 a &lt; b 且 c &gt; d</p>');
  assert.equal(escapeHtml('&<>'), '&amp;&lt;&gt;');
});

test('标题 / 分隔线 / 段落内换行', () => {
  const html = renderMarkdown('# 一\n\n## 二\n\n---\n\n第一行\n第二行');
  assert.match(html, /<h1>一<\/h1>/);
  assert.match(html, /<h2>二<\/h2>/);
  assert.match(html, /<hr\/>/);
  assert.match(html, /<p>第一行<br\/>第二行<\/p>/);
  assert.equal(checkXmlBalance(html), null);
});

test('headingBase：篇页里正文小节下沉一级（## → h3，### → h4）', () => {
  const html = renderMarkdown('## 小节\n\n### 细目\n\n正文', { headingBase: 1 });
  assert.match(html, /<h3>小节<\/h3>/);
  assert.match(html, /<h4>细目<\/h4>/);
  // 再深的也不会超过 h6
  const deep = renderMarkdown('###### 六级', { headingBase: 5 });
  assert.match(deep, /<h6>六级<\/h6>/);
});

test('强调 / 行内代码 / 链接 / 图片', () => {
  const html = renderMarkdown('**粗** *斜* `code` [文字](https://a.com/?x=1&y=2) ![图](https://b.com/c.png)');
  assert.match(html, /<strong>粗<\/strong>/);
  assert.match(html, /<em>斜<\/em>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<a href="https:\/\/a.com\/\?x=1&amp;y=2">文字<\/a>/);
  assert.match(html, /<img src="https:\/\/b.com\/c.png" alt="图"\/>/);
  assert.equal(checkXmlBalance(html), null);
});

test('行内代码里的星号不被当成强调', () => {
  const html = renderMarkdown('用 `a*b*c` 表示');
  assert.match(html, /<code>a\*b\*c<\/code>/);
});

test('嵌套列表落在上一项内部（结构正确）', () => {
  const html = renderMarkdown('- 一\n  - 一之一\n  - 一之二\n- 二');
  assert.equal(html, '<ul><li>一<ul><li>一之一</li><li>一之二</li></ul></li><li>二</li></ul>');
  assert.equal(checkXmlBalance(html), null);
});

test('有序列表与引用嵌套', () => {
  const html = renderMarkdown('1. 第一\n2. 第二\n\n> 引用\n>\n> > 内层引用');
  assert.match(html, /<ol><li>第一<\/li><li>第二<\/li><\/ol>/);
  assert.match(html, /<blockquote><p>引用<\/p>\n<blockquote><p>内层引用<\/p><\/blockquote><\/blockquote>/);
  assert.equal(checkXmlBalance(html), null);
});

test('代码块（围栏内不做 Markdown 解析）', () => {
  const html = renderMarkdown('```python\nif a < b:\n    print("*x*")\n```');
  assert.match(html, /<pre><code class="language-python">if a &lt; b:\n    print\("\*x\*"\)<\/code><\/pre>/);
  assert.equal(checkXmlBalance(html), null);
});

test('GFM 表格', () => {
  const html = renderMarkdown('| 项目 | 金额 |\n| --- | --- |\n| 收入 | 1200 |\n| 进货 | 620 |');
  assert.match(html, /<table><thead><tr><th>项目<\/th><th>金额<\/th><\/tr><\/thead>/);
  assert.match(html, /<tbody><tr><td>收入<\/td><td>1200<\/td><\/tr><tr><td>进货<\/td><td>620<\/td><\/tr><\/tbody>/);
  assert.equal(checkXmlBalance(html), null);
});

test('无图模式与外部图片剔除', () => {
  const markdown = '正文\n\n![图](https://pic1.zhimg.com/a.jpg)\n\n![本地](../_assets/b.jpg)';
  assert.equal(renderMarkdown(markdown, { keepImages: false }).includes('<img'), false);
  assert.equal(stripExternalImages(markdown).includes('https://pic1.zhimg.com/a.jpg'), false);
  assert.equal(stripExternalImages(markdown).includes('../_assets/b.jpg'), true);
  assert.equal(stripAllImages(markdown).includes('img'), false);
});

test('知乎正文的真实形态：公式与表情残留不炸', () => {
  const markdown = '### 结论\n\n$E=mc^2$\n\n@路人甲 [吃瓜] 说得好\n\n| 表头 |\n| --- |';
  const html = renderMarkdown(markdown);
  assert.equal(checkXmlBalance(html), null);
  assert.match(html, /<h3>结论<\/h3>/);
});

test('XML 平衡检查能抓出未闭合标签', () => {
  assert.equal(checkXmlBalance('<p>a</p>'), null);
  assert.match(String(checkXmlBalance('<p>a')), /未闭合/);
  assert.match(String(checkXmlBalance('<p>a</b>')), /不匹配/);
  // meta 是带闭合标签的元素，不能当成 void 误报
  assert.equal(checkXmlBalance('<metadata><meta property="x">值</meta></metadata>'), null);
});
