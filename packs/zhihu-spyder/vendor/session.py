"""浏览器会话层：复用本机 Chrome 的调试端口，保住知乎登录态。

为什么必须用真浏览器：
- 匿名 curl 打 www.zhihu.com 会直接吃 403 + zse-ck JS 挑战页；
- /api/v4/members/<token>/articles 匿名返回 401 602 AuthenticationInvalidClient；
- 登录后页面里的 fetch 才能带上完整 cookie（可能还需要站内 JS 补 x-zse-96）。

所以本模块只做三件事：管好一个持久化 Chrome、在页面上下文里发请求、把二进制下载下来。
"""
import base64
import json
import logging
import os
import random
import subprocess
import time

from playwright.sync_api import sync_playwright

import config

logger = logging.getLogger(__name__)


class CrawlerError(Exception):
    """网络/风控/结构类失败。"""


class AuthError(CrawlerError):
    """未登录或登录态失效。"""


class RateLimitError(CrawlerError):
    """被限流。"""


# 页面内 fetch：返回状态码、content-type、解析结果，绝不抛异常（抛了也没法带回来）
_FETCH_JS = """
async (args) => {
    try {
        const resp = await fetch(args.path, {
            credentials: 'include',
            headers: Object.assign({'Accept': 'application/json, text/plain, */*'}, args.headers || {}),
        });
        const ct = resp.headers.get('content-type') || '';
        let text = '';
        try { text = await resp.text(); } catch (e) { text = ''; }
        let data = null, parseError = '';
        if (ct.indexOf('json') >= 0) {
            try { data = JSON.parse(text); } catch (e) { parseError = String(e); }
        }
        return {
            status: resp.status,
            contentType: ct,
            length: text.length,
            data: data,
            parseError: parseError,
            head: ct.indexOf('json') >= 0 ? '' : text.slice(0, 240),
        };
    } catch (e) {
        return {status: 0, error: String(e)};
    }
}
"""

# 从 SSR 的 js-initialData 里掏实体（不依赖接口，最抗改版）
_SSR_JS = """
() => {
    const el = document.getElementById('js-initialData');
    if (!el) return {ok: false, error: 'no-initialData'};
    let data;
    try { data = JSON.parse(el.textContent || '{}'); }
    catch (e) { return {ok: false, error: 'bad-json:' + String(e)}; }
    const st = data.initialState || {};
    const entities = st.entities || {};
    const slim = {};
    for (const kind of Object.keys(entities)) {
        const bucket = entities[kind] || {};
        const ids = Object.keys(bucket);
        if (!ids.length) continue;
        slim[kind] = {};
        for (const id of ids) {
            const e = bucket[id] || {};
            slim[kind][id] = {
                id: e.id || id,
                title: e.title || '',
                content: e.content || '',
                excerpt: e.excerpt || '',
                voteup_count: e.voteup_count || 0,
                comment_count: e.comment_count || 0,
                created_time: e.created_time || 0,
                created: e.created || 0,
                updated_time: e.updated_time || 0,
                author: (e.author || {}).name || '',
                authorToken: (e.author || {}).url_token || '',
                question: (e.question || {}).title || '',
                questionId: (e.question || {}).id || 0,
                url: e.url || '',
            };
        }
    }
    return {ok: true, entities: slim, currentUser: (st.currentUser || {}).name || ''};
}
"""

# DOM 兜底：抓正文容器
_DOM_CONTENT_JS = """
() => {
    const sels = ['.AnswerItem .RichText', '.Post-RichText', '.RichText', 'article .RichText'];
    let el = null, used = '';
    for (const s of sels) {
        const c = document.querySelector(s);
        if (c && (c.innerText || '').trim().length > 40) { el = c; used = s; break; }
    }
    const imgs = [];
    if (el) {
        for (const img of el.querySelectorAll('img')) {
            const src = img.getAttribute('data-actualsrc') || img.getAttribute('data-original')
                || img.getAttribute('data-src') || img.getAttribute('src') || '';
            if (src) imgs.push(src);
        }
    }
    return {
        ok: !!el, selector: used,
        html: el ? el.innerHTML : '',
        text: el ? (el.innerText || '').trim() : '',
        images: imgs,
        title: (document.querySelector('h1') || {}).innerText || '',
    };
}
"""

# 页面里把图片 fetch 成 dataURL（CDP 下载被防盗链挡住时的最后兜底）
_DATAURL_JS = """
async (u) => {
    try {
        const r = await fetch(u, {credentials: 'include'});
        if (!r.ok) return '';
        const b = await r.blob();
        return await new Promise((res) => {
            const fr = new FileReader();
            fr.onload = () => res(fr.result);
            fr.onerror = () => res('');
            fr.readAsDataURL(b);
        });
    } catch (e) { return ''; }
}
"""


def find_chrome():
    env = os.environ.get("ZHIHU_CHROME_PATH")
    if env and os.path.isfile(env):
        return env
    for path in config.CHROME_CANDIDATES:
        if path and os.path.isfile(path):
            return path
    raise CrawlerError("未找到 Chrome/Edge，可设置环境变量 ZHIHU_CHROME_PATH 指向浏览器")


class ZhihuSession:
    """一个持久化 Chrome + 一组在页面上下文里跑的动作。"""

    def __init__(self, port=None, profile_dir=None, headless=None, quiet=False):
        self.port = int(port or config.DEBUG_PORT)
        self.profile_dir = profile_dir or config.PROFILE_DIR
        self.headless = config.HEADLESS if headless is None else headless
        self.quiet = quiet
        self.warm_url = None          # 首次请求前预热用哪个页面（内容页最好）
        self._warmed = False
        self._pw = None
        self._browser = None
        self._page = None
        self._launched = False
        self._connect()

    # ------------------------------------------------------------ 连接
    def _connect(self):
        self._pw = sync_playwright().start()
        if self._try_connect():
            return
        self._launch_chrome()
        for _ in range(20):
            time.sleep(0.6)
            if self._try_connect():
                return
        raise CrawlerError(
            f"Chrome 调试端口 {self.port} 连不上。请检查是否已有 Chrome 占用该端口，"
            f"或用 ZHIHU_DEBUG_PORT 换一个端口。")

    def _try_connect(self):
        try:
            self._browser = self._pw.chromium.connect_over_cdp(f"http://127.0.0.1:{self.port}")
        except Exception:
            return False
        ctx = self._context()
        if ctx.pages:
            self._page = ctx.pages[0]
        else:
            self._page = ctx.new_page()
        self._ensure_domain()
        return True

    def _launch_chrome(self):
        chrome = find_chrome()
        os.makedirs(self.profile_dir, exist_ok=True)
        args = [
            chrome,
            f"--remote-debugging-port={self.port}",
            f"--user-data-dir={self.profile_dir}",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-blink-features=AutomationControlled",
            config.ZHIHU_HOME,
        ]
        if self.headless:
            args.insert(1, "--headless=new")
        subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self._launched = True
        if not self.quiet:
            logger.info("正在启动 Chrome（调试端口 %s）…", self.port)

    def _context(self):
        if not self._browser.contexts:
            raise CrawlerError("浏览器没有可用上下文")
        return self._browser.contexts[0]

    def _ensure_domain(self):
        """保证工作页停在知乎域下，fetch 才带得上 cookie 和同源身份。"""
        try:
            url = self._page.url or ""
        except Exception:
            url = ""
        if config.ZHIHU_DOMAIN not in url:
            self._warm_up()

    def _warm_up(self, url=None, wait_ms=2600):
        """预热：走一遍页面，让知乎下发 d_c0 等匿名 cookie 并解掉 zse-ck 挑战。

        这一步是必须的。全新 profile 直接 fetch 接口会拿到
        403 {"code":40353,"need_login":true,"unhuman":...}，
        先访问一次页面就好了。
        """
        url = url or config.ZHIHU_HOME
        try:
            self._page.goto(url, wait_until="domcontentloaded", timeout=config.NAV_TIMEOUT)
            self._page.wait_for_timeout(wait_ms)
            return True
        except Exception as exc:
            logger.debug("预热失败 %s: %s", url, exc)
            return False

    def _has_cookie(self, name):
        try:
            cookie_text = self._page.evaluate("() => document.cookie") or ""
        except Exception:
            return True
        return name in cookie_text

    def _ensure_ready(self):
        """每个会话首次请求前，用「内容页」预热一次。

        实测结论：全新 profile 打开首页会被重定向到 /signin，接口只会返回
        40353 need_login；必须先打开一个真实内容页（个人主页最有代表性），
        知乎才会下发 d_c0 并解除风控，之后同源 fetch 才能拿到 200。
        """
        if self._warmed:
            return
        self._warm_up(self.warm_url or config.ZHIHU_HOME, wait_ms=2800)
        self._warmed = True

    # ------------------------------------------------------------ 存活检查
    def is_alive(self):
        try:
            if self._browser is None or not self._browser.is_connected():
                return False
            if self._page is None or self._page.is_closed():
                return False
            return bool(self._page.evaluate("() => 1"))
        except Exception:
            return False

    def ensure_alive(self):
        """浏览器被关掉/崩溃/机器休眠回来后，自动重连（必要时重启 Chrome）。

        长任务（几百篇）中间浏览器被关是常见意外，重连后接着抓即可。
        """
        if self.is_alive():
            return True
        logger.warning("浏览器或页面已断开，正在重新连接…")
        try:
            if self._pw:
                self._pw.stop()
        except Exception:
            pass
        self._pw = None
        self._browser = None
        self._page = None
        self._warmed = False
        try:
            self._connect()
            logger.info("重连成功，继续抓取")
            return True
        except Exception as exc:
            logger.error("重连失败：%s", exc)
            return False

    # ------------------------------------------------------------ 请求
    def api(self, path, retries=None, allow_status=()):
        """在工作页里 GET 一个站内地址，返回 JSON（dict）。

        自动处理：限流退避、未登录识别、非 JSON 报错、浏览器断线重连。
        """
        retries = config.MAX_RETRIES if retries is None else retries
        last = None
        warmed = False
        for attempt in range(1, retries + 1):
            self._sleep(attempt)
            if not self.is_alive() and not self.ensure_alive():
                raise CrawlerError(
                    "浏览器连接已断开且无法重连：请确认 Chrome 没被关掉、"
                    "调试端口没被占用，然后重跑（缓存会保留）。")
            try:
                self._ensure_ready()
            except Exception as exc:
                logger.debug("预热检查失败: %s", exc)
            try:
                result = self._page.evaluate(_FETCH_JS, {"path": path})
            except Exception as exc:
                message = str(exc)
                last = CrawlerError(f"页面内请求失败: {exc}")
                if "closed" in message or "Target page" in message or "crash" in message:
                    self._warmed = False
                    self.ensure_alive()
                time.sleep(1.5 * attempt)
                continue

            status = result.get("status") or 0
            if result.get("error"):
                last = CrawlerError(f"fetch 异常: {result['error']}")
                time.sleep(1.5 * attempt)
                continue

            data = result.get("data")
            if status == 200 and data is not None:
                if isinstance(data, dict) and data.get("error"):
                    err = data["error"]
                    code = err.get("code")
                    if code in (100, 602, 10001, 101):
                        raise AuthError(
                            f"接口要求登录/签名（{err.get('name')}: {err.get('message')}）。"
                            f"请先运行 python main.py login 登录知乎。")
                    raise CrawlerError(f"接口返回错误: {err.get('message') or err}")
                return data
            if status in allow_status:
                return {"__status__": status}
            if status == 401 or (isinstance(data, dict) and (data.get("error") or {}).get("code") in (100, 602)):
                raise AuthError("知乎返回 401/未授权：当前 Chrome 里没有有效的知乎登录态，"
                                "请先运行 python main.py login。")
            if status == 403:
                need_login = bool(isinstance(data, dict)
                                  and (data.get("error") or {}).get("need_login"))
                if not warmed:
                    warmed = True
                    logger.info("接口返回 403（%s），用内容页预热后重试",
                                "需要登录" if need_login else "风控")
                    self._warm_up(self.warm_url or config.ZHIHU_HOME, wait_ms=3200)
                    continue
                if need_login:
                    raise AuthError("知乎要求登录后才能读取这个接口（40353）。"
                                    "请先运行 python main.py login 完成登录。")
                last = RateLimitError("HTTP 403：被风控拦截")
                wait = 4 * attempt + random.uniform(0, 2)
                logger.warning("被风控（第 %s 次），%.1fs 后重试", attempt, wait)
                time.sleep(wait)
                continue
            if status == 429 or "频繁" in str(data):
                last = RateLimitError(f"HTTP {status}：被限流")
                wait = 3 * attempt + random.uniform(0, 2)
                logger.warning("被限流（第 %s 次），%.1fs 后重试", attempt, wait)
                time.sleep(wait)
                continue

            last = CrawlerError(
                f"HTTP {status} {result.get('contentType', '')} {result.get('head', '')[:120]}")
            time.sleep(1.5 * attempt)
        raise last or CrawlerError(f"请求失败: {path}")

    def open_page(self, url, wait_ms=1500, wait_selector=None, retries=2):
        """新开一个标签页打开 url，返回 page。调用方负责 close。"""
        if not self.is_alive():
            self.ensure_alive()
        last = None
        for attempt in range(1, retries + 1):
            page = self._context().new_page()
            try:
                page.goto(url, wait_until="domcontentloaded", timeout=config.NAV_TIMEOUT)
                if wait_selector:
                    try:
                        page.wait_for_selector(wait_selector, timeout=8000)
                    except Exception:
                        pass
                page.wait_for_timeout(wait_ms)
                if self._is_login_wall(page):
                    page.close()
                    raise AuthError(f"页面出现登录墙：{url}")
                return page
            except AuthError:
                raise
            except Exception as exc:
                last = exc
                try:
                    page.close()
                except Exception:
                    pass
                logger.debug("打开页面失败（第 %s 次）%s: %s", attempt, url, exc)
                time.sleep(2 * attempt)
        raise CrawlerError(f"打开页面失败: {url} ({last})")

    def show_page(self, url, wait_ms=1500):
        """打开页面但不做登录墙检查——登录流程专用（login 页本身就是"墙"）。"""
        page = self._context().new_page()
        try:
            page.goto(url, wait_until="domcontentloaded", timeout=config.NAV_TIMEOUT)
            page.wait_for_timeout(wait_ms)
        except Exception as exc:
            logger.warning("打开 %s 失败：%s", url, exc)
        return page

    @staticmethod
    def _is_login_wall(page):

        try:
            text = page.evaluate("() => (document.body.innerText || '').slice(0, 400)")
        except Exception:
            return False
        markers = ("验证码登录", "密码登录", "扫码登录")
        return sum(1 for m in markers if m in text) >= 2 and "退出" not in text

    def ssr_entities(self, page):
        """从当前页的 js-initialData 里取实体表。"""
        try:
            return page.evaluate(_SSR_JS)
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def dom_content(self, page):
        try:
            return page.evaluate(_DOM_CONTENT_JS)
        except Exception as exc:
            return {"ok": False, "error": str(exc)}

    def fetch_binary(self, url, referer=None):
        """用浏览器上下文里的 cookie 下载图片，返回 bytes 或 None。"""
        if not url:
            return None
        if not self.is_alive():
            self.ensure_alive()
        if url.startswith("//"):
            url = "https:" + url
        headers = {
            "Referer": referer or config.ZHIHU_HOME,
            "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        }
        try:
            resp = self._context().request.get(url, headers=headers, timeout=30000)
            if resp.ok:
                body = resp.body()
                if body and len(body) > 512:
                    return body
            logger.debug("图片直连失败 %s -> HTTP %s", url, getattr(resp, "status", "?"))
        except Exception as exc:
            logger.debug("图片直连异常 %s: %s", url, exc)

        try:
            self._ensure_domain()
            data_url = self._page.evaluate(_DATAURL_JS, url)
            if data_url and "," in data_url:
                return base64.b64decode(data_url.split(",", 1)[1])
        except Exception as exc:
            logger.debug("图片兜底失败 %s: %s", url, exc)
        return None

    # ------------------------------------------------------------ 登录
    def login_state(self):
        """返回 (是否登录, 昵称)。"""
        try:
            data = self.api("https://www.zhihu.com/api/v4/me?include=name,url_token", retries=1)
        except AuthError:
            return False, ""
        except CrawlerError:
            return False, ""
        return True, (data or {}).get("name", "")

    def wait_for_login(self, timeout=300):
        """轮询等待用户手动登录完成。"""
        deadline = time.time() + timeout
        while time.time() < deadline:
            ok, name = self.login_state()
            if ok:
                return True, name
            time.sleep(3)
        return False, ""

    # ------------------------------------------------------------ 杂项
    def _sleep(self, attempt=1):
        base = config.REQUEST_DELAY * (1 + 0.12 * (attempt - 1))
        time.sleep(base + random.uniform(0, config.DELAY_JITTER))

    def close(self):
        """只断开连接，不关闭浏览器（登录态要留着，反复续跑更友好）。"""
        try:
            if self._pw:
                self._pw.stop()
        except Exception:
            pass
        self._browser = None
        self._page = None
        self._pw = None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
        return False


def pretty(obj):
    return json.dumps(obj, ensure_ascii=False)[:400]
