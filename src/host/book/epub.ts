/**
 * EPUB3 打包（零依赖）：mimetype 首条目不压缩 → container.xml → content.opf → nav/ncx →
 * 封面页 → 前言 → 每个主题一个章节页 → 各篇正文 → 图片。
 *
 * 打完立刻自检（结构 + XML 良构），有问题在界面里以 warning 展示，而不是等用户导入阅读器才发现。
 */
import path from 'node:path';

import type { BookMeta, ItemRecord } from '../../shared/contracts.js';
import { ZipWriter, readZip } from './zip.js';
import type { RenderContext, RenderContext as Ctx } from './render.js';
import {
  articleXhtml,
  containerXml,
  coverXhtml,
  navXhtml,
  ncxXml,
  opfXml,
  prefaceXhtml,
  stylesheet,
  xhtmlDocument,
} from './render.js';
import type { TopicDraft } from './classify.js';

export interface EpubImage {
  file: string;
  bytes: Uint8Array;
  mediaType: string;
}

export interface EpubOptions {
  ctx: RenderContext;
  images: EpubImage[];
  hasAvatar: boolean;
  /** 工作区里有没有合成好的封面图（`_assets/cover.jpg`）。 */
  hasCover: boolean;
  identifier?: string;
}

function mediaTypeFor(file: string): string {
  const lower = file.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return 'image/jpeg';
}

/** 正文文件命名：a-<主题序号>-<篇内序号>.xhtml（与 HTML 输出的 a-XX-YYY.html 对应）。 */
export function docHrefFactory(topics: TopicDraft[]): (topic: TopicDraft, itemId: string) => string {
  const topicIndex = new Map<string, number>();
  topics.forEach((topic, index) => topicIndex.set(topic.name, index + 1));
  return (topic, itemId) => {
    const index = topicIndex.get(topic.name) ?? topics.indexOf(topic) + 1;
    const number = topic.items.indexOf(itemId) + 1;
    return `a-${String(index).padStart(2, '0')}-${String(number).padStart(3, '0')}.xhtml`;
  };
}

export function buildEpubBuffer(options: EpubOptions): Buffer {
  const { ctx } = options;
  const { meta } = ctx;
  const modifiedIso = `${new Date().toISOString().slice(0, 19)}Z`;
  const identifier = options.identifier ?? `urn:uuid:${cryptoRandomUuid()}`;
  const docHrefOf = docHrefFactory(ctx.topics);

  const zip = new ZipWriter();
  zip.add({ name: 'mimetype', data: 'application/epub+zip', store: true });
  zip.add({ name: 'META-INF/container.xml', data: containerXml() });

  const docs: Array<{ id: string; href: string }> = [];
  let docIndex = 0;
  const addDoc = (href: string, html: string): void => {
    docIndex += 1;
    const id = `doc${docIndex}`;
    docs.push({ id, href: `text/${href}` });
    zip.add({ name: `OEBPS/text/${href}`, data: html });
  };

  addDoc('000-preface.xhtml', prefaceXhtml(ctx));
  for (const topic of ctx.topics) {
    // 分类标题不单独占页：它打在该分类第一篇的开头（见 articleXhtml 的 sectionName）
    for (const [index, id] of topic.items.entries()) {
      const item = ctx.itemsById.get(id) as ItemRecord | undefined;
      if (!item) continue;
      addDoc(
        docHrefOf(topic, id),
        articleXhtml(item, {
          keepImages: ctx.keepImages,
          imagePrefix: '../images/',
          sectionName: index === 0 ? topic.name : undefined,
        }),
      );
    }
  }

  // 只把真正被引用到的图片塞进书里（头像与封面图是常驻资源）
  const referenced = new Set<string>();
  for (const item of ctx.itemsById.values()) {
    for (const image of item.images ?? []) if (image.file) referenced.add(image.file);
  }
  const images = options.images.filter(
    (image) => referenced.has(image.file) || image.file === 'avatar.jpg' || image.file === 'cover.jpg',
  );
  for (const image of images) {
    zip.add({ name: `OEBPS/images/${image.file}`, data: image.bytes, store: true });
  }

  const coverImage = images.find((image) => image.file === 'cover.jpg');

  zip.add({ name: 'OEBPS/style.css', data: stylesheet() });
  zip.add({
    name: 'OEBPS/cover.xhtml',
    data: coverXhtml(ctx, { hasAvatar: options.hasAvatar, hasCoverImage: Boolean(coverImage) }),
  });
  zip.add({ name: 'OEBPS/nav.xhtml', data: navXhtml(ctx, docHrefOf) });
  zip.add({ name: 'OEBPS/toc.ncx', data: ncxXml(ctx, identifier, docHrefOf) });
  zip.add({
    name: 'OEBPS/content.opf',
    data: opfXml(ctx, {
      identifier,
      modifiedIso,
      docs,
      coverHref: 'cover.xhtml',
      coverImage: coverImage ? { file: coverImage.file, mediaType: coverImage.mediaType } : undefined,
      images: images.map((image) => ({ file: image.file, mediaType: image.mediaType })),
    }),
  });

  return zip.finish();
}

function cryptoRandomUuid(): string {
  // 不引 crypto 只为生成 uuid 会更慢；这里够用且有确定性测试路径
  const hex = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < 32; i += 1) out += hex[Math.floor(Math.random() * 16)];
  return `${out.slice(0, 8)}-${out.slice(8, 12)}-4${out.slice(13, 16)}-a${out.slice(17, 20)}-${out.slice(20, 32)}`;
}

export interface EpubCheckResult {
  ok: boolean;
  problems: string[];
}

/** 结构自检：mimetype 位置/压缩方式、必需文件、manifest/spine 引用、XML 良构。 */
export function checkEpubBuffer(buffer: Buffer): EpubCheckResult {
  const problems: string[] = [];
  let entries: ReturnType<typeof readZip>;
  try {
    entries = readZip(buffer);
  } catch (error) {
    return { ok: false, problems: [`无法解析 ZIP：${(error as Error).message}`] };
  }
  const names = entries.map((entry) => entry.name);
  if (names[0] !== 'mimetype') problems.push('mimetype 不是第一个条目');
  else {
    const entry = entries[0] as (typeof entries)[number];
    if (entry.method !== 0) problems.push('mimetype 被压缩了');
    if (entry.data.toString('utf8') !== 'application/epub+zip') problems.push('mimetype 内容错误');
  }
  for (const required of ['META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/nav.xhtml', 'OEBPS/style.css']) {
    if (!names.includes(required)) problems.push(`缺少 ${required}`);
  }

  const opf = entries.find((entry) => entry.name === 'OEBPS/content.opf');
  if (opf) {
    const text = opf.data.toString('utf8');
    const hrefs = [...text.matchAll(/<item[^>]+href="([^"]+)"/g)].map((match) => match[1] as string);
    for (const href of hrefs) {
      if (!names.includes(`OEBPS/${href}`)) problems.push(`manifest 条目缺失: ${href}`);
    }
    const ids = new Set([...text.matchAll(/<item\s+id="([^"]+)"/g)].map((match) => match[1] as string));
    for (const idref of [...text.matchAll(/<itemref\s+idref="([^"]+)"/g)].map((match) => match[1] as string)) {
      if (!ids.has(idref)) problems.push(`spine 引用了不存在的 id: ${idref}`);
    }
    // 声明了封面图，就必须真有这张图，且封面页是阅读顺序首位（否则阅读器不认这书有封面）
    if (text.includes('properties="cover-image"')) {
      const coverItem = /<item id="([^"]+)" href="([^"]+)"[^>]*properties="cover-image"/.exec(text);
      if (!coverItem) problems.push('cover-image 条目格式不对');
      else if (!names.includes(`OEBPS/${coverItem[2]}`)) problems.push(`封面图缺失: ${coverItem[2]}`);
      const firstSpine = /<spine[^>]*>\s*<itemref idref="([^"]+)"/.exec(text);
      if (!firstSpine || firstSpine[1] !== 'cover') problems.push('封面页不是 spine 的第一项');
    }
  }

  let imageCount = 0;
  for (const entry of entries) {
    if (entry.name.startsWith('OEBPS/images/')) imageCount += 1;
    if (/\.(xhtml|ncx|opf|xml)$/.test(entry.name)) {
      const problem = checkXmlBalance(entry.data.toString('utf8'));
      if (problem) problems.push(`${entry.name} 不是良构 XML：${problem}`);
    }
  }

  // 页内引用必须真的落在包里：封面页曾经把 `images/cover.jpg` 写成 `../images/cover.jpg`
  // （它在 OEBPS 根下，不在 text/ 里），结果整页破图——这条检查就是为了逮住这类「差一层」的错。
  const known = new Set(names);
  for (const entry of entries) {
    if (!/^OEBPS\/.*\.xhtml$/.test(entry.name)) continue;
    const html = entry.data.toString('utf8');
    const baseDir = entry.name.slice(0, entry.name.lastIndexOf('/'));
    for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      const raw = match[1] as string;
      if (!raw || /^(?:[a-z]+:|\/\/|#|data:)/i.test(raw)) continue; // 外链、锚点、data URI 跳过
      const target = path.posix.normalize(path.posix.join(baseDir, raw.split('#')[0] as string));
      if (target.startsWith('..')) {
        problems.push(`${entry.name} 引用了包外路径: ${raw}`);
        continue;
      }
      if (!known.has(target)) problems.push(`${entry.name} 的引用在包里不存在: ${raw}（解析为 ${target}）`);
    }
  }

  // 「无图模式」的书本来就没有图片，这不算缺陷（早先误报过，导致无图任务被标成「部分完成」）
  void imageCount;
  return { ok: problems.length === 0, problems };
}

/**
 * 轻量 XML 良构检查：标签是否配对、是否有裸 `&`、属性引号是否成对。
 * 不追求完整 XML 解析器——我们自己生成的标记结构简单，够用来兜住转义漏网。
 *
 * 注意：`meta` / `link` 不能当 void 标签处理——OPF 里的 `<meta property=...>值</meta>`
 * 是带闭合标签的，当成 void 会误报（这里踩过）。
 */
export function checkXmlBalance(xml: string): string | null {
  const stack: string[] = [];
  let index = 0;
  const voidTags = new Set(['br', 'hr', 'img', 'input', 'col', 'source', 'area', 'base']);
  while (index < xml.length) {
    const lt = xml.indexOf('<', index);
    if (lt === -1) break;
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt);
      if (end === -1) return '注释未闭合';
      index = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt);
      if (end === -1) return 'CDATA 未闭合';
      index = end + 3;
      continue;
    }
    const gt = xml.indexOf('>', lt);
    if (gt === -1) return '标签未闭合';
    const raw = xml.slice(lt + 1, gt);
    index = gt + 1;
    if (raw.startsWith('?') || raw.startsWith('!')) continue;
    const closing = raw.startsWith('/');
    const selfClosing = raw.endsWith('/');
    const nameMatch = /^\/?\s*([A-Za-z_][\w.:-]*)/.exec(raw);
    if (!nameMatch) return `非法标签: <${raw}>`;
    const name = (nameMatch[1] as string).toLowerCase();
    if (closing) {
      const top = stack.pop();
      if (top !== name) return `标签不匹配：<${top ?? '无'}> 对应 </${name}>`;
      continue;
    }
    if (selfClosing || voidTags.has(name)) continue;
    stack.push(name);
  }
  if (stack.length) return `未闭合标签：${stack.join(',')}`;
  return null;
}

export type { Ctx };
export type { BookMeta };
