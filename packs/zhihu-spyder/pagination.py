"""分页策略：按游标（paging.next / is_end）翻页，而不是按「总数 ÷ 每页」预先枚举 offset。

为什么必须这样：
- 旧实现（zhihuhelp 的 author_answer.ts）先按 answer_count 把所有 offset 丢进并发池，
  1000 条回答 = 50 个并发列表请求，既不看 is_end 也没有节流，稍有风控就整批失败；
- 知乎对深 offset 有隐式上限，靠 offset 硬翻到 1000 条之后常常直接返回空/403。

本模块只做「什么时候继续、什么时候停、怎么不重复」，与具体 HTTP 实现解耦，
所以换协议、换驱动、加签名器都不用动这里。
"""
import time


class PageOutcome:
    """一次翻页的结果。"""

    def __init__(self, rows, is_end=False, next_url="", total=0):
        self.rows = rows or []
        self.is_end = bool(is_end)
        self.next_url = next_url or ""
        self.total = int(total or 0)


class PaginationPolicy:
    """
    翻页策略参数。

    - max_pages：最多翻多少页（0/None = 不限）
    - empty_page_limit：连续空页多少次后停（默认 1，即遇到空页立刻停）
    - failure_limit：连续失败多少次后停（默认 3）
    - sleep_seconds：每页之间的间隔（含抖动），避免节奏过机械
    - repeat_limit：连续「整页都是已知 id」多少次后停（默认 1，用于增量和防死循环）
    """

    def __init__(
        self,
        max_pages=None,
        empty_page_limit=1,
        failure_limit=3,
        sleep_seconds=1.5,
        jitter_seconds=0.5,
        repeat_limit=1,
        backoff_seconds=4.0,
        on_log=None,
        on_progress=None,
    ):
        self.max_pages = int(max_pages) if max_pages else 0
        self.empty_page_limit = int(empty_page_limit)
        self.failure_limit = int(failure_limit)
        self.sleep_seconds = float(sleep_seconds)
        self.jitter_seconds = float(jitter_seconds)
        self.repeat_limit = int(repeat_limit)
        self.backoff_seconds = float(backoff_seconds)
        self.on_log = on_log or (lambda *a, **k: None)
        self.on_progress = on_progress or (lambda *a, **k: None)

    def _sleep(self, attempt=0):
        import random

        base = self.sleep_seconds * (1 + 0.25 * attempt)
        delay = base + random.uniform(0, max(0.0, self.jitter_seconds))
        if delay > 0:
            time.sleep(delay)

    def run(self, fetch_page, normalize, first_url_or_fetcher=None, seen=None, label="list"):
        """
        逐页产出标准化条目。

        fetch_page(url) -> PageOutcome，或抛异常表示这一页失败。
        normalize(raw)   -> dict 条目（必须含 id）。
        """
        seen = seen if seen is not None else set()
        yielded = 0
        pages = 0
        empty_streak = 0
        failure_streak = 0
        repeat_streak = 0
        url = first_url_or_fetcher if isinstance(first_url_or_fetcher, str) else ""
        stop_reason = ""

        while True:
            if self.max_pages and pages >= self.max_pages:
                stop_reason = "达到页数上限"
                break
            if not url:
                stop_reason = "没有下一页了"
                break

            try:
                outcome = fetch_page(url)
                failure_streak = 0
            except Exception as error:  # noqa: BLE001
                # 「不可重试」的错误（比如需要签名）必须抛给调用方做降级，
                # 不能当成普通页失败在这里重试到天荒地老。
                if getattr(error, "fatal", False):
                    raise
                failure_streak += 1
                self.on_log(
                    "%s：第 %s 页失败（连续 %s 次）：%s" % (label, pages + 1, failure_streak, error),
                    level="warn",
                )
                if failure_streak >= self.failure_limit:
                    stop_reason = "连续 %s 页抓取失败，停止翻页（已抓 %s 条）" % (failure_streak, yielded)
                    break
                self._sleep(failure_streak)
                continue

            pages += 1
            rows = outcome.rows
            if not rows:
                empty_streak += 1
                if empty_streak >= self.empty_page_limit:
                    stop_reason = "遇到空页，停止翻页（已抓 %s 条）" % yielded
                    break
            else:
                empty_streak = 0

            fresh_rows = []
            for raw in rows:
                item = normalize(raw)
                item_id = str(item.get("id") or "")
                if not item_id or item_id in seen:
                    continue
                seen.add(item_id)
                fresh_rows.append(item)

            repeat_streak = repeat_streak + 1 if rows and not fresh_rows else 0
            for item in fresh_rows:
                yielded += 1
                yield item

            self.on_progress(yielded, outcome.total, "已翻 %s 页 / 已抓 %s 条" % (pages, yielded))
            self.on_log(
                "%s：第 %s 页新增 %s 条（累计 %s%s）"
                % (label, pages, len(fresh_rows), yielded, (" / 总数 %s" % outcome.total) if outcome.total else ""),
                level="info",
            )

            if outcome.is_end:
                stop_reason = "接口返回 is_end（已抓 %s 条）" % yielded
                break
            if repeat_streak >= self.repeat_limit:
                stop_reason = "整页都是已抓过的内容，停止翻页（已抓 %s 条）" % yielded
                break

            url = outcome.next_url
            if not url:
                stop_reason = "接口没有给出下一页（已抓 %s 条）" % yielded
                break
            self._sleep(0)

        if stop_reason:
            self.on_log("%s：%s" % (label, stop_reason), level="info")
        return stop_reason


def as_https(url):
    """
    知乎 paging.next 常给 http://，从 https 页面里请求会被拦，统一升级。

    但只对知乎域名升级：本地/自建地址（例如用假服务器做回归测试）保持原协议，
    否则会拿 http 端口去做 TLS 握手，报 WRONG_VERSION_NUMBER。
    """
    text = (url or "").strip()
    if not text:
        return ""
    if text.startswith("/"):
        return "https://www.zhihu.com" + text
    if text.startswith("http://"):
        host = text[len("http://"):].split("/")[0].split(":")[0].lower()
        if host == "zhihu.com" or host.endswith(".zhihu.com"):
            return "https://" + text[len("http://"):]
        return text
    return text
