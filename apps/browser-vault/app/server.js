import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import * as store from './lib/store.js';
import { BrowserManager } from './lib/browser.js';
import { normalizeDomain, describeDomain, defaultLoginUrl, looksLikeUrl } from './lib/cookies.js';
import { pushPayload } from './lib/push.js';
import { screenshot, currentUrl } from './lib/cdp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 8765);
const VNC_PORT = Number(process.env.VNC_PORT || 8766);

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

const logs = [];
function log(line) {
  const text = String(line || '').trim();
  if (!text) return;
  const entry = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${text}`;
  logs.push(entry);
  while (logs.length > 400) logs.shift();
  console.log(entry);
}

const idleMinutes = Number(process.env.IDLE_TIMEOUT || 15) || 15;
const manager = new BrowserManager({
  idleMinutes,
  width: Number(process.env.SCREEN_WIDTH || 1280),
  height: Number(process.env.SCREEN_HEIGHT || 800),
  log,
});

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

function sendAuthError(res) {
  json(res, 401, { ok: false, error: 'token 无效，请带 X-Vault-Token 或 Authorization: Bearer' });
}

function tokenFromRequest(req) {
  const header = req.headers['x-vault-token'] || '';
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const cookie = String(req.headers.cookie || '').match(/(?:^|;\s*)vault_token=([^;]+)/);
  return String(header || bearer || (cookie ? decodeURIComponent(cookie[1]) : '')).trim();
}

function tokenOk(req) {
  const provided = tokenFromRequest(req);
  return !!provided && provided === store.token();
}

function hostBase(req) {
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(':')[0];
  if (!host) return `http://homeassistant.local`;
  return `http://${host}`;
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
      direct: `${hostBase(req)}:${VNC_PORT}/vnc.html?autoconnect=1&resize=scale`,
    },
    token: store.token(),
    snapshot: { rev: snapshot.rev || 0, updatedAt: snapshot.updatedAt || 0, domains: Object.keys(snapshot.domains || {}) },
    hooks: store.hooks().ids,
    idleMinutes,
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
      const result = await manager.start();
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
    if (method === 'GET') return json(res, 200, { ok: true, ids: store.hooks().ids });
    if (method === 'POST') {
      const body = await readBody(req);
      const hookId = String(body.id || body.hookId || '').trim();
      if (!hookId) return json(res, 400, { ok: false, error: 'id 必填' });
      const current = store.hooks();
      if (!current.ids.includes(hookId)) current.ids.push(hookId);
      store.saveHooks(current);
      return json(res, 200, { ok: true, ids: current.ids });
    }
    if (id && method === 'DELETE') {
      const current = store.hooks();
      current.ids = current.ids.filter((item) => item !== id);
      store.saveHooks(current);
      return json(res, 200, { ok: true, ids: current.ids });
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

function serveStatic(req, res, pathname) {
  const safe = pathname.replace(/\.\./g, '');
  let file = path.join(PUBLIC_DIR, safe === '/' ? 'index.html' : safe);
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC_DIR, 'index.html');
  res.writeHead(200, {
    'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'cache-control': 'no-cache',
  });
  fs.createReadStream(file).pipe(res);
}

/* --------------------------------- 服务 --------------------------------- */

const server = http.createServer(async (req, res) => {
  const original = req.url || '/';
  const viaIngress = /^\/(?:api\/)?hassio_ingress\/[^/]+/.test(original);
  let url = original.split('?')[0];
  url = url.replace(/^\/(?:api\/)?hassio_ingress\/[^/]+/, '');
  if (!url.startsWith('/')) url = `/${url}`;

  try {
    if (url.startsWith('/api/')) {
      // 健康检查不带 token 也放行，只回版本和运行状态；面板走 ingress 由 HA 鉴权
      const openPath = url === '/api/health';
      if (!viaIngress && !openPath) {
        if (!tokenOk(req)) return sendAuthError(res);
      }
      const segments = url.split('/').filter(Boolean).map(decodeURIComponent);
      await handleApi(req, res, segments);
      return;
    }

    // 面板同样需要口令：走 ingress 时由 HA 鉴权，直连时必须带 token
    if (!viaIngress && !tokenOk(req)) {
      const query = new URL(original, 'http://vault.local').searchParams;
      const provided = String(query.get('token') || '').trim();
      if (provided && provided === store.token()) {
        res.writeHead(302, {
          'set-cookie': `vault_token=${encodeURIComponent(provided)}; Path=/; HttpOnly; SameSite=Lax`,
          location: url,
        });
        res.end();
        return;
      }
      res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<meta charset="utf-8"><body style="font:14px/1.6 sans-serif;padding:24px">'
        + '<h3>需要口令</h3><p>在地址后加 <code>?token=...</code>，token 见面板「接口」页或 <code>/data/vault.key</code>。</p>'
        + '</body>',
      );
      return;
    }
    serveStatic(req, res, url);
  } catch (err) {
    if (!res.headersSent) json(res, 500, { ok: false, error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  log(`[app] 面板已启动 http://0.0.0.0:${PORT}`);
  log(`[app] 浏览器按需启动，空闲 ${idleMinutes} 分钟自动关闭`);
});

async function shutdown(signal) {
  log(`[app] 收到 ${signal}，保存登录态并退出`);
  await manager.stop(signal).catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 6000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

