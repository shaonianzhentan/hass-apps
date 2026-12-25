"""小米账号扫码登录（sid=nas_client）。

流程（均实测确认）：
  1) GET https://account.xiaomi.com/pass/serviceLogin?_json=true&sid=nas_client
       -> qs / _sign / callback
  2) GET https://account.xiaomi.com/longPolling/loginUrl?_q&sid&_sign&callback
       -> qr(二维码图片 url) / lp(长轮询) / timeout
  3) 轮询 lp：70016 待扫、70017 已扫待确认、0 已确认（带 location）
  4) GET location 链，收集 cookie 里的 serviceToken / cUserId，以及响应里的 ssecurity

只依赖标准库，容器里跑得起来。
"""
import http.cookiejar
import json
import logging
import threading
import time
import urllib.error
import urllib.parse as up
import urllib.request

LOGGER = logging.getLogger("qrlogin")

SID = "nas_client"
CALLBACK = "https://sts.nas.api.mijia.tech/nas/sts"
LOCALE = "zh_CN"
UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) XiaomiSmartStorage/1.0.10 Chrome/114.0.0.0 Safari/537.36"
)

WAIT = "wait"          # 等扫码
SCANNED = "scanned"     # 已扫，待手机上点确认
OK = "ok"               # 已确认，凭证已拿到
EXPIRED = "expired"
ERROR = "error"


def _json(raw: bytes):
    text = raw.decode("utf-8", "replace")
    if text.startswith("&&&START&&&"):
        text = text[len("&&&START&&&"):]
    try:
        return json.loads(text)
    except Exception:
        return {"raw": text[:400]}


class QrSession:
    """一次扫码会话：取码 → 轮询 → 收凭证。"""

    def __init__(self):
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self.jar)
        )
        self.opener.addheaders = [("User-Agent", UA)]
        self.lp = None
        self.qr_png = b""
        self.deadline = 0.0
        self.state = "idle"
        self.message = ""
        self.account = None     # {"cuser","service_token","ssecurity","nick"}
        self._thread = None
        self._stop = threading.Event()
        self.on_success = None  # 拿到凭证后的回调（由 QrManager 注入）

    # ---------- HTTP ----------
    def _get(self, url, timeout=40):
        with self.opener.open(url, timeout=timeout) as resp:
            return resp.read()

    def _cookies(self):
        return {c.name: c.value for c in self.jar}

    # ---------- 取码 ----------
    def start(self):
        q = up.urlencode({"_json": "true", "sid": SID, "_locale": LOCALE})
        first = _json(self._get("https://account.xiaomi.com/pass/serviceLogin?" + q))
        if not first.get("qs") or not first.get("_sign"):
            raise RuntimeError("serviceLogin 返回异常: %r" % (first,))
        params = {
            "_q": first["qs"],
            "sid": SID,
            "_sign": first["_sign"],
            "callback": CALLBACK,
            "_locale": LOCALE,
        }
        info = _json(
            self._get("https://account.xiaomi.com/longPolling/loginUrl?" + up.urlencode(params))
        )
        if info.get("code") != 0 or not info.get("lp"):
            raise RuntimeError("取二维码失败: %r" % (info,))
        self.lp = info["lp"]
        self.qr_png = self._get(info["qr"], timeout=25)
        self.deadline = time.time() + int(info.get("timeout") or 300)
        self.state = WAIT
        self.message = ""
        return self

    # ---------- 轮询 ----------
    def _poll_once(self):
        payload = _json(self._get(self.lp, timeout=60))
        code = payload.get("code")
        if code == 0:
            return OK, payload
        if code == 70017:
            self.state = SCANNED
            self.message = "已扫码，请在手机上确认登录"
        elif code == 70016:
            self.state = WAIT
        else:
            return ERROR, payload
        return None, payload

    def _finish(self, payload):
        """已确认：按实测结构收凭证。

        实测（2026-12-25）：lp 的 code=0 响应体里直接带 ssecurity / cUserId / passToken / userId；
        跟随 location 打 sts，响应体是纯文本 "ok"，真正的 serviceToken 在 Set-Cookie 里。
        """
        info = {}
        location = payload.get("location") or ""
        seen = set()
        for _ in range(5):
            if not location or location in seen:
                break
            seen.add(location)
            try:
                body = self._get(location, timeout=30)
            except urllib.error.HTTPError as exc:
                body = exc.read()
            except Exception as exc:
                LOGGER.warning("跟随 location 失败: %s", exc)
                break
            data = _json(body)
            if isinstance(data, dict):
                info.update({k: v for k, v in data.items() if v})
                nxt = data.get("location") or ""
                if nxt and nxt != location:
                    location = nxt
                    continue
            # 响应体不是 JSON（sts 只回 "ok"）也继续看 cookie
            nxt = info.get("location") or ""
            if nxt and nxt != location:
                location = nxt
                continue
            break

        cookies = self._cookies()
        token = cookies.get("serviceToken") or info.get("serviceToken") or ""
        cuser = payload.get("cUserId") or cookies.get("cUserId") or info.get("cUserId") or ""
        ssecurity = payload.get("ssecurity") or info.get("ssecurity") or ""
        nick = payload.get("nickName") or info.get("nickName") or ""
        if not token:
            raise RuntimeError("未能拿到 serviceToken：%r" % (cookies or info,))
        if not ssecurity:
            raise RuntimeError("未能拿到 ssecurity")
        self.account = {
            "cuser": cuser,
            "service_token": token,
            "ssecurity": ssecurity,
            "nick": nick,
            "pass_token": payload.get("passToken") or "",
            "user_id": payload.get("userId") or "",
        }
        self.state = OK
        self.message = "登录成功"
        LOGGER.info("扫码登录成功 cuser=%s", cuser)
        return self.account

    def _run(self):
        while not self._stop.is_set():
            if time.time() > self.deadline:
                self.state = EXPIRED
                self.message = "二维码已过期，请重新获取"
                return
            try:
                done, payload = self._poll_once()
            except Exception as exc:
                LOGGER.warning("轮询异常: %s", exc)
                time.sleep(2)
                continue
            if done == OK:
                try:
                    account = self._finish(payload)
                    # 主动回调，不依赖前端轮询（页面关掉也能落盘）
                    if self.on_success is not None:
                        self.on_success(account)
                except Exception as exc:
                    self.state = ERROR
                    self.message = str(exc)
                    LOGGER.error("收凭证失败: %s", exc)
                return
            if done == ERROR:
                self.state = EXPIRED if str(payload.get("code")) in ("70020", "70021") else ERROR
                self.message = payload.get("desc") or payload.get("description") or "登录失败"
                return
            time.sleep(1.2)

    def run_async(self):
        self._thread = threading.Thread(target=self._run, name="qrlogin", daemon=True)
        self._thread.start()
        return self

    def stop(self):
        self._stop.set()


class QrManager:
    """对外只暴露 start / status，供 HTTP 接口调用。"""

    def __init__(self):
        self._lock = threading.Lock()
        self._session = None
        self._applied = False
        self.on_success = None      # 由 main 注入：拿到凭证后重连

    def start(self) -> dict:
        with self._lock:
            if self._session is not None:
                self._session.stop()
            self._applied = False
            session = QrSession().start()
            session.on_success = self._apply
            self._session = session
            session.run_async()
            return {
                "qr": "data:image/png;base64,"
                + __import__("base64").b64encode(session.qr_png).decode(),
                "expires_in": max(0, int(session.deadline - time.time())),
            }

    def _apply(self, account: dict) -> bool:
        """凭证只应用一次。"""
        with self._lock:
            if self._applied:
                return False
            self._applied = True
        if self.on_success is not None:
            try:
                self.on_success(dict(account))
            except Exception as exc:
                LOGGER.error("应用登录态失败: %s", exc)
                with self._lock:
                    self._applied = False
                raise
        return True

    def status(self) -> dict:
        session = self._session
        if session is None:
            return {"state": "idle", "message": "尚未开始"}
        out = {"state": session.state, "message": session.message}
        if session.state == OK and session.account:
            out["account"] = {
                "cuser": session.account.get("cuser"),
                "nick": session.account.get("nick"),
            }
            # 兜底：会话线程的回调万一没跑（例如进程刚好重启），轮询时补一次
            if not self._applied:
                try:
                    self._apply(session.account)
                    out["applied"] = True
                except Exception as exc:
                    out["apply_error"] = str(exc)
        return out

    def cancel(self):
        with self._lock:
            if self._session is not None:
                self._session.stop()
                self._session = None


# 进程级单例：同一时间只允许一个扫码会话
MANAGER = QrManager()

