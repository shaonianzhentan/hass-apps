#!/usr/bin/env python3
"""HTTP 接口 + 面板静态资源。

面板与登录页（不认证，只是空壳，不含任何文件数据）：
    GET /                 登录页 / 文件管理器
    GET /static/<file>    前端资源

数据接口（全部要 Basic 认证，用户名/密码 = auth_user / auth_password）：
    GET    /api/health                状态
    GET    /api/list?path=/我的照片    文件列表
    GET    /api/file?path=/a.iso      下载（透传 Range）
    GET    /api/sign?path=/a.mp4      签发短时只读签名（给 <video>/<img> 这类挂不上头的请求）
    GET    /api/text?path=/a.yaml     读取文本（<= 2MB）
    PUT    /api/upload?path=/a.txt    上传（body 即文件，需 Content-Length）
    PUT    /api/text?path=/a.txt      保存文本（body 即内容）
    DELETE /api/file?path=/a.txt      删除
    POST   /api/mkdir  {"path":"/x"}  建目录
    POST   /api/move   {"from":"/a","to":"/b"}
"""
from __future__ import annotations

import base64
import hmac
import json
import logging
import mimetypes
import os
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import qrlogin
from dav import DavError, LimitedReader

LOGGER = logging.getLogger("api")
STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
TEXT_LIMIT = 2 * 1024 * 1024
# /api/sign 签出来的地址的有效期。要覆盖一部片子的完整观看时长，
# 因为拖进度条会重新发 Range 请求，签名过期就 401。
SIGN_TTL = 6 * 3600


class Handler(BaseHTTPRequestHandler):
    server_version = "xiaomi-nas/0.2"
    protocol_version = "HTTP/1.1"

    # 由 main 注入
    dav = None
    root_path = "/pool0/data"
    auth_user = ""
    auth_password = ""
    status = None
    gateway = None

    def log_message(self, fmt, *args):
        LOGGER.debug("%s - %s", self.address_string(), fmt % args)

    # ---------- CORS ----------
    def end_headers(self):
        """给每个应答补 CORS 头。

        入口是 Ingress（同源 iframe），本身不需要 CORS；但 8109 也可能被别的
        页面直接调（同主机不同端口，浏览器按跨源处理），所以这里回显 Origin。
        认证仍走 Basic 头，不依赖 Cookie，因此不需要 Allow-Credentials。
        """
        origin = self.headers.get("Origin")
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header(
                "Access-Control-Expose-Headers",
                "Content-Length, Content-Range, Accept-Ranges, Content-Disposition",
            )
        super().end_headers()

    def do_OPTIONS(self):
        """预检：带 Authorization 的跨源请求会先来这一发。"""
        self.send_response(204)
        self.send_header("Access-Control-Allow-Methods", "GET, PUT, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, Range")
        self.send_header("Access-Control-Max-Age", "86400")
        self.send_header("Content-Length", "0")
        self.end_headers()

    # ---------- 认证 ----------
    def _authed(self) -> bool:
        if not self.auth_user or not self.auth_password:
            return False
        header = self.headers.get("Authorization") or ""
        if not header.startswith("Basic "):
            return False
        try:
            raw = base64.b64decode(header[6:].strip()).decode("utf-8", "replace")
            user, _, password = raw.partition(":")
        except Exception:
            return False
        return hmac.compare_digest(user, self.auth_user) and hmac.compare_digest(
            password, self.auth_password
        )

    # ---------- 签名授权（给浏览器直接发起的请求用）----------
    def _sign(self, target: str, exp: int) -> str:
        """HMAC-SHA256(auth_password, 路径 + 过期时间)：只读、只绑这一个文件。"""
        msg = "%s\n%d" % (target, exp)
        return hmac.new(self.auth_password.encode(), msg.encode(), "sha256").hexdigest()

    def _verify_sign(self) -> bool:
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        try:
            exp = int((qs.get("exp") or [""])[0])
        except ValueError:
            return False
        sig = (qs.get("sig") or [""])[0]
        if not sig or exp < time.time():
            return False
        return hmac.compare_digest(sig, self._sign(self._full_path(), exp))

    def _guard(self) -> bool:
        if self._authed():
            return True
        # <video>/<img> 由浏览器自己发请求，挂不上 Authorization 头，
        # 放行 /api/sign 签出来的短时签名（只对 GET /api/file 生效）
        if self.command == "GET" and self._api() == "/file" and self._verify_sign():
            return True
        body = b"401 Unauthorized"
        self.send_response(401)
        self.send_header("WWW-Authenticate", 'Basic realm="Xiaomi NAS", charset="UTF-8"')
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        return False

    # ---------- 工具 ----------
    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _err(self, code, msg):
        self._json({"ok": False, "error": msg}, code)

    def _path(self) -> str:
        return urllib.parse.urlparse(self.path).path

    def _api(self) -> str:
        """返回 /api 之后的动作名；非 /api 请求返回空串。"""
        path = self._path().rstrip("/") or "/"
        if path == "/api":
            return "/"
        if path.startswith("/api/"):
            return path[4:] or "/"
        return ""

    def _full_path(self) -> str:
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        raw = (qs.get("path") or [""])[0]
        root = self.root_path.rstrip("/")
        if not raw or raw == "/":
            return root
        if not raw.startswith("/"):
            return root + "/" + raw
        # 只允许数据根内的路径。越界的绝对路径（/etc、/pool0 本身等）按相对路径
        # 挂回数据根，让它自然 404，而不是把设备上别的目录暴露给面板。
        if raw != root and not raw.startswith(root + "/"):
            return root + "/" + raw.lstrip("/")
        return raw

    @staticmethod
    def _norm(path: str, root: str) -> str:
        root = (root or "").rstrip("/")
        if not path or path == "/":
            return root
        if not path.startswith("/"):
            return root + "/" + path
        # 与 _full_path 同一条规矩：绝对路径必须落在数据根下，越界的挂回数据根。
        if path != root and not path.startswith(root + "/"):
            return root + "/" + path.lstrip("/")
        return path

    # ---------- GET ----------
    def do_GET(self):
        route = self._api()
        if not route:                                   # 面板与静态资源：不认证
            path = self._path().rstrip("/") or "/"
            if path in ("/", "/index.html"):
                return self._serve_static("index.html")
            if path.startswith("/static/"):
                return self._serve_static(path[len("/static/"):])
            return self._err(404, "not found")

        if not self._guard():
            return
        try:
            if route == "/health":
                return self._json({"ok": True, **self.status()})
            if route == "/list":
                target = self._full_path()
                return self._json({"ok": True, "path": target, "items": self.dav.listdir(target)})
            if route == "/sign":
                target = self._full_path()
                exp = int(time.time()) + SIGN_TTL
                return self._json(
                    {"ok": True, "path": target, "exp": exp, "sig": self._sign(target, exp)}
                )
            if route == "/file":
                return self._download()
            if route == "/text":
                return self._read_text()
            if route == "/account":
                return self._json({"ok": True, **self.status()})
            if route == "/account/qr":
                return self._json({"ok": True, **qrlogin.MANAGER.status()})
            if route == "/device/dav":
                info = self.status() or {}
                return self._json(
                    {
                        "ok": True,
                        "configured": not info.get("need_device_dav"),
                        "user": info.get("device_dav_user") or "",
                    }
                )
        except DavError as exc:
            return self._err(exc.status if exc.status >= 400 else 502, str(exc))
        except Exception as exc:
            LOGGER.exception("GET %s 失败", self.path)
            return self._err(500, str(exc))
        return self._err(404, "未知接口")

    # ---------- 写 ----------
    def do_PUT(self):
        route = self._api()
        if not route:
            return self._err(404, "未知接口")
        if not self._guard():
            return
        if route == "/text":
            return self._upload()
        if route == "/upload":
            return self._upload()
        if route == "/device/dav":
            try:
                length = int(self.headers.get("Content-Length") or 0)
                payload = json.loads(self.rfile.read(length) or b"{}")
            except Exception:
                return self._err(400, "请求体必须是 JSON")
            if self.gateway is None:
                return self._err(500, "网关未就绪")
            try:
                res = self.gateway.apply_device_dav(payload.get("password", ""))
            except ValueError as exc:
                return self._err(400, str(exc))
            except Exception as exc:
                LOGGER.exception("保存设备口令失败")
                return self._err(500, str(exc))
            return self._json({"ok": True, **res})
        return self._err(404, "未知接口")

    def do_POST(self):
        route = self._api()
        if not route:
            return self._err(404, "未知接口")
        if not self._guard():
            return
        if route == "/upload":
            return self._upload()
        if route == "/account/qr":
            try:
                info = qrlogin.MANAGER.start()
            except Exception as exc:
                LOGGER.exception("扫码启动失败")
                return self._err(502, str(exc))
            return self._json({"ok": True, **info})
        if route in ("/mkdir", "/move", "/unzip", "/zip"):
            try:
                length = int(self.headers.get("Content-Length") or 0)
                payload = json.loads(self.rfile.read(length) or b"{}")
            except Exception:
                return self._err(400, "请求体必须是 JSON")
            if route in ("/unzip", "/zip"):
                return self._archive(route, payload)
            try:
                if route == "/mkdir":
                    target = self._norm(payload.get("path", ""), self.root_path)
                    self.dav.mkdir(target)
                    return self._json({"ok": True, "path": target})
                if not payload.get("from") or not payload.get("to"):
                    return self._err(400, "需要 from 和 to")
                src = self._norm(payload["from"], self.root_path)
                dst = self._norm(payload["to"], self.root_path)
                self.dav.move(src, dst)
                return self._json({"ok": True, "from": src, "to": dst})
            except DavError as exc:
                return self._err(exc.status if exc.status >= 400 else 502, str(exc))
            except Exception as exc:
                LOGGER.exception("POST %s 失败", route)
                return self._err(500, str(exc))
        return self._err(404, "未知接口")

    def do_DELETE(self):
        route = self._api()
        if not route:
            return self._err(404, "未知接口")
        if not self._guard():
            return
        if route != "/file":
            if route == "/account/qr":
                qrlogin.MANAGER.cancel()
                return self._json({"ok": True, "cancelled": True})
            return self._err(404, "未知接口")
        try:
            self.dav.delete(self._full_path())
        except DavError as exc:
            return self._err(exc.status if exc.status >= 400 else 502, str(exc))
        return self._json({"ok": True, "deleted": self._full_path()})

    # ---------- 压缩包 ----------
    def _archive(self, route: str, payload: dict):
        """解压 / 压缩都在设备上完成，加载项只转发一次控制口请求。

        参数（2026-12 从客户端自身前端代码 file-manager 的 decompressRequest /
        compressRequest 取到确切写法，不再靠猜）：
        - 解压：`decompress {"src_path": <压缩包绝对路径>, "dst_path": <所在目录>}`
          （加密包才额外带 `password`）。
        - 压缩：`compress {"encrypt": false, "src_path": [<文件绝对路径>],
          "dst_path": <目录/文件名.zip>}` —— src_path 是**数组**，dst_path 要带
          完整 zip 文件名（以前只传目录、且没带 dst_path 给解压，设备会报
          「系统内部错误」）。
        两者都是异步任务，所以这里只回“已受理”，是否完成由前端轮询目录得出。
        """
        if self.gateway is None:
            return self._err(500, "网关未就绪")
        rel = str(payload.get("path") or "").strip()
        if not rel:
            return self._err(400, "需要 path")
        target = self._norm(rel, self.root_path)
        try:
            root = self.root_path.rstrip("/")
            abs_path = self.gateway.device_path(target[len(root):])
            # 根目录本身解压/压缩没有意义，dst_path 也会塌到 /pool0，直接挡掉。
            if abs_path.rstrip("/") == self.gateway.device_path("/").rstrip("/"):
                return self._err(400, "请选择压缩包或文件夹，不能对数据根操作")
            parent = os.path.dirname(abs_path.rstrip("/")) or "/"
            if route == "/unzip":
                req = {"src_path": abs_path, "dst_path": parent}
                pwd = str(payload.get("password") or "")
                if pwd:
                    req["password"] = pwd
                res = self.gateway.luci("decompress", req)
            else:
                stem = os.path.splitext(os.path.basename(abs_path.rstrip("/")))[0]
                dst_zip = parent.rstrip("/") + "/" + stem + ".zip"
                # 官方客户端压缩前会先查同名并提示“同名文件已存在”。这里同样挡一下，
                # 否则会直接盖掉已有的同名压缩包，用户毫无察觉。
                if self.dav is not None and self.dav.exists(dst_zip):
                    return self._err(409, "同名压缩包已存在：%s.zip" % stem)
                res = self.gateway.luci(
                    "compress",
                    {
                        "encrypt": False,
                        "src_path": [abs_path],
                        "dst_path": dst_zip,
                    },
                )
        except Exception as exc:
            LOGGER.exception("%s 失败 path=%s", route, target)
            return self._err(502, str(exc))
        if not isinstance(res, dict):
            LOGGER.warning("%s 设备应答不是对象：%r", route, res)
            return self._err(502, "设备返回了无法识别的应答")
        code = res.get("code")
        if code != 0:
            msg = res.get("result") or res.get("errmsg") or ("设备返回 code=%s" % code)
            # 设备只回一句很模糊的中文（例如「系统内部错误」）时，光凭这句话定位不了。
            # 把动作、设备绝对路径、code 和完整应答全写进加载项日志，并在提示里带上 code，
            # 这样用户再点一次就能把 code 报回来，判断是路径不存在还是设备解压本身失败。
            LOGGER.warning(
                "%s 被设备拒绝 code=%s path=%s 设备路径=%s 应答=%s",
                route, code, target, abs_path, res,
            )
            return self._err(502, "code=%s %s" % (code, msg))
        task = (res.get("data") or {}).get("task_id")
        return self._json({"ok": True, "path": target, "task": task})

    # ---------- 具体动作 ----------
    def _upload(self):
        if (self.headers.get("Transfer-Encoding") or "").lower() == "chunked":
            return self._err(411, "请带 Content-Length 上传")
        length = int(self.headers.get("Content-Length") or 0)
        target = self._full_path()
        # 没带文件名时 target 会落到数据根本身，对目录 PUT 只会换回一个 500，
        # 这里直接说清楚。
        if target.rstrip("/") == self.root_path.rstrip("/"):
            return self._err(400, "上传需要指定文件名")
        try:
            self.dav.put(target, LimitedReader(self.rfile, length), length)
        except DavError as exc:
            return self._err(exc.status if exc.status >= 400 else 502, str(exc))
        except Exception as exc:
            LOGGER.exception("上传失败")
            return self._err(500, str(exc))
        return self._json({"ok": True, "path": target, "size": length})

    def _read_text(self):
        target = self._full_path()
        conn, resp = self.dav.open_read(target)
        try:
            if resp.status != 200:
                body = resp.read()[:200].decode("utf-8", "replace")
                return self._err(resp.status, body)
            raw = resp.read()
        finally:
            conn.close()
        if len(raw) > TEXT_LIMIT:
            return self._err(413, "文件超过 2MB，不支持在线编辑")
        try:
            data = raw.decode("utf-8")
            encoding = "utf-8"
        except UnicodeDecodeError:
            data = raw.decode("gb18030", "replace")
            encoding = "gb18030"
        return self._json(
            {"ok": True, "path": target, "encoding": encoding, "data": data, "size": len(raw)}
        )

    def _download(self):
        range_header = self.headers.get("Range")
        target = self._full_path()
        conn, resp = self.dav.open_read(target, range_header)
        try:
            self.send_response(resp.status)
            for key in (
                "Content-Type",
                "Content-Length",
                "Content-Range",
                "Accept-Ranges",
                "Last-Modified",
                "ETag",
            ):
                val = resp.getheader(key)
                if val:
                    self.send_header(key, val)
            # 设备没声明可续传也要告诉浏览器：这里能发 Range 拖进度
            if not resp.getheader("Accept-Ranges"):
                self.send_header("Accept-Ranges", "bytes")
            if not resp.getheader("Content-Type"):
                self.send_header("Content-Type", "application/octet-stream")
            name = os.path.basename(target.rstrip("/"))
            self.send_header(
                "Content-Disposition", "inline; filename*=UTF-8''%s" % urllib.parse.quote(name)
            )
            self.end_headers()
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            LOGGER.debug("客户端提前断开：%s", target)
        finally:
            conn.close()

    def _serve_static(self, name):
        path = os.path.normpath(os.path.join(STATIC_DIR, name))
        if not path.startswith(STATIC_DIR) or not os.path.isfile(path):
            return self._err(404, "not found")
        ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        with open(path, "rb") as fh:
            body = fh.read()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)


def serve(
    port: int,
    dav,
    root_path: str,
    auth_user: str,
    auth_password: str,
    status_fn,
    gateway=None,
):
    Handler.dav = dav
    Handler.root_path = root_path
    Handler.auth_user = auth_user
    Handler.auth_password = auth_password
    Handler.status = staticmethod(status_fn)
    Handler.gateway = gateway
    httpd = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    httpd.daemon_threads = True
    LOGGER.info("HTTP 接口监听 :%d", port)
    return httpd
