"""小米智能存储 WebDAV 客户端（走 P2P 隧道出来的本机端口）。

实测（2026-12 真机）：
  PROPFIND /pool0/data/  Depth:1  -> 207，返回 multistatus
  PUT      /pool0/data/x.bin      -> 204
  GET      /pool0/data/x.bin      -> 200（支持 Range -> 206）
鉴权只要 Basic（dav_user / dav_password），不需要客户端证书。
"""
import base64
import http.client
import ssl
import urllib.parse
import xml.etree.ElementTree as ET

DAV = "{DAV:}"


class LimitedReader:
    """把只读到指定长度的流包一层：http.client 发 body 时是读到 EOF 为止的，直接传 socket 会卡住。"""

    def __init__(self, fp, length: int, block: int = 256 * 1024):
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


class DavError(RuntimeError):
    def __init__(self, status, message=""):
        super().__init__("DAV %s %s" % (status, message))
        self.status = status


class DavClient:
    def __init__(self, port: int, user: str, password: str, host: str = "127.0.0.1", timeout: int = 60):
        self.port = port
        self.host = host
        self.timeout = timeout
        token = base64.b64encode(("%s:%s" % (user, password)).encode()).decode()
        self.auth = "Basic " + token
        self.ctx = ssl._create_unverified_context()  # 隧道口是设备自签证书

    # ---------- 底层 ----------
    def _conn(self):
        return http.client.HTTPSConnection(self.host, self.port, timeout=self.timeout, context=self.ctx)

    @staticmethod
    def quote_path(path: str) -> str:
        path = "/" + path.strip("/")
        return urllib.parse.quote(path, safe="/")

    def request(self, method: str, path: str, body=None, headers=None, stream=False):
        conn = self._conn()
        hdrs = {"Authorization": self.auth, "User-Agent": "hass-apps/xiaomi-nas"}
        if headers:
            hdrs.update(headers)
        conn.request(method, self.quote_path(path), body=body, headers=hdrs)
        resp = conn.getresponse()
        if stream:
            return conn, resp
        data = resp.read()
        return resp.status, data

    # ---------- 能力 ----------
    def listdir(self, path: str):
        # 集合必须带结尾斜杠，否则 nginx 直接 404
        if not path.endswith("/"):
            path = path + "/"
        status, body = self.request(
            "PROPFIND", path, body=b"", headers={"Depth": "1", "Content-Type": "application/xml"}
        )
        if status not in (207, 200):
            raise DavError(status, body[:200].decode("utf-8", "replace"))
        root = ET.fromstring(body)
        base = "/" + path.strip("/")
        items = []
        for resp in root.findall(DAV + "response"):
            href = resp.findtext(DAV + "href") or ""
            href_path = urllib.parse.unquote(urllib.parse.urlparse(href).path).rstrip("/")
            if href_path == base or (not href_path and base == ""):
                continue
            prop = resp.find(DAV + "propstat/" + DAV + "prop")
            if prop is None:
                continue
            is_dir = prop.find(DAV + "resourcetype/" + DAV + "collection") is not None
            size = prop.findtext(DAV + "getcontentlength")
            items.append(
                {
                    "name": urllib.parse.unquote(href.rstrip("/").split("/")[-1]),
                    "path": href_path or "/",
                    "is_dir": is_dir,
                    "size": int(size) if size and size.isdigit() else 0,
                    "modified": prop.findtext(DAV + "getlastmodified") or "",
                }
            )
        items.sort(key=lambda x: (not x["is_dir"], x["name"].lower()))
        return items

    def stat(self, path: str):
        status, body = self.request("PROPFIND", path, body=b"", headers={"Depth": "0"})
        if status != 207:
            raise DavError(status, body[:200].decode("utf-8", "replace"))
        root = ET.fromstring(body)
        prop = root.find(DAV + "response/" + DAV + "propstat/" + DAV + "prop")
        size = prop.findtext(DAV + "getcontentlength") if prop is not None else None
        return {
            "size": int(size) if size and size.isdigit() else 0,
            "is_dir": prop is not None and prop.find(DAV + "resourcetype/" + DAV + "collection") is not None,
        }

    def open_read(self, path: str, range_header: str = None):
        headers = {"Range": range_header} if range_header else None
        return self.request("GET", path, headers=headers, stream=True)

    def put(self, path: str, fileobj, length: int = None):
        headers = {"Content-Type": "application/octet-stream"}
        if length is not None:
            headers["Content-Length"] = str(length)
        status, body = self.request("PUT", path, body=fileobj, headers=headers)
        if status not in (200, 201, 204):
            raise DavError(status, body[:200].decode("utf-8", "replace"))
        return status

    def mkdir(self, path: str):
        status, body = self.request("MKCOL", path)
        if status not in (200, 201, 204):
            raise DavError(status, body[:200].decode("utf-8", "replace"))

    def delete(self, path: str):
        status, body = self.request("DELETE", path)
        if status not in (200, 204):
            raise DavError(status, body[:200].decode("utf-8", "replace"))

    def move(self, src: str, dst: str, overwrite: bool = True):
        # 实测：设备只认绝对 URL 的 Destination，相对路径直接 404
        dest = "https://127.0.0.1:%d%s" % (self.port, self.quote_path(dst))
        status, body = self.request(
            "MOVE", src, headers={"Destination": dest, "Overwrite": "T" if overwrite else "F"}
        )
        if status not in (200, 201, 204):
            raise DavError(status, body[:200].decode("utf-8", "replace"))

    def exists(self, path: str) -> bool:
        try:
            self.stat(path)
            return True
        except DavError as exc:
            if exc.status == 404:
                return False
            raise
