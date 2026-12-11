"""zhihu-spyder 引擎服务进程。

职责边界：**抓取 + 封面合成**。
- 抓取：只拿数据，不排版；
- 封面合成：唯一的「像素活儿」，放在包里是因为宿主（Node）零依赖、不装图像库；
  分类、排序、正文排版、装书仍然全部在宿主里做，所以知乎改版时换掉这个包就够了。

进程模型：
- 主线程：监听 TCP，接受连接，每条连接读一条请求丢进队列；
- 工作线程：独占 Playwright 会话（sync API 不能跨线程），串行执行命令，
  边跑边把 log/progress/item 事件写给请求方。

串行是有意的：同一个浏览器会话里并发抓知乎只会惹风控，而且宿主本来就一次只跑一个任务。
"""
import json
import logging
import os
import sys
import threading
import time
import traceback

PACK_DIR = os.path.dirname(os.path.abspath(__file__))
if PACK_DIR not in sys.path:
    sys.path.insert(0, PACK_DIR)

import runtime  # noqa: E402

STOP = threading.Event()


class Request:
    __slots__ = ("conn", "request_id", "cmd", "args", "token", "done")

    def __init__(self, conn, request_id, cmd, args, token):
        self.conn = conn
        self.request_id = request_id
        self.cmd = cmd
        self.args = args or {}
        self.token = token or ""
        self.done = threading.Event()


def configure_logging(bridge):
    handler = logging.StreamHandler(stream=bridge)
    handler.setFormatter(logging.Formatter("%(levelname)s %(name)s: %(message)s"))
    root = logging.getLogger()
    root.handlers = []
    root.addHandler(handler)
    root.setLevel(logging.INFO)


def worker_loop(work_queue, log_file):
    """独占 Playwright 会话的工作线程。"""
    import adapter as adapter_module
    from session import AuthError, CrawlerError

    binding = adapter_module.Adapter(sink=None)
    while not STOP.is_set():
        try:
            request = work_queue.get(timeout=0.5)
        except Exception:
            continue
        if request is None:
            break
        sink = runtime.Sink(request.conn, request.request_id, log_file=log_file)
        binding.bind(sink)
        try:
            if request.cmd == "hello":
                data = binding.hello(request.args)
            elif request.cmd == "auth.status":
                data = binding.auth_status(request.args)
            elif request.cmd == "auth.login":
                data = binding.auth_login(request.args)
            elif request.cmd == "profile.resolve":
                data = binding.profile_resolve(request.args)
            elif request.cmd == "source.list":
                data = binding.source_list(request.args)
            elif request.cmd == "item.detail":
                data = binding.item_detail(request.args)
            elif request.cmd == "comments.fetch":
                data = binding.comments_fetch(request.args)
            elif request.cmd == "asset.fetch":
                data = binding.asset_fetch(request.args)
            elif request.cmd == "cover.render":
                data = binding.cover_render(request.args)
            elif request.cmd == "selftest":
                data = binding.selftest(request.args)
            elif request.cmd == "shutdown":
                data = binding.shutdown(request.args)
                sink.result(data)
                STOP.set()
                request.done.set()
                break
            else:
                sink.error("UNKNOWN_COMMAND", "未知命令：%s" % request.cmd)
                request.done.set()
                continue
            sink.result(data)
        except runtime.ClientGone:
            print("请求方已断开，停止当前工作：%s" % request.cmd, file=sys.stderr, flush=True)
        except AuthError as error:
            sink.error("AUTH_REQUIRED", str(error))
        except adapter_module.CoverUnsupported as error:
            sink.error("COVER_UNSUPPORTED", str(error))
        except adapter_module.CoverFailed as error:
            sink.error("COVER_FAILED", str(error))
        except CrawlerError as error:
            sink.error("CRAWL_FAILED", str(error), retryable=True)
        except ValueError as error:
            sink.error("BAD_ARGS", str(error))
        except Exception as error:  # noqa: BLE001
            detail = "".join(traceback.format_exception(type(error), error, error.__traceback__))[-4000:]
            sink.error("INTERNAL", str(error), detail=detail)
        finally:
            request.done.set()
    try:
        binding.shutdown({})
    except Exception:
        pass


def main():
    port_file = os.environ.get("ZHIHU_STUDIO_PORTFILE", "")
    expected_token = os.environ.get("ZHIHU_STUDIO_TOKEN", "")
    runtime_dir = os.environ.get("ZHIHU_STUDIO_RUNTIME_DIR", PACK_DIR)
    os.makedirs(runtime_dir, exist_ok=True)
    log_file = os.path.join(runtime_dir, "engine-%s.log" % os.getpid())

    bridge = runtime.BufferingLogBridge()
    configure_logging(bridge)
    print("zhihu-spyder engine starting: pid=%s python=%s" % (os.getpid(), sys.version.split()[0]), file=sys.stderr, flush=True)

    server, port = runtime.bind_ephemeral()
    if port_file:
        os.makedirs(os.path.dirname(port_file) or ".", exist_ok=True)
        runtime.write_portfile(port_file, port, expected_token)
    print("listening on 127.0.0.1:%s" % port, file=sys.stderr, flush=True)

    work_queue = __import__("queue").Queue()
    worker = threading.Thread(target=worker_loop, args=(work_queue, log_file), name="zhihu-worker", daemon=True)
    worker.start()

    server.settimeout(1.0)
    try:
        while not STOP.is_set():
            try:
                conn, _address = server.accept()
            except Exception:
                continue
            threading.Thread(target=handle_connection, args=(conn, work_queue, expected_token), daemon=True).start()
    finally:
        STOP.set()
        work_queue.put(None)
        try:
            server.close()
        except Exception:
            pass
        worker.join(timeout=10)
        if port_file and os.path.exists(port_file):
            try:
                os.remove(port_file)
            except OSError:
                pass
        print("engine stopped", file=sys.stderr, flush=True)


def handle_connection(conn, work_queue, expected_token):
    conn.settimeout(None)
    try:
        payload = runtime.read_request(conn)
        if not payload:
            conn.close()
            return
        token = str(payload.get("token") or "")
        if expected_token and token != expected_token:
            sink = runtime.Sink(conn, payload.get("id") or "?", )
            sink.error("FORBIDDEN", "token 不匹配")
            conn.close()
            return
        request = Request(
            conn,
            str(payload.get("id") or "r0"),
            str(payload.get("cmd") or ""),
            payload.get("args") or {},
            token,
        )
        work_queue.put(request)
        # 等这条请求跑完（或对端断开）再关连接
        while not request.done.is_set() and not STOP.is_set():
            time.sleep(0.05)
    except Exception as error:  # noqa: BLE001
        print("connection error: %s" % error, file=sys.stderr, flush=True)
    finally:
        try:
            conn.shutdown(1)
        except OSError:
            pass
        try:
            conn.close()
        except OSError:
            pass


if __name__ == "__main__":
    main()
