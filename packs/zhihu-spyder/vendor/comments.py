"""评论区抓取：主楼 + 楼中楼 + 「答主回复」全部保留。

接口事实（实测，2026-11）：
- 路径是 `/api/v4/comment_v5/{articles|answers}/{id}/root_comment`；
  写成 `/comment` 会返回 405。
- **游标分页**：首页 `offset=`（空串），后续页 `offset=<上一条评论id>_0`；
  传 `offset=0` 或 `offset=10` 都会返回 0 条 —— 这是最容易踩的坑。
- 赞数字段叫 `like_count`（不是 vote_count），作者在 `author{name,url_token}`，
  置顶是 `top` / `is_author_top`，答主本人是 `is_author`，总数在 `counts.total_counts`。
- 登录态下在页面里 fetch 这个接口不需要自己算 x-zse-96。

保留策略：
1. 按赞同（order_by=score）翻页扫描前 `scan` 条主楼；
2. 正文里保留前 `max_comments` 条；
3. **答主本人的发言一律保留**（主楼或楼中楼，哪怕排在第 300 位）；
4. 每个保留主楼抓子回复，按赞取前 `max_replies` 条，答主回复不受限；
5. 接口不可用时退回页面 DOM 采集。
"""
import logging
import re
import urllib.parse

import config
from archive import time_string
from htmldown import html_to_markdown
from session import AuthError, CrawlerError

logger = logging.getLogger(__name__)

_KIND_TO_API = {"answer": "answers", "article": "articles", "pin": "pins"}

# ---------------------------------------------------------------- DOM 兜底
_SORT_BY_SCORE_JS = """
() => {
    const words = ['按赞同', '按热度', '默认排序'];
    for (const node of document.querySelectorAll('button, div[role=button], span, a')) {
        const t = (node.innerText || '').trim();
        if (t && t.length <= 6 && words.some(w => t.indexOf(w) >= 0)) {
            try { node.click(); return t; } catch (e) {}
        }
    }
    return '';
}
"""

_EXPAND_REPLIES_JS = """
() => {
    let clicks = 0;
    for (const node of document.querySelectorAll('button, div[role=button], span')) {
        const t = (node.innerText || '').trim();
        if (!t) continue;
        if (/^(展开|展开更多|查看全部|更多回复|共\\s*\\d+\\s*条回复)/.test(t) && t.length <= 12) {
            try { node.click(); clicks++; } catch (e) {}
        }
    }
    return clicks;
}
"""

_COLLECT_COMMENTS_JS = """
() => {
    const out = [];
    const nodes = document.querySelectorAll('.CommentContent, [class*="CommentContent"]');
    for (const node of nodes) {
        const wrap = node.closest('[class*="Comment"]') || node.parentElement;
        const linkEl = wrap ? wrap.querySelector('a[href*="/people/"]') : null;
        const voteEl = wrap ? wrap.querySelector('button, [class*="Vote"], [class*="Like"]') : null;
        const timeEl = wrap ? wrap.querySelector('[class*="Time"], time') : null;
        const href = linkEl ? (linkEl.getAttribute('href') || '') : '';
        out.push({
            author: linkEl ? (linkEl.innerText || '').trim() : '',
            token: href ? href.split('/people/')[1].split('/')[0].split('?')[0] : '',
            text: (node.innerText || '').trim(),
            voteText: voteEl ? (voteEl.innerText || '').trim() : '',
            timeText: timeEl ? (timeEl.innerText || '').trim() : '',
        });
    }
    return out;
}
"""


# ---------------------------------------------------------------- 工具
def _to_int(text):
    text = (text or "").strip().replace(",", "")
    match = re.search(r"(\d+(?:\.\d+)?)\s*(万|k|K)?", text)
    if not match:
        return 0
    value = float(match.group(1))
    unit = match.group(2)
    if unit == "万":
        value *= 10000
    elif unit and unit.lower() == "k":
        value *= 1000
    return int(value)


def _is_author(comment, profile):
    token = (comment.get("authorToken") or "").strip()
    if token and profile.get("token"):
        return token == profile["token"]
    name = (comment.get("author") or "").strip()
    if name and profile.get("screen_name"):
        return name == profile["screen_name"]
    return False


def _next_cursor(paging, rows, key="id"):
    """从 paging.next 里抠 offset；抠不到就用 `最后一条id_0`（知乎的游标格式）。"""
    nxt = (paging or {}).get("next") or ""
    if nxt:
        query = urllib.parse.parse_qs(urllib.parse.urlparse(nxt).query)
        offset = (query.get("offset") or [""])[0]
        if offset:
            return offset
    if rows:
        return f"{rows[-1].get(key)}_0"
    return ""


def _normalize_comment(raw, profile):
    content = raw.get("content") or ""
    text, _images = html_to_markdown(content)
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "（图）", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    author_obj = raw.get("author") or {}
    author = (author_obj.get("name") or "").strip() or "匿名用户"
    token = (author_obj.get("url_token") or "").strip()
    return {
        "id": str(raw.get("id") or ""),
        "author": author,
        "author_token": token,
        "author_badge": "机构" if author_obj.get("is_org") else "",
        "voteup": raw.get("like_count") or raw.get("vote_count") or 0,
        "time": time_string((raw.get("created_time") or 0) * 1000),
        "text": text,
        "is_author": bool(raw.get("is_author")) or _is_author(
            {"authorToken": token, "author": author}, profile),
        "is_pinned": bool(raw.get("top") or raw.get("is_author_top")),
        "is_collapsed": bool(raw.get("collapsed")),
        "replies": [],
        "reply_total": raw.get("child_comment_count") or 0,
    }


class CommentFetcher:
    def __init__(self, session, profile, scan=None, max_comments=None, max_replies=None,
                 order="score"):
        self.session = session
        self.profile = profile
        self.scan = config.SCAN_COMMENTS if scan is None else scan
        self.max_comments = config.MAX_COMMENTS if max_comments is None else max_comments
        self.max_replies = config.MAX_REPLIES if max_replies is None else max_replies
        self.order = order

    # ------------------------------------------------------------ 对外
    def fetch(self, item):
        api_kind = _KIND_TO_API.get(item["type"])
        if not api_kind:
            return None
        try:
            result = self._fetch_api(api_kind, item["id"])
            if result:
                return result
        except AuthError:
            raise
        except CrawlerError as exc:
            logger.warning("评论接口失败（%s）：%s，尝试 DOM 兜底", item["id"], exc)
        return self._fetch_dom(item)

    # ------------------------------------------------------------ 接口
    def _fetch_api(self, api_kind, doc_id):
        scanned = []
        seen = set()
        total = 0
        cursor = ""          # 首页必须是空 offset
        page = 0
        while len(scanned) < self.scan and page < config.COMMENT_PAGES:
            page += 1
            path = config.COMMENTS_API.format(kind=api_kind, id=doc_id, order=self.order,
                                             limit=config.COMMENT_PAGE_SIZE, offset=cursor)
            data = self.session.api(path)
            rows = data.get("data") or []
            paging = data.get("paging") or {}
            counts = data.get("counts") or {}
            total = counts.get("total_counts") or total or len(rows)
            if not rows:
                if page == 1:
                    logger.debug("评论接口首页为空（%s）", doc_id)
                break
            fresh = 0
            for raw in rows:
                rid = str(raw.get("id") or "")
                if not rid or rid in seen:
                    continue
                seen.add(rid)
                scanned.append(raw)
                fresh += 1
            if paging.get("is_end") or not fresh:
                break
            cursor = _next_cursor(paging, rows)
            if not cursor or cursor == path.split("offset=")[-1]:
                break

        if not scanned:
            return None

        comments = [_normalize_comment(raw, self.profile) for raw in scanned]
        for comment, raw in zip(comments, scanned):
            comment["_raw"] = raw

        by_score = sorted(comments, key=lambda c: (-c["voteup"], c["id"]))
        top = by_score[:self.max_comments]
        keep = {c["id"] for c in top} | {c["id"] for c in comments if c["is_author"]}
        kept = [c for c in by_score if c["id"] in keep]

        for comment in kept:
            self._fill_replies(api_kind, comment)
        for comment in comments:
            comment.pop("_raw", None)

        return {
            "kept": kept,
            "scanned": len(comments),
            "total": total,
            "route": "api",
            "author_replies": sum(1 for c in kept if c["is_author"]),
        }

    def _fill_replies(self, api_kind, comment):
        raw = comment.pop("_raw", None) or {}
        embedded = raw.get("child_comments") or []
        replies = [_normalize_comment(item, self.profile) for item in embedded]
        reply_total = raw.get("child_comment_count") or len(replies)
        cursor = raw.get("child_comment_next_offset") or ""
        pages = 0
        budget = max(2, -(-self.max_replies // config.COMMENT_PAGE_SIZE) + 1)
        while len(replies) < reply_total and cursor and pages < budget:
            pages += 1
            prev_cursor = cursor
            path = config.REPLIES_API.format(cid=comment["id"], order=self.order,
                                             limit=config.COMMENT_PAGE_SIZE, offset=cursor)
            try:
                data = self.session.api(path)
            except CrawlerError as exc:
                logger.debug("回复翻页失败 %s：%s", comment["id"], exc)
                break
            rows = data.get("data") or []
            if not rows:
                break
            replies.extend(_normalize_comment(item, self.profile) for item in rows)
            if (data.get("paging") or {}).get("is_end"):
                break
            cursor = _next_cursor(data.get("paging") or {}, rows)
            if not cursor or cursor == prev_cursor:
                break

        # 同一楼里可能既有内嵌 child_comments 又翻出来一遍，按 id 去重
        unique = {}
        for reply in replies:
            if reply["text"] or reply["author"]:
                unique.setdefault(reply["id"], reply)
        replies = sorted(unique.values(), key=lambda c: (-c["voteup"], c["id"]))
        keep = {c["id"] for c in replies[:self.max_replies]}
        keep |= {c["id"] for c in replies if c["is_author"]}
        comment["replies"] = [c for c in replies if c["id"] in keep]
        comment["reply_total"] = reply_total

    # ------------------------------------------------------------ DOM
    def _fetch_dom(self, item):
        try:
            page = self.session.open_page(item["url"], wait_ms=2500,
                                          wait_selector=".Comments-container, .CommentContent")
        except CrawlerError as exc:
            logger.warning("评论 DOM 兜底打不开页面 %s：%s", item["url"], exc)
            return None
        try:
            sorted_by = page.evaluate(_SORT_BY_SCORE_JS)
            if sorted_by:
                logger.info("评论区已切换为「%s」", sorted_by)
                page.wait_for_timeout(1500)
            for _ in range(5):
                page.mouse.wheel(0, 2400)
                page.wait_for_timeout(900)
                if page.evaluate(_EXPAND_REPLIES_JS):
                    page.wait_for_timeout(900)
            rows = page.evaluate(_COLLECT_COMMENTS_JS)
        finally:
            page.close()

        if not rows:
            return None

        comments = []
        for raw in rows:
            text = raw.get("text") or ""
            if not text:
                continue
            comments.append({
                "id": f"{item['id']}-{len(comments)}",
                "author": raw.get("author") or "匿名用户",
                "author_token": raw.get("token") or "",
                "author_badge": "",
                "voteup": _to_int(raw.get("voteText")),
                "time": raw.get("timeText") or "",
                "text": text,
                "is_author": _is_author({"authorToken": raw.get("token"),
                                         "author": raw.get("author")}, self.profile),
                "is_pinned": False,
                "is_collapsed": False,
                "replies": [],
                "reply_total": 0,
            })

        by_score = sorted(comments, key=lambda c: -c["voteup"])
        top = by_score[:self.max_comments]
        keep = {c["id"] for c in top} | {c["id"] for c in comments if c["is_author"]}
        kept = [c for c in by_score if c["id"] in keep]
        return {
            "kept": kept,
            "scanned": len(comments),
            "total": len(comments),
            "route": "dom",
            "author_replies": sum(1 for c in kept if c["is_author"]),
            "note": "接口不可用，评论区按页面渲染结果采集，楼中楼可能不全",
        }
