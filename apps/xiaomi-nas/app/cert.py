"""小米中央网关客户端证书（MIOT CENTRAL GATEWAY）：本地生成、云端签发、自动续期。

为什么需要它：
    设备 443（LuCI 控制口）的 nginx 开了 ssl_verify_client，不带客户端证书一律 400。
    设备 WebDAV 的账号口令（u<uid> + 随机串）只有从这个控制口
    POST /cgi-bin/luci/filemgr/get_pool_info 才拿得到，所以要自动读取口令，
    就必须先有一张设备认可的客户端证书。

证书怎么来（对照小米智能存储客户端实测，Windows 客户端 + 日志）：
    1. 本地生成 Ed25519 密钥对 + CSR，CN 形如 nas.<uid>.<sha1(did)>.2
       （subject: C=CN, O=Mijia Device）
    2. 把 CSR（base64 的 PEM）交给云端 GET /nas/get_user_cert 签发
    3. 云端用 MIOT CENTRAL GATEWAY 的 CA 签回来，有效期约 21 天
    4. 私钥只在本地，云端只签名

签名请求用的是已登录小米账号的 cuser / serviceToken / ssecurity（见 cloud.py），
所以加载项自己就能申请和续期，不需要桌面客户端、不需要用户手填任何东西。

依赖只有 openssl 命令行（镜像里 apk add openssl），不引入 python 密码学库。
"""
import base64
import datetime
import json
import logging
import os
import shutil
import subprocess
import time

LOGGER = logging.getLogger("cert")

ISSUE_PATH = "/nas/get_user_cert"     # 云端签发接口（实测：返回 result.cert）
DEVICE_TYPE = "2"                     # 客户端里写死的 nas 设备类型
RENEW_DAYS = 7                        # 剩余不足 7 天就换新证书
OPENSSL = shutil.which("openssl") or "openssl"


class CertError(RuntimeError):
    pass


def _sha1(text: str) -> str:
    import hashlib
    return hashlib.sha1(text.encode()).hexdigest()


def _run(args, stdin: bytes = None) -> str:
    try:
        out = subprocess.run(
            [OPENSSL] + args,
            input=stdin,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=30,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise CertError("调用 openssl 失败: %s" % exc)
    if out.returncode != 0:
        raise CertError("openssl %s 失败: %s" % (args[0], out.stderr.decode("utf-8", "replace")[:300]))
    return out.stdout.decode("utf-8", "replace")


def _not_after(cert_path: str):
    """用 openssl 读到期时间，返回 datetime（UTC），读不出来返回 None。"""
    try:
        text = _run(["x509", "-in", cert_path, "-noout", "-enddate"])
    except CertError:
        return None
    _, _, value = text.strip().partition("=")
    value = value.strip()
    for fmt in ("%b %d %H:%M:%S %Y %Z", "%b %d %H:%M:%S %Y"):
        try:
            return datetime.datetime.strptime(value, fmt).replace(tzinfo=datetime.timezone.utc)
        except ValueError:
            continue
    return None


class DeviceCert:
    """设备客户端证书的本地仓库：没有/快过期就自动签一张新的。"""

    def __init__(self, cloud, uid: str, did: str, data_dir: str):
        self.cloud = cloud
        self.uid = str(uid)
        self.did = str(did)
        self.dir = os.path.join(data_dir, "central")
        self.cert_path = os.path.join(self.dir, "cert.pem")
        self.key_path = os.path.join(self.dir, "key.pem")
        self.meta_path = os.path.join(self.dir, "meta.json")
        self.cn = "nas.%s.%s.%s" % (self.uid, _sha1(self.did), DEVICE_TYPE)
        self.last_error = None

    # ---------- 对外 ----------
    def ensure(self):
        """返回 (cert_path, key_path)，必要时先向云端签发。"""
        if self._valid():
            return self.cert_path, self.key_path
        self.issue()
        return self.cert_path, self.key_path

    def info(self) -> dict:
        meta = self._meta()
        expire = _not_after(self.cert_path) if os.path.isfile(self.cert_path) else None
        return {
            "cn": self.cn,
            "not_after": expire.strftime("%Y-%m-%d %H:%M:%S") if expire else "",
            "days_left": int((expire - datetime.datetime.now(datetime.timezone.utc)).days) if expire else 0,
            "issued_at": meta.get("issued_at") or "",
        }

    # ---------- 内部 ----------
    def _meta(self) -> dict:
        try:
            with open(self.meta_path, "r", encoding="utf-8") as fh:
                return json.load(fh) or {}
        except Exception:
            return {}

    def _valid(self) -> bool:
        if not (os.path.isfile(self.cert_path) and os.path.isfile(self.key_path)):
            return False
        meta = self._meta()
        if str(meta.get("uid") or "") != self.uid or str(meta.get("did") or "") != self.did:
            LOGGER.info("证书归属变化（uid/did），重新签发")
            return False
        expire = _not_after(self.cert_path)
        if expire is None:
            LOGGER.warning("读不出证书到期时间，重新签发")
            return False
        left = expire - datetime.datetime.now(datetime.timezone.utc)
        if left.days < RENEW_DAYS:
            LOGGER.info("证书剩余 %d 天，重新签发", left.days)
            return False
        return True

    def issue(self):
        """生成密钥对 + CSR，交给云端签发，落盘 cert/key/meta。"""
        os.makedirs(self.dir, exist_ok=True)
        tmp_key = self.key_path + ".tmp"
        tmp_csr = os.path.join(self.dir, "csr.pem.tmp")
        tmp_cert = self.cert_path + ".tmp"
        _run(["genpkey", "-algorithm", "ED25519", "-out", tmp_key])
        _run([
            "req", "-new", "-key", tmp_key, "-out", tmp_csr,
            "-subj", "/C=CN/O=Mijia Device/CN=%s" % self.cn,
        ])
        with open(tmp_csr, "rb") as fh:
            csr_b64 = base64.b64encode(fh.read()).decode()

        started = time.time()
        code, data = self.cloud.request(ISSUE_PATH, {"csr": csr_b64}, "GET")
        cert_pem = ""
        if isinstance(data, dict):
            result = data.get("result") or {}
            cert_pem = (result.get("cert") if isinstance(result, dict) else "") or ""
            if not cert_pem and data.get("code") not in (0, None):
                raise CertError("签发失败 code=%s message=%s" % (data.get("code"), data.get("message")))
        if not cert_pem:
            raise CertError("签发接口没有返回证书（http=%s）: %r" % (code, str(data)[:200]))

        with open(tmp_cert, "w", encoding="utf-8") as fh:
            fh.write(cert_pem)
        if not cert_pem.strip().endswith("CERTIFICATE-----"):
            raise CertError("返回内容不是 PEM 证书")
        expire = _not_after(tmp_cert)
        if expire is None:
            raise CertError("新证书解析失败")

        os.chmod(tmp_key, 0o600)
        os.replace(tmp_key, self.key_path)
        os.replace(tmp_cert, self.cert_path)
        try:
            os.remove(tmp_csr)
        except OSError:
            pass
        meta = {
            "uid": self.uid,
            "did": self.did,
            "cn": self.cn,
            "issued_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "not_after": expire.strftime("%Y-%m-%dT%H:%M:%S"),
            "cost_ms": int((time.time() - started) * 1000),
        }
        tmp_meta = self.meta_path + ".tmp"
        with open(tmp_meta, "w", encoding="utf-8") as fh:
            json.dump(meta, fh, ensure_ascii=False, indent=2)
        os.replace(tmp_meta, self.meta_path)
        LOGGER.info("客户端证书已签发：CN=%s 有效期至 %s（%.1fs）",
                    self.cn, expire.strftime("%Y-%m-%d %H:%M"), time.time() - started)
        return self.cert_path, self.key_path
