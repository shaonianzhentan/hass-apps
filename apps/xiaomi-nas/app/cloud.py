"""小米 NAS 云端接口客户端（签名方式与客户端一致）。

用于取 miss(P2P) 授权信息：/nas/miss_get_vendor
签名流程（已对照客户端实测）：RC4 + signedNonce + sha1 签名头，响应体为 base64(RC4(JSON))。
"""
import base64
import hashlib
import json
import os
import struct
import time
import urllib.error
import urllib.parse as up
import urllib.request

HOST = "nas.api.mijia.tech"


def _rc4(key: bytes, data: bytes, drop: int = 1024) -> bytes:
    s = list(range(256))
    j = 0
    for i in range(256):
        j = (j + s[i] + key[i % len(key)]) & 255
        s[i], s[j] = s[j], s[i]
    i = j = 0
    for _ in range(drop):
        i = (i + 1) & 255
        j = (j + s[i]) & 255
        s[i], s[j] = s[j], s[i]
    out = bytearray()
    for c in data:
        i = (i + 1) & 255
        j = (j + s[i]) & 255
        s[i], s[j] = s[j], s[i]
        out.append(c ^ s[(s[i] + s[j]) & 255])
    return bytes(out)


def _b64d(s: str) -> bytes:
    s = s.replace("-", "+").replace("_", "/")
    return base64.b64decode(s + "=" * (-len(s) % 4))


class CloudClient:
    def __init__(self, ssecurity: str, cuser: str, service_token: str):
        self.ssecurity = ssecurity
        self.sraw = _b64d(ssecurity)
        self.cuser = cuser
        self.token = service_token

    def _signed_nonce(self, nonce: str) -> bytes:
        return hashlib.sha256(self.sraw + _b64d(nonce)).digest()

    def _build(self, path: str, payload: dict, method: str = "GET"):
        nonce = base64.b64encode(
            os.urandom(8) + struct.pack(">I", int(time.time() / 60))
        ).decode()
        key = self._signed_nonce(nonce)
        sd = base64.b64encode(key).decode()
        plain = json.dumps(payload, separators=(",", ":")).encode()
        cipher = base64.b64encode(_rc4(key, plain)).decode()
        rc4h = base64.b64encode(hashlib.sha1(plain).digest()).decode()
        sign = base64.b64encode(
            hashlib.sha1(
                "&".join([method, path, "data=" + cipher, "rc4_hash__=" + rc4h, sd]).encode()
            ).digest()
        ).decode()
        query = {
            "_nonce": nonce,
            "data": cipher,
            "rc4_hash__": rc4h,
            "signature": sign,
            "ssecurity": self.ssecurity,
        }
        return "https://%s/app%s?%s" % (HOST, path, up.urlencode(query)), key

    def request(self, path: str, payload: dict, method: str = "GET"):
        url, key = self._build(path, payload, method)
        req = urllib.request.Request(url, method=method)
        req.add_header("User-Agent", "MiClient/1.0")
        req.add_header(
            "Cookie",
            "; ".join(
                [
                    "cUserId=" + self.cuser,
                    "serviceToken=" + self.token,
                    "yetAnotherServiceToken=" + self.token,
                    "countryCode=CN",
                    "locale=zh_CN",
                    "timezone_id=Asia/Shanghai",
                    "timezone=GMT+08:00",
                    "is_daylight=0",
                    "dst_offset=0",
                    "channel=MI_APP_STORE",
                ]
            ),
        )
        try:
            body = urllib.request.urlopen(req, timeout=25).read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()
        try:
            return 200, json.loads(_rc4(key, base64.b64decode(body)))
        except Exception:
            return 200, body

    # ---- 业务封装 ----
    def miss_vendor(self, payload: dict) -> dict:
        code, data = self.request("/nas/miss_get_vendor", payload, "GET")
        if code != 200 or not isinstance(data, dict):
            raise RuntimeError("miss_get_vendor 失败: %s %r" % (code, data[:200] if isinstance(data, bytes) else data))
        if data.get("code") not in (0, None):
            raise RuntimeError("miss_get_vendor 返回错误: %r" % (data,))
        return data.get("data") or data.get("result") or data
