"""引擎运行时：端口握手、NDJSON 报文、取消、日志镜像。

协议（v1，一行一个 JSON）：

    请求    {"id":"r1","cmd":"profile.resolve","args":{...},"token":"..."}
    日志    {"id":"r1","t":"log","level":"info","msg":"...","scope":"session"}
    进度    {"id":"r1","t":"progress","stage":"list.answer","done":1,"total":10,"msg":"..."}
    条目    {"id":"r1","t":"item","item":{...}}
    结果    {"id":"r1","t":"result","data":{...}}
    错误    {"id":"r1","t":"error","code":"AUTH_REQUIRED","message":"..."}

为什么用 TCP 而不是 stdout：
- 某些企业策略/沙箱环境禁止子进程管道 stdio，管道方案会直接失效；
- 抓几百篇会打出大量日志，管道写满会把引擎阻塞住。
"""
import json
import os
import socket
import sys
import threading
import time
import traceback

PACK_DIR = os.path.dirname(os.path.abspath(__file__))


class ClientGone(Exception):
    """对端断开（界面取消/宿主退出）。"""


class Sink:
    """一条请求的事件出口；对端断开时把后续写入变成异常，借此中断长任务。"""

    def __init__(self, conn, request_id, log_file=None):
        self.conn = conn
        self.request_id = request_id
        self.broken = False
        self.log_file = log_file
        self._lock = threading.Lock()

    def send(self, payload):
        if self.broken:
            raise ClientGone(self.request_id)
        payload.setdefault("id", self.request_id)
        line = json.dumps(payload, ensure_ascii=False)
        try:
            with self._lock:
                self.conn.sendall(line.encode("utf-8") + b"\n")
        except (OSError, ValueError):
            self.broken = True
            raise ClientGone(self.request_id)
        # 日志同时镜像到磁盘文件，进程崩了也能查
        if self.log_file and payload.get("t") == "log":
            try:
                with open(self.log_file, "a", encoding="utf-8") as handle:
                    handle.write(
                        f"{time.strftime('%Y-%m-%d %H:%M:%S')} [{payload.get('level', 'info')}] "
                        f"{payload.get('scope', '')} {payload.get('msg', '')}\n"
                    )
            except OSError:
                pass

    def log(self, msg, level="info", scope="engine", extra=None):
        payload = {"t": "log", "level": level, "msg": str(msg), "scope": scope, "at": int(time.time() * 1000)}
        if extra:
            payload["extra"] = extra
        self.send(payload)

    def progress(self, stage, done, total, msg=""):
        self.send({"t": "progress", "stage": stage, "done": int(done), "total": int(total), "msg": str(msg)})

    def item(self, item):
        self.send({"t": "item", "item": item})

    def result(self, data):
        self.send({"t": "result", "data": data})

    def error(self, code, message, detail=None, retryable=False):
        self.send(
            {
                "t": "error",
                "code": str(code),
                "message": str(message),
                "detail": detail,
                "retryable": bool(retryable),
            }
        )


class LogBridge:
    """把技能里 logging 出来的日志转成协议事件（技能代码一行都不用改）。"""

    def __init__(self, sink):
        self.sink = sink

    def write(self, text):
        message = (text or "").rstrip()
        if not message:
            return
        lowered = message.lower()
        level = "info"
        if "[error]" in lowered or "error" in lowered[:24]:
            level = "warn"
        if "[warning]" in lowered:
            level = "warn"
        if "[debug]" in lowered:
            level = "debug"
        self.sink.log(message, level=level, scope="skill")


class BufferingLogBridge(LogBridge):
    """进程启动早期的日志先攒着（还没有请求 id 可以挂）。"""

    def __init__(self):
        super().__init__(None)
        self.buffer = []

    def write(self, text):
        message = (text or "").rstrip()
        if not message:
            return
        self.buffer.append(message)
        print(message, file=sys.stderr, flush=True)

    def flush_to(self, sink):
        self.sink = sink
        for line in self.buffer:
            sink.log(line, scope="skill")
        self.buffer = []


def write_portfile(path, port, token):
    payload = {
        "port": int(port),
        "token": token,
        "engine": "zhihu-spyder",
        "protocol": 1,
        "pid": os.getpid(),
        "startedAt": int(time.time() * 1000),
    }
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False)
    os.replace(tmp, path)
    return payload


def read_request(conn):
    """读一行请求；超长/空行都当非法请求处理。"""
    buffer = b""
    while not buffer.endswith(b"\n"):
        chunk = conn.recv(65536)
        if not chunk:
            return None
        buffer += chunk
        if len(buffer) > 8 * 1024 * 1024:
            return None
    try:
        return json.loads(buffer.decode("utf-8"))
    except json.JSONDecodeError:
        return None


def safe_trace(error):
    return "".join(traceback.format_exception_only(type(error), error)).strip()


def bind_ephemeral(host="127.0.0.1"):
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((host, 0))
    server.listen(16)
    return server, server.getsockname()[1]
