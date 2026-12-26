/**
 * Home Assistant 自定义面板（panel_custom，embed_iframe: false）。
 *
 * 与 index.html 那条入口的区别只有"壳"：
 *   - 这条由 HA 直接加载成一个普通元素，页面上没有 iframe，也没有 HA 自己的
 *     顶栏——整页归面板，窄屏下的侧边栏也由面板自己开。
 *   - 组件本身（xiaomi-nas-panel）和它里面的预览、压缩包、上传等等
 *     一行没改，只是把数据源换成加载项 8109 的绝对地址。
 *
 * 注册示例（configuration.yaml，地址换成你的 HA 主机）：
 *   panel_custom:
 *     - name: xiaomi-nas-app
 *       url_path: xiaomi-nas
 *       sidebar_title: 小米 NAS
 *       sidebar_icon: mdi:nas
 *       module_url: http://<HA地址>:8109/static/panel.js
 *       embed_iframe: false
 *       trust_external_script: true
 *       require_admin: true
 */
import "./xiaomi-nas.js";
import { MDI } from "./modules/mdi-icons.js";

/** 面板脚本由加载项自己提供，所以 origin 就是加载项地址。 */
const API_BASE = new URL(import.meta.url).origin;
const STORE_KEY = "xiaomi-nas-auth";

/* ---------- 轻量 <xiaomi-nas-icon>：这个页面不依赖 HA 前端 ---------- */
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
    const d = MDI[name] || MDI.file || "";
    this.innerHTML = `<svg viewBox="0 0 24 24" width="100%" height="100%" aria-hidden="true" focusable="false"><path d="${d}"></path></svg>`;
  }
}
if (!customElements.get("xiaomi-nas-icon")) {
  customElements.define("xiaomi-nas-icon", HaIconLite);
}

const STYLE = `
:host {
  display: block; height: 100%; background: var(--primary-background-color, #fafafa);
  color: var(--primary-text-color, #212121);
}
.wrap { height: 100%; display: flex; flex-direction: column; }
#app { flex: 1; min-height: 0; display: flex; flex-direction: column; }
#app > xiaomi-nas-panel { flex: 1; min-width: 0; min-height: 0; display: block; }
[hidden] { display: none !important; }
.login { flex: 1; display: grid; place-items: center; padding: 24px; }
.card {
  width: min(360px, 100%); box-sizing: border-box; padding: 28px 24px 22px;
  border-radius: 16px; background: var(--card-background-color, #fff);
  box-shadow: 0 10px 34px rgba(0,0,0,.12); border: 1px solid rgba(0,0,0,.06);
}
.card h1 { margin: 0 0 4px; font-size: 20px; font-weight: 650; }
.card p { margin: 0 0 18px; font-size: 13px; color: var(--secondary-text-color, #727272); }
label { display: block; font-size: 12px; color: var(--secondary-text-color, #727272); margin: 12px 0 6px; }
input {
  width: 100%; box-sizing: border-box; height: 40px; padding: 0 12px;
  border-radius: 10px; border: 1px solid rgba(0,0,0,.16);
  background: var(--primary-background-color, #fff); color: inherit; font: inherit;
}
input:focus { outline: 2px solid var(--primary-color, #03a9f4); outline-offset: -1px; border-color: transparent; }
button {
  width: 100%; height: 42px; margin-top: 20px; border: 0; border-radius: 10px;
  font: inherit; font-weight: 600; color: #fff; cursor: pointer;
  background: var(--primary-color, #03a9f4);
}
button:disabled { opacity: .55; cursor: default; }
.err { margin-top: 12px; font-size: 12px; color: #d33; }
`;

class HaNasPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._narrow = false;
    this._hass = null;
  }

  set hass(value) {
    this._hass = value;
    if (this._host) this._host.hass = this._hostHass();
  }

  set narrow(value) {
    this._narrow = Boolean(value);
    if (this._host) this._host.narrow = this._narrow;
  }

  set panel(value) {
    this._panel = value;
    if (this._host) this._host.panel = value;
  }

  set route(value) {
    this._route = value;
    if (this._host) this._host.route = value;
  }

  connectedCallback() {
    if (this._built) return;
    this._built = true;
    this.shadowRoot.innerHTML = `
      <style>${STYLE}</style>
      <div class="wrap">
        <div class="login" id="login" hidden>
          <form class="card" id="form">
            <h1>小米 NAS</h1>
            <p>输入加载项里设置的面板账号密码</p>
            <label for="user">账号</label>
            <input id="user" autocomplete="username" value="admin">
            <label for="pass">密码</label>
            <input id="pass" type="password" autocomplete="current-password">
            <button id="submit" type="submit">登录</button>
            <div class="err" id="err" hidden></div>
          </form>
        </div>
        <div id="app" hidden></div>
      </div>`;
    this.shadowRoot.getElementById("form").addEventListener("submit", (event) => {
      event.preventDefault();
      this._login();
    });
    this._boot();
  }

  /* ---------- 认证：还是加载项自己的 Basic，凭据存本地 ---------- */
  _b64(text) {
    const bytes = new TextEncoder().encode(text);
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  _fetchWithAuth(path, init = {}) {
    const headers = new Headers(init.headers || {});
    if (this._auth) headers.set("Authorization", `Basic ${this._auth}`);
    return fetch(path, { ...init, headers }).then((res) => {
      if (res.status === 401) {
        this._logout("登录已失效，请重新登录");
        throw new Error("登录已失效，请重新登录");
      }
      return res;
    });
  }

  /**
   * 组件要的 hass 是 HA 那份，只覆盖取数据相关的三个字段。
   * 用 Object.create 而不是展开，是因为 hass 是类实例（getter / 内部字段），
   * 展开会丢属性；原型链保证 dockedSidebar、kioskMode、states 这些照旧可读。
   */
  _hostHass(rootPath) {
    const base = this._hass || {};
    const host = Object.create(base);
    host.rootPath = rootPath || this._rootPath || "/pool0/data";
    host.apiBase = API_BASE;
    host.fetchWithAuth = (path, init) => this._fetchWithAuth(path, init);
    return host;
  }

  _showLogin(message) {
    this.shadowRoot.getElementById("app").hidden = true;
    this.shadowRoot.getElementById("login").hidden = false;
    const err = this.shadowRoot.getElementById("err");
    err.textContent = message || "";
    err.hidden = !message;
    this.shadowRoot.getElementById("pass").focus();
  }

  _logout(message) {
    this._auth = "";
    localStorage.removeItem(STORE_KEY);
    const app = this.shadowRoot.getElementById("app");
    app.innerHTML = "";
    app.hidden = true;
    this._host = null;
    this._setupShown = false;
    this._showLogin(message || "");
  }

  async _login() {
    const user = this.shadowRoot.getElementById("user").value.trim() || "admin";
    const pass = this.shadowRoot.getElementById("pass").value;
    const button = this.shadowRoot.getElementById("submit");
    button.disabled = true;
    button.textContent = "登录中…";
    const candidate = this._b64(`${user}:${pass}`);
    try {
      const res = await fetch(`${API_BASE}/api/health`, {
        headers: { Authorization: `Basic ${candidate}` },
      });
      if (res.status === 401) throw new Error("账号或密码不对");
      if (!res.ok) throw new Error(`服务异常（HTTP ${res.status}）`);
      this._auth = candidate;
      localStorage.setItem(STORE_KEY, candidate);
      this._enter(await res.json().catch(() => ({})));
    } catch (err) {
      this._showLogin(err.message || "登录失败");
    } finally {
      button.disabled = false;
      button.textContent = "登录";
    }
  }

  async _boot() {
    const saved = localStorage.getItem(STORE_KEY);
    if (saved) {
      this._auth = saved;
      try {
        const res = await fetch(`${API_BASE}/api/health`, {
          headers: { Authorization: `Basic ${saved}` },
        });
        if (res.ok) {
          this._enter(await res.json().catch(() => ({})));
          return;
        }
      } catch (_err) {
        /* 落到登录页 */
      }
      this._auth = "";
      localStorage.removeItem(STORE_KEY);
    }
    this._showLogin("");
  }

  /* ---------- 进入文件管理器 ---------- */
  _enter(info) {
    if (!info || info.ready !== true) {
      // 还没就绪（没绑定 / 没连上）：直接把 iframe 版那条入口摆出来，
      // 扫码、口令、等待全在那边，避免这里复制一套同样的流程。
      this._showSetup(info);
      return;
    }
    this.shadowRoot.getElementById("login").hidden = true;
    const app = this.shadowRoot.getElementById("app");
    app.hidden = false;
    if (this._host) {
      this._host.hass = this._hostHass(info.root_path);
      return;
    }
    const host = document.createElement("xiaomi-nas-panel");
    host.hass = this._hostHass(info.root_path);
    host.narrow = this._narrow;
    if (this._panel) host.panel = this._panel;
    if (this._route) host.route = this._route;
    app.appendChild(host);
    this._host = host;
  }

  /** 未就绪时给一个明确入口：打开加载项自己的设置页（扫码 / 口令）。 */
  _showSetup(info) {
    this.shadowRoot.getElementById("login").hidden = true;
    const app = this.shadowRoot.getElementById("app");
    app.hidden = false;
    if (this._setupShown) return;
    this._setupShown = true;
    const reason = info && info.error ? `（${info.error}）` : "";
    app.innerHTML = `
      <div class="login"><div class="card">
        <h1>还没连上设备${reason}</h1>
        <p>先完成绑定小米账号或填写设备访问口令，回来后刷新这一页即可。</p>
        <a href="${API_BASE}/" target="_blank" rel="noopener">
          <button type="button">打开绑定页</button>
        </a>
      </div></div>`;
  }
}

if (!customElements.get("xiaomi-nas-app")) {
  customElements.define("xiaomi-nas-app", HaNasPanel);
}
