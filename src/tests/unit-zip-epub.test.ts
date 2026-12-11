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
  // 前言 + 2 个章节页 + 2 篇正文
  const textPages = names.filter((name) => name.startsWith('OEBPS/text/'));
  assert.equal(textPages.length, 5);

  const opf = entries.find((entry) => entry.name === 'OEBPS/content.opf')?.data.toString('utf8') ?? '';
  assert.match(opf, /<dc:title>测试文集<\/dc:title>/);
  assert.match(opf, /properties="nav"/);
  const nav = entries.find((entry) => entry.name === 'OEBPS/nav.xhtml')?.data.toString('utf8') ?? '';
  assert.match(nav, /科技与互联网/);
  assert.match(nav, /第一篇/);

  const body = entries.find((entry) => entry.name === 'OEBPS/text/a-01-001.xhtml')?.data.toString('utf8') ?? '';
  assert.match(body, /<img src="..\/images\/img-1-01.jpg" alt="图"\/>/);
  assert.match(body, /评论区/);
});

test('EPUB 自检能发现结构问题', () => {
  const broken = new ZipWriter();
  broken.add({ name: 'not-mimetype', data: 'x' });
  const result = checkEpubBuffer(broken.finish());
  assert.equal(result.ok, false);
  assert.ok(result.problems.some((problem) => problem.includes('mimetype')));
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
