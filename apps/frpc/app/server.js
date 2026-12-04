import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as store from './lib/store.js';
import { Manager } from './lib/manager.js';
import * as versions from './lib/versions.js';
import { PROXY_TYPES, proxyType } from './lib/schema.js';
import { parseConfig, renderConfig } from './lib/toml.js';
import { validate } from './lib/validate.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 8099);

function appVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}
const APP_VERSION = appVersion();

store.init();
let data = store.load();
const manager = new Manager(() => data);

/* ------------------------------ 工具函数 ------------------------------ */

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
      if (raw.length > 2 * 1024 * 1024) reject(new Error('请求体过大'));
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

function persist(next) {
  if (next) data = next;
  store.save(data);
}

function sanitizeProxy(input, existing = {}) {
  const type = input.type || existing.type || 'tcp';
  const out = {
    id: existing.id || store.newId('p'),
    name: String(input.name ?? existing.name ?? '').trim(),
    type,
    enabled: input.enabled ?? existing.enabled ?? true,
  };
  for (const field of proxyType(type).fields) {
    const value = input[field.key];
    if (value === undefined) {
      if (existing[field.key] !== undefined) out[field.key] = existing[field.key];
      continue;
    }
    if (field.type === 'number') {
      if (value === '' || value === null) continue;
      const n = Number(value);
      if (Number.isFinite(n)) out[field.key] = n;
    } else if (field.type === 'bool') {
      out[field.key] = !!value;
    } else {
      out[field.key] = value;
    }
  }
  return out;
}

function buildServer(input, existing) {
  const base = existing || store.DEFAULTS.server;
  const src = input || {};
  const pick = (key, fallback) => (src[key] !== undefined ? src[key] : base[key] !== undefined ? base[key] : fallback);
  return {
    serverAddr: String(pick('serverAddr', '')).trim(),
    serverPort: Number(pick('serverPort', 7000)) || 7000,
    authMethod: pick('authMethod', 'token'),
    token: pick('token', ''),
    tls: pick('tls', true) !== false,
    protocol: pick('protocol', 'tcp') || 'tcp',
    proxyURL: String(pick('proxyURL', '') || '').trim(),
    user: String(pick('user', '') || '').trim(),
    format: pick('format', 'toml') === 'ini' ? 'ini' : 'toml',
    raw: String(pick('raw', '') || ''),
  };
}

function publicState() {
  const snap = manager.snapshot();
  const status = snap.status && snap.status.ok ? snap.status.proxies : {};
  const bin = versions.resolve(data.settings.frpcVersion);
  return {
    appVersion: APP_VERSION,
    settings: { ...data.settings },
    server: data.server,
    proxies: data.proxies,
    runtime: {
      running: snap.running,
      pid: snap.pid,
      startedAt: snap.startedAt,
      exitCode: snap.exitCode,
      error: snap.error,
      version: snap.version,
      apiOk: !!(snap.status && snap.status.ok),
      apiError: snap.status ? snap.status.error : '',
      statusAt: snap.status ? snap.status.at : 0,
    },
    proxyStatus: status,
    validation: validate(data),
    configPreview: renderConfig(data, data.settings.adminPort, data.settings.logLevel),
    meta: { proxyTypes: PROXY_TYPES },
    versions: {
      current: data.settings.frpcVersion,
      builtin: versions.builtin().version,
      resolved: bin,
      installed: versions.installed(),
      arch: versions.archName(),
    },
  };
}

/* ------------------------------- 路由 ------------------------------- */

async function handleApi(req, res, segments) {
  const method = req.method || 'GET';
  const [, resource, id] = segments;

  if (resource === 'state' && method === 'GET') {
    if (manager.snapshot().running) await manager.pollStatus();
    return json(res, 200, publicState());
  }

  if (resource === 'logs') {
    if (method === 'GET') return json(res, 200, { ok: true, logs: manager.logsFor(), running: manager.snapshot().running });
    if (method === 'DELETE') {
      manager.clearLogs();
      return json(res, 200, { ok: true });
    }
  }

  if (resource === 'server' && method === 'PUT' && !id) {
    const body = await readBody(req);
    data.server = buildServer(body, data.server);
    persist();
    const check = validate(data);
    // 配置不完整时不下发，正在跑的 frpc 保持原样
    if (manager.snapshot().running && check.ok) await manager.reload();
    return json(res, 200, { ok: true, server: data.server, validation: check });
  }

  if (resource === 'server' && id === 'action' && method === 'POST') {
    const { action } = await readBody(req);
    if (action === 'start') {
      const res1 = manager.start();
      return json(res, res1.ok ? 200 : 400, { ...res1 });
    }
    if (action === 'stop') return json(res, 200, { ok: true, ...(await manager.stop()) });
    if (action === 'restart') {
      const check = validate(data);
      if (!check.ok) return json(res, 400, { ok: false, error: check.problems[0], problems: check.problems });
      return json(res, 200, { ok: true, ...(await manager.restart()) });
    }
    if (action === 'reload') {
      const check = validate(data);
      if (!check.ok) return json(res, 400, { ok: false, error: check.problems[0], problems: check.problems });
      return json(res, 200, { ok: true, ...(await manager.reload()) });
    }
    return json(res, 400, { ok: false, error: '未知操作' });
  }

  if (resource === 'proxies') {
    if (id === 'bulk' && method === 'POST') {
      const body = await readBody(req);
      const incoming = Array.isArray(body.proxies) ? body.proxies : [];
      const names = new Set();
      const next = [];
      for (const item of incoming) {
        const proxy = sanitizeProxy(item);
        if (!proxy.name) continue;
        if (names.has(proxy.name)) proxy.name = `${proxy.name}-${next.length + 1}`;
        names.add(proxy.name);
        next.push(proxy);
      }
      data.proxies = next;
      persist();
      if (manager.snapshot().running) await manager.reload();
      return json(res, 200, { ok: true, count: next.length });
    }
    if (method === 'POST' && !id) {
      const body = await readBody(req);
      if (!body.name) return json(res, 400, { ok: false, error: '代理名称必填' });
      if (data.proxies.some((p) => p.name === body.name)) return json(res, 400, { ok: false, error: '代理名称重复' });
      const proxy = sanitizeProxy(body);
      data.proxies.push(proxy);
      persist();
      if (manager.snapshot().running) await manager.reload();
      return json(res, 200, { ok: true, proxy });
    }
    if (id) {
      const idx = data.proxies.findIndex((p) => p.id === id || p.name === id);
      if (idx < 0) return json(res, 404, { ok: false, error: '代理不存在' });
      if (method === 'PUT') {
        const body = await readBody(req);
        const updated = sanitizeProxy(body, data.proxies[idx]);
        if (data.proxies.some((p, i) => i !== idx && p.name === updated.name)) {
          return json(res, 400, { ok: false, error: '代理名称重复' });
        }
        data.proxies[idx] = updated;
        persist();
        if (manager.snapshot().running) await manager.reload();
        return json(res, 200, { ok: true, proxy: updated });
      }
      if (method === 'DELETE') {
        data.proxies.splice(idx, 1);
        persist();
        if (manager.snapshot().running) await manager.reload();
        return json(res, 200, { ok: true });
      }
    }
  }

  if (resource === 'settings' && method === 'PUT') {
    const body = await readBody(req);
    if (body.downloadSource !== undefined) data.settings.downloadSource = String(body.downloadSource).trim();
    if (body.releaseApi !== undefined) data.settings.releaseApi = String(body.releaseApi).trim();
    if (body.autoStart !== undefined) data.settings.autoStart = !!body.autoStart;
    if (body.logLevel !== undefined) data.settings.logLevel = String(body.logLevel);
    if (body.adminPort !== undefined) data.settings.adminPort = Number(body.adminPort) || 7400;
    if (body.frpcVersion !== undefined) data.settings.frpcVersion = String(body.frpcVersion).trim();
    persist();
    return json(res, 200, { ok: true, settings: data.settings });
  }

  if (resource === 'releases' && method === 'GET') {
    try {
      const cache = await versions.releases(data.settings.releaseApi);
      return json(res, 200, { ok: true, releases: cache.data, at: cache.at });
    } catch (err) {
      return json(res, 502, { ok: false, error: err.message, releases: [] });
    }
  }

  if (resource === 'version' && id === 'install' && method === 'POST') {
    const body = await readBody(req);
    const target = String(body.version || '').trim();
    if (!/^\d+\.\d+\.\d+$/.test(target)) return json(res, 400, { ok: false, error: '版本号格式应为 x.y.z' });
    try {
      const result = await versions.install(data.settings.downloadSource, target);
      data.settings.previousVersion = data.settings.frpcVersion;
      data.settings.frpcVersion = target;
      persist();
      const restarted = manager.snapshot().running ? await manager.restart() : null;
      return json(res, 200, { ok: true, ...result, current: data.settings.frpcVersion, restarted: !!restarted });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  if (resource === 'version' && id === 'rollback' && method === 'POST') {
    const prev = data.settings.previousVersion;
    if (!prev) return json(res, 400, { ok: false, error: '没有可回滚的版本' });
    const bin = versions.resolve(prev);
    const current = data.settings.frpcVersion;
    data.settings.frpcVersion = prev;
    data.settings.previousVersion = current;
    persist();
    const restarted = manager.snapshot().running ? await manager.restart() : null;
    return json(res, 200, { ok: true, current: prev, fallback: bin.fallback, restarted: !!restarted });
  }

  if (resource === 'import' && method === 'POST') {
    const body = await readBody(req);
    const format = body.format === 'ini' ? 'ini' : 'toml';
    try {
      const parsed = parseConfig(body.raw, format);
      if (!parsed.proxies.length && format === 'toml') throw new Error('未解析到任何 [[proxies]] 配置');
      return json(res, 200, {
        ok: true,
        server: buildServer({ ...parsed.server, format, raw: format === 'ini' ? String(body.raw) : '' }, null),
        proxies: parsed.proxies.map((p) => sanitizeProxy(p)),
      });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  return json(res, 404, { ok: false, error: '接口不存在' });
}

function serveStatic(req, res, pathname) {
  const safe = pathname.replace(/\.\./g, '');
  let file = path.join(PUBLIC_DIR, safe === '/' ? 'index.html' : safe);
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC_DIR, 'index.html');
  const ext = path.extname(file).toLowerCase();
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
  };
  res.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  let url = (req.url || '/').split('?')[0];
  // ingress 前缀形如 /api/hassio_ingress/<token>/，统一剥掉
  url = url.replace(/^\/(?:api\/)?hassio_ingress\/[^/]+/, '');
  if (!url.startsWith('/')) url = `/${url}`;

  try {
    if (url.startsWith('/api/')) {
      const segments = url.split('/').filter(Boolean).map(decodeURIComponent);
      await handleApi(req, res, segments);
      return;
    }
    serveStatic(req, res, url);
  } catch (err) {
    if (!res.headersSent) json(res, 500, { ok: false, error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[frpc] 面板已启动 http://0.0.0.0:${PORT}`);
  if (data.settings.autoStart === false) return;
  const check = validate(data);
  if (!check.ok) {
    manager.pushLog(`[app] 配置未完成，没有自动启动：${check.problems.join('；')}`);
    return;
  }
  manager.start();
});

async function shutdown(signal) {
  console.log(`[frpc] 收到 ${signal}，停止 frpc`);
  await manager.stop(3000);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 4000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
