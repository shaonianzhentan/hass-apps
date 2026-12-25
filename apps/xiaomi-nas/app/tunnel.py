"""小米 P2P SDK（libaxon.so，arm64）在 musl 基座上的运行时封装。

流程：axon_set_device_type -> axon_connect(带 miss 隧道配置) -> 等 state>=3
     -> axon_portmap(设备端口) 拿到本地回环端口。
SDK 起来后会通过 RPC 回调向我们要 miss 授权，这里原样转发到云端接口再回灌。
"""
import ctypes
import json
import logging
import os
import threading
import time

LOGGER = logging.getLogger("tunnel")


class NasTunnel:
    def __init__(self, native_dir: str, cloud, did: str, model: str, log_path: str = "/data/axon.log"):
        self.native_dir = native_dir
        self.cloud = cloud
        self.did = did
        self.model = model
        self.log_path = log_path

        self.lib = None
        self.cb = None
        self.handle = None
        self.state = 0
        self.ports = {}          # 设备端口 -> 本地端口
        self.last_error = None
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._served = 0
        self._thread = None

    # ---------- 载入 ----------
    def load(self):
        self.cb = ctypes.CDLL(os.path.join(self.native_dir, "libcb.so"))
        self.lib = ctypes.CDLL(os.path.join(self.native_dir, "libaxon.so"))

        self.lib.axon_set_device_type.argtypes = [ctypes.c_char_p]
        self.lib.axon_set_log_path.argtypes = [ctypes.c_char_p]
        self.lib.axon_connect.restype = ctypes.c_void_p
        self.lib.axon_connect.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ctypes.c_void_p]
        self.lib.axon_portmap.restype = ctypes.c_int
        self.lib.axon_portmap.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int]

        self.cb.do_reply.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
        self.cb.do_reply.restype = ctypes.c_int
        self._rpc_fn = ctypes.cast(self.lib.axon_rpc_process, ctypes.c_void_p)

        # 用 C 侧 getter 取值：直接 dlsym .bss 变量在部分 musl 组合下会失败
        self.cb.cb_hits.restype = ctypes.c_int
        self.cb.cb_state.restype = ctypes.c_int
        self.cb.cb_path.restype = ctypes.c_char_p
        self.cb.cb_body.restype = ctypes.c_char_p

    # ---------- 连接 ----------
    def connect(self):
        if self.lib is None:
            self.load()
        try:
            os.makedirs(os.path.dirname(self.log_path), exist_ok=True)
            self.lib.axon_set_log_path(self.log_path.encode())
        except Exception:
            pass
        self.lib.axon_set_device_type(b"nas_win")

        cfg = {
            "did": self.did,
            "tunnels": [{"type": "miss", "params": {"did": self.did, "model": self.model}}],
        }
        raw = json.dumps(cfg, separators=(",", ":")).encode()
        self.handle = self.lib.axon_connect(
            raw, ctypes.cast(self.cb.my_rpc, ctypes.c_void_p), ctypes.cast(self.cb.my_state, ctypes.c_void_p)
        )
        if not self.handle:
            raise RuntimeError("axon_connect 失败（返回空句柄）")
        if self._thread is None or not self._thread.is_alive():
            self._stop.clear()
            self._thread = threading.Thread(target=self._pump, name="axon-pump", daemon=True)
            self._thread.start()

    def _pump(self):
        """持续消费 RPC 回调并回灌云端应答（SDK 要求同步/及时回复）。"""
        while not self._stop.is_set():
            try:
                self.state = self.cb.cb_state()
                hits = self.cb.cb_hits()
                if hits > self._served:
                    self._served = hits
                    path = (self.cb.cb_path() or b"").decode("utf-8", "replace")
                    body = (self.cb.cb_body() or b"").decode("utf-8", "replace")
                    self._handle_rpc(path, body)
            except Exception as exc:  # 不让 pump 线程挂掉
                self.last_error = str(exc)
                LOGGER.warning("RPC pump 异常: %s", exc)
            time.sleep(0.2)

    def _handle_rpc(self, path: str, body: str):
        if path != "/app/nas/miss_get_vendor":
            LOGGER.warning("未处理的 RPC: %s %.120s", path, body)
            return
        try:
            payload = json.loads(body) if body.strip() else {}
        except Exception:
            payload = {}
        code, data = self.cloud.request("/nas/miss_get_vendor", payload, "GET")
        text = json.dumps(data, separators=(",", ":"), ensure_ascii=False)
        raw = text.encode()
        r = self.cb.do_reply(self._rpc_fn, raw, len(raw))
        LOGGER.info("miss_get_vendor 已回灌 code=%s len=%d ret=%d", code, len(raw), r)

    # ---------- 等就绪 / 端口映射 ----------
    def wait_ready(self, timeout: float = 90.0, min_state: int = 3) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.state >= min_state:
                return True
            time.sleep(0.3)
        return False

    def portmap(self, device_port: int, timeout: float = 30.0) -> int:
        """把设备端口映射到本机回环端口，成功后缓存。"""
        with self._lock:
            if self.ports.get(device_port):
                return self.ports[device_port]
        deadline = time.time() + timeout
        while time.time() < deadline:
            port = self.lib.axon_portmap(self.handle, None, device_port)
            if port > 0:
                with self._lock:
                    self.ports[device_port] = port
                LOGGER.info("端口映射 %d -> 127.0.0.1:%d", device_port, port)
                return port
            time.sleep(0.5)
        raise RuntimeError("端口映射失败: %d" % device_port)

    def drop_ports(self):
        with self._lock:
            self.ports.clear()

    def close(self):
        self._stop.set()
