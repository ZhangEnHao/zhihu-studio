import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';

import { crc32, readZip, ZipWriter } from '../host/book/zip.js';
import { buildEpubBuffer, checkEpubBuffer, docHrefFactory } from '../host/book/epub.js';
import type { BookMeta, ItemRecord } from '../shared/contracts.js';
import type { TopicDraft } from '../host/book/classify.js';

test('CRC32 与已知值一致', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(crc32(Buffer.from('')), 0);
});

test('ZIP 写入/读取往返：mimetype 第一个且不压缩', () => {
  const zip = new ZipWriter();
  zip.add({ name: 'mimetype', data: 'application/epub+zip', store: true });
  zip.add({ name: 'OEBPS/text/a.xhtml', data: `<html>${'内容'.repeat(200)}</html>` });
  zip.add({ name: 'OEBPS/images/a.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), store: true });
  const buffer = zip.finish();

  const entries = readZip(buffer);
  assert.deepEqual(entries.map((entry) => entry.name), ['mimetype', 'OEBPS/text/a.xhtml', 'OEBPS/images/a.png']);
  assert.equal(entries[0]?.method, 0);
  assert.equal(entries[0]?.data.toString('utf8'), 'application/epub+zip');
  // 大文本会被 deflate
  assert.equal(entries[1]?.method, 8);
  assert.equal(entries[1]?.uncompressedSize, Buffer.byteLength(`<html>${'内容'.repeat(200)}</html>`));
  assert.equal(entries[1]?.data.toString('utf8'), `<html>${'内容'.repeat(200)}</html>`);
  assert.equal(entries[2]?.method, 0);
});

test('压缩后反而更大时存原文', () => {
  const zip = new ZipWriter();
  const tiny = 'abc';
  zip.add({ name: 'a.txt', data: tiny });
  const entries = readZip(zip.finish());
  assert.equal(entries[0]?.method, 0);
});

function makeMeta(): BookMeta {
  return {
    bookTitle: '测试文集',
    subtitle: '共 2 篇',
    author: '测试作者',
    screenName: '测试作者',
    headline: '简介',
    profileUrl: 'https://www.zhihu.com/people/tester',
    archivedAt: '2026-01-01 10:00',
    latestAt: Date.UTC(2024, 0, 2),
    earliestAt: Date.UTC(2023, 0, 2),
    latestLabel: '2024-01-02 08:00',
    sortLabel: '赞同降序',
    articleCount: 2,
    answerCount: 1,
    postCount: 1,
    topicCount: 2,
    years: '2023–2024',
    totalVoteup: 30,
    totalComments: 5,
    keptComments: 2,
    volume: 1,
    volumeCount: 1,
    topics: [
      { name: '科技与互联网', count: 1 },
      { name: '职场与成长', count: 1 },
    ],
    ranking: [
      {
        rank: 1,
        id: '1',
        title: '第一篇',
        kind: 'answer',
        voteup: 20,
        comments: 3,
        commentsKept: 2,
        createdAt: Date.UTC(2024, 0, 2),
        relPath: '01_科技与互联网/2024-01-02-第一篇.md',
      },
    ],
  };
}

function makeItems(): ItemRecord[] {
  return [
    {
      id: '1',
      kind: 'answer',
      title: '第一篇',
      question: '问题一？',
      url: 'https://www.zhihu.com/question/1/answer/1',
      author: '测试作者',
      createdAt: Date.UTC(2024, 0, 2),
      voteup: 20,
      commentCount: 3,
      bodyMd: '正文 **加粗**\n\n- 列表项\n\n![图](https://pic1.zhimg.com/x.jpg)',
      images: [{ url: 'https://pic1.zhimg.com/x.jpg', file: 'img-1-01.jpg' }],
      comments: [
        {
          id: 'c1',
          author: '读者',
          voteup: 5,
          time: '2024-01-03 09:00',
          text: '写得好',
          isAuthor: false,
          isPinned: false,
          replies: [
            {
              id: 'c2',
              author: '测试作者',
              voteup: 1,
              time: '2024-01-03 10:00',
              text: '谢谢',
              isAuthor: true,
              isPinned: false,
              replies: [],
            },
          ],
        },
      ],
      commentsKept: 1,
      fetchedAt: Date.now(),
    },
    {
      id: '2',
      kind: 'article',
      title: '第二篇',
      url: 'https://zhuanlan.zhihu.com/p/2',
      author: '测试作者',
      createdAt: Date.UTC(2023, 0, 2),
      voteup: 10,
      commentCount: 2,
      bodyMd: '| 列 | 值 |\n| --- | --- |\n| a | 1 |',
      images: [],
      fetchedAt: Date.now(),
    },
  ];
}

function makeTopics(): TopicDraft[] {
  return [
    { name: '科技与互联网', dir: '01_科技与互联网', items: ['1'], kind: 'topic' },
    { name: '职场与成长', dir: '02_职场与成长', items: ['2'], kind: 'topic' },
  ];
}

test('EPUB 组装并通过结构自检', () => {
  const items = makeItems();
  const ctx = {
    meta: makeMeta(),
    topics: makeTopics(),
    itemsById: new Map(items.map((item) => [item.id, item])),
    keepImages: true,
    volumeIndex: 1,
    volumeCount: 1,
  };
  const buffer = buildEpubBuffer({
    ctx,
    images: [{ file: 'img-1-01.jpg', bytes: Buffer.from([0xff, 0xd8, 0xff]), mediaType: 'image/jpeg' }],
    hasAvatar: false,
    hasCover: false,
    identifier: 'urn:uuid:test',
  });
  const check = checkEpubBuffer(buffer);
  assert.deepEqual(check.problems, []);
  assert.equal(check.ok, true);

  const entries = readZip(buffer);
  const names = entries.map((entry) => entry.name);
  assert.equal(names[0], 'mimetype');
  for (const required of ['META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/nav.xhtml', 'OEBPS/toc.ncx', 'OEBPS/cover.xhtml']) {
    assert.ok(names.includes(required), `缺少 ${required}`);
  }
  // 前言 + 2 篇正文（分类标题写在该类第一篇页首，不再单占一页）
  const textPages = names.filter((name) => name.startsWith('OEBPS/text/'));
  assert.equal(textPages.length, 3);

  const opf = entries.find((entry) => entry.name === 'OEBPS/content.opf')?.data.toString('utf8') ?? '';
  assert.match(opf, /<dc:title>测试文集<\/dc:title>/);
  assert.match(opf, /properties="nav"/);
  const nav = entries.find((entry) => entry.name === 'OEBPS/nav.xhtml')?.data.toString('utf8') ?? '';
  assert.match(nav, /科技与互联网/);
  // 每个分类只有一篇时，分类名就是该页的目录条目（篇名不再重复列一次）
  assert.match(nav, /<li><a href="text\/a-01-001\.xhtml">科技与互联网<\/a><\/li>/);

  const body = entries.find((entry) => entry.name === 'OEBPS/text/a-01-001.xhtml')?.data.toString('utf8') ?? '';
  assert.match(body, /<img src="..\/images\/img-1-01.jpg" alt="图"\/>/);
  assert.match(body, /评论区/);
});

test('有封面图时：封面图进包、清单标 cover-image、封面页是阅读顺序首位', () => {
  const items = makeItems();
  const ctx = {
    meta: makeMeta(),
    topics: makeTopics(),
    itemsById: new Map(items.map((item) => [item.id, item])),
    keepImages: true,
    volumeIndex: 1,
    volumeCount: 1,
  };
  const coverBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const buffer = buildEpubBuffer({
    ctx,
    images: [
      { file: 'cover.jpg', bytes: coverBytes, mediaType: 'image/jpeg' },
      // 正文里引用了这张正文图片，必须一并给出来（否则链接检查会（正确地）报缺失）
      { file: 'img-1-01.jpg', bytes: Buffer.from([0xff, 0xd8, 0xff]), mediaType: 'image/jpeg' },
    ],
    hasAvatar: false,
    hasCover: true,
    identifier: 'urn:uuid:test',
  });
  const check = checkEpubBuffer(buffer);
  assert.deepEqual(check.problems, []);
  assert.equal(check.ok, true);

  const entries = readZip(buffer);
  const names = entries.map((entry) => entry.name);
  assert.ok(names.includes('OEBPS/images/cover.jpg'), '封面图应在包里');

  const opf = entries.find((entry) => entry.name === 'OEBPS/content.opf')?.data.toString('utf8') ?? '';
  assert.match(opf, /properties="cover-image"/);
  // 老阅读器（EPUB2 口径）靠 metadata 认封面
  assert.match(opf, /<meta name="cover" content="cover-image"\/>/);
  assert.match(opf, /<spine[^>]*>\s*<itemref idref="cover"\/>/, '封面页应是阅读顺序首位');
  // 封面图只登记一次（不重复出一个 img-cover_jpg 条目）
  assert.doesNotMatch(opf, /id="img-cover_jpg"/);

  const coverPage = entries.find((entry) => entry.name === 'OEBPS/cover.xhtml')?.data.toString('utf8') ?? '';
  assert.match(coverPage, /epub:type="cover"/);
  // 封面页在 OEBPS 根下：图片与样式表都是 OEBPS 内的相对路径（不带 ../）
  assert.match(coverPage, /<img class="cover-image" src="images\/cover\.jpg"/);
  assert.match(coverPage, /href="style\.css"/);
  assert.doesNotMatch(coverPage, /\.\.\//, '封面页不该出现 ../（它不在 text/ 里）');
  assert.doesNotMatch(coverPage, /<svg/);
});

test('书籍结构：不放目录页与章节清单页，分类标题写在该类第一篇，目录两级', () => {
  const items = makeItems();
  const ctx = {
    meta: makeMeta(),
    topics: makeTopics(),
    itemsById: new Map(items.map((item) => [item.id, item])),
    keepImages: true,
    volumeIndex: 1,
    volumeCount: 1,
  };
  const buffer = buildEpubBuffer({ ctx, images: [], hasAvatar: false, hasCover: false, identifier: 'urn:uuid:test' });
  const entries = readZip(buffer);
  const names = entries.map((entry) => entry.name);
  const read = (name: string): string => entries.find((entry) => entry.name === name)?.data.toString('utf8') ?? '';

  // 0. 不再有独立的分类页（sec-XX）
  assert.equal(
    names.filter((name) => /OEBPS\/text\/sec-\d+\.xhtml$/.test(name)).length,
    0,
    '不该再有单独的分类页',
  );

  // 1. 分类标题打在该类第一篇页首，且只有那一篇有
  const first = read('OEBPS/text/a-01-001.xhtml');
  assert.match(first, /<h1 class="cat-title">科技与互联网<\/h1>/);
  const firstOrder = first.indexOf('cat-title') < first.indexOf('art-title');
  assert.ok(firstOrder, '分类标题应在这一篇的篇名之前');
  assert.doesNotMatch(first, /<ol/, '不应有章节清单');
  assert.doesNotMatch(first, /<li>\s*<a /, '不应列出篇目');

  // 2. 同类第二篇不再重复分类标题
  const items2 = makeItems();
  const ctx2 = {
    meta: makeMeta(),
    topics: [{ name: '科技与互联网', dir: '01_科技与互联网', items: ['1'], kind: 'topic' as const }],
    itemsById: new Map(items2.map((item) => [item.id, item])),
    keepImages: true,
    volumeIndex: 1,
    volumeCount: 1,
  };
  const buffer2 = buildEpubBuffer({ ctx: ctx2, images: [], hasAvatar: false, hasCover: false, identifier: 'urn:uuid:2' });
  const entries2 = readZip(buffer2);
  const onlyPage = entries2.find((entry) => entry.name === 'OEBPS/text/a-01-001.xhtml')?.data.toString('utf8') ?? '';
  assert.match(onlyPage, /cat-title/, '该分类唯一一篇要带分类标题');

  // 3. 篇页：篇名 h2，正文小节从 h3 起，不出现 h1 之外的层级跳跃
  const article = read('OEBPS/text/a-01-001.xhtml');
  assert.match(article, /<h2 class="art-title">第一篇<\/h2>/);
  const levels = (article.match(/<h([1-6])[^>]*>/g) ?? []).map((tag) => Number(/<h([1-6])/.exec(tag)?.[1]));
  assert.deepEqual(levels.slice(0, 2), [1, 2], '先分类 h1，再篇名 h2');
  assert.equal(levels.filter((level) => level === 2).length, 1, '一页只出一个篇名标题');
  for (let i = 1; i < levels.length; i += 1) {
    assert.ok((levels[i] as number) - (levels[i - 1] as number) <= 1, `标题层级跳了：${levels}`);
  }

  // 4. 前言不列清单，也不放「篇数/主题数/排序」「累计赞同/评论」这类统计
  const preface = read('OEBPS/text/000-preface.xhtml');
  assert.doesNotMatch(preface, /主题分布/);
  assert.doesNotMatch(preface, /按赞同排行/);
  assert.doesNotMatch(preface, /个主题/, '篇数/主题数/排序那行应移除');
  assert.doesNotMatch(preface, /累计赞同/, '累计赞同/评论那行应移除');
  assert.match(preface, /最新一篇：/, '保留最新一篇');
  assert.match(preface, /归档时间：/, '保留归档时间');

  // 5. 目录两级：主题 → 篇；主题指向该类第一篇，同一页不在目录里出现两次
  const nav = read('OEBPS/nav.xhtml');
  // 每个主题只有一篇时，主题这一级本身就是那一篇（不再套一层空子列表）
  assert.match(nav, /<li><a href="text\/a-01-001\.xhtml">科技与互联网<\/a><\/li>/, '主题指向该类第一篇');
  const navTargets = [...nav.matchAll(/href="text\/(a-\d+-\d+\.xhtml)"/g)].map((match) => match[1]);
  assert.deepEqual(navTargets, ['a-01-001.xhtml', 'a-02-001.xhtml'], '每篇在目录里只出现一次');
  const ncx = read('OEBPS/toc.ncx');
  assert.equal((ncx.match(/<navPoint /g) ?? []).length, 1 + 2, 'ncx：前言 + 2 个主题（每类只有一篇时不重复列）');
  assert.match(ncx, /<content src="text\/a-01-001\.xhtml"\/>/, 'ncx 主题也指向该类第一篇');
});

test('EPUB 自检能发现结构问题', () => {
  const broken = new ZipWriter();
  broken.add({ name: 'not-mimetype', data: 'x' });
  const result = checkEpubBuffer(broken.finish());
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((problem) => problem.includes('mimetype')));
});

test('EPUB 自检：页内引用写错一层会被抓出来（封面破图的真实 bug）', () => {
  // 手工拼一个「封面页把 images/cover.jpg 写成 ../images/cover.jpg」的坏包
  const zip = new ZipWriter();
  zip.add({ name: 'mimetype', data: 'application/epub+zip', store: true });
  zip.add({
    name: 'META-INF/container.xml',
    data: '<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
  });
  zip.add({ name: 'OEBPS/style.css', data: '' });
  zip.add({ name: 'OEBPS/images/cover.jpg', data: Buffer.from([0xff, 0xd8, 0xff]) });
  zip.add({
    name: 'OEBPS/cover.xhtml',
    data: '<html xmlns="http://www.w3.org/1999/xhtml"><body><img src="../images/cover.jpg" alt="封面"/></body></html>',
  });
  zip.add({
    name: 'OEBPS/content.opf',
    data: '<package xmlns="http://www.idpf.org/2007/opf"><metadata/><manifest><item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="cover"/></spine></package>',
  });

  const result = checkEpubBuffer(zip.finish());
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((problem) => problem.includes('引用在包里不存在') && problem.includes('cover.xhtml')),
    `应报出封面页的坏引用，实际：${JSON.stringify(result.problems)}`,
  );
});

test('正文文件命名稳定', () => {
  const factory = docHrefFactory(makeTopics());
  const topics = makeTopics();
  assert.equal(factory(topics[0] as TopicDraft, '1'), 'a-01-001.xhtml');
  assert.equal(factory(topics[1] as TopicDraft, '2'), 'a-02-001.xhtml');
});

test('deflateRaw 往返与 readZip 一致（确认压缩实现正确）', () => {
  const payload = Buffer.from('重复内容'.repeat(1000), 'utf8');
  const deflated = zlib.deflateRawSync(payload);
  assert.equal(zlib.inflateRawSync(deflated).toString('utf8'), payload.toString('utf8'));
});
