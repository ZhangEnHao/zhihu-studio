/**
 * 书籍渲染（纯函数，不碰磁盘）：Markdown 单篇 / 目录、HTML 多页与单文件版、EPUB 各部件。
 *
 * 与 zhihu-spyder 的 preset 保持一致：单篇 Markdown 的 front matter、评论区引用块、
 * 目录里的按赞排行、EPUB 的「主题 → 章节页 → 正文」两级结构都照原样保留。
 */
import type { BookMeta, CommentNode, ItemRecord, RankRow } from '../../shared/contracts.js';
import { buildFilename, cleanCommentText, quoteMd, timeString, yamlValue } from '../util/text.js';
import { escapeAttr, escapeHtml, renderMarkdown, rewriteImageUrls, stripAllImages, stripExternalImages } from './markdown.js';
import type { TopicDraft } from './classify.js';
import { DEFAULT_CSS } from './styles.js';

export interface RenderContext {
  meta: BookMeta;
  topics: TopicDraft[];
  itemsById: Map<string, ItemRecord>;
  keepImages: boolean;
  volumeIndex: number;
  volumeCount: number;
}

export const KIND_LABEL: Record<string, string> = {
  answer: '回答',
  article: '文章',
  pin: '想法',
  question: '问题',
  column: '专栏',
  collection: '收藏夹',
  topic: '话题',
};
const KIND_SHORT: Record<string, string> = { answer: '答', article: '文', pin: '想' };

// ---------------------------------------------------------------- 正文与评论
/** 正文 Markdown：图片链接换成本地相对路径，未本地化的外链图片剔除。 */
export function articleBodyMarkdown(item: ItemRecord, keepImages: boolean, imagePrefix: string): string {
  if (!keepImages) return stripAllImages(item.bodyMd ?? '');
  const mapping: Record<string, string> = {};
  for (const image of item.images ?? []) {
    if (image.file) mapping[image.url] = `${imagePrefix}${image.file}`;
  }
  const rewritten = rewriteImageUrls(item.bodyMd ?? '', mapping);
  return stripExternalImages(rewritten);
}

function commentBlock(comment: CommentNode, depth: number, maxReplies?: number): string {
  const bits: string[] = [];
  if (comment.voteup) bits.push(`赞 ${comment.voteup}`);
  if (comment.time) bits.push(comment.time);
  if (comment.isAuthor) bits.push('作者');
  if (comment.isPinned) bits.push('置顶');
  let head = `**@${comment.author || '匿名用户'}**`;
  if (bits.length) head += ` · ${bits.join(' · ')}`;
  const text = cleanCommentText(comment.text) || '（评论内容为空）';
  let rendered = quoteMd(`${head}\n\n${text}`);
  if (depth > 0) rendered = quoteMd(rendered);

  let replies = comment.replies ?? [];
  if (maxReplies !== undefined) replies = replies.slice(0, maxReplies);
  for (const reply of replies) {
    rendered += `\n\n${commentBlock(reply, depth + 1)}`;
  }
  return rendered;
}

export function commentsMarkdown(item: ItemRecord, maxReplies?: number): string {
  const comments = item.comments ?? [];
  if (!comments.length) return '';
  const total = Number(item.commentCount ?? 0);
  const kept = Number(item.commentsKept ?? comments.length);
  const lines: string[] = [];
  lines.push(`## 评论区（按赞同排序，保留 ${kept} / 共 ${total} 条）`);
  lines.push('');
  if (item.commentNote) {
    lines.push(`> ${item.commentNote}`);
    lines.push('');
  }
  for (const comment of comments) {
    lines.push(commentBlock(comment, 0, maxReplies));
    lines.push('');
  }
  return lines.join('\n');
}

/** 单篇 Markdown（布局与 zhihu-spyder 的 archive.write_article 一致）。 */
export function articleMarkdown(
  item: ItemRecord,
  options: { keepImages: boolean; imagePrefix: string; maxReplies?: number },
): string {
  const body = articleBodyMarkdown(item, options.keepImages, options.imagePrefix);
  const lines: string[] = [
    '---',
    `title: ${yamlValue(item.title)}`,
    `date: ${yamlValue(timeString(item.createdAt))}`,
    `author: ${yamlValue(item.author)}`,
    `type: ${yamlValue(item.kind)}`,
    `source: ${yamlValue(item.url)}`,
    `zhihu_id: ${yamlValue(item.id)}`,
    `topic: ${yamlValue(item.topic ?? '')}`,
  ];
  if (item.question) lines.push(`question: ${yamlValue(item.question)}`);
  lines.push(
    `voteup: ${Number(item.voteup ?? 0)}`,
    `comments: ${Number(item.commentCount ?? 0)}`,
    `comments_kept: ${Number(item.commentsKept ?? item.comments?.length ?? 0)}`,
    '---',
    '',
    `# ${item.title || '无标题'}`,
    '',
  );

  const kindLabel = KIND_LABEL[item.kind] ?? '内容';
  const metaBits = [
    kindLabel,
    timeString(item.createdAt),
    `赞同 ${Number(item.voteup ?? 0)}`,
    `评论 ${Number(item.commentCount ?? 0)}`,
  ].filter(Boolean);
  if (item.url) metaBits.push(`[原文](${item.url})`);
  lines.push(`> ${metaBits.join(' · ')}`, '');
  if (item.question && item.question !== item.title) lines.push(`> 问题：${item.question}`, '');

  lines.push((body || '（正文未能抓取，请打开原文链接查看）').trim(), '');

  const comments = commentsMarkdown(item, options.maxReplies);
  if (comments) lines.push('---', '', comments);

  return `${lines.join('\n')}\n`;
}

/** 00_目录.md */
export function indexMarkdown(ctx: RenderContext): string {
  const { meta, topics, itemsById } = ctx;
  const lines: string[] = [
    `# ${meta.bookTitle}`,
    '',
    `> 作者：${meta.screenName}　|　主页：${meta.profileUrl}  `,
    `> 归档时间：${meta.archivedAt}  `,
    `> 最新一篇：${meta.latestLabel}  `,
    `> 共 ${meta.articleCount} 篇，分 ${topics.length} 个主题，排序：${meta.sortLabel}  `,
  ];
  if (ctx.volumeCount > 1) lines.push(`> 分卷：第 ${ctx.volumeIndex} / ${ctx.volumeCount} 卷  `);
  if (meta.headline) lines.push(`> 简介：${meta.headline}`);
  lines.push('', '---', '');

  const ranking = meta.ranking ?? [];
  if (ranking.length) {
    lines.push(`## 按赞排行（全 ${ranking.length} 篇）`, '');
    for (const row of ranking.slice(0, 50)) {
      const link = row.relPath ? row.relPath.replace(/ /g, '%20') : '';
      const kind = KIND_SHORT[row.kind] ?? '·';
      const cell = link ? `[${row.title}](${link})` : row.title;
      lines.push(`${row.rank}. [${kind}] ${cell} — 赞同 ${row.voteup}，评论 ${row.comments}`);
    }
    if (ranking.length > 50) {
      lines.push('', `> 其余 ${ranking.length - 50} 篇见下方主题分组。`);
    }
    lines.push('', '---', '');
  }

  let rank = 0;
  for (const topic of topics) {
    lines.push(`## ${topic.name}（${topic.items.length} 篇）`, '');
    for (const id of topic.items) {
      const item = itemsById.get(id);
      if (!item) continue;
      rank += 1;
      const rel = (item as ItemRecord & { relPath?: string }).relPath ?? '';
      const link = rel ? rel.replace(/ /g, '%20') : '';
      const kind = KIND_SHORT[item.kind] ?? '·';
      lines.push(
        `${rank}. [${kind}] [${item.title}](${link}) — 赞同 ${Number(item.voteup ?? 0)}，评论 ${Number(
          item.commentCount ?? 0,
        )}`,
      );
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------- XHTML 页面
const XHTML_HEAD = (title: string, cssHref: string): string =>
  `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">
<head>
  <meta charset="utf-8"/>
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" type="text/css" href="${escapeAttr(cssHref)}"/>
</head>
<body>`;

export function xhtmlDocument(
  title: string,
  body: string,
  cssHref = '../style.css',
  bodyAttrs = '',
): string {
  const head = XHTML_HEAD(title, cssHref).replace('<body>', `<body${bodyAttrs}>`);
  return `${head}\n${body}\n</body>\n</html>\n`;
}

export function prefaceXhtml(ctx: RenderContext): string {
  const { meta } = ctx;
  const parts: string[] = ['<section epub:type="preface" class="preface">'];
  parts.push(`<h1 class="preface-title">${escapeHtml(meta.bookTitle)}</h1>`);
  parts.push(`<p class="preface-meta">作者：${escapeHtml(meta.screenName)}</p>`);
  if (meta.profileUrl) parts.push(`<p class="preface-meta">主页：${escapeHtml(meta.profileUrl)}</p>`);
  parts.push(`<p class="preface-meta">归档时间：${escapeHtml(meta.archivedAt)}</p>`);
  parts.push(`<p class="preface-meta">最新一篇：${escapeHtml(meta.latestLabel)}</p>`);
  // 只保留「这本书是谁的、什么时候归档、最新到哪一天」；
  // 篇数/主题数/排序、累计赞同/评论这类统计不再上扉页
  if (meta.headline) parts.push(`<blockquote><p>${escapeHtml(meta.headline)}</p></blockquote>`);
  // 全书不放目录页、不放章节清单页：这里只留元信息，不列主题清单、不列排行清单
  parts.push('<p class="preface-meta">本书由 zhihu-studio 自动抓取归档，仅供个人学习备份使用。</p>');
  parts.push('</section>');
  return xhtmlDocument(meta.bookTitle, parts.join('\n'));
}

/**
 * 篇页。
 *
 * `sectionName` 有值时，这一页是该分类的**第一篇**：分类标题（h1.cat-title）打头，
 * 紧接着是这一篇的标题（h2.art-title）。这样「主题标题在每个分类的问题前面」，
 * 而不是单独占一页杵在正文最前面。
 */
export function articleXhtml(
  item: ItemRecord,
  options: { keepImages: boolean; imagePrefix: string; maxReplies?: number; sectionName?: string },
): string {
  const quoted = articleBodyMarkdown(item, options.keepImages, options.imagePrefix);
  const comments = commentsMarkdown(item, options.maxReplies);
  const markdown = comments ? `${quoted}\n\n---\n\n${comments}` : quoted;
  // 篇名占 h2，正文里的小节从 h3 起（`##` → h3、`###` → h4），层级不跳不叠
  const content = renderMarkdown(markdown, { keepImages: options.keepImages, headingBase: 1 });
  const kindLabel = KIND_LABEL[item.kind] ?? '';
  const metaLine = `${kindLabel} · ${timeString(item.createdAt)} · 赞同 ${Number(item.voteup ?? 0)} · 评论 ${Number(
    item.commentCount ?? 0,
  )}`;
  const sourceLine = item.url
    ? `<p class="source"><a href="${escapeAttr(item.url)}">原文链接</a></p>`
    : '';
  const questionLine =
    item.question && item.question !== item.title
      ? `<p class="meta">问题：${escapeHtml(item.question)}</p>`
      : '';
  const sectionTitle = options.sectionName
    ? `<h1 class="cat-title">${escapeHtml(options.sectionName)}</h1>\n`
    : '';
  const body = `<section epub:type="chapter">
${sectionTitle}<h2 class="art-title">${escapeHtml(item.title || '无标题')}</h2>
<p class="meta">${escapeHtml(metaLine)}</p>
${questionLine}${sourceLine}
<div class="content">
${content}
</div>
</section>`;
  return xhtmlDocument(item.title || '无标题', body);
}

/**
 * 封面页（放在 `OEBPS/cover.xhtml`，与 `OEBPS/text/*.xhtml` 不是同一层）。
 *
 * 有合成好的封面图时：整页就是那一张图。没有封面图时：退回文字封面页
 * （书名/作者/最新一篇），保证书照样能打开 —— 离线重排版、或引擎包不支持封面合成时走这条。
 *
 * **路径注意**：本页在 OEBPS 根下，图片引用是 `images/xxx`；
 * 文章页在 `text/` 里，才是 `../images/xxx`。写错一层就会整页破图。
 */
export function coverXhtml(ctx: RenderContext, options: { hasAvatar: boolean; hasCoverImage: boolean }): string {
  const { meta } = ctx;
  if (options.hasCoverImage) {
    // 封面页刻意不依赖外链 CSS：微信读书等阅读器对封面页的样式支持很弱，
    // 内联样式 + body 上的 epub:type="cover" 才是各家都认的写法
    const style = 'margin:0;padding:0;display:block;width:100%;height:auto;max-width:100%';
    const body = `<div class="cover-page" style="margin:0;padding:0;text-align:center">
  <img class="cover-image" src="images/cover.jpg" alt="${escapeAttr(meta.bookTitle)} 封面" style="${style}"/>
</div>`;
    return xhtmlDocument('封面', body, 'style.css', ' epub:type="cover"');
  }

  const avatar = options.hasAvatar ? '<img class="cover-avatar" src="images/avatar.jpg" alt="头像"/>' : '';
  const body = `<div class="cover">
  <div class="cover-band"></div>
  ${avatar}
  <h1 class="cover-title">${escapeHtml(meta.bookTitle)}</h1>
  <p class="cover-author">${escapeHtml(meta.screenName)}</p>
  <p class="cover-latest">最新一篇：${escapeHtml(meta.latestLabel || '—')}</p>
  <p class="cover-count">${meta.articleCount} 篇 · ${meta.topicCount} 个主题</p>
  <p class="cover-sort">${escapeHtml(meta.sortLabel)}</p>
</div>`;
  // 兜底页同样在 OEBPS 根下：样式表是 `style.css`，不是 `../style.css`
  return xhtmlDocument('封面', body, 'style.css');
}

const esc = escapeHtml;

export function navXhtml(ctx: RenderContext, docHrefOf: (topic: TopicDraft, itemId: string) => string): string {
  const parts: string[] = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<!DOCTYPE html>',
    '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">',
    '<head><meta charset="utf-8"/><title>目录</title>',
    '<link rel="stylesheet" type="text/css" href="style.css"/></head>',
    '<body>',
    '<nav epub:type="toc" id="toc"><h1>目录</h1><ol>',
    '<li><a href="text/000-preface.xhtml">前言</a></li>',
  ];
  ctx.topics.forEach((topic) => {
    // 分类标题就在该分类第一篇的页首，所以主题这一级直接指到那一页；
    // 那一篇不再作为子条目重复列一次（否则同一页在目录里出现两遍）
    const [firstId, ...rest] = topic.items;
    const firstItem = firstId ? ctx.itemsById.get(firstId) : undefined;
    if (!firstItem) return;
    if (!rest.length) {
      parts.push(`<li><a href="text/${docHrefOf(topic, firstId as string)}">${esc(topic.name)}</a></li>`);
      return;
    }
    parts.push(`<li><a href="text/${docHrefOf(topic, firstId as string)}">${esc(topic.name)}</a><ol>`);
    for (const id of rest) {
      const item = ctx.itemsById.get(id);
      if (!item) continue;
      parts.push(`<li><a href="text/${docHrefOf(topic, id)}">${esc(item.title)}</a></li>`);
    }
    parts.push('</ol></li>');
  });
  parts.push('</ol></nav>', '</body>', '</html>');
  return parts.join('\n');
}

export function ncxXml(ctx: RenderContext, identifier: string, docHrefOf: (topic: TopicDraft, itemId: string) => string): string {
  const head = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1" xml:lang="zh-CN">',
    '<head>',
    `<meta name="dtb:uid" content="${escapeAttr(identifier)}"/>`,
    '<meta name="dtb:depth" content="2"/>',
    '<meta name="dtb:totalPageCount" content="0"/>',
    '<meta name="dtb:maxPageNumber" content="0"/>',
    '</head>',
    `<docTitle><text>${esc(ctx.meta.bookTitle)}</text></docTitle>`,
    '<navMap>',
  ];
  const body: string[] = [];
  let order = 0;
  order += 1;
  body.push(
    `<navPoint id="np${order}" playOrder="${order}"><navLabel><text>前言</text></navLabel><content src="text/000-preface.xhtml"/></navPoint>`,
  );
  ctx.topics.forEach((topic) => {
    // 与 nav 一致：主题这一级指向该分类第一篇（分类标题就写在那页页首），
    // 那一篇不再作为子条目重复列一次
    const [firstId, ...rest] = topic.items;
    if (!firstId || !ctx.itemsById.get(firstId)) return;
    order += 1;
    body.push(
      `<navPoint id="np${order}" playOrder="${order}"><navLabel><text>${esc(
        topic.name,
      )}</text></navLabel><content src="text/${docHrefOf(topic, firstId)}"/>`,
    );
    for (const id of rest) {
      const item = ctx.itemsById.get(id);
      if (!item) continue;
      order += 1;
      body.push(
        `<navPoint id="np${order}" playOrder="${order}"><navLabel><text>${esc(
          item.title,
        )}</text></navLabel><content src="text/${docHrefOf(topic, id)}"/></navPoint>`,
      );
    }
    body.push('</navPoint>');
  });
  return [...head, ...body, '</navMap>', '</ncx>'].join('\n');
}

export function opfXml(
  ctx: RenderContext,
  options: {
    identifier: string;
    modifiedIso: string;
    docs: Array<{ id: string; href: string; imageProps?: string }>;
    images: Array<{ file: string; mediaType: string }>;
    coverHref: string;
    /** 有封面图时：清单里要标 `cover-image`，封面页本身也成了 SVG 内容文档。 */
    coverImage?: { file: string; mediaType: string };
    publisher?: string;
    language?: string;
  },
): string {
  const { meta } = ctx;
  const coverProperties = '';
  const manifest: string[] = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
    '<item id="css" href="style.css" media-type="text/css"/>',
    `<item id="cover" href="${options.coverHref}" media-type="application/xhtml+xml"${coverProperties}/>`,
  ];
  if (options.coverImage) {
    manifest.push(
      `<item id="cover-image" href="images/${options.coverImage.file}" media-type="${options.coverImage.mediaType}" properties="cover-image"/>`,
    );
  }
  for (const doc of options.docs) {
    manifest.push(
      `<item id="${doc.id}" href="${doc.href}" media-type="application/xhtml+xml"${
        doc.imageProps ? ` properties="${doc.imageProps}"` : ''
      }/>`,
    );
  }
  for (const image of options.images) {
    // 封面图已经单独登记为 `cover-image`，别再登记一次（同一个文件出现两个 manifest 条目是坏的）
    if (options.coverImage && image.file === options.coverImage.file) continue;
    const safe = image.file.replace(/[^0-9a-zA-Z_-]/g, '_');
    manifest.push(`<item id="img-${safe}" href="images/${image.file}" media-type="${image.mediaType}"/>`);
  }

  const spine = ['<itemref idref="cover"/>', ...options.docs.map((doc) => `<itemref idref="${doc.id}"/>`)];
  const description = meta.headline ? `<dc:description>${esc(meta.headline)}</dc:description>` : '';
  // EPUB2 老阅读器（含部分国产阅读器）靠这条 metadata 认封面；EPUB3 认 properties="cover-image"
  const coverMeta = options.coverImage ? '\n    <meta name="cover" content="cover-image"/>' : '';

  return `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="${
    options.language ?? 'zh-CN'
  }">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">
    <dc:identifier id="bookid">${esc(options.identifier)}</dc:identifier>
    <dc:title>${esc(meta.bookTitle)}</dc:title>
    <dc:creator>${esc(meta.author)}</dc:creator>
    <dc:language>${options.language ?? 'zh-CN'}</dc:language>
    <dc:publisher>${esc(options.publisher ?? '知乎')}</dc:publisher>
    <dc:date>${new Date().toISOString().slice(0, 10)}</dc:date>
    ${description}
    <dc:source>${esc(meta.profileUrl)}</dc:source>
    <meta property="dcterms:modified">${options.modifiedIso}</meta>${coverMeta}
  </metadata>
  <manifest>
    ${manifest.map((line) => `    ${line}`).join('\n')}
  </manifest>
  <spine toc="ncx">
    ${spine.map((line) => `    ${line}`).join('\n')}
  </spine>
</package>
`;
}

export function containerXml(): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`;
}

export function stylesheet(): string {
  return DEFAULT_CSS;
}

// ---------------------------------------------------------------- HTML 输出
export interface HtmlPage {
  /** 相对 `html/` 的文件名。 */
  file: string;
  title: string;
  /** 完整 HTML 文本。 */
  html: string;
}

/**
 * 多页 HTML：`html/index.html` 是带侧栏目录的信息页，其余是正文页。
 * 检查抓取完整性时用它最快（浏览器打开就能点着看）。
 */
export function buildHtmlPages(ctx: RenderContext, assetsPrefix = '../_assets/'): HtmlPage[] {
  const pages: HtmlPage[] = [];
  const toc = ctx.topics
    .map((topic, index) => {
      const rows = topic.items
        .map((id) => {
          const item = ctx.itemsById.get(id);
          if (!item) return '';
          return `<li><a href="${escapeAttr(pageHrefFor(ctx, topic, id))}" data-page>${escapeHtml(
            item.title,
          )}</a><span class="meta">${Number(item.voteup ?? 0)} 赞</span></li>`;
        })
        .join('');
      return `<li><a href="sec-${index + 1}.html" data-page>${escapeHtml(topic.name)}</a>
        <ul>${rows}</ul></li>`;
    })
    .join('');

  const ranking = (ctx.meta.ranking ?? [])
    .slice(0, 30)
    .map(
      (row) =>
        `<tr><td>${row.rank}</td><td><a href="${escapeAttr(
          row.relPath.replace(/^html\//, ''),
        )}" data-page>${escapeHtml(row.title)}</a></td><td>${row.voteup}</td><td>${row.comments}</td></tr>`,
    )
    .join('');

  pages.push({
    file: 'index.html',
    title: ctx.meta.bookTitle,
    html: htmlShell({
      title: ctx.meta.bookTitle,
      toc,
      body: `<section class="info">
  <h1>${escapeHtml(ctx.meta.bookTitle)}</h1>
  <p class="meta">作者：${escapeHtml(ctx.meta.screenName)}　·　${ctx.meta.articleCount} 篇　·　${
        ctx.meta.topicCount
      } 个主题　·　${escapeHtml(ctx.meta.sortLabel)}</p>
  <p class="meta">最新一篇：${escapeHtml(ctx.meta.latestLabel)}　·　归档时间：${escapeHtml(
        ctx.meta.archivedAt,
      )}</p>
  <p class="meta">累计赞同 ${ctx.meta.totalVoteup}　·　评论 ${ctx.meta.totalComments}（保留 ${
        ctx.meta.keptComments
      } 条）</p>
  ${ctx.meta.headline ? `<blockquote>${escapeHtml(ctx.meta.headline)}</blockquote>` : ''}
  <h2>按赞同排行</h2>
  <table class="rank"><thead><tr><th>#</th><th>标题</th><th>赞同</th><th>评论</th></tr></thead><tbody>${ranking}</tbody></table>
</section>`,
    }),
  });

  ctx.topics.forEach((topic, index) => {
    const rows = topic.items
      .map((id) => {
        const item = ctx.itemsById.get(id);
        if (!item) return '';
        return `<li><a href="${escapeAttr(pageHrefFor(ctx, topic, id))}" data-page>${escapeHtml(
          item.title,
        )}</a><span class="meta">${Number(item.voteup ?? 0)} 赞 · ${Number(item.commentCount ?? 0)} 评论</span></li>`;
      })
      .join('');
    pages.push({
      file: `sec-${index + 1}.html`,
      title: topic.name,
      html: htmlShell({
        title: topic.name,
        toc,
        body: `<section class="section"><h1>${escapeHtml(topic.name)}</h1><p class="meta">${
          topic.items.length
        } 篇</p><ol class="toc-list">${rows}</ol></section>`,
      }),
    });
  });

  for (const topic of ctx.topics) {
    for (const id of topic.items) {
      const item = ctx.itemsById.get(id);
      if (!item) continue;
      const xhtml = articleXhtml(item, {
        keepImages: ctx.keepImages,
        imagePrefix: assetsPrefix,
      });
      pages.push({
        file: pageHrefFor(ctx, topic, id),
        title: item.title,
        html: htmlShell({
          title: item.title,
          toc,
          body: stripXhtmlEnvelope(xhtml),
          assetsPrefix,
        }),
      });
    }
  }
  return pages;
}

/** 单文件版：把目录 + 全部正文塞进一个 HTML，图片用 data URI 内嵌。 */
export function buildSingleFileHtml(ctx: RenderContext, imagesById: Map<string, { dataUrl: string }>): string {
  const toc = ctx.topics
    .map((topic) => {
      const rows = topic.items
        .map((id) => {
          const item = ctx.itemsById.get(id);
          if (!item) return '';
          return `<li><a href="#item-${escapeAttr(item.id)}">${escapeHtml(item.title)}</a></li>`;
        })
        .join('');
      return `<li><a href="#topic-${escapeHtml(topic.name)}">${escapeHtml(topic.name)}</a><ul>${rows}</ul></li>`;
    })
    .join('');

  const sections: string[] = [];
  for (const topic of ctx.topics) {
    sections.push(`<section class="section" id="topic-${escapeHtml(topic.name)}"><h1>${escapeHtml(topic.name)}</h1><p class="meta">${topic.items.length} 篇</p></section>`);
    for (const id of topic.items) {
      const item = ctx.itemsById.get(id);
      if (!item) continue;
      let body = articleBodyMarkdown(item, ctx.keepImages, '');
      if (ctx.keepImages) {
        for (const image of item.images ?? []) {
          const dataUrl = imagesById.get(image.file)?.dataUrl;
          if (dataUrl) body = body.split(image.url).join(dataUrl);
        }
      }
      const comments = commentsMarkdown(item);
      const html = renderMarkdown(comments ? `${body}\n\n---\n\n${comments}` : body, {
        keepImages: ctx.keepImages,
      });
      sections.push(`<section class="article" id="item-${escapeHtml(item.id)}">
<h1>${escapeHtml(item.title)}</h1>
<p class="meta">${escapeHtml(KIND_LABEL[item.kind] ?? '')} · ${escapeHtml(timeString(item.createdAt))} · 赞同 ${Number(
        item.voteup ?? 0,
      )} · 评论 ${Number(item.commentCount ?? 0)}</p>
${item.url ? `<p class="source"><a href="${escapeAttr(item.url)}">原文链接</a></p>` : ''}
<div class="content">${html}</div>
</section>`);
    }
  }

  return htmlShell({
    title: ctx.meta.bookTitle,
    toc,
    body: `<section class="info"><h1>${escapeHtml(ctx.meta.bookTitle)}</h1>
<p class="meta">作者：${escapeHtml(ctx.meta.screenName)}　·　${ctx.meta.articleCount} 篇　·　${escapeHtml(
      ctx.meta.sortLabel,
    )}　·　最新一篇 ${escapeHtml(ctx.meta.latestLabel)}</p></section>
${sections.join('\n')}`,
    singleFile: true,
  });
}

function pageHrefFor(ctx: RenderContext, topic: TopicDraft, itemId: string): string {
  const item = ctx.itemsById.get(itemId);
  const number = topic.items.indexOf(itemId) + 1;
  void item;
  return `a-${String(ctx.topics.indexOf(topic) + 1).padStart(2, '0')}-${String(number).padStart(3, '0')}.html`;
}

function stripXhtmlEnvelope(xhtml: string): string {
  const start = xhtml.indexOf('<body>');
  const end = xhtml.lastIndexOf('</body>');
  if (start === -1 || end === -1) return xhtml;
  return xhtml.slice(start + '<body>'.length, end).trim();
}

const HTML_CSS = `:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body { margin: 0; font-family: -apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; background: #f7f8fa; color: #24292f; }
.layout { display: grid; grid-template-columns: 280px minmax(0, 1fr); min-height: 100vh; }
.sidebar { position: sticky; top: 0; align-self: start; height: 100vh; overflow: auto; background: #ffffff; border-right: 1px solid #e5e7eb; padding: 16px; }
.sidebar h2 { font-size: 14px; color: #6b7280; margin: 0 0 12px; }
.sidebar ul { list-style: none; padding-left: 12px; margin: 0; }
.sidebar > ul { padding-left: 0; }
.sidebar li { margin: 3px 0; font-size: 13px; line-height: 1.5; }
.sidebar a { color: #1f2937; text-decoration: none; }
.sidebar a:hover { color: #2563eb; }
main { padding: 28px clamp(16px, 4vw, 56px) 80px; max-width: 980px; }
h1 { font-size: 1.7em; line-height: 1.35; margin: 0.2em 0 0.6em; }
h2 { font-size: 1.25em; margin: 1.4em 0 0.6em; }
p { line-height: 1.8; margin: 0.6em 0; }
.meta, .source { font-size: 13px; color: #6b7280; }
.meta a, .source a { color: #2563eb; }
blockquote { margin: 0.8em 0; padding: 0.4em 1em; border-left: 3px solid #d1d5db; background: #ffffff; color: #374151; }
img { max-width: 100%; height: auto; display: block; margin: 0.8em auto; border-radius: 6px; }
pre { background: #f3f4f6; padding: 12px; border-radius: 6px; overflow: auto; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.92em; }
table { border-collapse: collapse; width: 100%; margin: 1em 0; background: #fff; }
th, td { border: 1px solid #e5e7eb; padding: 6px 10px; text-align: left; font-size: 14px; }
.article, .section, .info { background: #ffffff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 24px clamp(16px, 3vw, 36px); margin-bottom: 20px; }
.toc-list li { margin: 4px 0; }
.rank td:first-child { width: 48px; color: #6b7280; }
@media (max-width: 900px) {
  .layout { grid-template-columns: minmax(0, 1fr); }
  .sidebar { position: static; height: auto; border-right: none; border-bottom: 1px solid #e5e7eb; }
}`;

function htmlShell(options: {
  title: string;
  toc: string;
  body: string;
  assetsPrefix?: string;
  singleFile?: boolean;
}): string {
  const prefix = options.assetsPrefix ?? '';
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${escapeHtml(options.title)}</title>
<style>${HTML_CSS}</style>
</head>
<body>
<div class="layout">
<aside class="sidebar">
<h2>目录</h2>
<ul>${options.toc}</ul>
</aside>
<main>
${options.body}
</main>
</div>
<script>
// 侧栏跳转统一走整页导航（单文件版走锚点），不依赖任何前端框架
document.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target.closest('a[data-page]') : null;
  if (!target) return;
  const href = target.getAttribute('href') || '';
  if (!href || href.startsWith('#') || href.startsWith('http')) return;
  event.preventDefault();
  window.location.href = '${prefix}' + href;
});
</script>
</body>
</html>
`;
}
