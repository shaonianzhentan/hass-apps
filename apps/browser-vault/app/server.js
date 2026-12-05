import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

import * as store from './lib/store.js';
import { BrowserManager } from './lib/browser.js';
import { AssistantHub } from './lib/assistant.js';
import { YuanbaoDirect } from './lib/yuanbao.js';
import { normalizeDomain, describeDomain, defaultLoginUrl, looksLikeUrl } from './lib/cookies.js';
import { pushPayload } from './lib/push.js';
import { screenshot, currentUrl } from './lib/cdp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 8765);
const VNC_PORT = Number(process.env.VNC_PORT || 8766);
const NOVNC_DIR = process.env.NOVNC_DIR || '/usr/share/novnc';

function appVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}
const APP_VERSION = appVersion();

store.init();
store.token(); // 首次启动就把 token 生成好，面板和调用方都能立刻看到

function loadOptions() {
  const file = path.join(process.env.DATA_DIR || '/data', 'options.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
}
const OPTS = loadOptions();
const AUTH_USER = String(OPTS.auth_user || '').trim() || 'admin';
const CONFIG_PASS = String(OPTS.auth_pass || '').trim();

const logs = [];
function log(line) {
  const text = String(line || '').trim();
  if (!text) return;
  const entry = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${text}`;
  logs.push(entry);
  while (logs.length > 400) logs.shift();
  console.log(entry);
}

const idleMinutes = Number(OPTS.idle_timeout || process.env.IDLE_TIMEOUT || 15) || 15;
const manager = new BrowserManager({
  idleMinutes,
  width: Number(OPTS.display_width || process.env.SCREEN_WIDTH || 1280),
  height: Number(OPTS.display_height || process.env.SCREEN_HEIGHT || 800),
  log,
});

// 网页助手：元宝走「cookie + X-Uskey 直连」（不开标签页），豆包仍是一个对话一个标签页
const assistantIdle = Number(OPTS.assistant_idle_minutes || process.env.ASSISTANT_IDLE_MINUTES || 8) || 8;
const tabHub = new AssistantHub({ manager, idleMinutes: assistantIdle, log });
const yuanbaoDirect = new YuanbaoDirect({
  manager,
  idleMinutes: assistantIdle,
  log,
  dataDir: process.env.DATA_DIR || '/data',
});
const isYuanbao = (site) => String(site || 'doubao').toLowerCase() === 'yuanbao';
const assistant = {
  list: () => [...tabHub.list(), ...yuanbaoDirect.list()],
  open: (args) => (isYuanbao(args.site) ? yuanbaoDirect.open(args) : tabHub.open(args)),
  chat: (args) => (isYuanbao(args.site) ? yuanbaoDirect.chat(args) : tabHub.chat(args)),
  probe: (site) => (isYuanbao(site) ? yuanbaoDirect.probe() : tabHub.probe(site)),
  close: async (id) => (await tabHub.close(id)) || (await yuanbaoDirect.close(id)),
  shutdown: async () => {
    await tabHub.shutdown().catch(() => {});
    await yuanbaoDirect.shutdown().catch(() => {});
  },
};

/* -------------------------------- 登录鉴权 ------------------------------- */

const SESSION_COOKIE = 'vault_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const AUTH_PASS = CONFIG_PASS || store.generatedPassword();
if (!CONFIG_PASS) {
  log(`[auth] 配置页没填密码，已生成临时密码 ${AUTH_PASS}，建议去加载项「配置」页改成自己的`);
}

function clientIp(req) {
  return String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
}

// 同机（host_network 下的 127.0.0.1，只有 media_hub 在用）免登录，跨机一律要登录
function isLocal(req) {
  const ip = clientIp(req);
  return ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
}

function sessionIdOf(req) {
  const match = String(req.headers.cookie || '').match(/(?:^|;\s*)vault_session=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : '';
}

function sessionStore() {
  const value = store.sessions();
  const items = value.items || {};
  const now = Date.now();
  let changed = false;
  for (const [key, expiry] of Object.entries(items)) {
    if (!expiry || expiry < now) {
      delete items[key];
      changed = true;
    }
  }
  if (changed) store.saveSessions({ items });
  return items;
}

function issueSession() {
  const items = sessionStore();
  const id = crypto.randomBytes(24).toString('hex');
  items[id] = Date.now() + SESSION_TTL_MS;
  store.saveSessions({ items });
  return id;
}

function dropSession(req) {
  const id = sessionIdOf(req);
  if (!id) return;
  const items = sessionStore();
  delete items[id];
  store.saveSessions({ items });
}

function loggedIn(req) {
  if (isLocal(req)) return true;
  const id = sessionIdOf(req);
  if (!id) return false;
  return Boolean(sessionStore()[id]);
}

function sameSecret(given, expected) {
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  const len = Math.max(a.length, b.length, 1);
  const pa = Buffer.alloc(len);
  const pb = Buffer.alloc(len);
  a.copy(pa);
  b.copy(pb);
  return crypto.timingSafeEqual(pa, pb) && a.length === b.length;
}

const loginFails = new Map(); // ip -> { count, until }
function loginBlocked(req) {
  const state = loginFails.get(clientIp(req));
  if (!state) return false;
  if (state.until && state.until > Date.now()) return true;
  loginFails.delete(clientIp(req));
  return false;
}
function noteLoginFail(req) {
  const ip = clientIp(req);
  const state = loginFails.get(ip) || { count: 0, until: 0 };
  state.count += 1;
  if (state.count >= 5) {
    state.until = Date.now() + 5 * 60 * 1000;
    state.count = 0;
  }
  loginFails.set(ip, state);
}
function clearLoginFail(req) {
  loginFails.delete(clientIp(req));
}

/* -------------------------------- 工具函数 ------------------------------- */

function json(res, code, payload) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) reject(new Error('请求体过大'));
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('JSON 解析失败'));
      }
    });
    req.on('error', reject);
  });
}

// 不鉴权：token 仅保留为面板展示的标识，不再参与访问控制

// 面板页面可能是直开端口，也可能挂在 HA 的 ingress 前缀下，画面地址要跟着走
function ingressPrefix(req) {
  const match = String(req.url || '').match(/^\/(?:api\/)?hassio_ingress\/[^/]+/);
  return match ? match[0] : '';
}

// 统一吃掉重复斜杠与 ingress 前缀；noVNC 拼 ws 地址时可能产生 //vnc/websocket
function normalizePath(raw) {
  let url = String(raw || '/').split('?')[0];
  url = url.replace(/\/{2,}/g, '/');
  url = url.replace(/^\/(?:api\/)?hassio_ingress\/[^/]+/, '');
  if (!url.startsWith('/')) url = `/${url}`;
  return url;
}

function siteState(site) {
  const domain = normalizeDomain(site.domain);
  const cached = manager.cached(domain);
  return {
    domain,
    loginUrl: site.loginUrl || defaultLoginUrl(domain),
    addedAt: site.addedAt || 0,
    status: {
      cookieCount: cached.cookieCount || 0,
      loggedIn: cached.loggedIn ?? null,
      updatedAt: store.snapshot().updatedAt || 0,
      rev: store.snapshot().rev || 0,
    },
  };
}

function state(req) {
  const snapshot = store.snapshot();
  return {
    ok: true,
    appVersion: APP_VERSION,
    sites: store.sites().items.map(siteState),
    browser: manager.status(),
    ports: { api: PORT, vnc: VNC_PORT },
    novnc: {
      // 画面通过面板自己的 /vnc 反代走，带登录态，端口 8766 不再对外暴露
      // path 不带前导斜杠，避免 noVNC 拼出 //vnc/websocket
      direct: (() => {
        const prefix = ingressPrefix(req);
        const wsPath = `${prefix ? `${prefix.replace(/^\//, '')}/` : ''}vnc/websocket`;
        return `${prefix}/vnc/vnc.html?autoconnect=1&resize=scale&path=${encodeURIComponent(wsPath)}`;
      })(),
    },
    token: store.token(),
    snapshot: { rev: snapshot.rev || 0, updatedAt: snapshot.updatedAt || 0, domains: Object.keys(snapshot.domains || {}) },
    hooks: store.hooks().ids,
    idleMinutes,
    assistant: { idleMinutes: assistantIdle, sessions: assistant.list() },
    host: os.hostname(),
  };
}

/* --------------------------------- 路由 --------------------------------- */

async function handleApi(req, res, segments) {
  const method = req.method || 'GET';
  const [, resource, id] = segments;
  const query = new URL(req.url || '/', 'http://vault.local').searchParams;
  const domainParam = () => normalizeDomain(query.get('domain') || id || '');

  if (resource === 'health' && method === 'GET') {
    return json(res, 200, { ok: true, appVersion: APP_VERSION, browser: manager.status() });
  }

  if (resource === 'login' && method === 'POST') {
    const body = await readBody(req);
    const user = String(body.username || '').trim();
    const pass = String(body.password || '');
    if (loginBlocked(req)) {
      return json(res, 429, { ok: false, error: '尝试次数过多，请 5 分钟后再试' });
    }
    if (!user || !pass) return json(res, 400, { ok: false, error: '请输入账号和密码' });
    if (!sameSecret(user, AUTH_USER) || !sameSecret(pass, AUTH_PASS)) {
      noteLoginFail(req);
      return json(res, 401, { ok: false, error: '账号或密码不对' });
    }
    clearLoginFail(req);
    const id = issueSession();
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': `${SESSION_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    });
    res.end(JSON.stringify({ ok: true, user: AUTH_USER }));
    return;
  }

  if (resource === 'logout' && method === 'POST') {
    dropSession(req);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (resource === 'session' && method === 'GET') {
    return json(res, 200, { ok: true, user: loggedIn(req) ? AUTH_USER : '' });
  }

  if (resource === 'state' && method === 'GET') return json(res, 200, state(req));

  if (resource === 'logs') {
    if (method === 'GET') return json(res, 200, { ok: true, logs });
    if (method === 'DELETE') {
      logs.length = 0;
      return json(res, 200, { ok: true });
    }
  }

  if (resource === 'token' && id === 'reset' && method === 'POST') {
    const token = store.resetToken();
    return json(res, 200, { ok: true, token });
  }

  if (resource === 'browser') {
    if (id === 'start' && method === 'POST') {
      manager.touch();
      // 不指定就开第一个站点（网易云），免得开出来是个空标签或上次残留的页面
      let target = '';
      try {
        const body = await readBody(req);
        target = String(body.url || body.domain || '').trim();
      } catch {
        /* 没 body 就用默认站点 */
      }
      if (!target) target = store.sites().items[0]?.loginUrl || '';
      const result = await manager.start(target);
      return json(res, result.ok ? 200 : 500, result);
    }
    if (id === 'stop' && method === 'POST') return json(res, 200, await manager.stop('面板手动关闭'));
    if (id === 'status' && method === 'GET') return json(res, 200, { ok: true, ...manager.status() });
    if (id === 'screenshot' && method === 'GET') {
      try {
        const data = await screenshot();
        return json(res, 200, { ok: true, image: `data:image/png;base64,${data}` });
      } catch (err) {
        return json(res, 503, { ok: false, error: err.message });
      }
    }
  }

  if (resource === 'open' && method === 'POST') {
    const body = await readBody(req);
    const target = body.domain || body.url || body.target;
    try {
      const result = await manager.open(target);
      return json(res, 200, result);
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  if (resource === 'sites') {
    if (method === 'GET') return json(res, 200, { ok: true, sites: store.sites().items.map(siteState) });
    if (method === 'POST' && !id) {
      const body = await readBody(req);
      const domain = normalizeDomain(body.domain || body.url || '');
      if (!domain || !domain.includes('.')) return json(res, 400, { ok: false, error: '域名不合法' });
      const current = store.sites();
      if (current.items.some((item) => normalizeDomain(item.domain) === domain)) {
        return json(res, 400, { ok: false, error: '该站点已存在' });
      }
      const site = {
        domain,
        loginUrl: String(body.loginUrl || '').trim() || defaultLoginUrl(domain),
        addedAt: Date.now(),
      };
      current.items.push(site);
      store.saveSites(current);
      return json(res, 200, { ok: true, site: siteState(site) });
    }
    if (id && method === 'DELETE') {
      const domain = normalizeDomain(id);
      const current = store.sites();
      const index = current.items.findIndex((item) => normalizeDomain(item.domain) === domain);
      if (index < 0) return json(res, 404, { ok: false, error: '站点不存在' });
      current.items.splice(index, 1);
      store.saveSites(current);
      return json(res, 200, { ok: true });
    }
    if (id && method === 'PUT') {
      const domain = normalizeDomain(id);
      const body = await readBody(req);
      const current = store.sites();
      const site = current.items.find((item) => normalizeDomain(item.domain) === domain);
      if (!site) return json(res, 404, { ok: false, error: '站点不存在' });
      if (body.loginUrl !== undefined) site.loginUrl = String(body.loginUrl).trim() || defaultLoginUrl(domain);
      store.saveSites(current);
      return json(res, 200, { ok: true, site: siteState(site) });
    }
  }

  if (resource === 'cookie-header' && method === 'GET') {
    const domain = domainParam();
    if (!domain) return json(res, 400, { ok: false, error: 'domain 必填' });
    const detail = manager.running ? await liveDetail(domain) : manager.cached(domain);
    return json(res, 200, {
      ok: true,
      domain,
      cookie_header: detail.cookieHeader || '',
      cookie_count: detail.cookieCount || 0,
      logged_in: detail.loggedIn ?? null,
      rev: store.snapshot().rev || 0,
      updated_at: store.snapshot().updatedAt || 0,
      source: manager.running ? 'live' : 'snapshot',
    });
  }

  if (resource === 'cookies' && method === 'GET') {
    const domain = domainParam();
    if (!domain) return json(res, 400, { ok: false, error: 'domain 必填' });
    const detail = manager.running ? await liveDetail(domain) : manager.cached(domain);
    const snapshot = store.snapshot();
    const cookies = (snapshot.cookies || []).filter((cookie) => (detail.names || []).includes(cookie.name));
    return json(res, 200, { ok: true, domain, ...detail, cookies, rev: snapshot.rev || 0 });
  }

  if (resource === 'check' && method === 'GET') {
    const domain = domainParam();
    if (!domain) return json(res, 400, { ok: false, error: 'domain 必填' });
    const detail = manager.running ? await liveDetail(domain) : manager.cached(domain);
    return json(res, 200, {
      ok: true,
      domain,
      logged_in: detail.loggedIn ?? null,
      cookie_count: detail.cookieCount || 0,
      browser_running: manager.running,
    });
  }

  if (resource === 'snapshot') {
    if (method === 'GET') {
      const snapshot = store.snapshot();
      return json(res, 200, { ok: true, rev: snapshot.rev || 0, updatedAt: snapshot.updatedAt || 0, domains: snapshot.domains || {} });
    }
    if (method === 'POST') {
      const result = await manager.exportSnapshot({ push: true }).catch((err) => ({ ok: false, error: err.message }));
      return json(res, result.ok ? 200 : 400, result);
    }
  }

  if (resource === 'hooks') {
    if (method === 'GET') {
      const current = store.hooks();
      return json(res, 200, { ok: true, ids: current.ids, entries: current.entries });
    }
    if (method === 'POST') {
      const body = await readBody(req);
      const hookId = String(body.id || body.hookId || '').trim();
      if (!hookId) return json(res, 400, { ok: false, error: 'id 必填' });
      const app = String(body.app || '').trim();
      const domains = Array.isArray(body.domains)
        ? [...new Set(body.domains.map((item) => normalizeDomain(item)).filter(Boolean))]
        : [];
      const current = store.hooks();
      // 同一个集成换 id 再登记时，把它的旧目标摘掉，避免目标越积越多
      const kept = app
        ? current.entries.filter((entry) => entry.app !== app || entry.id === hookId)
        : current.entries.filter((entry) => entry.id !== hookId);
      kept.push({ id: hookId, app, domains });
      store.saveHooks({ entries: kept });
      return json(res, 200, { ok: true, ids: kept.map((entry) => entry.id), entries: kept });
    }
    if (id && method === 'DELETE') {
      const current = store.hooks();
      const kept = current.entries.filter((entry) => entry.id !== id);
      store.saveHooks({ entries: kept });
      return json(res, 200, { ok: true, ids: kept.map((entry) => entry.id) });
    }
  }

  if (resource === 'push' && method === 'POST') {
    const body = await readBody(req);
    const snapshot = store.snapshot();
    if (body.domain) {
      const domain = normalizeDomain(body.domain);
      const detail = snapshot.domains?.[domain] || manager.cached(domain);
      const result = await pushPayload({
        domain,
        cookie_header: detail.cookieHeader || '',
        cookies: [],
        logged_in: detail.loggedIn ?? null,
        rev: snapshot.rev || 0,
        updated_at: snapshot.updatedAt || 0,
      }, log);
      return json(res, 200, { ok: true, ...result });
    }
    return json(res, 400, { ok: false, error: 'domain 必填' });
  }

  if (resource === 'open-url' && method === 'POST') {
    const body = await readBody(req);
    const target = String(body.url || '').trim();
    if (!looksLikeUrl(target)) return json(res, 400, { ok: false, error: '网址不合法' });
    try {
      return json(res, 200, await manager.open(target));
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  if (resource === 'current-url' && method === 'GET') {
    try {
      return json(res, 200, { ok: true, url: await currentUrl() });
    } catch (err) {
      return json(res, 503, { ok: false, error: err.message });
    }
  }

  if (resource === 'assistant') {
    if (id === 'sessions' && method === 'GET') {
      return json(res, 200, { ok: true, idleMinutes: assistantIdle, sessions: assistant.list() });
    }
    if (id === 'session' && method === 'POST') {
      const body = await readBody(req);
      try {
        const session = await assistant.open({
          site: String(body.site || 'doubao'),
          conversationId: String(body.conversation_id || body.conversationId || 'default'),
        });
        return json(res, 200, { ok: true, session: session.id, target_id: session.targetId, site: session.site.site });
      } catch (err) {
        log(`[assistant] 开会话失败：${err.message}`);
        return json(res, 502, { ok: false, error: err.message });
      }
    }
    if (id === 'session' && method === 'DELETE' && segments[3]) {
      const closed = await assistant.close(decodeURIComponent(segments[3]));
      return json(res, closed ? 200 : 404, { ok: closed });
    }
    if (id === 'chat' && method === 'POST') {
      const body = await readBody(req);
      const text = String(body.text || '').trim();
      if (!text) return json(res, 400, { ok: false, error: 'text 必填' });
      const wantsStream = body.stream === true || String(req.headers.accept || '').includes('text/event-stream');
      const chatArgs = {
        site: String(body.site || 'doubao'),
        conversationId: String(body.conversation_id || body.conversationId || 'default'),
        text,
        prompt: String(body.prompt || ''),
        timeout: Number(body.timeout || 45000),
      };

      if (wantsStream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        const send = (event, data) => {
          try {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
          } catch {
            /* 客户端断开就算了 */
          }
        };
        // 浏览器首次出字可能十几秒，定期打点防止代理掐断
        const heartbeat = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            /* ignore */
          }
        }, 15000);
        if (heartbeat.unref) heartbeat.unref();
        try {
          const result = await assistant.chat({ ...chatArgs, onDelta: (delta) => send('delta', { text: delta }) });
          send('done', { reply: result.reply, session: result.session });
        } catch (err) {
          log(`[assistant] 流式对话失败：${err.message}`);
          send('error', { error: err.message });
        } finally {
          clearInterval(heartbeat);
        }
        res.end();
        return;
      }

      try {
        const result = await assistant.chat(chatArgs);
        return json(res, 200, { ok: true, ...result });
      } catch (err) {
        log(`[assistant] 对话失败：${err.message}`);
        return json(res, 502, { ok: false, error: err.message });
      }
    }
    if (id === 'refresh' && method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      if (!isYuanbao(body.site)) {
        return json(res, 400, { ok: false, error: '只有元宝需要刷新凭据' });
      }
      try {
        const cred = await yuanbaoDirect.refresh();
        return json(res, 200, { ok: true, uskey_chars: cred.uskey.length });
      } catch (err) {
        log(`[assistant] 刷新元宝凭据失败：${err.message}`);
        return json(res, 502, { ok: false, error: err.message });
      }
    }
    if (id === 'probe' && method === 'GET') {
      try {
        const detail = await assistant.probe(String(query.get('site') || 'doubao'));
        return json(res, 200, { ok: true, detail });
      } catch (err) {
        return json(res, 502, { ok: false, error: err.message });
      }
    }
  }

  return json(res, 404, { ok: false, error: '接口不存在' });
}

async function liveDetail(domain) {
  const { getAllCookies } = await import('./lib/cdp.js');
  const cookies = await getAllCookies();
  return describeDomain(domain, cookies);
}

/* --------------------------------- 静态页 -------------------------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveFile(res, file) {
  res.writeHead(200, {
    'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-cache',
  });
  fs.createReadStream(file).pipe(res);
}

function serveLogin(res, status = 200) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  fs.createReadStream(path.join(PUBLIC_DIR, 'login.html')).pipe(res);
}

function serveStatic(req, res, pathname) {
  const safe = pathname.replace(/\.\./g, '');
  let file = path.join(PUBLIC_DIR, safe === '/' ? 'index.html' : safe);
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC_DIR, 'index.html');
  serveFile(res, file);
}

/* ------------------------------ 画面反代 -------------------------------- */

async function proxyVnc(req, res, url) {
  // noVNC 页面与静态资源直接从容器里的 noVNC 目录读，先给页面，再谈启动
  // （不依赖 websockify 的 --web，它对 `/`、`/vnc` 会直接回 404）
  const isPage = url === '/vnc' || url === '/vnc/' || url.endsWith('/vnc.html');
  if (req.method === 'GET' && !url.endsWith('/websocket')) {
    let rel = url.replace(/^\/vnc/, '') || '/vnc.html';
    if (rel === '/' || rel === '') rel = '/vnc.html';
    const file = path.join(NOVNC_DIR, rel);
    if (!file.startsWith(NOVNC_DIR)) {
      res.writeHead(403);
      return res.end();
    }
    try {
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        // 打开画面页就顺手把浏览器拉起来，别让用户再多点一次
        if (isPage && !manager.status().running) {
          manager.start(store.sites().items[0]?.loginUrl || '').catch((err) => log(`[vnc] 自动启动浏览器失败：${err.message}`));
        }
        return serveFile(res, file);
      }
      log(`[vnc] 本机没有 ${rel}，回落到上游`);
    } catch (err) {
      log(`[vnc] 读 ${rel} 失败：${err.message}`);
    }
  }

  if (!manager.status().running) {
    res.writeHead(503, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<meta charset="utf-8"><body style="font:14px/1.7 system-ui;padding:24px">浏览器没起来，去面板「日志」看最后几行。</body>');
    return;
  }

  // /vnc、/vnc/ 这类没带文件名的请求，一律当 noVNC 首页；否则 websockify 只会回 404
  let upstreamPath = url.replace(/^\/vnc/, '') || '/vnc.html';
  if (upstreamPath === '/' || upstreamPath === '') upstreamPath = '/vnc.html';
  if (!upstreamPath.startsWith('/')) upstreamPath = `/${upstreamPath}`;
  const headers = { ...req.headers, host: `127.0.0.1:${VNC_PORT}` };
  delete headers.cookie;
  const upstream = http.request(
    { host: '127.0.0.1', port: VNC_PORT, path: upstreamPath, method: req.method, headers },
    (reply) => {
      res.writeHead(reply.statusCode || 502, reply.headers);
      reply.pipe(res);
    },
  );
  upstream.on('error', (err) => {
    log(`[vnc] 页面反代失败：${err.message}`);
    if (!res.headersSent) json(res, 502, { ok: false, error: '画面服务不可用' });
  });
  req.pipe(upstream);
}

/* --------------------------------- 服务 --------------------------------- */

const server = http.createServer(async (req, res) => {
  const original = req.url || '/';
  const viaIngress = /^\/(?:api\/)?hassio_ingress\/[^/]+/.test(original);
  const url = normalizePath(original);

  try {
    if (url.startsWith('/api/')) {
      const isOpen = url === '/api/health' || url === '/api/login';
      if (!isOpen && !loggedIn(req)) {
        return json(res, 401, { ok: false, error: '未登录或登录已失效' });
      }
      const segments = url.split('/').filter(Boolean).map(decodeURIComponent);
      await handleApi(req, res, segments);
      return;
    }

    if (!loggedIn(req)) {
      // 登录页自身、样式表放行；其余一律回登录页
      if (url === '/login' || url === '/login.html' || url === '/style.css') {
        if (url === '/style.css') return serveFile(res, path.join(PUBLIC_DIR, 'style.css'));
        return serveLogin(res);
      }
      return serveLogin(res);
    }

    if (url.startsWith('/vnc/')) return await proxyVnc(req, res, url);
    serveStatic(req, res, url);
  } catch (err) {
    if (!res.headersSent) json(res, 500, { ok: false, error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  log(`[app] 面板已启动 http://0.0.0.0:${PORT}（账号 ${AUTH_USER}，密码在加载项「配置」页）`);
  log(`[app] 浏览器按需启动，空闲 ${idleMinutes} 分钟自动关闭`);
  const vncHtml = path.join(NOVNC_DIR, 'vnc.html');
  log(`[app] noVNC 目录 ${NOVNC_DIR}：${fs.existsSync(vncHtml) ? '正常' : '找不到 vnc.html，画面页会回落上游'}`);
});

/* --------------------------- 画面 WebSocket 反代 -------------------------- */

const vncWss = new WebSocketServer({
  noServer: true,
  perMessageDeflate: false,
  handleProtocols: (protocols) => (protocols.has('binary') ? 'binary' : [...protocols][0]),
});

server.on('upgrade', (req, socket, head) => {
  let url = normalizePath(req.url);
  if (!url.startsWith('/vnc/') && url !== '/websockify' && url !== '/vnc') {
    log(`[vnc] 拒绝未知 WebSocket 路径 ${String(req.url || '')}`);
    socket.destroy();
    return;
  }
  if (!loggedIn(req)) {
    log('[vnc] WebSocket 未登录，已拒绝');
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  if (!manager.status().running) {
    log('[vnc] 浏览器未运行，WebSocket 已拒绝');
    socket.destroy();
    return;
  }
  vncWss.handleUpgrade(req, socket, head, (client) => {
    const upstream = new WebSocket(`ws://127.0.0.1:${VNC_PORT}/websockify`, { perMessageDeflate: false });
    const pending = [];
    let ready = false;
    client.on('message', (data, isBinary) => {
      if (ready) upstream.send(data, { binary: isBinary });
      else pending.push([data, isBinary]);
    });
    upstream.on('open', () => {
      ready = true;
      while (pending.length) {
        const [data, isBinary] = pending.shift();
        upstream.send(data, { binary: isBinary });
      }
    });
    upstream.on('message', (data, isBinary) => {
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
    });
    const closeBoth = () => {
      try { client.close(); } catch { /* 已关闭 */ }
      try { upstream.close(); } catch { /* 已关闭 */ }
    };
    upstream.on('close', closeBoth);
    upstream.on('error', closeBoth);
    client.on('close', closeBoth);
    client.on('error', closeBoth);
  });
});

async function shutdown(signal) {
  log(`[app] 收到 ${signal}，保存登录态并退出`);
  await assistant.shutdown().catch(() => {});
  await manager.stop(signal).catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 6000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

