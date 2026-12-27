/**
 * 小米 NAS面板的宿主脚本。
 *
 * 三段式：
 *   1) 登录（面板账号密码 auth_user / auth_password）
 *   2) 登录后检查是否已绑定小米账号：没绑定就停在绑定层扫码，绑定了直接进
 *   3) 文件管理器
 *
 * - 所有数据请求走 Basic 认证，凭据存在 localStorage
 * - 资源与接口都用相对路径，兼容 HA Ingress 的前缀
 */
import "./xiaomi-nas.js";
import { MDI } from "./modules/mdi-icons.js";

const STORE_KEY = "xiaomi-nas-auth";
const FALLBACK_ICON = MDI.file || "";

/* ---------- 轻量 <xiaomi-nas-icon>：不依赖 HA 前端 ---------- */
class HaIconLite extends HTMLElement {
  static get observedAttributes() {
    return ["icon"];
  }
  attributeChangedCallback() {
    this._paint();
  }
  connectedCallback() {
    this._paint();
  }
  _paint() {
    const name = (this.getAttribute("icon") || "").replace(/^mdi:/, "");
    const d = MDI[name] || FALLBACK_ICON;
    this.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="${d}"></path></svg>`;
  }
}
if (!customElements.get("xiaomi-nas-icon")) {
  customElements.define("xiaomi-nas-icon", HaIconLite);
}

/* ---------- 外壳桥：Ingress iframe → 外层 HA 页面（同源） ---------- */
function hostDocument() {
  try {
    return (window.frameElement && window.frameElement.ownerDocument) || null;
  } catch (_err) {
    return null;
  }
}

function hostHass() {
  try {
    const ha = hostDocument().querySelector("home-assistant");
    return (ha && ha.hass) || null;
  } catch (_err) {
    return null;
  }
}

/**
 * Hide the host `hass-subpage` title bar so the iframe fills the panel.
 *
 * The subpage sizes `.content` with `--header-height`, so zeroing that variable
 * plus hiding `.toolbar` is enough — no forced iframe height needed.
 *
 * 真 HA 里 iframe 是 hass-subpage 的 light DOM 子节点（slot 分配），
 * 直接从 frameElement 往上走 shadow 链是找不到它的，所以先试 closest。
 */
function hideHostChrome(tries = 8) {
  const frame = window.frameElement;
  if (!frame) return; // 直接访问端口，没有 HA 外壳，无需处理

  const apply = (subpage) => {
    subpage.style.setProperty("--header-height", "0px");
    const bar = subpage.shadowRoot && subpage.shadowRoot.querySelector(".toolbar");
    if (bar) bar.style.display = "none";
  };

  try {
    const near = frame.closest && frame.closest("hass-subpage");
    if (near) {
      apply(near);
      return;
    }

    let node = frame.getRootNode && frame.getRootNode();
    while (node) {
      const host = node.host;
      if (!host) break;
      if (host.tagName === "HASS-SUBPAGE") {
        apply(host);
        return;
      }
      const up = host.closest && host.closest("hass-subpage");
      if (up) {
        apply(up);
        return;
      }
      node = host.getRootNode && host.getRootNode();
    }
  } catch (_err) {
    return;
  }

  if (tries > 0) setTimeout(() => hideHostChrome(tries - 1), 250);
}

/**
 * Events a page can only fire inside its own frame are replayed on the host
 * document, where `home-assistant-main` listens for them.
 */
function relayHostEvents() {
  document.addEventListener("hass-toggle-menu", (event) => {
    try {
      hostDocument().dispatchEvent(
        new CustomEvent("hass-toggle-menu", {
          bubbles: true,
          composed: true,
          detail: { open: Boolean(event.detail && event.detail.open) },
        })
      );
    } catch (_err) {
      /* 忽略 */
    }
  });
}

/* ---------- 认证 ---------- */
let auth = "";

function b64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function authHeader() {
  return auth ? { Authorization: `Basic ${auth}` } : {};
}

async function authedFetch(path, init = {}) {
  const headers = new Headers(init.headers || {});
  if (auth) headers.set("Authorization", `Basic ${auth}`);
  const res = await fetch(path, { ...init, headers, credentials: "same-origin" });
  if (res.status === 401) {
    logout();
    throw new Error("登录已失效，请重新登录");
  }
  return res;
}

/* ---------- 三个界面 ---------- */
const $login = document.getElementById("login");
const $bind = document.getElementById("bind");
const $app = document.getElementById("app");
const $form = document.getElementById("login-form");
const $user = document.getElementById("username");
const $pass = document.getElementById("password");
const $err = document.getElementById("login-error");
const $btn = document.getElementById("login-submit");

const $bindTitle = document.getElementById("bind-title");
const $bindSub = document.getElementById("bind-sub");
const $bindState = document.getElementById("bind-state");
const $bindBtn = document.getElementById("bind-btn");
const $bindLogout = document.getElementById("bind-logout");
const $qrImg = document.getElementById("qr-img");
const $qrBox = $bind.querySelector(".qr-box");

const $dav = document.getElementById("dav");
const $davPass = document.getElementById("dav-password");
const $davErr = document.getElementById("dav-error");
const $davBtn = document.getElementById("dav-submit");
const $davUserHint = document.getElementById("dav-user-hint");
const $davLogout = document.getElementById("dav-logout");

let mounted = false;

function showLogin(message) {
  $app.hidden = true;
  $bind.hidden = true;
  $dav.hidden = true;
  $login.hidden = false;
  $err.textContent = message || "";
  $err.hidden = !message;
  $pass.focus();
}

function showBind({ title, sub, waitOnly } = {}) {
  $login.hidden = true;
  $app.hidden = true;
  $dav.hidden = true;
  $bind.hidden = false;
  $bindTitle.textContent = title || "绑定小米账号";
  $bindSub.textContent = sub || "还没有绑定小米账号，扫一次即可进入";
  $bindBtn.textContent = waitOnly ? "重新检查" : "重新获取二维码";
  $bindBtn.dataset.mode = waitOnly ? "wait" : "qr";
  $qrBox.hidden = !!waitOnly;
}

function showDav(user) {
  $login.hidden = true;
  $bind.hidden = true;
  $app.hidden = true;
  $dav.hidden = false;
  $davUserHint.textContent = user
    ? `设备账号 ${user}（按小米账号自动推导）`
    : "设备账号会自动按小米账号推导，只需填口令";
  $davBtn.disabled = false;
  $davBtn.textContent = "保存并连接";
  $davErr.hidden = true;
  $davPass.focus();
}

function logout() {
  auth = "";
  localStorage.removeItem(STORE_KEY);
  $app.innerHTML = "";
  mounted = false;
  stopQr();
  showLogin("");
}

function enter(rootPath) {
  $login.hidden = true;
  $bind.hidden = true;
  $app.hidden = false;
  if (mounted) return;
  mounted = true;

  const host = document.createElement("xiaomi-nas-panel");
  const outer = hostHass();
  // 先把要注入的几项挂齐，再整体交给面板：赋值 hass 会立刻触发 setter，
  // 那时面板就要拿 fetchWithAuth 了，晚一步就会捡到外层 HA 的原生实现。
  const injected = Object.create(outer || {});
  injected.rootPath = rootPath || "/pool0/data";
  injected.fetchWithAuth = (path, init) => authedFetch(path, init);
  host.hass = injected;
  host._path = "/";
  host.narrow = window.innerWidth < 1000;
  $app.appendChild(host);

  window.addEventListener("resize", () => {
    host.narrow = window.innerWidth < 1000;
  });
}

/* ---------- 登录后分流 ---------- */
async function routeAfterLogin() {
  const res = await authedFetch("api/health");
  if (!res.ok) throw new Error(`服务异常（HTTP ${res.status}）`);
  return route(await res.json().catch(() => ({})));
}

function route(info) {
  if (info.need_login) {
    // 没绑定小米账号：停在绑定层扫码
    showBind();
    startQr();
    return;
  }
  if (info.need_device_dav) {
    // 账号已绑定，还差设备访问口令
    showDav(info.device_dav_user);
    return;
  }
  if (info.ready) {
    enter(info.root_path);
    return;
  }
  // 已绑定但隧道还没连上
  showBind({
    title: "正在连接设备",
    sub: "小米账号已绑定，正在建立隧道",
    waitOnly: true,
  });
  $qrImg.hidden = true;
  $qrBox.classList.add("is-empty");
  setBindState(info.error ? `连接失败：${info.error}` : "正在连接设备…", info.error ? "err" : "");
  waitReady();
}

/* ---------- 登录表单 ---------- */
$form.addEventListener("submit", async (event) => {
  event.preventDefault();
  $btn.disabled = true;
  $btn.textContent = "登录中…";
  try {
    const candidate = b64(`${$user.value.trim() || "admin"}:${$pass.value}`);
    const res = await fetch("api/health", { headers: { Authorization: `Basic ${candidate}` } });
    if (res.status === 401) throw new Error("用户名或密码错误");
    if (!res.ok) throw new Error(`服务异常（HTTP ${res.status}）`);
    auth = candidate;
    localStorage.setItem(STORE_KEY, JSON.stringify({ auth: candidate, user: $user.value.trim() || "admin" }));
    $err.hidden = true;
    await route(await res.json().catch(() => ({})));
  } catch (err) {
    showLogin(err.message || "登录失败");
    $pass.select();
  } finally {
    $btn.disabled = false;
    $btn.textContent = "登录";
  }
});

/* ---------- 扫码绑定 ---------- */
let qrTimer = null;

const CHECK_SVG =
  '<svg viewBox="0 0 24 24" width="54" height="54" aria-hidden="true" focusable="false">' +
  '<path fill="currentColor" d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>';

let $qrCheck = null;

function setBindState(text, cls) {
  $bindState.textContent = text || "";
  $bindState.className = cls || "";
}

function stopQr() {
  if (qrTimer) {
    clearInterval(qrTimer);
    qrTimer = null;
  }
}

function resetQrBox() {
  $qrBox.classList.remove("is-ok", "is-empty");
  if ($qrCheck) $qrCheck.hidden = true;
}

function renderQrOk() {
  $qrImg.hidden = true;
  $qrBox.classList.remove("is-empty");
  $qrBox.classList.add("is-ok");
  if (!$qrCheck) {
    $qrCheck = document.createElement("div");
    $qrCheck.className = "qr-check";
    $qrCheck.innerHTML = CHECK_SVG;
    $qrBox.appendChild($qrCheck);
  }
  $qrCheck.hidden = false;
  $bindBtn.hidden = true;
  setBindState("绑定成功，正在连接设备…", "ok");
}

async function startQr() {
  stopQr();
  resetQrBox();
  $bindBtn.hidden = true;
  $qrImg.hidden = true;
  $qrBox.classList.add("is-empty");
  setBindState("正在获取二维码…", "");
  try {
    const res = await authedFetch("api/account/qr", { method: "POST" });
    if (!res.ok) throw new Error(`取二维码失败（HTTP ${res.status}）`);
    const data = await res.json();
    if (!data.qr) throw new Error(data.message || "取二维码失败");
    $qrImg.src = data.qr;
    $qrImg.hidden = false;
    $qrBox.classList.remove("is-empty");
    setBindState("用手机上的米家 / 小米账号 App 扫码，并在手机上确认", "");
    $bindBtn.hidden = false;
    qrTimer = setInterval(pollQr, 1500);
  } catch (err) {
    setBindState(err.message || "取二维码失败", "err");
    $bindBtn.hidden = false;
  }
}

async function pollQr() {
  let data;
  try {
    const res = await authedFetch("api/account/qr");
    if (!res.ok) return;
    data = await res.json();
  } catch (_err) {
    return;
  }
  if (data.state === "scanned") {
    setBindState("已扫码，请在手机上点确认", "");
    return;
  }
  if (data.state === "ok") {
    stopQr();
    renderQrOk();
    waitReady();
    return;
  }
  if (data.state === "expired" || data.state === "error") {
    stopQr();
    resetQrBox();
    setBindState(data.message || "二维码已失效，请重新获取", "err");
    $qrImg.hidden = true;
    $qrBox.classList.add("is-empty");
    $bindBtn.hidden = false;
  }
}

async function waitReady(tries = 90) {
  for (let i = 0; i < tries; i += 1) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const res = await authedFetch("api/health");
      const info = await res.json();
      if (info.ready) {
        enter(info.root_path);
        return;
      }
    } catch (_err) {
      /* 继续等 */
    }
  }
  setBindState("账号已绑定，但设备连接超时；点「重新检查」再试一次", "err");
  $bindBtn.hidden = false;
}

if ($bindBtn) {
  $bindBtn.addEventListener("click", () => {
    if ($bindBtn.dataset.mode === "wait") {
      $bindBtn.hidden = true;
      setBindState("正在连接设备…", "");
      waitReady();
      return;
    }
    startQr();
  });
}

if ($bindLogout) {
  $bindLogout.addEventListener("click", () => logout());
}

/* ---------- 设备访问口令（填一次） ---------- */
if ($davBtn) {
  $davBtn.addEventListener("click", async () => {
    const password = $davPass.value.trim();
    if (!password) {
      $davErr.textContent = "请输入设备访问口令";
      $davErr.hidden = false;
      $davPass.focus();
      return;
    }
    $davBtn.disabled = true;
    $davBtn.textContent = "保存中…";
    $davErr.hidden = true;
    try {
      const res = await authedFetch("api/device/dav", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `保存失败（HTTP ${res.status}）`);
      }
      $davPass.value = "";
      $davBtn.textContent = "正在连接设备…";
      for (let i = 0; i < 90; i += 1) {
        await new Promise((r) => setTimeout(r, 2000));
        try {
          const hr = await authedFetch("api/health");
          const info = await hr.json();
          if (info.ready) {
            enter(info.root_path);
            return;
          }
        } catch (_err) {
          /* 继续等 */
        }
      }
      $davBtn.disabled = false;
      $davBtn.textContent = "保存并连接";
      $davErr.textContent = "口令已保存，但设备仍未连上；核对口令后再试一次";
      $davErr.hidden = false;
    } catch (err) {
      $davBtn.disabled = false;
      $davBtn.textContent = "保存并连接";
      $davErr.textContent = err.message || "保存失败";
      $davErr.hidden = false;
    }
  });
}

if ($davLogout) {
  $davLogout.addEventListener("click", () => logout());
}

/* ---------- 启动 ---------- */
(async function boot() {
  hideHostChrome();
  relayHostEvents();
  const saved = localStorage.getItem(STORE_KEY);
  if (saved) {
    try {
      const { auth: token } = JSON.parse(saved);
      if (token) {
        auth = token;
        const res = await fetch("api/health", { headers: authHeader() });
        if (res.ok) {
          await route(await res.json().catch(() => ({})));
          return;
        }
      }
    } catch (_err) {
      /* 落到登录页 */
    }
    localStorage.removeItem(STORE_KEY);
    auth = "";
  }
  showLogin("");
})();
