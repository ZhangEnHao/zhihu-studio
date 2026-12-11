"""免 Chrome 的 HTTP 抓取驱动（只用标准库）。

三条路，按顺序自动降级，每一步都会在日志里说清楚自己在干什么：

1. **JSON 接口 + 签名**：有 cookie 且有签名器（`ZHIHU_STUDIO_SIGNER_CMD`）时，
   按知乎的 x-zse-93/96 规则签名后直接调 `/api/v4/...`；
2. **JSON 接口 + 纯 cookie**：不少部署下带上 cookie 即可（少一道签名校验）；
   返回 403/602 就认为被拦，进入 3；
3. **HTML/SSR 兜底**：直接请求内容页与列表页，从 `js-initialData` 里取数据。
   这条路不需要任何签名，只需要 cookie —— 也就是「不装 Chrome 也能抓」的关键。

分页一律走 `pagination.PaginationPolicy`（游标 + 节流 + 容错），
所以 1000 条以上不会因为「一次性并发枚举 offset」而整批失败。
"""
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request

from pagination import PageOutcome, PaginationPolicy, as_https

ZHIHU_HOME = (os.environ.get("ZHIHU_STUDIO_BASE_URL") or "https://www.zhihu.com").rstrip("/")
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
)
X_ZSE_93 = "101_3_3.0"

KIND_API = {"answer": "answers", "article": "articles", "pin": "pins"}
KIND_LIST_PAGE = {"answer": "answers", "article": "posts", "pin": "pins"}


class SignatureRequired(Exception):
    """接口需要签名/登录，当前配置做不到。

    fatal=True：分页策略见到它会直接上抛，让上层降级到 HTML 路径，
    而不是把它当成可重试的页失败（早先就是这样静默重试到放弃的）。
    """

    fatal = True


class HttpDriverError(Exception):
    """网络或解析类失败。"""


def _strip_cookie_noise(cookie):
    return " ".join((cookie or "").split())


def _extract_d_c0(cookie):
    for part in (cookie or "").split(";"):
        piece = part.strip()
        if piece.startswith("d_c0="):
            return piece[len("d_c0="):].strip()
    return ""


class HttpDriver:
    """
    cookie 模式驱动。

    cookie：从浏览器复制出来的完整 Cookie 串（含 z_c0 / d_c0）。
    signer_cmd：可选的外部签名命令，stdin 收 JSON（{d_c0, url}），stdout 出 x-zse-96。
    """

    def __init__(self, sink, cookie="", signer_cmd="", delay=1.5, jitter=0.6, retries=3, timeout=30, log_prefix="http"):
        self.sink = sink
        self.cookie = _strip_cookie_noise(cookie) or _strip_cookie_noise(os.environ.get("ZHIHU_STUDIO_COOKIE", ""))
        self.signer_cmd = (signer_cmd or os.environ.get("ZHIHU_STUDIO_SIGNER_CMD", "")).strip()
        self.delay = float(delay or 1.5)
        self.jitter = float(jitter or 0.6)
        self.retries = int(retries or 3)
        self.timeout = int(timeout or 30)
        self.log_prefix = log_prefix
        self._signature_blocked = False
        self._json_api_blocked = False

    # ------------------------------------------------------------ 基础设施
    def available(self):
        return bool(self.cookie)

    def _log(self, msg, level="info"):
        try:
            self.sink.log(msg, level=level, scope=self.log_prefix)
        except Exception:
            pass

    def _progress(self, stage, done, total, msg=""):
        try:
            self.sink.progress(stage, done, total, msg)
        except Exception:
            pass

    def _headers(self, url, for_json=True):
        headers = {
            "User-Agent": UA,
            "Accept": "application/json, text/plain, */*" if for_json else "text/html,application/xhtml+xml",
            "Accept-Language": "zh-CN,zh;q=0.9",
            "Referer": ZHIHU_HOME + "/",
            "Cookie": self.cookie,
        }
        if for_json:
            headers["x-zse-93"] = X_ZSE_93
            signature = self._sign(url)
            if signature:
                headers["x-zse-96"] = signature
        return headers

    def _sign(self, url):
        """有签名器就走签名；没有就返回空（先试纯 cookie 请求）。"""
        if not self.signer_cmd:
            return ""
        try:
            parsed = urllib.parse.urlparse(url)
            path_with_query = parsed.path
            if parsed.query:
                path_with_query = "%s?%s" % (parsed.path, parsed.query)
            import subprocess

            payload = json.dumps({"d_c0": _extract_d_c0(self.cookie), "url": path_with_query})
            completed = subprocess.run(
                self.signer_cmd,
                input=payload.encode("utf-8"),
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                shell=isinstance(self.signer_cmd, str),
                timeout=20,
            )
            if completed.returncode != 0:
                self._log("签名器退出码 %s，改用纯 cookie 请求" % completed.returncode, level="warn")
                return ""
            return completed.stdout.decode("utf-8").strip()
        except Exception as error:  # noqa: BLE001
            self._log("签名器不可用：%s" % error, level="warn")
            return ""

    def _request(self, url, for_json=True, retries=None):
        """带退避重试的 GET，返回 (status, body_bytes)。"""
        attempts = self.retries if retries is None else retries
        last_error = None
        for attempt in range(1, attempts + 1):
            request = urllib.request.Request(url, headers=self._headers(url, for_json=for_json), method="GET")
            try:
                with urllib.request.urlopen(request, timeout=self.timeout) as response:
                    return response.status, response.read()
            except urllib.error.HTTPError as error:
                body = b""
                try:
                    body = error.read()
                except Exception:
                    body = b""
                if error.code in (403, 401) and for_json:
                    # 大概率是签名/登录问题，交给上层降级
                    raise SignatureRequired("HTTP %s：需要签名或登录" % error.code)
                if error.code in (429, 500, 502, 503, 504):
                    last_error = HttpDriverError("HTTP %s" % error.code)
                elif error.code == 404:
                    raise HttpDriverError("HTTP 404：内容不存在或已删除")
                else:
                    last_error = HttpDriverError("HTTP %s %s" % (error.code, body[:120]))
            except Exception as error:  # noqa: BLE001
                last_error = HttpDriverError(str(error))
            if attempt < attempts:
                wait = self.delay * (1 + attempt) + (0.4 * attempt)
                self._log("请求失败（第 %s 次），%.1fs 后重试：%s" % (attempt, wait, last_error), level="warn")
                time.sleep(wait)
        raise last_error or HttpDriverError("请求失败：%s" % url)

    def _get_json(self, url, retries=None):
        status, body = self._request(url, for_json=True, retries=retries)
        try:
            return json.loads(body.decode("utf-8", "replace"))
        except Exception as error:  # noqa: BLE001
            raise HttpDriverError("响应不是 JSON（HTTP %s）：%s" % (status, error))

    def _get_html(self, url, retries=None):
        status, body = self._request(url, for_json=False, retries=retries)
        return body.decode("utf-8", "replace")

    # ------------------------------------------------------------ 方法
    def auth_status(self):
        """用 /api/v4/me 判断 cookie 是否还活着；被拦时退化成「不知道」。"""
        if not self.cookie:
            return {"loggedIn": False, "name": "", "note": "未配置 Cookie（设置页可粘贴浏览器 Cookie）"}
        try:
            data = self._get_json("%s/api/v4/me?include=name,url_token" % ZHIHU_HOME, retries=1)
            return {"loggedIn": bool(data.get("name")), "name": data.get("name", ""), "note": ""}
        except SignatureRequired:
            return {"loggedIn": True, "name": "", "note": "接口需要签名，无法确认昵称（Cookie 可能仍然有效）"}
        except Exception as error:  # noqa: BLE001
            return {"loggedIn": False, "name": "", "note": str(error)}

    def profile(self, target):
        token = self._resolve_token(target)
        url = "%s/api/v4/members/%s?include=name,url_token,avatar_url,headline,description," \
              "articles_count,answers_count,pins_count,follower_count" % (ZHIHU_HOME, token)
        try:
            data = self._get_json(url)
            return {
                "token": data.get("url_token") or token,
                "screenName": data.get("name") or token,
                "headline": data.get("headline") or "",
                "description": data.get("description") or "",
                "avatarUrl": data.get("avatar_url") or "",
                "profileUrl": "%s/people/%s" % (ZHIHU_HOME, data.get("url_token") or token),
                "answersCount": int(data.get("answers_count") or 0),
                "articlesCount": int(data.get("articles_count") or 0),
                "pinsCount": int(data.get("pins_count") or 0),
                "followersCount": int(data.get("follower_count") or 0),
                "source": "http-api",
            }
        except SignatureRequired:
            self._log("资料接口需要签名，改用个人主页 SSR 取资料", level="warn")
            return self._profile_from_html(token)
        except Exception as error:  # noqa: BLE001
            self._log("资料接口失败（%s），改用个人主页 SSR" % error, level="warn")
            return self._profile_from_html(token)

    def _resolve_token(self, target):
        text = (target or "").strip().strip('"\'')
        match = re.match(r"^(?:https?://)?(?:www\.)?zhihu\.com/(?:people|org)/([A-Za-z0-9_\-]+)", text, re.I)
        if match:
            return match.group(1)
        if re.fullmatch(r"[A-Za-z0-9_\-]{2,60}", text) and not text.isdigit():
            return text
        if re.fullmatch(r"[0-9a-f]{32}", text):
            return text
        raise HttpDriverError("无法从「%s」解析出 url_token，请直接给主页链接" % target)

    def _profile_from_html(self, token):
        html = self._get_html("%s/people/%s" % (ZHIHU_HOME, token))
        data = _initial_state(html)
        entities = (data.get("entities") or {}) if data else {}
        people = (entities.get("people") or {})
        record = people.get(token) or (list(people.values())[0] if people else {}) or {}
        if not record:
            raise HttpDriverError("个人主页里没解析到用户资料：%s" % token)
        return {
            "token": record.get("url_token") or token,
            "screenName": record.get("name") or token,
            "headline": record.get("headline") or "",
            "description": record.get("description") or "",
            "avatarUrl": record.get("avatar_url") or "",
            "profileUrl": "%s/people/%s" % (ZHIHU_HOME, record.get("url_token") or token),
            "answersCount": int(record.get("answer_count") or 0),
            "articlesCount": int(record.get("articles_count") or 0),
            "pinsCount": int(record.get("pins_count") or 0),
            "followersCount": int(record.get("follower_count") or 0),
            "source": "http-ssr",
        }

    # ------------------------------------------------------------ 列表
    def list_items(self, token, kind, max_pages=None, page_size=20, seen=None, on_item=None):
        """
        抓一条列表（回答/文章/想法）。

        先走游标分页的 JSON 接口（这是修 1000 条上限的关键：跟着 paging.next 走，
        不再按 offset 硬翻）。整条路被签名拦住时退到 HTML 分页。
        """
        label = "http.%s" % kind
        policy = PaginationPolicy(
            max_pages=max_pages,
            sleep_seconds=self.delay,
            jitter_seconds=self.jitter,
            on_log=lambda msg, level="info": self._log(msg, level=level),
            on_progress=lambda done, total, msg: self._progress(label, done, total, msg),
        )

        if self._json_api_blocked:
            return self._list_via_html(token, kind, max_pages, seen, on_item, policy)

        api_kind = KIND_API.get(kind, "answers")
        first_url = (
            "%s/api/v4/members/%s/%s?include=content,excerpt,voteup_count,comment_count"
            "&offset=0&limit=%s&sort_by=created" % (ZHIHU_HOME, token, api_kind, page_size)
        )

        def fetch_page(url):
            data = self._get_json(url)
            if isinstance(data, dict) and data.get("error"):
                raise HttpDriverError("接口返回错误：%s" % (data.get("error") or {}).get("message"))
            rows = data.get("data") or []
            paging = data.get("paging") or {}
            return PageOutcome(
                rows=rows,
                is_end=bool(paging.get("is_end")),
                next_url=as_https(paging.get("next")),
                total=int(paging.get("totals") or 0),
            )

        collected = []
        seen = seen if seen is not None else set()
        total_known = {"value": 0}

        def fetch_page(url):
            data = self._get_json(url)
            if isinstance(data, dict) and data.get("error"):
                raise HttpDriverError("接口返回错误：%s" % (data.get("error") or {}).get("message"))
            rows = data.get("data") or []
            paging = data.get("paging") or {}
            total_known["value"] = int(paging.get("totals") or total_known["value"] or 0)
            return PageOutcome(
                rows=rows,
                is_end=bool(paging.get("is_end")),
                next_url=as_https(paging.get("next")),
                total=total_known["value"],
            )

        try:
            for item in policy.run(fetch_page, lambda raw: self._normalize(kind, raw), first_url, seen=seen, label=label):
                collected.append(item)
                if on_item:
                    on_item(item)
        except SignatureRequired:
            self._json_api_blocked = True
            self._log("JSON 接口需要签名（403/401），转为 HTML 分页抓取（不需要签名）", level="warn")
            return self._list_via_html(token, kind, max_pages, seen, on_item, policy, collected=collected, on_item_cb=on_item)

        # 关键：JSON 接口在深 offset 处停住（知乎的隐式上限）时，用 HTML 分页把剩下的继续捞
        total = total_known["value"]
        if total and len(collected) < total:
            self._log(
                "JSON 接口只给到 %s / %s 条（深分页上限），改用 HTML 分页续抓剩余部分"
                % (len(collected), total),
                level="warn",
            )
            return self._list_via_html(
                token,
                kind,
                max_pages,
                seen,
                on_item,
                policy,
                collected=collected,
                on_item_cb=on_item,
                start_page=max(1, len(collected) // page_size + 1),
            )
        return collected

    def _list_via_html(
        self,
        token,
        kind,
        max_pages,
        seen,
        on_item,
        policy=None,
        collected=None,
        on_item_cb=None,
        start_page=1,
    ):
        """
        HTML 分页兜底：`/people/<token>/<tab>?page=N`。

        知乎的列表页即使 SSR 只给首屏，`?page=` 在多数部署下仍能翻到更早的内容；
        抓不到新内容就自然停下（repeat/empty 规则），不会死循环。
        """
        tab = KIND_LIST_PAGE.get(kind, "answers")
        page_no = int(start_page or 1)
        collected = collected if collected is not None else []
        seen = seen if seen is not None else set()
        emit = on_item_cb or on_item

        while True:
            if max_pages and page_no > max_pages:
                break
            url = "%s/people/%s/%s?page=%s&order=created" % (ZHIHU_HOME, token, tab, page_no)
            try:
                html = self._get_html(url)
            except Exception as error:  # noqa: BLE001
                self._log("HTML 分页第 %s 页失败：%s" % (page_no, error), level="warn")
                break
            state = _initial_state(html)
            rows = _list_rows_from_state(state, kind)
            fresh = []
            for raw in rows:
                item = self.normalize_from_state(kind, raw)
                item_id = str(item.get("id") or "")
                if not item_id or item_id in seen:
                    continue
                seen.add(item_id)
                fresh.append(item)
            if not fresh:
                self._log("HTML 分页第 %s 页没有新内容，停止（已抓 %s 条）" % (page_no, len(collected)), level="info")
                break
            for item in fresh:
                collected.append(item)
                if emit:
                    emit(item)
            self._progress(
                "http.%s" % kind, len(collected), 0, "HTML 第 %s 页 / 累计 %s 条" % (page_no, len(collected))
            )
            self._log("HTML 第 %s 页新增 %s 条（累计 %s）" % (page_no, len(fresh), len(collected)))
            page_no += 1
            time.sleep(self.delay)
        return collected

    # ------------------------------------------------------------ 单篇正文
    def item_detail(self, kind, item_id, url, image_mode="hd", assets_dir=""):
        """正文：先试接口（需要签名），失败就走内容页 SSR —— 后者不需要签名。"""
        api_kind = KIND_API.get(kind, "answers")
        try:
            data = self._get_json(
                "%s/api/v4/%s/%s?include=content,voteup_count,comment_count,created_time,updated_time,title"
                % (ZHIHU_HOME, api_kind, item_id)
            )
            if isinstance(data, dict) and data.get("content"):
                return self._detail_payload(kind, item_id, url, data, route="http-api")
        except Exception as error:  # noqa: BLE001
            self._log("正文接口不可用（%s），改用内容页 SSR" % error, level="warn")

        html = self._get_html(url)
        state = _initial_state(html)
        payload = _entity_from_state(state, kind, item_id)
        if payload and payload.get("content"):
            return self._detail_payload(kind, item_id, url, payload, route="http-ssr")
        # 最后兜底：直接从 HTML 里抠 .RichText 容器
        body_html = _extract_rich_text(html)
        if not body_html:
            raise HttpDriverError("内容页里没解析到正文：%s" % url)
        return {
            "id": str(item_id),
            "kind": kind,
            "title": _extract_title(html),
            "question": "",
            "url": url,
            "author": "",
            "createdAt": 0,
            "voteup": 0,
            "commentCount": 0,
            "bodyMd": _html_to_markdown(body_html),
            "images": [],
            "detailRoute": "http-dom",
        }

    def _detail_payload(self, kind, item_id, url, data, route):
        body_md = _html_to_markdown(data.get("content") or "")
        return {
            "id": str(item_id),
            "kind": kind,
            "title": (data.get("title") or "").strip(),
            "question": (data.get("question") or {}).get("title", "") if isinstance(data.get("question"), dict) else "",
            "url": url,
            "author": ((data.get("author") or {}).get("name") or "") if isinstance(data.get("author"), dict) else "",
            "createdAt": _to_ms(data.get("created_time") or data.get("created")),
            "voteup": int(data.get("voteup_count") or 0),
            "commentCount": int(data.get("comment_count") or 0),
            "bodyMd": body_md,
            "images": [],
            "detailRoute": route,
        }

    # ------------------------------------------------------------ 评论
    def comments(self, kind, item_id, scan=100, top=50, replies=10):
        """评论接口一定需要签名；没有签名器时明确告诉用户，而不是静默失败。"""
        if not self.signer_cmd:
            raise SignatureRequired(
                "评论接口需要 x-zse-96 签名：请在设置里配置「签名器命令」，或改用浏览器模式抓评论"
            )
        api_kind = KIND_API.get(kind, "answers")
        url = (
            "%s/api/v4/comment_v5/%s/%s/root_comment?order_by=score&limit=10&offset=" % (ZHIHU_HOME, api_kind, item_id)
        )
        data = self._get_json(url)
        rows = data.get("data") or []
        comments = [_normalize_comment(raw) for raw in rows]
        counts = data.get("counts") or {}
        return {
            "comments": comments[:top],
            "scanned": len(comments),
            "total": int(counts.get("total_counts") or len(comments)),
            "authorReplies": sum(1 for comment in comments if comment.get("isAuthor")),
            "note": "HTTP 模式只取首页评论（需要更多请用浏览器模式）",
        }

    # ------------------------------------------------------------ 图片
    def fetch_binary(self, url, referer=""):
        if not url:
            return None
        text = url if not url.startswith("//") else "https:" + url
        request = urllib.request.Request(
            text,
            headers={
                "User-Agent": UA,
                "Referer": referer or ZHIHU_HOME + "/",
                "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
                "Cookie": self.cookie,
            },
            method="GET",
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                data = response.read()
                return data if data and len(data) > 256 else None
        except Exception as error:  # noqa: BLE001
            self._log("图片下载失败（跳过）：%s（%s）" % (text, error), level="debug")
            return None

    # ------------------------------------------------------------ 标准化
    @staticmethod
    def _normalize(kind, row):
        row = row or {}
        if kind == "answer":
            question = row.get("question") or {}
            qid = question.get("id") or ""
            return {
                "id": str(row.get("id") or ""),
                "kind": "answer",
                "url": "%s/question/%s/answer/%s" % (ZHIHU_HOME, qid, row.get("id")),
                "title": (question.get("title") or "").strip(),
                "question": (question.get("title") or "").strip(),
                "createdAt": _to_ms(row.get("created_time") or row.get("created")),
                "voteup": int(row.get("voteup_count") or 0),
                "commentCount": int(row.get("comment_count") or 0),
            }
        if kind == "article":
            return {
                "id": str(row.get("id") or ""),
                "kind": "article",
                "url": "https://zhuanlan.zhihu.com/p/%s" % row.get("id"),
                "title": (row.get("title") or "").strip(),
                "question": "",
                "createdAt": _to_ms(row.get("created") or row.get("created_time")),
                "voteup": int(row.get("voteup_count") or 0),
                "commentCount": int(row.get("comment_count") or 0),
            }
        return {
            "id": str(row.get("id") or ""),
            "kind": kind,
            "url": "%s/pin/%s" % (ZHIHU_HOME, row.get("id")),
            "title": (row.get("excerpt_title") or row.get("excerpt") or "想法")[:60],
            "question": "",
            "createdAt": _to_ms(row.get("created") or row.get("created_time")),
            "voteup": int(row.get("like_count") or 0),
            "commentCount": int(row.get("comment_count") or 0),
        }

    def normalize_from_state(self, kind, record):
        """SSR 实体 → 条目。"""
        return {
            "id": str(record.get("id") or ""),
            "kind": kind,
            "url": (record.get("url") or "").replace("api.zhihu.com", "www.zhihu.com") or "%s/%s" % (ZHIHU_HOME, record.get("id")),
            "title": (record.get("title") or record.get("excerpt_title") or "").strip(),
            "question": (record.get("question") or {}).get("title", "") if isinstance(record.get("question"), dict) else "",
            "createdAt": _to_ms(record.get("created_time") or record.get("created")),
            "voteup": int(record.get("voteup_count") or record.get("like_count") or 0),
            "commentCount": int(record.get("comment_count") or 0),
        }


# ---------------------------------------------------------------- 解析工具
_INITIAL_STATE_RE = re.compile(
    r'<script[^>]*id="js-initialData"[^>]*>(.*?)</script>', re.S | re.I
)
_RICH_TEXT_RE = re.compile(r'<div[^>]*class="[^"]*RichText[^"]*"[^>]*>(.*?)</div>', re.S | re.I)
_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.S | re.I)


def _initial_state(html):
    match = _INITIAL_STATE_RE.search(html or "")
    if not match:
        return {}
    try:
        return (json.loads(match.group(1)) or {}).get("initialState") or {}
    except Exception:
        return {}


def _list_rows_from_state(state, kind):
    entities = (state or {}).get("entities") or {}
    bucket_name = {"answer": "answers", "article": "articles", "pin": "pins"}.get(kind, "answers")
    bucket = entities.get(bucket_name) or {}
    return list(bucket.values())


def _entity_from_state(state, kind, item_id):
    entities = (state or {}).get("entities") or {}
    bucket_name = {"answer": "answers", "article": "articles", "pin": "pins"}.get(kind, "answers")
    bucket = entities.get(bucket_name) or {}
    record = bucket.get(str(item_id))
    if record:
        return record
    for candidate in bucket.values():
        if (candidate.get("content") or "").strip():
            return candidate
    return {}


def _extract_rich_text(html):
    match = _RICH_TEXT_RE.search(html or "")
    return match.group(1) if match else ""


def _extract_title(html):
    match = _TITLE_RE.search(html or "")
    if not match:
        return ""
    return re.sub(r"\s*-\s*知乎.*$", "", match.group(1)).strip()


def _to_ms(value):
    try:
        number = float(value or 0)
    except (TypeError, ValueError):
        return 0
    if number <= 0:
        return 0
    return int(number * 1000) if number < 1e11 else int(number)


_TAG_RE = re.compile(r"<[^>]+>")


def _html_to_markdown(html):
    """极简 HTML → Markdown：够正文用，图片/公式交给上层再加工。"""
    text = html or ""
    text = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", "", text)
    text = re.sub(r"(?i)<br\s*/?>", "\n", text)
    text = re.sub(r"(?i)</p>", "\n\n", text)
    text = re.sub(r"(?i)<h([1-6])[^>]*>", lambda m: "\n" + "#" * int(m.group(1)) + " ", text)
    text = re.sub(r"(?i)</h[1-6]>", "\n\n", text)
    text = re.sub(r"(?i)<li[^>]*>", "\n- ", text)
    text = re.sub(r"(?i)<img[^>]*data-actualsrc=\"([^\"]+)\"[^>]*>", r"\n![](\1)\n", text)
    text = re.sub(r"(?i)<img[^>]*src=\"([^\"]+)\"[^>]*>", r"\n![](\1)\n", text)
    text = re.sub(r"(?i)<a[^>]*href=\"([^\"]+)\"[^>]*>(.*?)</a>", r"[\2](\1)", text, flags=re.S)
    text = re.sub(r"(?i)<(strong|b)[^>]*>", "**", text)
    text = re.sub(r"(?i)</(strong|b)>", "**", text)
    text = re.sub(r"(?i)<(em|i)[^>]*>", "*", text)
    text = re.sub(r"(?i)</(em|i)>", "*", text)
    text = _TAG_RE.sub("", text)
    text = (
        text.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", '"')
        .replace("&#39;", "'")
    )
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _normalize_comment(raw):
    author = (raw.get("author") or {}) if isinstance(raw.get("author"), dict) else {}
    return {
        "id": str(raw.get("id") or ""),
        "author": author.get("name") or "匿名用户",
        "authorToken": author.get("url_token") or "",
        "voteup": int(raw.get("like_count") or raw.get("vote_count") or 0),
        "time": "",
        "text": _html_to_markdown(raw.get("content") or ""),
        "isAuthor": bool(raw.get("is_author")),
        "isPinned": bool(raw.get("top") or raw.get("is_author_top")),
        "replies": [],
    }
