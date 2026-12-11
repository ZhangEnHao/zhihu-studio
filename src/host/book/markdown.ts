/**
 * Markdown → XHTML 渲染器（零依赖）。
 *
 * 覆盖范围按知乎正文的实际情况裁剪：标题、段落、引用（可嵌套）、有序/无序列表（可嵌套）、
 * 代码块、行内代码、加粗/斜体/删除线、链接、图片、分隔线、GFM 表格。
 * 输出保证是**良构 XML**（自闭合标签、属性转义），这样 EPUB 打包不会因为一处裸 `&` 整本书报废。
 *
 * 与 zhihu-spyder 的行为差异：那里用 Python `markdown` + `nl2br`，所以段落内换行保留为 <br/>；
 * 这里保持同样的语义（正文里的换行通常是有意义的断句）。
 */

export function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

const PLACEHOLDER = '\u0000';

function renderInline(source: string): string {
  const tokens: string[] = [];
  const stash = (html: string): string => {
    tokens.push(html);
    return `${PLACEHOLDER}${tokens.length - 1}${PLACEHOLDER}`;
  };

  let text = source ?? '';

  // 1. 行内代码先摘出来，避免里面的 `*`、`[` 被后面的规则误伤
  text = text.replace(/`([^`]+)`/g, (_match, code: string) => stash(`<code>${escapeHtml(code)}</code>`));

  // 2. 转义（此时 URL 里的 & 会变成 &amp;，在 XHTML 属性里是正确的）
  text = escapeHtml(text);

  // 3. 图片
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_match, alt: string, src: string) => {
    return `<img src="${src.replace(/"/g, '%22')}" alt="${alt}"/>`;
  });

  // 4. 链接（外链不加 target，电子书阅读器自己处理）
  text = text.replace(/\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_match, label: string, href: string) => {
    return `<a href="${href.replace(/"/g, '%22')}">${label || href}</a>`;
  });

  // 5. 裸链接补成可点（正文里偶尔直接写 URL）
  text = text.replace(/(^|[\s>])(https?:\/\/[^\s<]+)/g, (_match, lead: string, url: string) => {
    return `${lead}<a href="${url.replace(/"/g, '%22')}">${url}</a>`;
  });

  // 6. 强调
  text = text
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?![*\w])/g, '$1<em>$2</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>');

  // 7. 还原行内代码
  return text.replace(new RegExp(`${PLACEHOLDER}(\\d+)${PLACEHOLDER}`, 'g'), (_match, index: string) => {
    return tokens[Number(index)] ?? '';
  });
}

interface ListFrame {
  ordered: boolean;
  index: number;
}

const RE_FENCE = /^\s{0,3}(```+|~~~+)\s*([\w+#.-]*)\s*$/;
const RE_HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RE_HR = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const RE_LIST = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const RE_TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

export interface RenderOptions {
  /** 是否保留图片（无图模式会把图片整段去掉）。 */
  keepImages?: boolean;
  /**
   * 标题层级偏移：正文里的 `##` 在「篇」这一页里应当落到 h3（篇名是 h2），
   * 所以篇页传 1；单独渲染正文（不套页面标题）时保持 0。
   */
  headingBase?: number;
}

export function renderMarkdown(markdown: string, options: RenderOptions = {}): string {
  const keepImages = options.keepImages !== false;
  const headingBase = Math.max(0, Math.min(5, options.headingBase ?? 0));
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let index = 0;

  const isBlockStart = (line: string): boolean =>
    RE_FENCE.test(line) ||
    RE_HEADING.test(line) ||
    RE_HR.test(line) ||
    RE_LIST.test(line) ||
    /^\s{0,3}>/.test(line);

  while (index < lines.length) {
    const line = lines[index] as string;

    if (!line.trim()) {
      index += 1;
      continue;
    }

    // ---------- 代码块
    const fence = RE_FENCE.exec(line);
    if (fence) {
      const marker = fence[1] as string;
      const language = fence[2] ? ` class="language-${escapeAttr(fence[2])}"` : '';
      const buffer: string[] = [];
      index += 1;
      while (index < lines.length && !new RegExp(`^\\s{0,3}${marker[0]}{3,}`).test(lines[index] as string)) {
        buffer.push(lines[index] as string);
        index += 1;
      }
      index += 1; // 跳过收尾围栏
      out.push(`<pre><code${language}>${escapeHtml(buffer.join('\n'))}</code></pre>`);
      continue;
    }

    // ---------- 分隔线
    if (RE_HR.test(line)) {
      out.push('<hr/>');
      index += 1;
      continue;
    }

    // ---------- 标题（按 headingBase 下沉，保证一页只出一个标题、层级不跳）
    const heading = RE_HEADING.exec(line);
    if (heading) {
      const level = Math.min(6, (heading[1] as string).length + headingBase);
      out.push(`<h${level}>${renderInline(heading[2] as string)}</h${level}>`);
      index += 1;
      continue;
    }

    // ---------- 引用（可嵌套：递归处理内层）
    if (/^\s{0,3}>/.test(line)) {
      const buffer: string[] = [];
      while (index < lines.length && /^\s{0,3}>/.test(lines[index] as string)) {
        buffer.push((lines[index] as string).replace(/^\s{0,3}>\s?/, ''));
        index += 1;
      }
      out.push(`<blockquote>${renderMarkdown(buffer.join('\n'), options)}</blockquote>`);
      continue;
    }

    // ---------- 表格
    if (line.includes('|') && index + 1 < lines.length && RE_TABLE_SEP.test(lines[index + 1] as string)) {
      const headerCells = splitTableRow(line);
      index += 2;
      const bodyRows: string[][] = [];
      while (index < lines.length && (lines[index] as string).includes('|') && (lines[index] as string).trim()) {
        bodyRows.push(splitTableRow(lines[index] as string));
        index += 1;
      }
      const head = headerCells.map((cell) => `<th>${renderInline(cell)}</th>`).join('');
      const body = bodyRows
        .map((row) => `<tr>${row.map((cell) => `<td>${renderInline(cell)}</td>`).join('')}</tr>`)
        .join('');
      out.push(`<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`);
      continue;
    }

    // ---------- 列表
    if (RE_LIST.test(line)) {
      const { html, consumed } = renderList(lines, index, options);
      out.push(html);
      index = consumed;
      continue;
    }

    // ---------- 段落（段落内换行保留为 <br/>，与 zhihu-spyder 的 nl2br 行为一致）
    const paragraph: string[] = [];
    while (index < lines.length) {
      const current = lines[index] as string;
      if (!current.trim()) break;
      if (paragraph.length > 0 && isBlockStart(current)) break;
      paragraph.push(current.trim());
      index += 1;
    }
    // 注意：必须先做行内渲染再拼 <br/>，否则 <br/> 会被当成正文转义成 &lt;br/&gt;
    out.push(`<p>${paragraph.map((line) => renderInline(line)).join('<br/>')}</p>`);
  }

  let html = out.join('\n');
  if (!keepImages) {
    html = html.replace(/<img[^>]*\/>/g, '');
  }
  return html;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

interface ListItem {
  /** 一行的行内文本（续行会追加到这里，渲染时用 <br/> 连接）。 */
  lines: string[];
  children: ListNode | null;
}

interface ListNode {
  ordered: boolean;
  items: ListItem[];
}

function serializeList(node: ListNode): string {
  const tag = node.ordered ? 'ol' : 'ul';
  const items = node.items
    .map((item) => {
      const text = item.lines.map((line) => renderInline(line)).join('<br/>');
      const child = item.children ? serializeList(item.children) : '';
      return `<li>${text}${child}</li>`;
    })
    .join('');
  return `<${tag}>${items}</${tag}>`;
}

/**
 * 列表按缩进建树再序列化：嵌套列表必须落在上一项的 <li> 内部，
 * 否则结构是「ul 里直接套 ul」，阅读器排版会跑偏。
 */
function renderList(
  lines: string[],
  start: number,
  _options: RenderOptions,
): { html: string; consumed: number } {
  const first = RE_LIST.exec(lines[start] as string) as RegExpExecArray;
  const baseIndent = (first[1] as string).length;
  const root: ListNode = { ordered: /^\d/.test(first[2] as string), items: [] };
  const stack: Array<{ depth: number; node: ListNode }> = [{ depth: 1, node: root }];
  let index = start;

  const top = (): { depth: number; node: ListNode } => stack[stack.length - 1] as { depth: number; node: ListNode };
  const lastItem = (): ListItem | null => {
    const items = top().node.items;
    return items.length ? (items[items.length - 1] as ListItem) : null;
  };

  while (index < lines.length) {
    const line = lines[index] as string;
    const match = RE_LIST.exec(line);
    if (!match) {
      // 列表项里的续行（缩进的非列表文本）并入上一项
      const item = lastItem();
      if (line.trim() && /^\s{2,}/.test(line) && item) {
        item.lines.push(line.trim());
        index += 1;
        continue;
      }
      break;
    }

    const indent = (match[1] as string).length;
    const ordered = /^\d/.test(match[2] as string);
    const content = (match[3] as string).trim();
    const depth = Math.max(1, Math.floor((indent - baseIndent) / 2) + 1);

    while (stack.length > depth) stack.pop();
    if (stack.length === depth) {
      // 同级：沿用当前列表（有序/无序标记变了就另起一个兄弟列表）
      const current = top();
      if (current.node.ordered !== ordered) {
        const parent = stack[stack.length - 2];
        const sibling: ListNode = { ordered, items: [] };
        if (parent) {
          const parentItem = parent.node.items[parent.node.items.length - 1];
          if (parentItem) parentItem.children = sibling;
        }
        current.node = sibling;
      }
    }
    while (stack.length < depth) {
      const parent = top();
      const item = lastItem();
      const child: ListNode = { ordered, items: [] };
      if (item) item.children = child;
      else parent.node.items.push({ lines: [''], children: child });
      stack.push({ depth: stack.length + 1, node: child });
    }

    top().node.items.push({ lines: [content], children: null });
    index += 1;
  }

  return { html: serializeList(root), consumed: index };
}

/** 正文里的图片链接换成 EPUB/HTML 内部路径。 */
export function rewriteImageUrls(markdown: string, mapping: Record<string, string>): string {
  if (!markdown) return '';
  let out = markdown;
  for (const [url, target] of Object.entries(mapping)) {
    if (!url) continue;
    out = out.split(url).join(target);
  }
  return out;
}

/** 去掉没本地化的外部图片链接（避免电子书里出现死图）。 */
export function stripExternalImages(markdown: string): string {
  return (markdown ?? '').replace(/!\[[^\]]*\]\((?:https?:)?\/\/[^)]*\)/g, '');
}

/** 去掉所有图片（无图模式）。 */
export function stripAllImages(markdown: string): string {
  return (markdown ?? '').replace(/!\[[^\]]*\]\([^)]*\)/g, '');
}
