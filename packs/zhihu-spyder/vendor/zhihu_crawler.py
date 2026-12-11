"""知乎抓取层：目标解析 / 资料 / 列表分页 / 单篇详情。

三层降级策略（每层都打日志，真跑时一眼能看出走的哪条路）：

列表：v4 members 接口 → 个人主页 DOM 滚动采集链接
正文：v4 单实体接口 → 详情页 js-initialData（SSR） → 详情页 .RichText DOM
"""
import json
import logging
import re
import time
import urllib.parse

import config
from session import AuthError, CrawlerError, ZhihuSession

logger = logging.getLogger(__name__)

KIND_ANSWER = "answer"
KIND_ARTICLE = "article"
KIND_PIN = "pin"

_TAB_BY_KIND = {KIND_ANSWER: "answers", KIND_ARTICLE: "posts", KIND_PIN: "pins"}

_COLLECT_LINKS_JS = """
() => {
    const out = [];
    for (const a of document.querySelectorAll('a[href]')) {
        const h = a.getAttribute('href') || '';
        if (h.includes('/answer/') || /\\/p\\/\\d{6,}/.test(h) || h.includes('/pin/')) {
            out.push(h.startsWith('//') ? 'https:' + h : h);
        }
    }
    return out;
}
"""

_CLICK_MORE_JS = """
() => {
    const words = ['加载更多', '查看更多', '展开更多', '更多内容'];
    for (const node of document.querySelectorAll('button, div, span, a')) {
        const t = (node.innerText || '').trim();
        if (t && t.length <= 6 && words.some(w => t === w || t.startsWith(w))) {
            try { node.click(); return t; } catch (e) {}
        }
    }
    return '';
}
"""

_SEARCH_JS_TEMPLATE = (
    "https://www.zhihu.com/api/v4/search_v3?t=general&q={q}&correction=1"
    "&offset=0&limit=10&lc_idx=0&show_all_topics=0")

# 个人主页 DOM 兜底（接口不可用时用）
_PROFILE_INFO_JS = """
() => {
    const pick = (sels) => {
        for (const s of sels) {
            const e = document.querySelector(s);
            if (e && (e.innerText || '').trim()) return e.innerText.trim();
        }
        return '';
    };
    const counts = {};
    const labels = ['动态', '回答', '视频', '提问', '文章', '专栏', '想法', '收藏', '关注订阅'];
    for (const node of document.querySelectorAll('a, li, div, span')) {
        const t = (node.innerText || '').replace(/\\s+/g, ' ').trim();
        if (t.length > 12) continue;
        for (const label of labels) {
            const m = t.match(new RegExp('^' + label + '\\\\s*([0-9.]+\\\\s*万?)'));
            if (m) { counts[label] = m[1].replace(/\\s+/g, ''); break; }
        }
    }
    let avatar = '';
    const img = document.querySelector('.ProfileHeader-avatar img, .Avatar img, img[alt*="头像"]');
    if (img) avatar = img.getAttribute('src') || img.getAttribute('data-src') || '';
    if (!avatar) {
        const any = Array.from(document.querySelectorAll('img')).find(
            i => ((i.getAttribute('src') || '').indexOf('zhimg.com') >= 0));
        if (any) avatar = any.getAttribute('src');
    }
    const name = pick(['.ProfileHeader-name', '.ProfileMain-header h1', 'h1'])
        || (document.title || '').split(' - ')[0];
    const headline = pick(['.ProfileHeader-headline', '.ProfileHeader-infoItem']);
    return {name: name, headline: headline, avatar: avatar, counts: counts};
}
"""


def _parse_count(text):
    """'317' / '1.2万' -> int"""
    text = str(text or "").replace(",", "").strip()
    if not text:
        return 0
    match = re.match(r"([0-9]+(?:\.[0-9]+)?)\s*(万)?", text)
    if not match:
        return 0
    value = float(match.group(1))
    return int(value * 10000) if match.group(2) else int(value)


def _first_number(text):
    """从「赞同 1.2 万」「21 条评论」这类文案里抠第一个数字。"""
    text = str(text or "").replace(",", "").replace(" ", "")
    match = re.search(r"([0-9]+(?:\.[0-9]+)?)(万|k|K)?", text)
    if not match:
        return 0
    value = float(match.group(1))
    unit = match.group(2)
    if unit == "万":
        value *= 10000
    elif unit and unit.lower() == "k":
        value *= 1000
    return int(value)


# 详情页按钮上的赞数/评论数（SSR 里没有，只能读页面）
_DOM_STATS_JS = """
() => {
    const txt = (sel) => { const e = document.querySelector(sel); return e ? (e.innerText || '').trim() : ''; };
    let vote = txt('.VoteButton') || txt('button[class*="Vote"]');
    let comment = txt('#comment-count');
    const buttons = Array.from(document.querySelectorAll('button, div[role=button]'));
    for (const b of buttons) {
        const t = (b.innerText || '').trim();
        if (!vote && t.indexOf('赞同') >= 0) vote = t;
        if (!comment && t.indexOf('条评论') >= 0) comment = t;
    }
    return {voteText: vote, commentText: comment, title: txt('h1')};
}
"""



def _as_https(url):
    """知乎 paging.next 返回 http://，从 https 页面 fetch 会被拦，统一升级。"""
    url = (url or "").strip()
    if not url:
        return ""
    if url.startswith("http://"):
        return "https://" + url[len("http://"):]
    if url.startswith("/"):
        return "https://www.zhihu.com" + url
    return url


def _to_ms(value):
    """知乎接口的时间字段有秒也有毫秒，统一成毫秒。"""
    try:
        value = float(value or 0)
    except (TypeError, ValueError):
        return 0
    if value <= 0:
        return 0
    return int(value * 1000) if value < 1e11 else int(value)


def parse_target(raw):
    """把任意写法解析成知乎 url_token。

    支持：主页 URL、带 tab 的 URL、纯 token、32 位 member id、昵称（走搜索）。
    """
    text = (raw or "").strip().strip('"\'')
    if not text:
        raise CrawlerError("目标为空")
    if text.isdigit():
        return "id", text

    match = re.match(r"^(?:https?://)?(?:www\.|zhuanlan\.)?zhihu\.com/(.*)$", text, re.I)
    path = match.group(1) if match else text
    path = path.split("?")[0].split("#")[0].strip("/")
    parts = [p for p in path.split("/") if p]

    if not parts:
        return "name", text
    if parts[0] in ("people", "org") and len(parts) > 1:
        return "token", parts[1]
    if parts[0] in ("question", "answer", "p", "pin"):
        raise CrawlerError(f"这不是用户主页地址：{raw}（请给 https://www.zhihu.com/people/xxx）")
    if len(parts) == 1 and re.fullmatch(r"[A-Za-z0-9_\-]{2,60}", parts[0]):
        return "token", parts[0]
    if re.fullmatch(r"[0-9a-f]{32}", parts[0]):
        return "id", parts[0]
    return "name", text


class ZhihuCrawler:
    def __init__(self, session=None, keep_open=False):
        self.session = session or ZhihuSession()
        self._profile_cache = {}
        # 单实体接口经常被风控（403），连续两次失败就直接放弃这条路改走 SSR，
        # 否则每篇都要白白等 30~40 秒退避。
        self._detail_api_failures = 0
        self._detail_api_disabled = False

    # ------------------------------------------------------------ 目标
    def resolve_token(self, raw):
        """返回 url_token。"""
        kind, value = parse_target(raw)
        if kind == "token":
            return value
        if kind == "id":
            profile = self.get_profile(value)
            token = profile.get("token") or ""
            if not token:
                raise CrawlerError(f"无法从 id {value} 解析出 url_token")
            self._profile_cache[token] = profile
            return token
        return self.search_token(value)

    def search_token(self, keyword):
        """昵称 -> token（需要登录；搜不到就报错让用户直接给主页地址）。"""
        query = urllib.parse.quote(keyword)
        path = _SEARCH_JS_TEMPLATE.format(q=query)
        try:
            data = self.session.api(path)
        except CrawlerError as exc:
            raise CrawlerError(
                f"搜索「{keyword}」失败（{exc}）。请直接给我主页地址，"
                f"例如 https://www.zhihu.com/people/shi-san-42-49") from exc
        for row in (data.get("data") or []):
            obj = row.get("object") or {}
            if obj.get("type") in ("people", "user") and obj.get("url_token"):
                return obj["url_token"]
            if row.get("type") == "search_result" and (obj.get("url_token")):
                return obj["url_token"]
        raise CrawlerError(f"没搜到用户「{keyword}」，请改用主页地址")

    # ------------------------------------------------------------ 资料
    def get_profile(self, token_or_id):
        key = str(token_or_id)
        cached = self._profile_cache.get(key)
        if cached:
            return cached

        # 接口前必须先用内容页预热（全新浏览器直接打接口会 40353）
        profile_url = config.PROFILE_URL.format(token=key)
        self.session.warm_url = profile_url

        include = ("include=name,url_token,avatar_url,headline,description,articles_count,"
                   "answers_count,pins_count,follower_count")
        profile = None
        try:
            data = self.session.api(f"{config.MEMBER_API.format(token=key)}?{include}")
            if isinstance(data, dict) and data.get("url_token"):
                profile = self._profile_from_api(data, key)
            else:
                logger.warning("资料接口返回异常结构：%s", str(data)[:160])
        except AuthError as exc:
            logger.warning("资料接口不可用（%s），改从个人主页页面采集", str(exc)[:80])

        if profile is None:
            profile = self._profile_from_dom(key)
        elif not profile.get("answers_count"):
            # 会员接口不返回回答数，从主页导航栏补一次（用来做"抓全了吗"的校验）
            counts = self._dom_counts(profile["profile_url"])
            for key, label in (("answers_count", "回答"), ("articles_count", "文章"),
                               ("pins_count", "想法")):
                if not profile.get(key):
                    profile[key] = _parse_count(counts.get(label))

        # 主页导航栏的数字经常不可靠（实测见过「回答 3」而实际 3855），
        # 用列表接口第一页的 paging.totals 校正，一条请求就能拿到。
        if profile.get("token"):
            for kind_key, template in (("answers_count", config.ANSWERS_API),
                                       ("articles_count", config.ARTICLES_API)):
                try:
                    probe = self.session.api(
                        template.format(token=profile["token"], offset=0, limit=1), retries=1)
                    totals = (probe.get("paging") or {}).get("totals")
                    if totals:
                        profile[kind_key] = int(totals)
                except CrawlerError:
                    pass

        self._profile_cache[profile["token"]] = profile
        logger.info("用户：%s（回答 %s / 文章 %s / 想法 %s）",
                    profile["screen_name"], profile["answers_count"],
                    profile["articles_count"], profile["pins_count"])
        return profile

    @staticmethod
    def _profile_from_api(data, fallback_token):
        return {
            "token": data.get("url_token") or fallback_token,
            "member_id": data.get("id") or "",
            "screen_name": data.get("name") or fallback_token,
            "headline": data.get("headline") or "",
            "description": data.get("description") or "",
            "avatar_url": data.get("avatar_url") or "",
            "followers_count": data.get("follower_count") or 0,
            "answers_count": data.get("answers_count") or 0,
            "articles_count": data.get("articles_count") or 0,
            "pins_count": data.get("pins_count") or 0,
            "profile_url": config.PROFILE_URL.format(token=data.get("url_token") or fallback_token),
            "source": "api",
        }

    def _profile_from_dom(self, token):
        """接口不可用时从个人主页抓资料（页面 SSR 里一定有用户名和头像）。"""
        url = config.PROFILE_URL.format(token=token)
        info = self._dom_info(url)
        counts = info.get("counts") or {}
        profile = {
            "token": token,
            "member_id": "",
            "screen_name": (info.get("name") or token).strip(),
            "headline": (info.get("headline") or "").strip(),
            "description": (info.get("description") or "").strip(),
            "avatar_url": info.get("avatar") or "",
            "followers_count": _parse_count(counts.get("关注者")),
            "answers_count": _parse_count(counts.get("回答")),
            "articles_count": _parse_count(counts.get("文章")),
            "pins_count": _parse_count(counts.get("想法")),
            "profile_url": url,
            "source": "dom",
        }
        if not profile["screen_name"]:
            raise CrawlerError(f"抓不到用户资料：{url}")
        return profile

    def _dom_info(self, url, wait_ms=2200):
        """打开个人主页读一份 DOM 信息（昵称/简介/头像/各项计数）。"""
        page = self.session.open_page(url, wait_ms=wait_ms,
                                      wait_selector=".ProfileHeader, .ProfileMain, h1")
        try:
            return page.evaluate(_PROFILE_INFO_JS) or {}
        finally:
            page.close()

    def _dom_counts(self, url):
        try:
            info = self._dom_info(url, wait_ms=1800)
        except CrawlerError as exc:
            logger.debug("读取主页计数失败：%s", exc)
            return {}
        return info.get("counts") or {}

    # ------------------------------------------------------------ 列表
    def iter_items(self, profile, kinds=(KIND_ANSWER, KIND_ARTICLE), max_pages=None,
                   stop_when=None, verify_counts=True, start_offset=0):
        """逐条产出标准化条目（内容可能为空，后面再补）。

        stop_when(items) 返回 True 时停止（增量续爬用）。
        verify_counts=False 用于增量模式：本来就只抓新增，不能拿「主页总数」要求抓全。
        """
        token = profile["token"]
        limit = max_pages or 10 ** 6
        for kind in kinds:
            expected = {KIND_ANSWER: profile.get("answers_count"),
                        KIND_ARTICLE: profile.get("articles_count"),
                        KIND_PIN: profile.get("pins_count")}.get(kind) or 0
            used = []
            try:
                for item in self._iter_api(token, kind, limit, stop_when, start_offset):
                    used.append(item)
                    yield item
            except AuthError:
                raise
            except CrawlerError as exc:
                logger.warning("接口列表失败（%s）：%s，改用页面滚动采集", kind, exc)
            if used:
                logger.info("%s：接口取到 %s 条（主页显示 %s 条）", kind, len(used), expected)
                if not verify_counts:
                    continue
                if expected and len(used) < expected * 0.9:
                    logger.warning("%s 接口只拿到 %s / %s 条，继续用页面补", kind, len(used), expected)
                else:
                    continue
            known = {item["id"] for item in used}
            for item in self._iter_dom(token, kind, known=known, max_pages=limit):
                yield item

    def _iter_api(self, token, kind, limit, stop_when, start_offset=0):
        template = {KIND_ANSWER: config.ANSWERS_API,
                    KIND_ARTICLE: config.ARTICLES_API,
                    KIND_PIN: config.PINS_API}[kind]
        url = template.format(token=token, offset=int(start_offset or 0), limit=config.PAGE_SIZE)
        seen = set()
        stall = 0
        for page in range(1, limit + 1):
            data = self.session.api(url)
            rows = data.get("data") or []
            if not rows:
                return
            items = []
            for row in rows:
                item = self._normalize(kind, row)
                if not item["id"] or item["id"] in seen:
                    continue
                seen.add(item["id"])
                items.append(item)
            for item in items:
                yield item
            paging = data.get("paging") or {}
            totals = paging.get("totals") or 0
            logger.info("%s 第 %s 页：新增 %s 条（累计 %s/%s）", kind, page, len(items),
                        len(seen), totals)
            if stop_when and items and stop_when(items):
                logger.info("碰上已归档内容，%s 增量停止", kind)
                return
            if totals and len(seen) >= totals:
                logger.info("%s 列表已抓全（%s 条）", kind, len(seen))
                return
            if paging.get("is_end"):
                return
            stall = stall + 1 if not items else 0
            if stall >= 2:
                logger.info("%s 连续两页没有新内容，停止翻页", kind)
                return
            next_url = _as_https(paging.get("next"))
            if next_url:
                url = next_url          # paging.next 是 http://，必须升级成 https 才能 fetch
            else:
                url = template.format(token=token, offset=page * config.PAGE_SIZE,
                                      limit=config.PAGE_SIZE)

    def _iter_dom(self, token, kind, known=None, max_pages=10 ** 6):
        """接口不行时：打开个人主页对应 tab，滚动采集链接。"""
        tab = _TAB_BY_KIND[kind]
        url = config.PROFILE_TAB_URL.format(token=token, tab=tab)
        logger.info("DOM 采集：%s", url)
        page = self.session.open_page(url, wait_ms=2500,
                                      wait_selector=".List-item, .ContentItem, .ProfileMain")
        seen = set(known or [])
        try:
            stall = 0
            last_count = 0
            for round_index in range(1, max_pages + 1):
                for _ in range(3):
                    page.mouse.wheel(0, 4000)
                    page.wait_for_timeout(900)
                clicked = page.evaluate(_CLICK_MORE_JS)
                if clicked:
                    logger.info("点击「%s」", clicked)
                    page.wait_for_timeout(1600)
                links = page.evaluate(_COLLECT_LINKS_JS)
                fresh = []
                for link in links:
                    item = self._from_link(kind, link)
                    if not item or item["id"] in seen:
                        continue
                    if kind == KIND_ARTICLE and "/p/" not in link:
                        continue
                    if kind == KIND_ANSWER and "/answer/" not in link:
                        continue
                    seen.add(item["id"])
                    fresh.append(item)
                for item in fresh:
                    yield item
                total = len(seen)
                logger.info("DOM 第 %s 轮：新增 %s 条（累计 %s）", round_index, len(fresh), total)
                if total == last_count:
                    stall += 1
                    if stall >= 2:
                        logger.info("页面没有更多可加载的内容了")
                        return
                else:
                    stall = 0
                last_count = total
        finally:
            page.close()

    # ------------------------------------------------------------ 标准化
    def _normalize(self, kind, row):
        row = row or {}
        if kind == KIND_ANSWER:
            question = row.get("question") or {}
            qid = question.get("id") or ""
            item = {
                "id": str(row.get("id") or ""),
                "type": KIND_ANSWER,
                "question": (question.get("title") or "").strip(),
                "question_id": qid,
                "title": (question.get("title") or "").strip(),
                "url": config.ANSWER_URL.format(qid=qid, aid=row.get("id")),
                "created_at": _to_ms(row.get("created_time") or row.get("created")),
                "updated_at": _to_ms(row.get("updated_time")),
                "voteup": row.get("voteup_count") or 0,
                "comment_count": row.get("comment_count") or 0,
                "content_html": row.get("content") or "",
                "author": (row.get("author") or {}).get("name") or "",
            }
        elif kind == KIND_ARTICLE:
            item = {
                "id": str(row.get("id") or ""),
                "type": KIND_ARTICLE,
                "question": "",
                "question_id": "",
                "title": (row.get("title") or "").strip(),
                "url": config.ARTICLE_URL.format(id=row.get("id")),
                "created_at": _to_ms(row.get("created") or row.get("created_time")),
                "updated_at": _to_ms(row.get("updated") or row.get("updated_time")),
                "voteup": row.get("voteup_count") or 0,
                "comment_count": row.get("comment_count") or 0,
                "content_html": row.get("content") or "",
                "author": (row.get("author") or {}).get("name") or "",
            }
        else:
            item = {
                "id": str(row.get("id") or ""),
                "type": KIND_PIN,
                "question": "",
                "question_id": "",
                "title": (row.get("excerpt_title") or row.get("excerpt") or "想法")[:60],
                "url": config.PIN_URL.format(id=row.get("id")),
                "created_at": _to_ms(row.get("created") or row.get("created_time")),
                "updated_at": _to_ms(row.get("updated") or row.get("updated_time")),
                "voteup": row.get("like_count") or 0,
                "comment_count": row.get("comment_count") or 0,
                "content_html": row.get("content") or "",
                "author": "",
            }
        if not item["title"]:
            item["title"] = f"无标题{item['id'][-4:]}"
        return item

    @staticmethod
    def _from_link(kind, link):
        if kind == KIND_ANSWER:
            match = re.search(r"/question/(\d+)/answer/(\d+)", link)
            if not match:
                return None
            qid, aid = match.group(1), match.group(2)
            return {"id": aid, "type": KIND_ANSWER, "question_id": qid,
                    "url": config.ANSWER_URL.format(qid=qid, aid=aid),
                    "title": "", "question": "", "created_at": 0, "updated_at": 0,
                    "voteup": 0, "comment_count": 0, "content_html": "", "author": ""}
        if kind == KIND_ARTICLE:
            match = re.search(r"/(?:p|article)/(\d{6,})", link)
            if not match:
                return None
            aid = match.group(1)
            return {"id": aid, "type": KIND_ARTICLE, "question_id": "", "question": "",
                    "url": config.ARTICLE_URL.format(id=aid), "title": "",
                    "created_at": 0, "updated_at": 0, "voteup": 0, "comment_count": 0,
                    "content_html": "", "author": ""}
        return None

    # ------------------------------------------------------------ 详情
    def fetch_detail(self, item, retries=2):
        """补全单条：正文 HTML、赞数、评论数、时间。

        返回 (item, 用了哪条路) —— 'api' / 'ssr' / 'dom' / ''。
        """
        last_error = None
        for attempt in range(1, retries + 1):
            try:
                filled, route = self._fetch_detail_once(item)
                if filled:
                    return filled, route
            except AuthError:
                raise
            except CrawlerError as exc:
                last_error = exc
                logger.debug("详情失败 %s：%s", item.get("id"), exc)
            if attempt < retries:
                time.sleep(2 * attempt)
        logger.warning("没能补全内容：%s %s（%s）", item.get("type"), item.get("id"), last_error)
        return item, ""

    def _fetch_detail_once(self, item):
        kind = item["type"]
        # 1) 单实体接口（被风控两次就整轮放弃，走 SSR 更快）
        api_template = {KIND_ANSWER: config.ANSWER_DETAIL_API,
                        KIND_ARTICLE: config.ARTICLE_DETAIL_API}.get(kind)
        if api_template and not self._detail_api_disabled:
            try:
                data = self.session.api(api_template.format(id=item["id"]), retries=1)
                if isinstance(data, dict) and data.get("content"):
                    merged = dict(item)
                    merged["content_html"] = data.get("content") or item["content_html"]
                    merged["voteup"] = data.get("voteup_count") or item["voteup"]
                    merged["comment_count"] = data.get("comment_count") or item["comment_count"]
                    merged["created_at"] = (_to_ms(data.get("created_time") or data.get("created"))
                                            or item["created_at"])
                    if kind == KIND_ARTICLE and data.get("title"):
                        merged["title"] = data["title"].strip() or merged["title"]
                    return merged, "api"
                self._detail_api_failures += 1
            except AuthError:
                raise
            except CrawlerError as exc:
                self._detail_api_failures += 1
                logger.debug("单实体接口不可用（%s）：%s", item["id"], exc)
                if self._detail_api_failures >= 2:
                    self._detail_api_disabled = True
                    logger.info("单实体接口连续失败，后续改用详情页 SSR 取正文")

        # 2) 详情页 SSR
        page = self.session.open_page(item["url"], wait_ms=1800)
        try:
            merged = self._from_ssr(page, item)
            if merged:
                self._merge_dom_stats(page, merged)
                return merged, "ssr"
            # 3) DOM 兜底
            dom = self.session.dom_content(page)
            if dom.get("ok") and (dom.get("html") or "").strip():
                merged = dict(item)
                merged["content_html"] = dom["html"]
                if dom.get("title"):
                    merged["title"] = dom["title"].strip() or merged["title"]
                self._merge_dom_stats(page, merged)
                return merged, "dom"
        finally:
            page.close()
        return None, ""

    @staticmethod
    def _merge_dom_stats(page, merged):
        """SSR 里常常没有赞数/评论数，从页面按钮上补齐。"""
        try:
            raw = page.evaluate(_DOM_STATS_JS) or {}
        except Exception as exc:
            logger.debug("读取页面统计失败：%s", exc)
            return merged
        if not merged.get("voteup") and raw.get("voteText"):
            merged["voteup"] = _first_number(raw["voteText"])
        if not merged.get("comment_count") and raw.get("commentText"):
            merged["comment_count"] = _first_number(raw["commentText"])
        if raw.get("title") and (not merged.get("title")
                                 or merged["title"].startswith("无标题")):
            merged["title"] = raw["title"].strip()
        return merged

    def _from_ssr(self, page, item):
        payload = self.session.ssr_entities(page)
        if not payload.get("ok"):
            logger.debug("SSR 不可用：%s", payload.get("error"))
            return None
        entities = payload.get("entities") or {}
        bucket_name = "answers" if item["type"] == KIND_ANSWER else "articles"
        bucket = entities.get(bucket_name) or {}
        entity = bucket.get(str(item["id"]))
        if not entity:
            # 有时候 SSR 里 key 不是条目 id，退一步取第一条有内容的
            for candidate in bucket.values():
                if (candidate.get("content") or "").strip():
                    entity = candidate
                    break
        if not entity or not (entity.get("content") or "").strip():
            return None
        merged = dict(item)
        merged["content_html"] = entity["content"]
        merged["voteup"] = entity.get("voteup_count") or item["voteup"]
        merged["comment_count"] = entity.get("comment_count") or item["comment_count"]
        merged["created_at"] = (_to_ms(entity.get("created_time") or entity.get("created"))
                                or item["created_at"])
        if item["type"] == KIND_ANSWER and entity.get("question"):
            merged["question"] = entity["question"] or item["question"]
            if not merged["title"] or merged["title"].startswith("无标题"):
                merged["title"] = merged["question"]
        if item["type"] == KIND_ARTICLE and entity.get("title"):
            merged["title"] = entity["title"].strip() or merged["title"]
        if entity.get("author"):
            merged["author"] = entity["author"]
        return merged

    # ------------------------------------------------------------ 杂项
    def avatar_candidates(self, url):
        if not url:
            return []
        url = url.replace("//", "https://", 1) if url.startswith("//") else url
        out = [url]
        base = re.sub(r"_(?:xl|hd|md|sd|xs|s|l)\.jpg$", "", url)
        if base != url:
            out.insert(0, base + "_xl.jpg")
            out.append(base + "_r.jpg")
        return list(dict.fromkeys(out))

    def fetch_binary(self, url, referer=None):
        return self.session.fetch_binary(url, referer=referer)

    def close(self):
        self.session.close()


def dump_item(item):
    slim = {k: v for k, v in item.items() if k != "content_html"}
    slim["content_len"] = len(item.get("content_html") or "")
    return json.dumps(slim, ensure_ascii=False)
