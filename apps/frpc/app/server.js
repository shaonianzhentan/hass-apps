import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as store from './lib/store.js';
import { Manager } from './lib/manager.js';
import * as versions from './lib/versions.js';
import { PROXY_TYPES, proxyType } from './lib/schema.js';
import { parseConfig, renderConfig } from './lib/toml.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 8099);
const LOG_LEVEL = process.env.LOG_LEVEL || 'info';

store.init();
let data = store.load();
const manager = new Manager(store, () => data.settings.logLevel || LOG_LEVEL);

/* ------------------------------ 工具函数 ------------------------------ */

function json(res, code, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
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
      } catch (err) {
        reject(new Error('JSON 解析失败'));
      }
    });
    req.on('error', reject);
  });
}

function persist() {
  store.save(data);
}

function findConn(id) {
  return data.connections.find((c) => c.id === id);
}

function nextWebPort() {
  const used = new Set(data.connections.map((c) => c.webPort));
  let port = 7400;
  while (used.has(port)) port += 1;
  return port;
}

function sanitizeProxy(input, existing = {}) {
  const type = input.type || existing.type || 'tcp';
  const name = String(input.name ?? existing.name ?? '').trim();
  const out = {
    id: existing.id || store.newId('p'),
    name,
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

function buildConnection(input, existing) {
  const src = { ...(existing || {}), ...input };
  const server = {
    serverAddr: String((input.server && input.server.serverAddr) ?? (existing && existing.server.serverAddr) ?? '').trim(),
    serverPort: Number((input.server && input.server.serverPort) ?? (existing && existing.server.serverPort) ?? 7000) || 7000,
    authMethod: (input.server && input.server.authMethod) || (existing && existing.server.authMethod) || 'token',
    token: (input.server && input.server.token !== undefined ? input.server.token : existing && existing.server.token) || '',
    tls: (input.server && input.server.tls !== undefined ? input.server.tls : existing ? existing.server.tls : true) !== false,
    protocol: (input.server && input.server.protocol) || (existing && existing.server.protocol) || 'tcp',
    proxyURL: (input.server && input.server.proxyURL !== undefined ? input.server.proxyURL : existing && existing.server.proxyURL) || '',
  };
  const conn = {
    id: (existing && existing.id) || store.newId('c'),
    name: String(src.name || '未命名连接').trim(),
    enabled: src.enabled !== false,
    format: src.format === 'ini' ? 'ini' : 'toml',
    user: src.user || '',
    server,
    webPort: (existing && existing.webPort) || nextWebPort(),
    proxies: existing ? existing.proxies : [],
    raw: src.raw ?? (existing && existing.raw) ?? '',
    createdAt: (existing && existing.createdAt) || Date.now(),
  };
  if (Array.isArray(input.proxies)) {
    conn.proxies = input.proxies.map((p) => sanitizeProxy(p));
  }
  return conn;
}

function publicConn(conn) {
  const snap = manager.snapshot(conn);
  const status = snap.status && snap.status.ok ? snap.status.proxies : {};
  return {
    ...conn,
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
    configPreview: renderConfig(conn, conn.webPort, data.settings.logLevel || LOG_LEVEL),
  };
}

async function statePayload() {
  await Promise.all(data.connections.filter((c) => manager.procs.has(c.id)).map((c) => manager.pollStatus(c)));
  const bin = versions.resolve(data.settings.frpcVersion);
  return {
    settings: { ...data.settings },
    connections: data.connections.map(publicConn),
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

/* --------------------------- 自动拉起已有连接 --------------------------- */

async function autostart() {
  if (data.settings.autoStart === false) return;
  for (const conn of data.connections) {
    if (!conn.enabled) continue;
    try {
      manager.start(conn);
    } catch (err) {
      manager.pushLog(conn.id, `[app] 自动启动失败：${err.message}`);
    }
  }
}

/* ------------------------------- 路由 ------------------------------- */

async function handleApi(req, res, segments) {
  const method = req.method || 'GET';
  const [, resource, id, sub, subId] = segments;

  if (resource === 'state' && method === 'GET') return json(res, 200, await statePayload());

  if (resource === 'meta' && method === 'GET') {
    const bin = versions.resolve(data.settings.frpcVersion);
    return json(res, 200, {
      proxyTypes: PROXY_TYPES,
      settings: data.settings,
      versions: {
        current: data.settings.frpcVersion,
        builtin: versions.builtin().version,
        resolved: bin,
        installed: versions.installed(),
        arch: versions.archName(),
      },
    });
  }

  if (resource === 'settings' && method === 'PUT') {
    const body = await readBody(req);
    if (body.downloadSource !== undefined) data.settings.downloadSource = String(body.downloadSource).trim();
    if (body.releaseApi !== undefined) data.settings.releaseApi = String(body.releaseApi).trim();
    if (body.autoStart !== undefined) data.settings.autoStart = !!body.autoStart;
    if (body.logLevel !== undefined) data.settings.logLevel = String(body.logLevel);
    if (body.panelTitle !== undefined) data.settings.panelTitle = String(body.panelTitle);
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

  if (resource === 'version' && sub === 'install' && method === 'POST') {
    const body = await readBody(req);
    const target = String(body.version || '').trim();
    if (!/^\d+\.\d+\.\d+$/.test(target)) return json(res, 400, { ok: false, error: '版本号格式应为 x.y.z' });
    try {
      const result = await versions.install(data.settings.downloadSource, target);
      data.settings.previousVersion = data.settings.frpcVersion;
      data.settings.frpcVersion = target;
      persist();
      for (const conn of data.connections) {
        if (manager.procs.has(conn.id)) await manager.restart(conn);
      }
      return json(res, 200, { ok: true, ...result, current: data.settings.frpcVersion });
    } catch (err) {
      return json(res, 500, { ok: false, error: err.message });
    }
  }

  if (resource === 'version' && sub === 'rollback' && method === 'POST') {
    const prev = data.settings.previousVersion;
    if (!prev) return json(res, 400, { ok: false, error: '没有可回滚的版本' });
    const bin = versions.resolve(prev);
    const current = data.settings.frpcVersion;
    data.settings.frpcVersion = prev;
    data.settings.previousVersion = current;
    persist();
    const results = [];
    for (const conn of data.connections) {
      if (manager.procs.has(conn.id)) results.push({ id: conn.id, ...(await manager.restart(conn)) });
    }
    return json(res, 200, { ok: true, current: prev, fallback: bin.fallback, results });
  }

  if (resource === 'import' && method === 'POST') {
    const body = await readBody(req);
    const format = body.format === 'ini' ? 'ini' : 'toml';
    try {
      const draft = parseConfig(body.raw, format);
      const conn = buildConnection(
        {
          name: body.name || `导入 ${format.toUpperCase()}`,
          format,
          server: draft.server,
          user: draft.user,
          proxies: draft.proxies,
        },
        null,
      );
      if (format === 'ini') conn.raw = String(body.raw);
      if (!conn.proxies.length && format !== 'ini') throw new Error('未解析到任何 [[proxies]] 配置');
      return json(res, 200, { ok: true, connection: conn });
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  if (resource === 'all' && sub === 'action' && method === 'POST') {
    const body = await readBody(req);
    const action = body.action;
    const results = [];
    for (const conn of data.connections) {
      if (action === 'start') results.push({ id: conn.id, ...manager.start(conn) });
      else if (action === 'stop') results.push({ id: conn.id, ...(await manager.stop(conn.id)) });
      else if (action === 'restart') results.push({ id: conn.id, ...(await manager.restart(conn)) });
    }
    return json(res, 200, { ok: true, results });
  }

  if (resource === 'connections') {
    if (method === 'POST' && !id) {
      const body = await readBody(req);
      if (!body.name) return json(res, 400, { ok: false, error: '连接名称必填' });
      const conn = buildConnection(body, null);
      data.connections.push(conn);
      persist();
      if (conn.enabled && conn.server.serverAddr) manager.start(conn);
      return json(res, 200, { ok: true, connection: publicConn(conn) });
    }
    if (id) {
      const conn = findConn(id);
      if (!conn) return json(res, 404, { ok: false, error: '连接不存在' });
      if (method === 'PUT' && !sub) {
        const body = await readBody(req);
        const updated = buildConnection(body, conn);
        Object.assign(conn, updated);
        persist();
        if (manager.procs.has(conn.id)) await manager.reload(conn);
        return json(res, 200, { ok: true, connection: publicConn(conn) });
      }
      if (method === 'DELETE' && !sub) {
        await manager.stop(conn.id);
        data.connections = data.connections.filter((c) => c.id !== id);
        persist();
        return json(res, 200, { ok: true });
      }
      if (sub === 'action' && method === 'POST') {
        const body = await readBody(req);
        const action = body.action;
        if (action === 'start') {
          if (!conn.server.serverAddr) return json(res, 400, { ok: false, error: '服务端地址未填写' });
          return json(res, 200, { ok: true, ...manager.start(conn) });
        }
        if (action === 'stop') return json(res, 200, { ok: true, ...(await manager.stop(conn.id)) });
        if (action === 'restart') return json(res, 200, { ok: true, ...(await manager.restart(conn)) });
        if (action === 'reload') return json(res, 200, { ok: true, ...(await manager.reload(conn)) });
        return json(res, 400, { ok: false, error: '未知操作' });
      }
      if (sub === 'logs' && method === 'GET') {
        return json(res, 200, { ok: true, logs: manager.logsFor(conn.id), running: manager.procs.has(conn.id) });
      }
      if (sub === 'proxies') {
        if (method === 'POST') {
          const body = await readBody(req);
          if (!body.name) return json(res, 400, { ok: false, error: '代理名称必填' });
          if (conn.proxies.some((p) => p.name === body.name)) return json(res, 400, { ok: false, error: '代理名称重复' });
          const proxy = sanitizeProxy(body);
          conn.proxies.push(proxy);
          persist();
          if (manager.procs.has(conn.id)) await manager.reload(conn);
          return json(res, 200, { ok: true, proxy });
        }
        if (subId) {
          const idx = conn.proxies.findIndex((p) => p.id === subId || p.name === subId);
          if (idx < 0) return json(res, 404, { ok: false, error: '代理不存在' });
          if (method === 'PUT') {
            const body = await readBody(req);
            conn.proxies[idx] = sanitizeProxy(body, conn.proxies[idx]);
            persist();
            if (manager.procs.has(conn.id)) await manager.reload(conn);
            return json(res, 200, { ok: true, proxy: conn.proxies[idx] });
          }
          if (method === 'DELETE') {
            conn.proxies.splice(idx, 1);
            persist();
            if (manager.procs.has(conn.id)) await manager.reload(conn);
            return json(res, 200, { ok: true });
          }
        }
      }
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
    '.webmanifest': 'application/manifest+json',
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
  autostart();
});

async function shutdown(signal) {
  console.log(`[frpc] 收到 ${signal}，停止所有连接`);
  for (const conn of data.connections) {
    await manager.stop(conn.id, 3000);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 4000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
