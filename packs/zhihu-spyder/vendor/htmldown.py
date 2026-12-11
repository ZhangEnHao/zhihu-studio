"""极简 HTML -> Markdown 转换器（仅标准库）。

骨架来自 xueqiu-spyder/htmldown.py（同一份转换器），针对知乎正文做了扩展：

- 图片懒加载：知乎用 data-actualsrc / data-original / data-default-watermark-src，按优先级取
- 表情图（class="emotion"）直接丢弃，不混进正文图片列表
- 公式：`<img class="eeimg" alt="E=mc^2">` 还原成 `$E=mc^2$`，不下载知乎的公式图片
- 站内相对链接补全为 https://www.zhihu.com/...
- 视频卡 `<a class="video-box">` 保留为普通链接
- figure / figcaption / 代码块 / 表格沿用原逻辑
"""
from html.parser import HTMLParser
import re

HIDDEN_RE = re.compile(
    r'(?is)<(p|div|span|section)\b[^>]*style="[^"]*display\s*:\s*none[^"]*"[^>]*>.*?</\1\s*>')
ZHIHU_NOISE_RE = re.compile(
    r"(?i)(原创声明|本文来自知乎|作者：知乎用户|来源：知乎)")
EMOJI_HINTS = ("emotion", "emoji", "/equation/", "zhihu.com/equation")
EMOJI_CLASSES = ("emotion", "eeimg", "ztext-emoji")

BLOCK_TAGS = {
    "p", "div", "section", "article", "header", "footer", "main", "aside",
    "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "ul", "ol", "li",
    "pre", "figure", "figcaption", "tr", "table", "hr",
}
SKIP_TAGS = {"script", "style", "svg", "iframe", "video", "audio", "noscript"}
HEADING_TAGS = {"h1", "h2", "h3", "h4", "h5", "h6"}


def _absolutize(href):
    if not href:
        return ""
    href = href.strip()
    if href.startswith("//"):
        return "https:" + href
    if href.startswith("/"):
        return "https://www.zhihu.com" + href
    return href


def _pick_img_src(attrs):
    for key in ("data-actualsrc", "data-original", "data-default-watermark-src",
                "data-src", "src"):
        value = (attrs.get(key) or "").strip()
        if value:
            if value.startswith("//"):
                value = "https:" + value
            return value
    return ""


def _img_class(attrs):
    raw = (attrs.get("class") or "").lower()
    return raw


class HtmlToMarkdown(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.blocks = []
        self.buf = []
        self.images = []
        self._skip_depth = 0
        self._pre_depth = 0
        self._quote_depth = 0
        self._lists = []
        self._pending_prefix = ""
        self._href = []
        self._markers = []
        self._table_row = None

    # ---------- 输出 ----------
    def _flush(self, force=False):
        raw = "".join(self.buf)
        self.buf = []
        text = " ".join(part.strip() for part in raw.split("\n") if part.strip())
        if not text and not force:
            self._pending_prefix = ""
            return
        if self._table_row is not None:
            self._table_row.append(text.replace("|", "/"))
            if not force:
                return
        prefix = self._pending_prefix
        self._pending_prefix = ""
        quote = "> " * self._quote_depth
        if text:
            self.blocks.append(f"{quote}{prefix}{text}")

    def _start_block(self, prefix=""):
        self._flush()
        self._pending_prefix = prefix

    # ---------- 回调 ----------
    def handle_starttag(self, tag, attrs):
        tag = tag.lower()
        if tag in SKIP_TAGS:
            self._skip_depth += 1
            return
        if self._skip_depth:
            return
        a = dict(attrs)

        if tag in HEADING_TAGS:
            self._start_block("#" * int(tag[1]) + " ")
        elif tag in ("p", "div", "section", "article", "figure", "figcaption", "main", "aside"):
            self._start_block()
        elif tag == "br":
            if self._pre_depth:
                self.buf.append("\n")
            else:
                self._flush()
        elif tag == "hr":
            self._flush()
            self.blocks.append("---")
        elif tag == "blockquote":
            self._start_block()
            self._quote_depth += 1
        elif tag in ("ul", "ol"):
            self._start_block()
            self._lists.append({"tag": tag, "index": 0})
        elif tag == "li":
            if self._lists:
                cur = self._lists[-1]
                cur["index"] += 1
                mark = f"{cur['index']}. " if cur["tag"] == "ol" else "- "
            else:
                mark = "- "
            self._start_block("  " * max(0, len(self._lists) - 1) + mark)
        elif tag == "pre":
            self._flush()
            self._pre_depth += 1
            self.buf.append("```\n")
        elif tag == "code" and not self._pre_depth:
            self.buf.append("`")
        elif tag == "table":
            self._start_block()
            self._table_row = None
        elif tag == "tr":
            self._flush()
            self._table_row = []
        elif tag in ("td", "th"):
            if self._table_row is None:
                self._table_row = []
        elif tag == "a":
            href = _absolutize(a.get("href"))
            if href and not href.lower().startswith(("javascript:", "#")):
                self._href.append((href, len(self.buf)))
        elif tag == "img":
            cls = _img_class(a)
            alt = (a.get("alt") or "").strip()
            src = _pick_img_src(a)
            # 公式：知乎把 latex 渲染成图片，alt 里就是原始公式
            if "eeimg" in cls or "equation" in src.lower() or (alt and alt.startswith("\\")):
                formula = alt or ""
                if formula:
                    mark = f"$${formula}$$" if len(formula) > 24 else f"${formula}$"
                    self.buf.append(mark)
                return
            if any(hint in cls for hint in EMOJI_CLASSES):
                return
            if not src or any(hint in src.lower() for hint in EMOJI_HINTS):
                return
            self.images.append(src)
            self.buf.append(f"![图{len(self.images)}]({src})")
        elif tag in ("strong", "b"):
            self._markers.append(("**", len(self.buf)))
        elif tag in ("em", "i"):
            if not self._pre_depth:
                self._markers.append(("*", len(self.buf)))

    def handle_endtag(self, tag):
        tag = tag.lower()
        if tag in SKIP_TAGS:
            self._skip_depth = max(0, self._skip_depth - 1)
            return
        if self._skip_depth:
            return

        if tag == "a" and self._href:
            href, idx = self._href.pop()
            if idx <= len(self.buf):
                text = "".join(self.buf[idx:]).strip()
                del self.buf[idx:]
                if text:
                    self.buf.append(f"[{text}]({href})")
        elif tag in ("strong", "b") and self._markers:
            self._close_marker()
        elif tag in ("em", "i") and self._markers:
            self._close_marker()
        elif tag == "code" and not self._pre_depth:
            self.buf.append("`")
        elif tag == "pre":
            self._pre_depth = max(0, self._pre_depth - 1)
            self.buf.append("\n```")
            self._flush()
        elif tag == "blockquote":
            self._flush()
            self._quote_depth = max(0, self._quote_depth - 1)
        elif tag in ("ul", "ol"):
            self._flush()
            if self._lists:
                self._lists.pop()
        elif tag == "tr":
            if self._table_row:
                self.blocks.append("| " + " | ".join(self._table_row) + " |")
            self._table_row = None
            self._pending_prefix = ""
        elif tag in BLOCK_TAGS:
            self._flush()

    def handle_data(self, data):
        if self._skip_depth:
            return
        if self._pre_depth:
            self.buf.append(data)
        else:
            self.buf.append(data.replace("\r", " ").replace("\n", " "))

    # ---------- 内部 ----------
    def _close_marker(self):
        marker, idx = self._markers.pop()
        if idx > len(self.buf):
            return
        self.buf.insert(idx, marker)
        self.buf.append(marker)

    def markdown(self):
        self._flush()
        out = []
        for block in self.blocks:
            block = block.rstrip()
            if block:
                out.append(block)
        return "\n\n".join(out).strip()


def html_to_markdown(html):
    """把一段 HTML 转成 Markdown，返回 (markdown, images)。"""
    if not html:
        return "", []
    html = HIDDEN_RE.sub("", html)
    parser = HtmlToMarkdown()
    parser.feed(html)
    parser.close()
    text = parser.markdown()
    return text, list(dict.fromkeys(parser.images))


def plain_text(html, limit=None):
    """取纯文本（用于分类打分与标题推断）。"""
    md, _ = html_to_markdown(html)
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", md)
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"[#>*`~|]+", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    if limit:
        return text[:limit]
    return text
