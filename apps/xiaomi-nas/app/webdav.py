#!/usr/bin/env python3
"""WebDAV 反向代理层。

对外：一套专属账号密码（auth_user / auth_password），Basic 认证。
对内：换成设备真凭据，直连 P2P 隧道出来的本机端口（设备 5000 的 WebDAV）。

实测要点（2026-12-25 真机）：
  - 设备 DAV 声称且实际支持 LOCK/UNLOCK，返回 Lock-Token，锁生效
  - 设备把 LOCK timeout 强制压成 Second-60，这里改写成 3600
  - MOVE/COPY 的 Destination 必须是绝对 URL，相对路径 404
  - 集合必须带结尾斜杠，否则 nginx 404
"""
from __future__ import annotations

import base64
import hmac
import http.client
import logging
import re
import ssl
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

LOGGER = logging.getLogger("webdav")

UNVERIFIED = ssl._create_unverified_context()

# 逐跳头：不转发
HOP_BY_HOP = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
        "host",
        "expect",
    }
)

# 响应侧额外丢弃（本机自己生成）
DROP_RESPONSE = HOP_BY_HOP | {"server", "date", "content-length"}

TIMEOUT_RE = re.compile(rb"<D:timeout>Second-\d+</D:timeout>")
LOCK_TIMEOUT = 3600
UPSTREAM_TIMEOUT = 300
CHUNK = 256 * 1024


class LimitedReader:
    """按 Content-Length 限量读取请求体，避免 http.client 一直读到 EOF。"""

    def __init__(self, fp, length: int, block: int = CHUNK):
        self.fp = fp
        self.left = length
        self.block = block

    def read(self, size: int = -1) -> bytes:
        if self.left <= 0:
            return b""
        want = self.block if size is None or size < 0 else min(size, self.block)
        want = min(want, self.left)
        data = self.fp.read(want)
        if not data:
            self.left = 0
            return b""
        self.left -= len(data)
        return data


class WebDavServer(ThreadingHTTPServer):
    """线程化 HTTP 服务；上游端口在隧道重连后会变，用回调动态获取。"""

    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, addr, get_upstream, root: str, user: str, password: str):
        super().__init__(addr, Handler)
        self.get_upstream = get_upstream
        self.root = root.rstrip("/") or "/pool0/data"
        self.auth_user = user
        self.auth_password = password
        self._fails: dict[str, tuple[int, float]] = {}
        self._fail_lock = threading.Lock()

    # ---------- 登录失败限流 ----------
    def note_fail(self, ip: str) -> None:
        now = time.time()
        with self._fail_lock:
            count, until = self._fails.get(ip, (0, 0.0))
            if until and now < until:
                return
            count += 1
            if count >= 5:
                self._fails[ip] = (0, now + 300)
                LOGGER.warning("认证连续失败 5 次，封禁 5 分钟：%s", ip)
            else:
                self._fails[ip] = (count, 0.0)

    def blocked(self, ip: str) -> float:
        with self._fail_lock:
            _, until = self._fails.get(ip, (0, 0.0))
        return max(0.0, until - time.time())

    def reset_fail(self, ip: str) -> None:
        with self._fail_lock:
            self._fails.pop(ip, None)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "xiaomi-nas-dav/1.0"
    server: "WebDavServer"

    def log_message(self, fmt, *args):
        LOGGER.debug("%s - %s", self.client_address[0], fmt % args)

    # ---------- 入口 ----------
    def do_OPTIONS(self):
        self._dispatch("OPTIONS")

    def do_PROPFIND(self):
        self._dispatch("PROPFIND")

    def do_PROPPATCH(self):
        self._dispatch("PROPPATCH")

    def do_GET(self):
        self._dispatch("GET")

    def do_HEAD(self):
        self._dispatch("HEAD")

    def do_PUT(self):
        self._dispatch("PUT")

    def do_DELETE(self):
        self._dispatch("DELETE")

    def do_MKCOL(self):
        self._dispatch("MKCOL")

    def do_MOVE(self):
        self._dispatch("MOVE")

    def do_COPY(self):
        self._dispatch("COPY")

    def do_LOCK(self):
        self._dispatch("LOCK")

    def do_UNLOCK(self):
        self._dispatch("UNLOCK")

    # ---------- 鉴权 ----------
    def _authorized(self) -> bool:
        ip = self.client_address[0]
        wait = self.server.blocked(ip)
        if wait > 0:
            self._plain(429, "尝试过于频繁，请 %.0f 秒后重试" % wait)
            return False
        header = self.headers.get("Authorization") or ""
        if not header.startswith("Basic "):
            self._challenge()
            return False
        try:
            raw = base64.b64decode(header[6:].strip()).decode("utf-8", "replace")
            user, _, password = raw.partition(":")
        except Exception:
            self.server.note_fail(ip)
            self._challenge()
            return False
        ok = hmac.compare_digest(user, self.server.auth_user) and hmac.compare_digest(
            password, self.server.auth_password
        )
        if not ok:
            LOGGER.warning("认证失败：%s user=%r", ip, user)
            self.server.note_fail(ip)
            self._challenge()
            return False
        self.server.reset_fail(ip)
        return True

    def _challenge(self):
        body = b"401 Unauthorized"
        self.send_response(401)
        self.send_header("WWW-Authenticate", 'Basic realm="Xiaomi NAS", charset="UTF-8"')
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _plain(self, code: int, text: str):
        body = text.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    # ---------- 主流程 ----------
    def _dispatch(self, method: str):
        if not self._authorized():
            return

        upstream = self.server.get_upstream()
        if not upstream:
            return self._plain(503, "隧道尚未就绪，请稍后重试")
        port, auth = upstream

        length_header = self.headers.get("Content-Length")
        if (self.headers.get("Transfer-Encoding") or "").lower() == "chunked":
            # 设备端不认 chunked 上传，直接拒绝，避免读到半截
            return self._plain(411, "请带 Content-Length")

        headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP_BY_HOP}
        headers["Authorization"] = auth

        destination = headers.get("Destination")
        if destination:
            headers["Destination"] = self._rewrite_destination(destination, port)

        body = None
        if length_header and int(length_header) > 0:
            body = LimitedReader(self.rfile, int(length_header))
            headers["Content-Length"] = length_header

        path = self._upstream_path()
        conn = None
        try:
            conn = http.client.HTTPSConnection(
                "127.0.0.1", port, timeout=UPSTREAM_TIMEOUT, context=UNVERIFIED
            )
            conn.request(method, path, body=body, headers=headers)
            resp = conn.getresponse()
            self._relay(method, resp)
        except (OSError, http.client.HTTPException) as exc:
            LOGGER.warning("上游请求失败 %s %s: %s", method, path, exc)
            self._plain(502, "上游不可用：%s" % exc)
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    def _upstream_path(self) -> str:
        """根路径映射到设备上的数据目录，其余原样透传（保持 URL 编码不变）。"""
        parsed = urlsplit(self.path)
        if parsed.path in ("", "/"):
            path = self.server.root + "/"
        else:
            path = parsed.path
        if parsed.query:
            path = f"{path}?{parsed.query}"
        return path

    @staticmethod
    def _rewrite_destination(destination: str, port: int) -> str:
        """设备要求 Destination 是绝对 URL，把 host 换成上游本机地址。"""
        parsed = urlsplit(destination)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"
        return f"https://127.0.0.1:{port}{path}"

    # ---------- 响应回写（流式） ----------
    def _relay(self, method: str, resp: http.client.HTTPResponse):
        headers = [(k, v) for k, v in resp.getheaders() if k.lower() not in DROP_RESPONSE]
        content_length = resp.getheader("Content-Length")

        # LOCK 响应很短：改写 timeout 后整块回写，避免 60 秒就掉锁
        if method == "LOCK":
            payload = resp.read()
            payload = TIMEOUT_RE.sub(b"<D:timeout>Second-%d</D:timeout>" % LOCK_TIMEOUT, payload)
            self.send_response(resp.status, resp.reason)
            for key, value in headers:
                if key.lower() in ("content-length", "content-type"):
                    continue
                self.send_header(key, value)
            self.send_header("Content-Type", "application/xml; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        self.send_response(resp.status, resp.reason)
        for key, value in headers:
            if key.lower() == "content-length":
                continue
            self.send_header(key, value)
        if content_length is not None:
            self.send_header("Content-Length", content_length)
            chunked = False
        else:
            self.send_header("Transfer-Encoding", "chunked")
            chunked = True
        self.end_headers()

        if method == "HEAD":
            return

        try:
            while True:
                data = resp.read(CHUNK)
                if not data:
                    break
                if chunked:
                    self.wfile.write(b"%x\r\n" % len(data))
                    self.wfile.write(data)
                    self.wfile.write(b"\r\n")
                else:
                    self.wfile.write(data)
            if chunked:
                self.wfile.write(b"0\r\n\r\n")
        except (BrokenPipeError, ConnectionResetError):
            LOGGER.debug("客户端提前断开：%s %s", method, self.path)

    # 部分客户端会先发个空 PROPFIND 探活，空 body 也允许
    def handle_one_request(self):
        try:
            super().handle_one_request()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True


def serve(bind: str, port: int, get_upstream, root: str, user: str, password: str):
    server = WebDavServer((bind, port), get_upstream, root, user, password)
    threading.Thread(target=server.serve_forever, name="webdav", daemon=True).start()
    LOGGER.info("WebDAV 监听 %s:%d，根 %s", bind, port, root)
    return server
