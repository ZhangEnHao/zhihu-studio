"""归档层：把抓到的条目写成 Markdown（每篇一个文件）+ 目录 + 元数据。

骨架来自 xueqiu-spyder/archive.py，字段换成知乎的（type / voteup / question / comments）。
"""
import json
import logging
import os
import re
from datetime import datetime

import config

logger = logging.getLogger(__name__)

MAX_NAME_LEN = 60
INDEX_NAME = config.INDEX_NAME
META_NAME = config.META_NAME
ASSETS_DIR = config.ASSETS_DIR
RAW_DIR = config.RAW_DIR

# Windows 文件名非法字符
_ILLEGAL = re.compile(r'[\\/:*?"<>|\r\n\t]')
_SPACES = re.compile(r"\s+")


def sanitize_component(text, max_len=MAX_NAME_LEN):
    text = (text or "").strip()
    text = _ILLEGAL.sub(" ", text)
    text = _SPACES.sub(" ", text).strip(" .")
    if len(text) > max_len:
        text = text[:max_len].rstrip(" .")
    return text or "未命名"


def ms_to_datetime(ms):
    if not ms:
        return None
    value = float(ms)
    if value > 1e11:          # 毫秒
        value = value / 1000.0
    return datetime.fromtimestamp(value)


def date_string(ms):
    dt = ms_to_datetime(ms)
    return dt.strftime("%Y-%m-%d") if dt else "0000-00-00"


def time_string(ms):
    dt = ms_to_datetime(ms)
    return dt.strftime("%Y-%m-%d %H:%M") if dt else ""


def build_filename(created_at, title, taken=None):
    """YYYY-MM-DD-标题.md，重名时补 -2/-3。"""
    base = f"{date_string(created_at)}-{sanitize_component(title, 40)}"
    name = base + ".md"
    if not taken:
        return name
    index = 2
    while name in taken:
        name = f"{base}-{index}.md"
        index += 1
    return name


def _yaml_value(value):
    text = str(value if value is not None else "")
    text = text.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{text}"'


def _quote_md(text):
    lines = (text or "").split("\n")
    return "\n".join("> " + line if line.strip() else ">" for line in lines)


# 评论里的知乎表情（[吃瓜]、[大笑]…）会被解析成图片链接，归档时还原成文字
_EMOJI_LINK_RE = re.compile(
    r"\[\[([^\]]{0,8})\]\]\((?:https?:)?//pic[0-9]*\.zhimg\.com/[^)]*\)")
_EMOJI_IMG_RE = re.compile(
    r"!\[[^\]]*\]\((?:https?:)?//pic[0-9]*\.zhimg\.com/[^)]*?\.(?:gif|png)[^)]*\)")


def clean_comment_text(text):
    """去掉表情图片，只留 `[吃瓜]` 这类文字标记。"""
    text = (text or "")
    text = _EMOJI_LINK_RE.sub(r"\1", text)
    text = _EMOJI_IMG_RE.sub("", text)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def _comment_block(comment, depth=0, max_replies=None):
    """渲染一条评论（含楼中楼）。depth=1 时整体再缩进一层引用。"""
    author = comment.get("author") or "匿名用户"
    bits = []
    if comment.get("voteup"):
        bits.append(f"赞 {comment['voteup']}")
    if comment.get("time"):
        bits.append(comment["time"])
    if comment.get("is_author"):
        bits.append("作者")
    if comment.get("is_pinned"):
        bits.append("置顶")
    head = f"**@{author}**"
    if bits:
        head += " · " + " · ".join(bits)
    body = clean_comment_text(comment.get("text")) or "（评论内容为空）"
    block = head + "\n\n" + body
    rendered = _quote_md(block)
    if depth:
        rendered = "\n".join("> " + line if line.strip() else ">"
                             for line in rendered.split("\n"))

    replies = comment.get("replies") or []
    if max_replies is not None:
        replies = replies[:max_replies]
    for reply in replies:
        rendered += "\n\n" + _comment_block(reply, depth=depth + 1)
    return rendered


class Archive:
    def __init__(self, root):
        self.root = os.path.abspath(root)
        self.assets_dir = os.path.join(self.root, ASSETS_DIR)
        self.raw_dir = os.path.join(self.root, RAW_DIR)
        for path in (self.root, self.assets_dir, self.raw_dir):
            os.makedirs(path, exist_ok=True)

    # ---------- 原始数据 ----------
    def raw_path(self, name):
        return os.path.join(self.raw_dir, name)

    def has_raw(self, name):
        return os.path.exists(self.raw_path(name))

    def save_raw_json(self, name, data):
        path = self.raw_path(name)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
        return path

    def load_raw_json(self, name):
        path = self.raw_path(name)
        if not os.path.exists(path):
            return None
        try:
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception as exc:
            logger.warning("读取缓存失败 %s: %s", path, exc)
            return None

    # ---------- 资产 ----------
    def save_asset(self, filename, data):
        path = os.path.join(self.assets_dir, filename)
        with open(path, "wb") as f:
            f.write(data)
        return path

    def asset_path(self, filename):
        return os.path.join(self.assets_dir, filename)

    # ---------- 文章 ----------
    def write_article(self, article, topic_dir, filename):
        topic_path = os.path.join(self.root, *topic_dir.replace("\\", "/").split("/"))
        os.makedirs(topic_path, exist_ok=True)
        path = os.path.join(topic_path, filename)
        up = "../" * (len(topic_dir.replace("\\", "/").split("/")))

        body = article.get("body", "")
        for url, local in (article.get("image_map") or {}).items():
            body = body.replace(url, f"{up}{ASSETS_DIR}/{local}")

        lines = [
            "---",
            f"title: {_yaml_value(article.get('title', ''))}",
            f"date: {_yaml_value(time_string(article.get('created_at')))}",
            f"author: {_yaml_value(article.get('author', ''))}",
            f"type: {_yaml_value(article.get('type', 'answer'))}",
            f"source: {_yaml_value(article.get('url', ''))}",
            f"zhihu_id: {_yaml_value(article.get('id', ''))}",
            f"topic: {_yaml_value(article.get('topic', ''))}",
        ]
        if article.get("question"):
            lines.append(f"question: {_yaml_value(article['question'])}")
        lines += [
            f"voteup: {int(article.get('voteup') or 0)}",
            f"comments: {int(article.get('comment_count') or 0)}",
            f"comments_kept: {int(article.get('comments_kept') or 0)}",
            "---",
            "",
            f"# {article.get('title', '无标题')}",
            "",
        ]

        meta_bits = [
            time_string(article.get("created_at")),
            f"赞同 {int(article.get('voteup') or 0)}",
            f"评论 {int(article.get('comment_count') or 0)}",
        ]
        kind_label = {"answer": "回答", "article": "文章", "pin": "想法"}.get(
            article.get("type", "answer"), "内容")
        meta_bits.insert(0, kind_label)
        if article.get("url"):
            meta_bits.append(f"[原文]({article['url']})")
        lines.append("> " + " · ".join(b for b in meta_bits if b))
        lines.append("")

        if article.get("question"):
            lines.append(f"> 问题：{article['question']}")
            lines.append("")

        lines.append(body.strip())
        lines.append("")

        comments = article.get("comments") or []
        if comments:
            total = int(article.get("comment_count") or 0)
            kept = article.get("comments_kept") or len(comments)
            lines.append("---")
            lines.append("")
            lines.append(f"## 评论区（按赞同排序，保留 {kept} / 共 {total} 条）")
            lines.append("")
            if article.get("comment_note"):
                lines.append(f"> {article['comment_note']}")
                lines.append("")
            for comment in comments:
                lines.append(_comment_block(comment, max_replies=article.get("max_replies")))
                lines.append("")

        with open(path, "w", encoding="utf-8", newline="\n") as f:
            f.write("\n".join(lines) + "\n")

        rel = os.path.join(topic_dir, filename).replace("\\", "/")
        return path, rel

    # ---------- 索引 ----------
    def write_index(self, meta, topics, articles_by_id):
        book_title = meta.get("book_title") or f"{meta.get('screen_name', '')}知乎文集"
        lines = [
            f"# {book_title}",
            "",
            f"> 作者：{meta.get('screen_name', '')}　|　主页：{meta.get('profile_url', '')}  ",
            f"> 归档时间：{meta.get('archived_at', '')}  ",
            f"> 最新一篇：{meta.get('latest_label', '')}  ",
            f"> 共 {meta.get('article_count', 0)} 篇，分 {len(topics)} 个主题，"
            f"排序：{meta.get('sort_label', '按赞同')}  ",
        ]
        if meta.get("headline"):
            lines.append(f"> 简介：{meta['headline']}")
        lines += ["", "---", ""]

        ranking = meta.get("ranking") or []
        if ranking:
            lines.append(f"## 按赞排行（全 {len(ranking)} 篇）")
            lines.append("")
            for row in ranking[:50]:
                rel = row.get("rel_path", "")
                link = rel.replace(" ", "%20") if rel else ""
                kind = {"answer": "答", "article": "文", "pin": "想"}.get(row.get("type"), "·")
                title = row.get("title", "")
                cell = f"[{title}]({link})" if link else title
                lines.append(f"{row.get('rank')}. [{kind}] {cell} — 赞同 "
                             f"{int(row.get('voteup') or 0)}，评论 "
                             f"{int(row.get('comments') or 0)}")
            if len(ranking) > 50:
                lines.append("")
                lines.append(f"> 其余 {len(ranking) - 50} 篇见下方主题分组。")
            lines.append("")
            lines.append("---")
            lines.append("")

        rank = 0
        for topic in topics:
            lines.append(f"## {topic['name']}（{len(topic['articles'])} 篇）")
            lines.append("")
            for art_id in topic["articles"]:
                art = articles_by_id.get(str(art_id))
                if not art:
                    continue
                rank += 1
                rel = art.get("rel_path", "")
                link = rel.replace(" ", "%20") if rel else ""
                kind = {"answer": "答", "article": "文", "pin": "想"}.get(art.get("type"), "·")
                lines.append(
                    f"{rank}. [{kind}] [{art.get('title', '')}]({link}) "
                    f"— 赞同 {int(art.get('voteup') or 0)}，评论 {int(art.get('comment_count') or 0)}")
            lines.append("")

        path = os.path.join(self.root, INDEX_NAME)
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            f.write("\n".join(lines) + "\n")
        return path

    def write_meta(self, meta):
        path = os.path.join(self.root, META_NAME)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)
        return path

    def load_meta(self):
        path = os.path.join(self.root, META_NAME)
        if not os.path.exists(path):
            return None
        try:
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return None


def image_filename(key, index, url):
    """img-<条目ID>-<n>.<ext>"""
    ext = ".jpg"
    match = re.search(r"\.(jpg|jpeg|png|gif|webp|bmp)(?:\?|$)", (url or "").lower())
    if match:
        ext = "." + ("jpg" if match.group(1) == "jpeg" else match.group(1))
    safe = re.sub(r"[^0-9A-Za-z_-]", "", str(key)) or "x"
    return f"img-{safe}-{index:02d}{ext}"
