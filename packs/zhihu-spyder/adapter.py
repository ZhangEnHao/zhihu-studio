"""技能绑定层：把 zhihu-spyder 的抓取代码包成协议命令。

刻意**不修改**技能代码——`vendor/` 是技能目录的一份副本（或通过
`ZHIHU_STUDIO_SKILL_DIR` 指向真实技能目录）。知乎编排规则变了，只替换这一层
（或整份 vendor），宿主与成书流水线一行都不用改。

字段名在这一层统一转换成宿主的 camelCase 契约，技能保持自己的 snake_case 习惯。
"""
import os
import sys

PACK_DIR = os.path.dirname(os.path.abspath(__file__))
VENDOR_DIR = os.path.join(PACK_DIR, "vendor")


def resolve_skill_dir():
    """优先用显式指定的技能目录，其次用包内 vendor 副本。"""
    explicit = (os.environ.get("ZHIHU_STUDIO_SKILL_DIR") or "").strip()
    if explicit and os.path.isdir(explicit) and os.path.isfile(os.path.join(explicit, "zhihu_crawler.py")):
        return os.path.abspath(explicit)
    return VENDOR_DIR


SKILL_DIR = resolve_skill_dir()
if SKILL_DIR not in sys.path:
    sys.path.insert(0, SKILL_DIR)
# 包自己的模块（如 cover.py）也在导入路径上：封面合成归包，不归 vendor 里的抓取代码
if PACK_DIR not in sys.path:
    sys.path.insert(0, PACK_DIR)

import config as skill_config  # noqa: E402  (必须在 sys.path 设好之后)

# 宿主通过这些环境变量把界面里的设置传下来
if os.environ.get("ZHIHU_REQUEST_DELAY"):
    try:
        skill_config.REQUEST_DELAY = float(os.environ["ZHIHU_REQUEST_DELAY"])
    except ValueError:
        pass

import archive as skill_archive  # noqa: E402  (只需要它的 image_filename/time_string)
import htmldown as skill_htmldown  # noqa: E402
from comments import CommentFetcher  # noqa: E402
from session import AuthError, CrawlerError, ZhihuSession  # noqa: E402
from zhihu_crawler import KIND_ANSWER, KIND_ARTICLE, ZhihuCrawler, parse_target  # noqa: E402

try:  # 免 Chrome 的 HTTP 驱动（缺它也能跑，只是没有 http 模式）
    import http_driver as http_driver_module
except Exception:  # noqa: BLE001
    http_driver_module = None

KIND_MAP = {"answer": KIND_ANSWER, "article": KIND_ARTICLE, "answers": KIND_ANSWER, "articles": KIND_ARTICLE}


class CoverUnsupported(RuntimeError):
    """这台机器做不了封面（缺 Pillow）——宿主据此退回文字封面页，而不是当成失败。"""


class CoverFailed(RuntimeError):
    """封面这次没合成出来（图片读不了、参数不对等）。"""

IMAGE_VARIANTS = ("_r.jpg", "_b.jpg", "_hd.jpg", "_xl.jpg", "_md.jpg", "_sd.jpg", "_xs.jpg", "_s.jpg", "_l.jpg")


def to_ms(value):
    """知乎时间字段有秒有毫秒，统一成毫秒。"""
    try:
        number = float(value or 0)
    except (TypeError, ValueError):
        return 0
    if number <= 0:
        return 0
    return int(number * 1000) if number < 1e11 else int(number)


def profile_to_contract(profile):
    return {
        "token": profile.get("token", ""),
        "screenName": profile.get("screen_name", ""),
        "headline": profile.get("headline", ""),
        "description": profile.get("description", ""),
        "avatarUrl": profile.get("avatar_url", ""),
        "profileUrl": profile.get("profile_url", ""),
        "answersCount": int(profile.get("answers_count") or 0),
        "articlesCount": int(profile.get("articles_count") or 0),
        "pinsCount": int(profile.get("pins_count") or 0),
        "followersCount": int(profile.get("followers_count") or 0),
        "source": profile.get("source", ""),
    }


def ref_to_contract(item):
    return {
        "id": str(item.get("id", "")),
        "kind": item.get("type", KIND_ANSWER),
        "url": item.get("url", ""),
        "title": item.get("title", ""),
        "createdAt": to_ms(item.get("created_at")),
        "voteup": int(item.get("voteup") or 0),
        "commentCount": int(item.get("comment_count") or 0),
        "question": item.get("question", ""),
    }


def comment_to_contract(comment):
    replies = [comment_to_contract(reply) for reply in (comment.get("replies") or [])]
    return {
        "id": str(comment.get("id", "")),
        "author": comment.get("author") or "匿名用户",
        "authorToken": comment.get("author_token", ""),
        "authorBadge": comment.get("author_badge", ""),
        "voteup": int(comment.get("voteup") or 0),
        "time": comment.get("time", ""),
        "text": comment.get("text", ""),
        "isAuthor": bool(comment.get("is_author")),
        "isPinned": bool(comment.get("is_pinned")),
        "isCollapsed": bool(comment.get("is_collapsed")),
        "replyTotal": int(comment.get("reply_total") or 0),
        "replies": replies,
    }


def original_image_url(url):
    """原图：把知乎 CDN 的尺寸后缀去掉（best-effort，失败会自动退回原 URL）。"""
    text = (url or "").strip()
    if not text:
        return text
    base, _, query = text.partition("?")
    for variant in IMAGE_VARIANTS:
        if base.lower().endswith(variant):
            base = base[: -len(variant)] + variant.split(".")[0].split("_")[0] + ""
            base = base  # 保持原样，避免拼错；真正去后缀的写法在下面
            break
    for variant in IMAGE_VARIANTS:
        if base.lower().endswith(variant):
            base = base[: -len(variant)]
            break
    return base + (f"?{query}" if query else "")


class Adapter:
    """一个进程一个 Adapter：会话、爬虫、登录态都在这里，命令之间复用。"""

    def __init__(self, sink, log_bridge=None):
        self.sink = sink
        self.log_bridge = log_bridge
        self.session = None
        self.crawler = None
        self.profile_cache = {}
        self.http = None

    # ------------------------------------------------------------ 驱动选择
    @staticmethod
    def _want_mode(args):
        """auto | http | browser。auto = 有 Cookie 就先走 HTTP（免 Chrome）。"""
        raw = str((args or {}).get("driver") or os.environ.get("ZHIHU_STUDIO_DRIVER") or "auto").strip().lower()
        if raw in ("http", "cookie", "nocookies", "nochrome"):
            return "http"
        if raw in ("browser", "chrome", "playwright"):
            return "browser"
        cookie = (os.environ.get("ZHIHU_STUDIO_COOKIE") or "").strip()
        return "http" if cookie else "browser"

    def _http(self):
        """懒创建 HTTP 驱动；不可用时返回 None（调用方回落浏览器）。"""
        if http_driver_module is None:
            return None
        if self.http is None:
            cookie = os.environ.get("ZHIHU_STUDIO_COOKIE", "")
            signer = os.environ.get("ZHIHU_STUDIO_SIGNER_CMD", "")
            delay = float(os.environ.get("ZHIHU_REQUEST_DELAY", "1.5") or 1.5)
            self.http = http_driver_module.HttpDriver(
                sink=self.sink, cookie=cookie, signer_cmd=signer, delay=delay
            )
        if not self.http.available():
            return None
        return self.http

    def _cookie_present(self):
        return bool((os.environ.get("ZHIHU_STUDIO_COOKIE") or "").strip())

    # ------------------------------------------------------------ 基础设施
    def bind(self, sink):
        self.sink = sink
        if self.log_bridge is not None:
            self.log_bridge.sink = sink
        if self.http is not None:
            self.http.sink = sink

    def _ensure_session(self, headless=None):
        if self.session is not None and self.session.is_alive():
            return self.session
        if self.session is not None:
            try:
                self.session.close()
            except Exception:
                pass
        self.sink.log("正在连接本机 Chrome（调试端口 %s）…" % skill_config.DEBUG_PORT, scope="session")
        self.session = ZhihuSession(headless=headless, quiet=True)
        return self.session

    def _ensure_crawler(self):
        if self.crawler is not None and self.session is not None and self.session.is_alive():
            return self.crawler
        session = self._ensure_session()
        self.crawler = ZhihuCrawler(session=session)
        return self.crawler

    def _profile(self, target):
        crawler = self._ensure_crawler()
        token = crawler.resolve_token(target)
        cached = self.profile_cache.get(token)
        if cached:
            return cached
        profile = crawler.get_profile(token)
        self.profile_cache[token] = profile
        return profile

    # ------------------------------------------------------------ 命令
    def hello(self, args):
        import platform

        features = [
            "browser_login",
            "auth_status",
            "profile",
            "search",
            "comments",
            "images",
            "incremental",
            "selftest",
        ]
        # 封面合成靠 Pillow：装得上才声明，装不上宿主就退回文字封面页
        if _module_version("PIL") is not None:
            features.append("cover")

        return {
            "engine": {"id": "zhihu-spyder", "version": "1.0.0", "protocol": 1},
            "runtime": {
                "python": sys.version.split()[0],
                "platform": platform.platform(),
                "skillDir": SKILL_DIR,
                "playwright": _module_version("playwright"),
                "pillow": _module_version("PIL"),
                "markdown": _module_version("markdown"),
            },
            "capabilities": {
                "sources": ["author_answers", "author_articles"],
                "features": features,
            },
        }

    def auth_status(self, args):
        if self._want_mode(args) == "http":
            driver = self._http()
            if driver is None:
                return {
                    "loggedIn": False,
                    "name": "",
                    "note": "HTTP 模式需要在设置里粘贴知乎 Cookie；或把抓取方式改成「浏览器」",
                }
            result = driver.auth_status()
            return {"loggedIn": bool(result.get("loggedIn")), "name": result.get("name", ""), "note": result.get("note", "")}
        session = self._ensure_session()
        ok, name = session.login_state()
        return {"loggedIn": bool(ok), "name": name or ""}

    def auth_login(self, args):
        timeout_ms = int(args.get("timeoutMs") or 300000)
        session = self._ensure_session(headless=False)
        ok, name = session.login_state()
        if ok:
            return {"loggedIn": True, "name": name}
        self.sink.log("已打开知乎登录页，请在弹出的浏览器里完成登录（扫码或密码都行）", scope="auth")
        page = session.show_page(skill_config.ZHIHU_HOME + "signin", wait_ms=2000)
        try:
            deadline_s = max(10, timeout_ms // 1000)
            start = self._now()
            logged = False
            nickname = ""
            while self._now() - start < deadline_s:
                logged, nickname = session.login_state()
                if logged:
                    break
                self.sink.progress("auth.login", int(self._now() - start), deadline_s, "等待登录…")
                self._sleep(3)
            if logged:
                self.sink.log("登录成功：%s" % (nickname or "(未知昵称)"), scope="auth")
                return {"loggedIn": True, "name": nickname}
            self.sink.log("等待登录超时（未检测到登录态）", level="warn", scope="auth")
            return {"loggedIn": False, "name": ""}
        finally:
            try:
                page.close()
            except Exception:
                pass

    def profile_resolve(self, args):
        target = str(args.get("target") or "").strip()
        if not target:
            raise ValueError("目标为空")
        mode = self._want_mode(args)
        if mode == "http":
            driver = self._http()
            if driver is not None:
                try:
                    return {"profile": driver.profile(target)}
                except Exception as error:  # noqa: BLE001
                    if not self._cookie_present() or str(os.environ.get("ZHIHU_STUDIO_DRIVER", "")).lower() == "http":
                        raise
                    self.sink.log(
                        "HTTP 模式解析资料失败（%s），自动回落到浏览器模式" % error, level="warn", scope="driver"
                    )
        profile = self._profile(target)
        return {"profile": profile_to_contract(profile)}

    def source_list(self, args):
        kind = KIND_MAP.get(str(args.get("kind") or "answer"))
        if not kind:
            raise ValueError("未知内容类型：%s" % args.get("kind"))
        target = str(args.get("target") or "").strip()
        max_pages = args.get("maxPages")
        mode = self._want_mode(args)
        label = "回答" if kind == KIND_ANSWER else "文章"
        # 增量续爬：宿主把已经归档过的 id 传下来，翻到整页都是旧内容就停
        known_ids = {str(value) for value in (args.get("knownIds") or []) if str(value).strip()}
        stop_on_known = bool(args.get("stopOnKnownPage")) and bool(known_ids)
        if stop_on_known:
            self.sink.log(
                "%s 列表：增量模式，已知 %d 条，翻到整页旧内容就停" % (label, len(known_ids)),
                scope="list",
            )

        # ---------- HTTP 模式（免 Chrome）
        if mode == "http":
            driver = self._http()
            if driver is not None:
                token = self._resolve_token_http(driver, target)
                count = 0

                def emit(item):
                    nonlocal count
                    count += 1
                    self.sink.item(item)

                self.sink.log("开始翻 %s 列表（HTTP 模式，游标分页）…" % label, scope="list")
                try:
                    collected = driver.list_items(
                        token, kind, max_pages=max_pages, seen=set(known_ids) if stop_on_known else set(), on_item=emit
                    )
                    fresh = [item for item in collected if not stop_on_known or str(item.get("id")) not in known_ids]
                    self.sink.log(
                        "%s 列表完成：取到 %s 条、其中新增 %s 条（HTTP 模式）"
                        % (label, len(collected), len(fresh)),
                        scope="list",
                    )
                    return {"count": len(fresh), "totals": len(collected), "mode": "http"}
                except Exception as error:  # noqa: BLE001
                    if str(os.environ.get("ZHIHU_STUDIO_DRIVER", "")).lower() == "http":
                        raise
                    self.sink.log(
                        "HTTP 模式列表失败（%s），自动回落到浏览器模式" % error, level="warn", scope="driver"
                    )

        # ---------- 浏览器模式
        profile = self._profile(target)
        crawler = self._ensure_crawler()

        count = 0
        totals = 0
        fresh_count = 0
        stale_streak = 0
        stop_reason = ""
        self.sink.log("开始翻 %s 列表…" % label, scope="list")
        for item in crawler.iter_items(
            profile,
            kinds=(kind,),
            max_pages=int(max_pages) if max_pages else None,
            verify_counts=True,
        ):
            count += 1
            item_id = str(item.get("id") or "")
            is_known = bool(stop_on_known and item_id and item_id in known_ids)
            if is_known:
                stale_streak += 1
            else:
                stale_streak = 0
                fresh_count += 1
                self.sink.item(ref_to_contract(item))
            if count % 20 == 0:
                self.sink.progress("list.%s" % kind, count, 0, "已列出 %d 条（新增 %d）" % (count, fresh_count))
            # 浏览器模式是按页顺序下来的：连续一整页（20 条）都没新内容，说明已经翻到旧区
            if stop_on_known and stale_streak >= 20:
                stop_reason = "连续 %d 条都是已归档内容，停止翻页（本次新增 %d 条）" % (stale_streak, fresh_count)
                break
        totals = int(profile.get("answers_count" if kind == KIND_ANSWER else "articles_count") or 0)
        if stop_reason:
            self.sink.log("%s 列表：%s" % (label, stop_reason), scope="list")
        self.sink.log(
            "%s 列表完成：取到 %d 条、其中新增 %d 条（主页显示 %d 条）" % (label, count, fresh_count, totals),
            scope="list",
        )
        return {"count": fresh_count, "totals": totals, "mode": "browser"}

    @staticmethod
    def _resolve_token_http(driver, target):
        try:
            return driver._resolve_token(target)  # noqa: SLF001  (同一个包内的私有约定)
        except Exception:
            profile = driver.profile(target)
            return profile.get("token", target)

    def item_detail(self, args):
        kind = KIND_MAP.get(str(args.get("kind") or "answer"))
        item_id = str(args.get("id") or "")
        url = str(args.get("url") or "")
        title = str(args.get("title") or "")
        question = str(args.get("question") or "")
        image_mode = str(args.get("imageMode") or "hd")
        assets_dir = str(args.get("assetsDir") or "")
        if not item_id or not url:
            raise ValueError("缺少 id 或 url")

        mode = self._want_mode(args)
        # ---------- HTTP 模式：走 SSR 内容页（不需要签名、不需要 Chrome）
        if mode == "http":
            driver = self._http()
            if driver is not None:
                try:
                    payload = driver.item_detail(kind, item_id, url, image_mode=image_mode, assets_dir=assets_dir)
                    images = []
                    if image_mode != "none" and assets_dir:
                        image_urls = _extract_image_urls(payload.get("bodyMd") or "")
                        images = self._download_images_http(driver, item_id, image_urls, assets_dir, url)
                    payload["images"] = images
                    return {"item": payload}
                except Exception as error:  # noqa: BLE001
                    if str(os.environ.get("ZHIHU_STUDIO_DRIVER", "")).lower() == "http":
                        raise
                    self.sink.log(
                        "HTTP 模式取正文失败（%s），回落到浏览器模式" % error, level="warn", scope="driver"
                    )

        crawler = self._ensure_crawler()
        item = {
            "id": item_id,
            "type": kind,
            "url": url,
            "title": title,
            "question": question,
            "created_at": 0,
            "voteup": 0,
            "comment_count": 0,
            "content_html": "",
            "author": "",
        }
        filled, route = crawler.fetch_detail(item)
        html = filled.get("content_html") or ""
        body_md, images = skill_htmldown.html_to_markdown(html)

        saved = []
        if image_mode != "none" and images and assets_dir:
            saved = self._download_images(crawler, item_id, images, assets_dir, image_mode, url)
        elif images and image_mode == "none":
            body_md = _strip_image_links(body_md)

        if not body_md.strip():
            self.sink.log("正文为空：%s %s" % (kind, item_id), level="warn", scope="detail")

        return {
            "item": {
                "id": item_id,
                "kind": kind,
                "title": (filled.get("title") or title or "").strip(),
                "question": filled.get("question") or question or "",
                "url": url,
                "author": filled.get("author") or "",
                "createdAt": to_ms(filled.get("created_at")),
                "updatedAt": to_ms(filled.get("updated_at")),
                "voteup": int(filled.get("voteup") or 0),
                "commentCount": int(filled.get("comment_count") or 0),
                "bodyMd": body_md,
                "images": saved,
                "detailRoute": route or "",
                "warnings": [] if body_md.strip() else ["正文为空"],
            }
        }

    def _download_images(self, crawler, item_id, urls, assets_dir, image_mode, referer):
        os.makedirs(assets_dir, exist_ok=True)
        saved = []
        total = len(urls[:30])
        for index, url in enumerate(urls[:30], 1):
            target_url = original_image_url(url) if image_mode == "original" else url
            name = skill_archive.image_filename(item_id, index, target_url)
            path = os.path.join(assets_dir, name)
            if os.path.exists(path) and os.path.getsize(path) > 512:
                saved.append({"url": url, "file": name, "bytes": os.path.getsize(path), "route": "cache"})
                continue
            data = crawler.fetch_binary(target_url, referer=referer)
            if not data and target_url != url:
                data = crawler.fetch_binary(url, referer=referer)
                target_url = url
            if not data:
                self.sink.log("图片下载失败（已跳过）：%s" % url, level="debug", scope="detail")
                continue
            with open(path, "wb") as handle:
                handle.write(data)
            saved.append({"url": url, "file": name, "bytes": len(data), "route": "download"})
            self.sink.progress("detail.images", index, total, "图片 %d/%d" % (index, total))
        return saved

    def _download_images_http(self, driver, item_id, urls, assets_dir, referer):
        os.makedirs(assets_dir, exist_ok=True)
        saved = []
        total = len(urls[:30])
        for index, url in enumerate(urls[:30], 1):
            name = skill_archive.image_filename(item_id, index, url)
            path = os.path.join(assets_dir, name)
            if os.path.exists(path) and os.path.getsize(path) > 512:
                saved.append({"url": url, "file": name, "bytes": os.path.getsize(path), "route": "cache"})
                continue
            data = driver.fetch_binary(url, referer=referer)
            if not data:
                continue
            with open(path, "wb") as handle:
                handle.write(data)
            saved.append({"url": url, "file": name, "bytes": len(data), "route": "http"})
            self.sink.progress("detail.images", index, total, "图片 %d/%d" % (index, total))
        return saved

    def comments_fetch(self, args):
        kind = KIND_MAP.get(str(args.get("kind") or "answer"))
        item_id = str(args.get("id") or "")
        url = str(args.get("url") or "")
        target = str(args.get("target") or "")
        if not item_id:
            raise ValueError("缺少 id")
        scan = int(args.get("scan") or skill_config.SCAN_COMMENTS)
        top = int(args.get("top") or skill_config.MAX_COMMENTS)
        replies = int(args.get("replies") if args.get("replies") is not None else skill_config.MAX_REPLIES)

        mode = self._want_mode(args)
        if mode == "http":
            driver = self._http()
            if driver is not None:
                try:
                    return driver.comments(kind, item_id, scan=scan, top=top, replies=replies)
                except Exception as error:  # noqa: BLE001
                    if str(os.environ.get("ZHIHU_STUDIO_DRIVER", "")).lower() == "http":
                        raise
                    self.sink.log(
                        "HTTP 模式抓评论失败（%s），回落到浏览器模式" % error, level="warn", scope="driver"
                    )

        crawler = self._ensure_crawler()
        profile = self._profile(target) if target else {}
        fetcher = CommentFetcher(crawler.session, profile, scan=scan, max_comments=top, max_replies=replies)
        result = fetcher.fetch({"id": item_id, "type": kind, "url": url})
        if not result:
            return {"comments": [], "scanned": 0, "total": 0, "authorReplies": 0, "note": "评论区为空或不可用"}
        kept = [comment_to_contract(comment) for comment in (result.get("kept") or [])]
        note = result.get("note") or _comment_note(result)
        return {
            "comments": kept,
            "scanned": int(result.get("scanned") or 0),
            "total": int(result.get("total") or 0),
            "authorReplies": int(result.get("author_replies") or 0),
            "route": result.get("route", ""),
            "note": note,
        }

    def asset_fetch(self, args):
        url = str(args.get("url") or "")
        target_dir = str(args.get("dir") or "")
        name = str(args.get("name") or "asset.bin")
        referer = str(args.get("referer") or "")
        if not url or not target_dir:
            raise ValueError("缺少 url 或 dir")
        os.makedirs(target_dir, exist_ok=True)

        data = None
        if self._want_mode(args) == "http":
            driver = self._http()
            if driver is not None:
                data = driver.fetch_binary(url, referer=referer)
        if data is None:
            crawler = self._ensure_crawler()
            candidates = [url]
            if url.startswith("//"):
                candidates.insert(0, "https:" + url)
            for candidate in candidates:
                data = crawler.fetch_binary(candidate, referer=referer or None)
                if data:
                    break
        if not data:
            raise CrawlerError("下载失败：%s" % url)
        path = os.path.join(target_dir, name)
        with open(path, "wb") as handle:
            handle.write(data)
        return {"path": path, "bytes": len(data)}

    def cover_render(self, args):
        """合成 48:69 封面（默认「模糊延伸」），写进 outDir/name 并回报规格。

        封面是排版活儿，但像素工作交给 Pillow——宿主（Node）保持零依赖。
        入参：imagePath / outDir / name / title / subtitle / style
        """
        image_path = str(args.get("imagePath") or "")
        out_dir = str(args.get("outDir") or "")
        name = str(args.get("name") or "cover.jpg")
        title = str(args.get("title") or "")
        subtitle = str(args.get("subtitle") or "")
        style = str(args.get("style") or "blur")
        if not out_dir:
            raise ValueError("缺少 outDir")
        if not image_path:
            raise ValueError("缺少 imagePath")
        if not os.path.isfile(image_path):
            raise CoverFailed("图片不存在：%s" % image_path)

        try:
            import cover as cover_module
        except Exception as error:  # noqa: BLE001  缺 Pillow 时 import 就会炸
            raise CoverUnsupported("缺 Pillow，无法合成封面：%s" % error)

        os.makedirs(out_dir, exist_ok=True)
        out_path = os.path.join(out_dir, name)
        try:
            info = cover_module.compose_cover(image_path, title, subtitle, out_path=out_path, style=style)
        except ValueError:
            raise
        except Exception as error:  # noqa: BLE001
            raise CoverFailed("封面合成失败：%s" % error)

        width, height = info.get("size") or (0, 0)
        box = info.get("image_box") or (0, 0, 0, 0)
        self.sink.log(
            "封面已合成：%s×%s（%s，书名 %s×%s 行）" % (
                width, height, info.get("style", style),
                info.get("title_size", 0), len(info.get("title_lines") or []),
            ),
            level="info",
            scope="cover",
        )
        return {
            "path": out_path,
            "bytes": int(info.get("bytes") or 0),
            "width": int(width),
            "height": int(height),
            "style": info.get("style", style),
            "mode": info.get("mode", ""),
            "titleSize": int(info.get("title_size") or 0),
            "subtitleSize": int(info.get("subtitle_size") or 0),
            "titleLines": list(info.get("title_lines") or []),
            "subtitleLines": list(info.get("subtitle_lines") or []),
            "imageBox": [int(box[0]), int(box[1]), int(box[2]), int(box[3])],
            "ink": info.get("ink", ""),
        }

    def selftest(self, args):
        checks = []

        def add(name, ok, detail=""):
            checks.append({"name": name, "ok": bool(ok), "detail": detail})

        add("技能目录", os.path.isdir(SKILL_DIR), SKILL_DIR)
        add("playwright", _module_version("playwright") is not None, _module_version("playwright") or "未安装")
        add("Pillow", _module_version("PIL") is not None, _module_version("PIL") or "未安装")
        add("markdown", _module_version("markdown") is not None, _module_version("markdown") or "未安装")
        chrome = _find_chrome()
        add("Chrome/Edge（可选）", bool(chrome), chrome or "未找到：可用 HTTP 模式（只需 Cookie）")
        cookie = (os.environ.get("ZHIHU_STUDIO_COOKIE") or "").strip()
        add("HTTP 模式（免 Chrome）", bool(cookie), "已配置 Cookie" if cookie else "未配置 Cookie：设置页粘贴后即可免 Chrome 抓取")
        signer = (os.environ.get("ZHIHU_STUDIO_SIGNER_CMD") or "").strip()
        add("签名器（可选）", True, signer or "未配置：深分页/评论接口若被拦可挂签名器")
        add(
            "当前抓取方式",
            True,
            "HTTP（免 Chrome）" if self._want_mode(args) == "http" else "浏览器（Chrome）",
        )
        # HTML→Markdown 走一遍，确认转换器可用
        sample_md, sample_images = skill_htmldown.html_to_markdown(
            "<p>你好 <b>知乎</b></p><img src='//pic1.zhimg.com/a.jpg'>"
        )
        add("HTML→Markdown", "你好" in sample_md, sample_md[:40])
        add("图片识别", len(sample_images) == 1, str(sample_images[:1]))
        return {"checks": checks, "ok": all(check["ok"] for check in checks)}

    def shutdown(self, args):
        self._close()
        return {"closed": True}

    def _close(self):
        try:
            if self.crawler is not None:
                self.crawler.close()
        except Exception:
            pass
        try:
            if self.session is not None:
                self.session.close()
        except Exception:
            pass
        self.crawler = None
        self.session = None

    # ------------------------------------------------------------ 小工具
    @staticmethod
    def _now():
        import time

        return time.time()

    def _sleep(self, seconds):
        import time

        time.sleep(seconds)


def _module_version(name):
    try:
        module = __import__(name)
    except Exception:
        return None
    return getattr(module, "__version__", "已安装")


def _find_chrome():
    try:
        from session import find_chrome

        return find_chrome()
    except Exception:
        return ""


def _strip_image_links(markdown_text):
    import re

    return re.sub(r"!\[[^\]]*\]\([^)]*\)", "", markdown_text or "")


def _extract_image_urls(markdown_text):
    """从 Markdown 里取图片地址（http 模式下自己下载图片时用）。"""
    import re

    return re.findall(r"!\[[^\]]*\]\(([^)]+)\)", markdown_text or "")


def _comment_note(result):
    bits = []
    if result.get("scanned"):
        bits.append("按赞同扫描 %s 条" % result["scanned"])
    if result.get("author_replies"):
        bits.append("其中答主发言 %s 条已全部保留" % result["author_replies"])
    total = int(result.get("total") or 0)
    scanned = int(result.get("scanned") or 0)
    if total and scanned and scanned < total:
        bits.append("长尾 %s 条未扫描" % (total - scanned))
    if result.get("route") == "dom":
        bits.append("评论区走页面渲染，楼中楼可能不全")
    return "；".join(bits)
