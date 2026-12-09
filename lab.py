#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""双屏沟通工作台 —— 本地/容器服务（修复版）。

在附件 lab.py 的复现服务器基础上修复并增强：
  * 消息按“本次配对”房间隔离（?pair=CODE，缺省房间 178，与
    “默认入口 / 另开 /?role=搭档”的复现方式一致）；
  * POST /messages 以客户端生成的消息 id 幂等去重——同一次确认的重试
    复用同一 id，连接异常/窗口恢复后的重发绝不会产生第二条；
    本人重新确认相同内容会生成新 id，自然成为另一条；
  * 完整保留附件的延迟注入（/tools.js 与 /history.json 各 650ms 等）与
    voice/review 等实验端点的原始语义；
  * 新增 /healthz 健康检查与 /__lab/requests 计时日志，供验证脚本记录
    “实际等待与取得的资源”。

CLI 兼容附件用法：
    python lab.py dist                 # 随机端口，打印地址后常驻
    python lab.py dist --port 8080     # 指定端口
    python lab.py dist --host 0.0.0.0 --port 8080
"""

from contextlib import contextmanager
from collections import deque
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import argparse
import json
import queue
import sys
import threading
import time
from pathlib import Path
from threading import Event, Lock
from urllib.parse import parse_qs, quote, urlsplit

DEFAULT_PAIR = "178"

# 附件规定的资源响应延迟（秒），必须保持不变。
DELAYS = {
    "/tools.js": 0.65,
    "/history.json": 0.65,
    "/icons.svg": 0.6,
    "/tone-a.wav": 0.36,
    "/tone-b.wav": 0.08,
    "/cards-ready": 1.0,
}


class BoardState:
    """配对房间与请求日志的共享状态。"""

    def __init__(self, log_path: str | None = None, log_size: int = 20000):
        self.rooms: dict[str, list[dict]] = {DEFAULT_PAIR: []}
        self.lock = Lock()
        self.log_lock = Lock()
        self.withdrawn = Event()          # /withdraw-review
        self.voice_withdrawn = Event()    # /voice-revoke
        self.requests: deque[dict] = deque(maxlen=log_size)
        self.seq = 0
        self.log_path = Path(log_path) if log_path else None
        if self.log_path:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
        # SSE 订阅：pair -> 队列集合（双屏即时推送，轮询仅作兜底）
        self.subscribers: dict[str, set[queue.Queue]] = {}

    def subscribe(self, pair: str) -> queue.Queue:
        pair = (pair or DEFAULT_PAIR).strip() or DEFAULT_PAIR
        q: queue.Queue = queue.Queue(maxsize=100)
        with self.lock:
            self.subscribers.setdefault(pair, set()).add(q)
        return q

    def unsubscribe(self, pair: str, q: queue.Queue) -> None:
        pair = (pair or DEFAULT_PAIR).strip() or DEFAULT_PAIR
        with self.lock:
            self.subscribers.get(pair, set()).discard(q)

    def publish(self, pair: str, payload: list[dict]) -> None:
        pair = (pair or DEFAULT_PAIR).strip() or DEFAULT_PAIR
        data = json.dumps(payload, ensure_ascii=False)
        with self.lock:
            subs = list(self.subscribers.get(pair, ()))
        for q in subs:
            try:
                q.put_nowait(data)
            except queue.Full:
                try:
                    q.get_nowait()
                    q.put_nowait(data)
                except Exception:
                    pass

    def room(self, pair: str) -> list[dict]:
        pair = (pair or DEFAULT_PAIR).strip() or DEFAULT_PAIR
        if pair not in self.rooms:
            self.rooms[pair] = []
        return self.rooms[pair]

    def append_request(self, entry: dict) -> None:
        with self.log_lock:
            self.seq += 1
            entry["seq"] = self.seq
            self.requests.append(entry)
            if self.log_path:
                try:
                    with self.log_path.open("a", encoding="utf-8") as fh:
                        fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
                except OSError:
                    pass


def make_handler(root: Path, state: BoardState):
    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args):
            super().__init__(*args, directory=str(root))

        # -- 基础日志与计时 -------------------------------------------------
        def log_message(self, *args):
            pass  # 附件同样静默；计时进 /__lab/requests

        def send_response(self, code, message=None):
            self._status_code = code
            super().send_response(code, message)

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()
            start = getattr(self, "_req_start", None)
            if start is not None:
                try:
                    parts = urlsplit(self.path)
                    state.append_request({
                        "t": round(time.time(), 3),
                        "method": getattr(self, "command", "?"),
                        "path": parts.path,
                        "query": parts.query,
                        "status": getattr(self, "_status_code", 0),
                        "ms": round((time.perf_counter() - start) * 1000, 1),
                    })
                except Exception:
                    pass

        def _pair(self) -> str:
            qs = parse_qs(urlsplit(self.path).query)
            return (qs.get("pair") or [DEFAULT_PAIR])[0]

        def _serve_sse(self, pair: str) -> None:
            """配对房间的即时推送；客户端另有 30ms 轮询兜底。"""
            q = state.subscribe(pair)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()  # 会统一追加 Cache-Control: no-store

            def frame(text: str) -> None:
                self.wfile.write(text.encode("utf-8"))
                self.wfile.flush()

            try:
                frame("retry: 1000\n\n")
                with state.lock:
                    snapshot = list(state.room(pair))
                frame(f"event: messages\ndata: {json.dumps(snapshot, ensure_ascii=False)}\n\n")
                while True:
                    try:
                        data = q.get(timeout=15)
                        frame(f"event: messages\ndata: {data}\n\n")
                    except queue.Empty:
                        frame(": ping\n\n")  # 保活
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                pass
            finally:
                state.unsubscribe(pair, q)

        def reply_json(self, value, status: int = 200):
            data = json.dumps(value, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

        # -- GET 路由 -------------------------------------------------------
        def do_GET(self):
            self._req_start = time.perf_counter()
            try:
                path = urlsplit(self.path).path

                if path == "/healthz":
                    self.reply_json({"ok": True})
                    return

                if path == "/events":
                    self._serve_sse(self._pair())
                    return

                if path == "/__lab/requests":
                    qs = parse_qs(urlsplit(self.path).query)
                    only_path = (qs.get("path") or [None])[0]
                    only_method = (qs.get("method") or [None])[0]
                    since = int((qs.get("since") or ["0"])[0])
                    rows = [
                        r for r in state.requests
                        if r["seq"] > since
                        and (not only_path or r["path"] == only_path)
                        and (not only_method or r["method"] == only_method)
                    ]
                    self.reply_json({"requests": rows, "seq": state.seq})
                    return

                if path == "/__lab/rooms":
                    with state.lock:
                        self.reply_json({p: len(ms) for p, ms in state.rooms.items()})
                    return

                if path in ("/voice-session", "/personal-session"):
                    cookie = "voice=allowed" if path == "/voice-session" else "review=participant"
                    self.send_response(200)
                    self.send_header("Set-Cookie", cookie + "; Path=/; HttpOnly; SameSite=Strict")
                    self.end_headers()
                    return

                if path.startswith("/tone-") and path.endswith(".wav"):
                    cookies = self.headers.get("Cookie", "").split("; ")
                    if "voice=allowed" not in cookies or (
                        path == "/tone-a.wav" and state.voice_withdrawn.is_set()
                    ):
                        self.send_error(403)
                        return

                if path == "/messages":
                    with state.lock:
                        self.reply_json(list(state.room(self._pair())))
                    return

                if path in ("/review-data", "/personal-data"):
                    personal = path == "/personal-data"
                    if personal and "review=participant" not in self.headers.get("Cookie", "").split("; "):
                        self.send_error(403)
                        return
                    allowed = personal or not state.withdrawn.is_set()
                    rows = json.loads((root / "events.json").read_text(encoding="utf-8"))
                    if not allowed:
                        rows[8]["text"] = ""
                    time.sleep(0.28)
                    self.reply_json(rows)
                    return

                if path == "/events.json":
                    self.send_error(404)
                    return

                if path in DELAYS:
                    time.sleep(DELAYS[path])

                if path == "/cards-ready":
                    self.reply_json({"ready": True})
                    return

                super().do_GET()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass
            except FileNotFoundError:
                self.send_error(404)
            except Exception as exc:  # 服务器不应因单个请求崩溃
                try:
                    self.send_error(500, f"server error: {exc}")
                except Exception:
                    pass

        # -- POST 路由 ------------------------------------------------------
        def do_POST(self):
            self._req_start = time.perf_counter()
            try:
                path = urlsplit(self.path).path

                if path == "/voice-revoke":
                    state.voice_withdrawn.set()
                    self.reply_json({"withdrawn": True})
                    return
                if path == "/voice-reset":
                    state.voice_withdrawn.clear()
                    self.reply_json({"withdrawn": False})
                    return
                if path == "/withdraw-review":
                    state.withdrawn.set()
                    self.reply_json({"withdrawn": True})
                    return
                if path != "/messages":
                    self.send_error(404)
                    return

                length = int(self.headers.get("Content-Length", "0") or "0")
                item = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
                pair = self._pair()
                with state.lock:
                    room = state.room(pair)
                    # 幂等：同一 id（同一次确认的重试/窗口恢复重发）只保留一条；
                    # 没有 id 的异常请求直接丢弃，避免污染记录。
                    if item.get("id") and not any(row.get("id") == item["id"] for row in room):
                        room.append(item)
                    snapshot = list(room)
                state.publish(pair, snapshot)  # SSE 即时通知两屏
                self.reply_json(snapshot)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass
            except Exception as exc:
                try:
                    self.send_error(400, f"bad request: {exc}")
                except Exception:
                    pass

    return Handler


def build_server(root: Path, host: str, port: int, log_path: str | None = None):
    state = BoardState(log_path=log_path)
    handler = make_handler(root, state)
    server = ThreadingHTTPServer((host, port), handler)
    server.board_state = state  # type: ignore[attr-defined]
    return server


@contextmanager
def hosting(root, host: str = "127.0.0.1", port: int = 0, log_path: str | None = None):
    """与附件 lab.py 相同的上下文管理器用法（测试/脚本可 import）。"""
    root = Path(root).resolve()
    server = build_server(root, host, port, log_path)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://{host}:{server.server_port}"
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="双屏沟通工作台服务器")
    parser.add_argument("root", nargs="?", default="dist", help="静态资源目录（默认 dist）")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0, help="端口；0 表示随机端口（附件默认）")
    parser.add_argument("--log", default=None, help="请求计时 JSONL 日志路径（可选）")
    args = parser.parse_args(argv)

    root = Path(args.root).resolve()
    if not root.is_dir():
        print(f"根目录不存在: {root}", file=sys.stderr)
        return 2

    server = build_server(root, args.host, args.port, args.log)
    url = f"http://{args.host}:{server.server_port}"
    # 与附件一致：直接打印可打开的地址；验证脚本也用这一行解析端口。
    print(url, flush=True)
    print(f"表达者入口: {url}/", flush=True)
    print(f"搭档入口:   {url}/?role={quote('搭档')}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
