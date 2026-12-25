#!/usr/bin/env python3
"""小米智能存储（NAS）→ Home Assistant 网关。

链路：libaxon(arm64, P2P 隧道) → 设备 5000(WebDAV) / 443(LuCI 控制口) → 本进程暴露 HTTP 接口
能力：文件列表 / 上传 / 下载（+ 删除）
登录：小米账号扫码（/api/account/qr），凭证落盘 /data/nas-auth.json，重连自动生效
设备口令：加载项自己申请客户端证书（cert.py）→ 隧道 443 读设备 WebDAV 口令，全程无需手填
"""
import http.client
import json
import logging
import os
import signal
import ssl
import sys
import threading
import time

import qrlogin
from api import serve
from cert import DeviceCert
from cloud import CloudClient
from dav import DavClient, DavError
from tunnel import DEV_PORT_DAV, DEV_PORT_LUCI, NasTunnel
import webdav as webdav_mod

DATA_DIR = os.environ.get("DATA_DIR", "/data")
NATIVE_DIR = os.environ.get("NATIVE_DIR", "/opt/native")
PORT = int(os.environ.get("PORT", "8109"))
DEVICE_DAV_PORT = DEV_PORT_DAV
DEVICE_LUCI_PORT = DEV_PORT_LUCI
LOG_PATH = os.path.join(DATA_DIR, "axon.log")
AUTH_PATH = os.path.join(DATA_DIR, "nas-auth.json")

# ---- 以下为内部常量，不做成配置项 ----
ROOT_PATH = "/pool0/data"          # 设备数据盘根（实测只有 pool0 一个池）
WEBDAV_PORT = 5005                 # 本地 WebDAV 对外端口（绑 127.0.0.1）
WEBDAV_BIND = "127.0.0.1"
LOG_LEVEL = "info"
DEVICE_DAV_PATH = os.path.join(DATA_DIR, "device-dav.json")

LOGGER = logging.getLogger("main")


def load_device_dav() -> dict:
    """设备 WebDAV 账号口令（username=u<uid>，password=设备随机串）。

    正常情况下由 _fetch_device_dav() 自动从设备控制口读出来并缓存到这里；
    只有在读不到（比如控制口临时不通）时才回退到这份缓存。
    """
    if not os.path.isfile(DEVICE_DAV_PATH):
        return {}
    try:
        with open(DEVICE_DAV_PATH, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception as exc:
        LOGGER.warning("读取 %s 失败: %s", DEVICE_DAV_PATH, exc)
        return {}
    if not data.get("user") or not data.get("password"):
        return {}
    return data


def save_device_dav(user: str, password: str) -> None:
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = DEVICE_DAV_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump({"user": user, "password": password}, fh, ensure_ascii=False, indent=2)
    os.chmod(tmp, 0o600)
    os.replace(tmp, DEVICE_DAV_PATH)
    LOGGER.info("设备访问凭据已写入 %s（user=%s）", DEVICE_DAV_PATH, user)


def load_options() -> dict:
    path = os.path.join(DATA_DIR, "options.json")
    if not os.path.isfile(path):
        LOGGER.error("找不到 %s", path)
        sys.exit(2)
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def load_auth(opts: dict) -> dict:
    """扫码落盘的凭证优先于配置项。"""
    if not os.path.isfile(AUTH_PATH):
        return {}
    try:
        with open(AUTH_PATH, "r", encoding="utf-8") as fh:
            auth = json.load(fh)
    except Exception as exc:
        LOGGER.warning("读取 %s 失败: %s", AUTH_PATH, exc)
        return {}
    for key in ("cuser", "service_token", "ssecurity"):
        if auth.get(key):
            opts[key] = auth[key]
    for key in ("did", "model"):
        if auth.get(key):
            opts[key] = auth[key]
    LOGGER.info("已加载扫码凭证 cuser=%s did=%s", auth.get("cuser"), auth.get("did"))
    return auth


def save_auth(auth: dict) -> None:
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = AUTH_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(auth, fh, ensure_ascii=False, indent=2)
    os.chmod(tmp, 0o600)
    os.replace(tmp, AUTH_PATH)
    LOGGER.info("凭证已写入 %s", AUTH_PATH)


class Gateway:
    def __init__(self, opts: dict, auth: dict | None = None):
        self.opts = opts
        self.auth = auth or {}
        self.lock = threading.Lock()
        self.dav = None
        self.dav_user = ""
        self.local_port = None
        self.last_error = None
        self.cloud = None
        self.tunnel = None
        self.cert = None
        self._build()

    # ---------- 账号 ----------
    def _has_account(self) -> bool:
        return bool(self.opts.get("ssecurity") and self.opts.get("service_token") and self.opts.get("cuser"))

    def _uid(self) -> str:
        for key in ("uid", "user_id"):
            val = str(self.auth.get(key) or self.opts.get(key) or "").strip()
            if val:
                return val
        return ""

    def _build(self):
        """按当前 opts 重建 cloud / tunnel / cert 实例（不连接）。"""
        if not self._has_account():
            self.cloud = None
            self.tunnel = None
            self.cert = None
            self.dav = None
            return
        self.cloud = CloudClient(self.opts["ssecurity"], self.opts["cuser"], self.opts["service_token"])
        uid = self._uid()
        if self.opts.get("did"):
            self.tunnel = NasTunnel(
                NATIVE_DIR,
                self.cloud,
                self.opts["did"],
                self.opts.get("model") or "xiaomi.station.rp05",
                LOG_PATH,
            )
        if uid and self.opts.get("did"):
            self.cert = DeviceCert(self.cloud, uid, str(self.opts["did"]), DATA_DIR)
        else:
            self.cert = None

    def discover(self) -> dict | None:
        """拉设备列表，自动定 did / model。"""
        code, data = self.cloud.request("/nas/v2/home/device_list_page", {"home_id": 0, "page_size": 50})
        if code != 200 or not isinstance(data, dict):
            raise RuntimeError("device_list_page 失败: %s" % (code,))
        devices = ((data.get("result") or {}).get("list")) or []
        if not devices:
            return None
        want = str(self.opts.get("did") or "")
        for dev in devices:
            if want and str(dev.get("did")) == want:
                return dev
        return devices[0]

    def apply_account(self, acc: dict):
        """扫码成功后回调：落盘 -> 换账号 -> 发现设备 -> 重连。"""
        with self.lock:
            old_tunnel = self.tunnel
            self.auth = {
                "cuser": acc.get("cuser"),
                "service_token": acc.get("service_token"),
                "ssecurity": acc.get("ssecurity"),
                "nick": acc.get("nick") or "",
                "user_id": acc.get("user_id") or "",
                "pass_token": acc.get("pass_token") or "",
                "did": self.opts.get("did") or "",
                "model": self.opts.get("model") or "",
                "saved_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            }
            self.opts["cuser"] = acc["cuser"]
            self.opts["service_token"] = acc["service_token"]
            self.opts["ssecurity"] = acc["ssecurity"]
            self._build()

            # 自动发现 did / model，成功后一并落盘
            try:
                dev = self.discover()
                if dev:
                    self.opts["did"] = str(dev.get("did"))
                    self.opts["model"] = dev.get("model") or self.opts.get("model")
                    self.auth["did"] = self.opts["did"]
                    self.auth["model"] = self.opts["model"]
                    if dev.get("uid"):
                        self.auth["uid"] = str(dev.get("uid"))
                    LOGGER.info("发现设备 did=%s model=%s uid=%s",
                                self.opts["did"], self.opts["model"], self.auth.get("uid"))
                    self._build()
            except Exception as exc:
                LOGGER.warning("自动发现设备失败（沿用配置的 did）: %s", exc)

            save_auth(self.auth)

            if old_tunnel is not None:
                try:
                    old_tunnel.close()
                except Exception:
                    pass
            self.dav = None
            self.local_port = None
            self.last_error = None

        threading.Thread(target=self._reconnect, name="relogin-connect", daemon=True).start()
        return {"did": self.opts.get("did"), "model": self.opts.get("model")}

    def _reconnect(self):
        try:
            self.connect()
        except Exception as exc:
            self.last_error = str(exc)
            LOGGER.error("登录后重连失败: %s", exc)

    # ---------- 连接 ----------
    def luci(self, action: str, payload: dict | None = None) -> dict:
        """POST 一个 filemgr 控制口动作，返回设备应答里 data 之外的整体字典。

        链路：隧道 443 + 客户端证书（nginx 强制 mTLS），body 必须是 JSON ——
        空 body 或别的 content-type 会被设备以 code 1010 拒掉（实测）。

        实测（2026-12，真机）：动作名不存在时设备回 403，参数不全回
        {"code":1002,"result":"缺少参数"}，值不合法回 1003，业务失败回 1xxx。
        所以这里把设备原始应答交回去，由调用方按 code 决定怎么报错。
        """
        if self.tunnel is None:
            raise RuntimeError("隧道尚未建立")
        if self.cert is None:
            raise RuntimeError("缺少 uid，无法申请设备证书（请重新扫码登录）")
        port = self.tunnel.port(DEVICE_LUCI_PORT)
        if not port:
            port = self.tunnel.wait_ports([DEVICE_LUCI_PORT], timeout=180)[DEVICE_LUCI_PORT]
        cert_path, key_path = self.cert.ensure()

        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE      # 隧道口是设备自签证书
        ctx.load_cert_chain(cert_path, key_path)

        body = json.dumps(payload or {}).encode()
        conn = http.client.HTTPSConnection("127.0.0.1", port, timeout=25, context=ctx)
        try:
            conn.request(
                "POST",
                "/cgi-bin/luci/filemgr/" + action,
                body=body,
                headers={"Content-Type": "application/json", "Content-Length": str(len(body))},
            )
            resp = conn.getresponse()
            raw = resp.read()
            status = resp.status
        finally:
            try:
                conn.close()
            except Exception:
                pass
        if status != 200:
            raise RuntimeError("设备控制口返回 HTTP %s" % status)
        try:
            return json.loads(raw)
        except Exception:
            raise RuntimeError("设备控制口应答不是 JSON: %r" % raw[:120])

    def device_path(self, rel: str) -> str:
        """把面板里的相对路径翻成设备上的绝对路径。

        WebDAV 的 alias_root 是 /home/u<uid>，数据根是 /pool0/data，
        设备控制口只认后者拼起来的绝对路径（实测传 /pool0/... 会报「源文件不存在」）。
        """
        user = str(self.dav_user or "").strip()
        if not user:
            cached = load_device_dav()
            user = str(cached.get("user") or "").strip()
        if not user:
            raise RuntimeError("还不知道设备账号，无法拼出设备路径")
        base = "/home/" + user + ROOT_PATH
        clean = "/" + str(rel or "").strip("/")
        return base if clean == "/" else base + clean

    def _fetch_device_dav(self) -> dict:
        """从设备控制口（隧道 443 + 客户端证书）读 WebDAV 账号口令。

        实测（2026-12 真机）：POST /cgi-bin/luci/filemgr/get_pool_info
        -> {"code":0,...,"data":{"webDAV":{"username":"u<uid>","password":"<随机串>",...}}}
        443 的 nginx 强制客户端证书，所以先确保有一张有效证书（cert.py 自动签发/续期）。
        """
        payload = self.luci("get_pool_info")
        dav = ((payload.get("data") or {}).get("webDAV")) or {}
        user = str(dav.get("username") or "").strip()
        password = str(dav.get("password") or "").strip()
        if not user or not password:
            raise RuntimeError("设备控制口没有返回 WebDAV 账号口令: %r" % payload)
        LOGGER.info("已从设备读取 WebDAV 账号：%s（口令 %d 位）", user, len(password))
        return {
            "user": user,
            "password": password,
            "port": dav.get("port") or DEVICE_DAV_PORT,
            "alias_root": dav.get("alias_root") or "",
        }

    def _resolve_device_dav(self) -> dict:
        """优先自动读取，失败时回退到上次缓存的凭据。"""
        err = None
        try:
            cred = self._fetch_device_dav()
            if (cred["user"], cred["password"]) != (
                load_device_dav().get("user"), load_device_dav().get("password")
            ):
                save_device_dav(cred["user"], cred["password"])
            return cred
        except Exception as exc:
            err = exc
            LOGGER.warning("自动读取设备口令失败: %s", exc)
        cached = load_device_dav()
        if cached:
            LOGGER.info("改用上次缓存的设备口令（user=%s）", cached.get("user"))
            return cached
        raise RuntimeError("无法获取设备访问口令：%s" % err)

    def connect(self):
        if not self._has_account():
            raise RuntimeError("尚未绑定小米账号，请先扫码登录")
        with self.lock:
            self.local_port = None
            if self.tunnel is None:
                self._build()
            if self.tunnel is None:
                raise RuntimeError("还不知道设备 did：请扫码登录以自动发现设备")
            self.tunnel.drop_ports()
            self.tunnel.connect()
        # 桥进程自己会反复 axon_portmap，直到 P2P 打洞成功（实测 20~90s）；一次隧道映射 443 + 5000
        ports = self.tunnel.wait_ports(timeout=300)
        port = ports.get(DEVICE_DAV_PORT) or self.tunnel.port(DEVICE_DAV_PORT)
        self.local_port = port
        cred = self._resolve_device_dav()
        self.dav_user = cred["user"]
        self.dav = DavClient(port, cred["user"], cred["password"])
        self.dav.listdir(ROOT_PATH)  # 探活
        LOGGER.info("设备就绪：WebDAV 127.0.0.1:%d，根目录 %s", port, ROOT_PATH)

    def apply_device_dav(self, password: str) -> dict:
        """面板提交设备口令：user 由 uid 自动拼（u<uid>），只存口令。"""
        password = (password or "").strip()
        if not password:
            raise ValueError("设备访问口令不能为空")
        uid = str(self.auth.get("user_id") or self.opts.get("user_id") or "").strip()
        if not uid:
            # 兜底：从 nas-auth.json 再读一次
            try:
                with open(AUTH_PATH, "r", encoding="utf-8") as fh:
                    uid = str(json.load(fh).get("user_id") or "").strip()
            except Exception:
                uid = ""
        if not uid:
            raise ValueError("尚未绑定小米账号，无法确定设备账号")
        save_device_dav("u" + uid, password)
        self.dav = None
        self.dav_user = "u" + uid
        self.local_port = None
        self.last_error = None
        threading.Thread(target=self._reconnect, name="dav-cred-connect", daemon=True).start()
        return {"user": "u" + uid}

    # ---------- 自愈 ----------
    def watchdog(self):
        failures = 0
        while True:
            time.sleep(30)
            try:
                if self.dav is None:
                    if not self._has_account():
                        continue
                    raise RuntimeError("尚未连接")
                self.dav.listdir(ROOT_PATH)
                failures = 0
                self.last_error = None
            except Exception as exc:
                failures += 1
                self.last_error = str(exc)
                LOGGER.warning("探活失败(%d/3): %s", failures, exc)
                if failures < 3:
                    continue
                failures = 0
                try:
                    LOGGER.info("尝试重建隧道…")
                    self.connect()
                except Exception as exc2:
                    self.last_error = str(exc2)
                    LOGGER.error("重建隧道失败: %s", exc2)
                    time.sleep(20)

    def status(self):
        need_login = not self._has_account()
        cred = load_device_dav()
        if self.tunnel is not None:
            state = self.tunnel.state
        else:
            state = "need_login" if need_login else "no_device"
        return {
            "state": state,
            "need_login": need_login,
            "need_device_dav": False,      # 口令自动获取，永远不需要用户手填
            "device_dav_user": cred.get("user") or "",
            "ready": self.dav is not None,
            "dav_port": self.local_port,
            "root_path": ROOT_PATH,
            "did": self.opts.get("did"),
            "model": self.opts.get("model"),
            "cert": self.cert.info() if self.cert is not None else None,
            "account": {
                "cuser": self.opts.get("cuser"),
                "nick": self.auth.get("nick") or "",
                "logged_in": not need_login,
                "source": "qr" if self.auth.get("service_token") else ("config" if not need_login else ""),
            },
            "error": self.last_error,
        }


def main():
    opts = load_options()
    level = getattr(logging, LOG_LEVEL.upper(), logging.INFO)
    logging.basicConfig(level=level, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

    auth = load_auth(opts)
    gw = Gateway(opts, auth)

    # 扫码成功 -> 落盘 + 重连
    qrlogin.MANAGER.on_success = gw.apply_account

    def bootstrap():
        if not gw._has_account():
            LOGGER.warning("尚未绑定小米账号：等待扫码登录")
            return
        while True:
            try:
                gw.connect()
                return
            except Exception as exc:
                gw.last_error = str(exc)
                LOGGER.error("初始化失败，10s 后重试: %s", exc)
                time.sleep(10)

    threading.Thread(target=bootstrap, name="bootstrap", daemon=True).start()
    threading.Thread(target=gw.watchdog, name="watchdog", daemon=True).start()

    root = ROOT_PATH
    auth_user = (opts.get("auth_user") or "admin").strip() or "admin"
    auth_password = opts.get("auth_password") or ""
    if not auth_password:
        LOGGER.error("未配置 auth_password：所有接口与 WebDAV 都会拒绝访问")

    httpd = serve(PORT, _DynamicDav(gw), root, auth_user, auth_password, gw.status, gw)

    webdav_server = None
    if auth_user and auth_password:
        def _upstream():
            dav = gw.dav
            if dav is None:
                return None
            return dav.port, dav.auth

        webdav_server = webdav_mod.serve(
            WEBDAV_BIND,
            WEBDAV_PORT,
            _upstream,
            root,
            auth_user,
            auth_password,
        )

    def shutdown(*_):
        LOGGER.info("退出…")
        if gw.tunnel is not None:
            gw.tunnel.close()
        if webdav_server is not None:
            webdav_server.shutdown()
        httpd.shutdown()

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)

    LOGGER.info("网关启动，HTTP :%d", PORT)
    httpd.serve_forever()


class _DynamicDav:
    """隧道重连后 dav 实例会被替换，这里做一层转发。"""

    def __init__(self, gw: Gateway):
        self._gw = gw

    def __getattr__(self, name):
        dav = self._gw.dav
        if dav is None:
            def _not_ready(*_a, **_k):
                raise DavError(503, "隧道尚未就绪，请稍后重试")
            return _not_ready
        return getattr(dav, name)


if __name__ == "__main__":
    main()
