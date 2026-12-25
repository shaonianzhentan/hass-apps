"""小米 P2P SDK（libaxon.so，arm64/bionic）的运行时封装。

为什么不在本进程里 ctypes 直接加载：
    libaxon.so 是 Android arm64 二进制，依赖 bionic 的 libc/libdl/libm。
    加载项里跑的是 musl 的 python3，把 bionic 库塞进 musl 进程会在
    axon_set_log_path 直接段错误——pthread/mutex/TLS 布局是二进制级不兼容，
    补兼容垫片也解决不了（实测）。

所以 SDK 跑在独立进程里（见 native/axon_bridge.c），本模块负责：
  1. 在本机回环开一个 RPC 服务，替 SDK 完成云端签名（用已登录的小米账号）
  2. 拉起桥进程：linker64 /opt/native/axon_bridge <did> <model> <rpc_port> ...
  3. 轮询桥进程写的 status 文件，拿到 axon_portmap() 出来的本机端口

桥进程与 python 之间只是本机 TCP，不涉及跨机通信。
"""
import json
import logging
import os
import socket
import subprocess
import threading
import time

LOGGER = logging.getLogger("tunnel")

BRIDGE_NAME = "axon_bridge"
BIONIC_LINKER = "/system/bin/linker64"
RPC_PATH = "/nas/miss_get_vendor"
DEV_PORT_DAV = 5000      # 设备 WebDAV 数据口
DEV_PORT_LUCI = 443      # 设备 LuCI 控制口（读 WebDAV 口令用，要客户端证书）
DEVICE_PORTS = (DEV_PORT_LUCI, DEV_PORT_DAV)


class NasTunnel:
    def __init__(self, native_dir: str, cloud, did: str, model: str, log_path: str = "/data/axon.log"):
        self.native_dir = native_dir
        self.cloud = cloud
        self.did = did
        self.model = model
        self.log_path = log_path
        self.status_path = os.path.join(os.path.dirname(log_path) or "/data", "axon-status.json")
        self.binary = os.path.join(native_dir, BRIDGE_NAME)

        self.proc = None
        self.rpc_port = None
        self.ports = {}          # 设备端口 -> 本机端口
        self.last_error = None
        self._state = 0
        self._srv = None
        self._stop = threading.Event()
        self._served = 0
        self._logf = None

    # ---------- 状态文件 ----------
    def _read_status(self) -> dict:
        try:
            with open(self.status_path, "r", encoding="utf-8") as fh:
                return json.load(fh)
        except Exception:
            return {}

    @property
    def state(self) -> int:
        st = self._read_status()
        val = st.get("state")
        if isinstance(val, int):
            self._state = val
        return self._state

    # ---------- RPC 服务：替 SDK 调云端 ----------
    def _start_rpc(self):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("127.0.0.1", 0))
        srv.listen(8)
        srv.settimeout(0.5)
        self.rpc_port = srv.getsockname()[1]
        self._srv = srv
        threading.Thread(target=self._accept_loop, name="axon-rpc", daemon=True).start()
        LOGGER.info("SDK RPC 服务监听 127.0.0.1:%d", self.rpc_port)

    def _accept_loop(self):
        while not self._stop.is_set():
            try:
                conn, _ = self._srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=self._serve_conn, args=(conn,), daemon=True).start()

    def _serve_conn(self, conn):
        try:
            conn.settimeout(30)
            chunks = []
            while True:
                data = conn.recv(65536)
                if not data:
                    break
                chunks.append(data)
            text = b"".join(chunks).decode("utf-8", "replace")
            path, _, body = text.partition("\n")
            conn.sendall(self._answer(path, body))
        except Exception as exc:
            LOGGER.warning("SDK RPC 连接异常: %s", exc)
            try:
                conn.sendall(b'{"code":0}')
            except Exception:
                pass
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def _answer(self, path: str, body: str) -> bytes:
        self._served += 1
        if "miss_get_vendor" not in path:
            LOGGER.info("SDK RPC %s（未单独处理，回默认）", path)
            return b'{"code":0,"message":"ok"}'
        try:
            payload = json.loads(body) if body.strip() else {}
        except Exception:
            payload = {}
        code, resp = self.cloud.request(RPC_PATH, payload, "GET")
        text = json.dumps(resp, separators=(",", ":"), ensure_ascii=False)
        LOGGER.info("miss_get_vendor 云端应答 code=%s len=%d", code, len(text))
        return text.encode()

    # ---------- 桥进程 ----------
    def _spawn(self):
        if not os.path.isfile(self.binary):
            raise RuntimeError("找不到桥进程 %s" % self.binary)
        try:
            os.makedirs(os.path.dirname(self.log_path), exist_ok=True)
            self._logf = open(self.log_path, "ab", buffering=0)
        except Exception:
            self._logf = None
        args = [
            self.binary,
            str(self.did),
            str(self.model),
            str(self.rpc_port),
            ",".join(str(p) for p in DEVICE_PORTS),
            self.status_path,
            self.log_path,
        ]
        try:
            self.proc = subprocess.Popen(
                args,
                stdout=self._logf or subprocess.DEVNULL,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        except OSError as exc:
            # 极端情况下不允许直接 exec（PT_INTERP 解析不到），显式用 bionic 链接器起
            LOGGER.warning("直接执行桥进程失败（%s），改用 %s", exc, BIONIC_LINKER)
            self.proc = subprocess.Popen(
                [BIONIC_LINKER] + args,
                stdout=self._logf or subprocess.DEVNULL,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        LOGGER.info("桥进程已启动 pid=%s rpc=%s", self.proc.pid, self.rpc_port)

    # ---------- 对外接口（与旧版 ctypes 实现保持一致） ----------
    def load(self):
        """保留旧接口：现在由独立进程加载 SDK，本进程无需载入任何 .so。"""
        return None

    def connect(self):
        self.close()
        self._stop.clear()
        self.ports.clear()
        self._state = 0
        self.last_error = None
        try:
            os.remove(self.status_path)
        except OSError:
            pass
        self._start_rpc()
        self._spawn()

    def _read_ports(self) -> dict:
        """把 status 文件里的端口映射读成 {设备端口: 本机端口}。"""
        st = self._read_status()
        raw = st.get("ports") or {}
        out = {}
        if isinstance(raw, dict):
            for key, val in raw.items():
                try:
                    dev, local = int(key), int(val)
                except (TypeError, ValueError):
                    continue
                if local > 0:
                    out[dev] = local
        if not out and st.get("port"):
            # 兼容旧格式（单端口，只写一个 port 字段）
            try:
                out[DEV_PORT_DAV] = int(st["port"])
            except (TypeError, ValueError):
                pass
        return out

    def wait_ports(self, device_ports=None, timeout: float = 300.0) -> dict:
        """等桥进程把要用的设备端口都 portmap 出来（443 + 5000，一次隧道两条）。"""
        want = list(device_ports or DEVICE_PORTS)
        deadline = time.time() + timeout
        while time.time() < deadline:
            ports = self._read_ports()
            self.ports.update(ports)
            if all(p in ports for p in want):
                LOGGER.info(
                    "端口映射就绪：%s",
                    "，".join("%d->127.0.0.1:%d" % (p, ports[p]) for p in want),
                )
                return ports
            if self.proc is not None and self.proc.poll() is not None:
                raise RuntimeError(
                    "桥进程已退出（code=%s），详见 %s" % (self.proc.returncode, self.log_path)
                )
            time.sleep(0.5)
        raise RuntimeError("等待端口映射超时（%ds），详见 %s" % (int(timeout), self.log_path))

    def wait_port(self, device_port: int = DEV_PORT_DAV, timeout: float = 300.0) -> int:
        """只等一个端口（保留旧接口）。"""
        return self.wait_ports([device_port], timeout)[device_port]

    def port(self, device_port: int) -> int:
        """已映射好的本机端口，没有就返回 0。"""
        cached = self.ports.get(device_port)
        if cached:
            return cached
        ports = self._read_ports()
        self.ports.update(ports)
        return self.ports.get(device_port, 0)

    def wait_ready(self, timeout: float = 90.0, min_state: int = 3) -> bool:
        """等 SDK 报就绪状态。实测 libaxon 的 state 常年是 0，仅作参考。"""
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.state >= min_state:
                return True
            time.sleep(0.3)
        return False

    def portmap(self, device_port: int, timeout: float = 300.0) -> int:
        cached = self.ports.get(device_port)
        if cached:
            return cached
        return self.wait_port(device_port, timeout)

    def drop_ports(self):
        self.ports.clear()

    def close(self):
        self._stop.set()
        if self.proc is not None:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=5)
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
            self.proc = None
        if self._srv is not None:
            try:
                self._srv.close()
            except Exception:
                pass
            self._srv = None
        if self._logf is not None:
            try:
                self._logf.close()
            except Exception:
                pass
            self._logf = None
