#!/usr/bin/env python3
"""小米智能存储（NAS）→ Home Assistant 网关。

链路：libaxon(arm64, P2P 隧道) → 设备 5000(WebDAV) → 本进程暴露 HTTP 接口
能力：文件列表 / 上传 / 下载（+ 删除）
登录：小米账号扫码（/api/account/qr），凭证落盘 /data/nas-auth.json，重连自动生效
"""
import json
import logging
import os
import signal
import sys
import threading
import time

import qrlogin
from api import serve
from cloud import CloudClient
from dav import DavClient, DavError
from tunnel import NasTunnel
import webdav as webdav_mod

DATA_DIR = os.environ.get("DATA_DIR", "/data")
NATIVE_DIR = os.environ.get("NATIVE_DIR", "/opt/native/lib")
PORT = int(os.environ.get("PORT", "8109"))
DEVICE_DAV_PORT = 5000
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
    """设备访问凭据：username=u<uid>，password=设备随机串。

    由面板引导填一次后落盘，不进配置项。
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
        self.local_port = None
        self.last_error = None
        self.cloud = None
        self.tunnel = None
        self._build()

    # ---------- 账号 ----------
    def _has_account(self) -> bool:
        return bool(self.opts.get("ssecurity") and self.opts.get("service_token") and self.opts.get("cuser"))

    def _build(self):
        """按当前 opts 重建 cloud / tunnel 实例（不连接）。"""
        if not self._has_account():
            self.cloud = None
            self.tunnel = None
            self.dav = None
            return
        self.cloud = CloudClient(self.opts["ssecurity"], self.opts["cuser"], self.opts["service_token"])
        if self.opts.get("did"):
            self.tunnel = NasTunnel(
                NATIVE_DIR,
                self.cloud,
                self.opts["did"],
                self.opts.get("model") or "xiaomi.station.rp05",
                LOG_PATH,
            )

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
                    LOGGER.info("发现设备 did=%s model=%s", self.opts["did"], self.opts["model"])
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
        if not self.tunnel.wait_ready(timeout=90):
            raise RuntimeError("隧道未就绪（state=%s）" % self.tunnel.state)
        port = self.tunnel.portmap(DEVICE_DAV_PORT)
        self.local_port = port
        cred = load_device_dav()
        if not cred:
            raise RuntimeError("尚未填写设备访问口令：请在面板里填一次")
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
        if not need_login and not cred:
            state = "need_device_dav"
        return {
            "state": state,
            "need_login": need_login,
            "need_device_dav": (not need_login) and (not cred),
            "device_dav_user": cred.get("user") or "",
            "ready": self.dav is not None,
            "dav_port": self.local_port,
            "root_path": ROOT_PATH,
            "did": self.opts.get("did"),
            "model": self.opts.get("model"),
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
