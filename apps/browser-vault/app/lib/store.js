import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA = process.env.DATA_DIR || '/data';

export const dirs = {
  root: DATA,
  profile: path.join(DATA, 'profile'),
  snapshot: path.join(DATA, 'snapshot'),
};

const FILES = {
  sites: path.join(DATA, 'sites.json'),
  snapshot: path.join(dirs.snapshot, 'cookies.json'),
  token: path.join(DATA, 'vault.key'),
  hooks: path.join(DATA, 'hooks.json'),
  auth: path.join(DATA, 'auth.json'),
  sessions: path.join(DATA, 'sessions.json'),
};

const DEFAULT_SITES = [
  { domain: 'music.163.com', loginUrl: 'https://music.163.com/' },
  { domain: 'www.ximalaya.com', loginUrl: 'https://www.ximalaya.com/' },
  { domain: 'www.bilibili.com', loginUrl: 'https://passport.bilibili.com/login' },
];

export function init() {
  for (const dir of [dirs.root, dirs.profile, dirs.snapshot]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

/* --------------------------------- 站点 --------------------------------- */

export function sites() {
  const saved = readJson(FILES.sites, null);
  if (saved && Array.isArray(saved.items)) return saved;
  const fresh = {
    items: DEFAULT_SITES.map((item) => ({ ...item, addedAt: Date.now() })),
  };
  writeJson(FILES.sites, fresh);
  return fresh;
}

export function saveSites(value) {
  writeJson(FILES.sites, value);
}

/* -------------------------------- 快照 --------------------------------- */

export function snapshot() {
  return readJson(FILES.snapshot, { rev: 0, updatedAt: 0, domains: {}, cookies: [] });
}

export function saveSnapshot(value) {
  writeJson(FILES.snapshot, value);
}

/* --------------------------------- token -------------------------------- */

function newToken() {
  return crypto.randomBytes(24).toString('hex');
}

export function token() {
  try {
    const value = fs.readFileSync(FILES.token, 'utf8').trim();
    if (value) return value;
  } catch {
    /* 首次启动还没有 */
  }
  const fresh = newToken();
  fs.writeFileSync(FILES.token, fresh, { mode: 0o600 });
  return fresh;
}

export function resetToken() {
  const fresh = newToken();
  fs.writeFileSync(FILES.token, fresh, { mode: 0o600 });
  return fresh;
}

/* -------------------------------- 登录密码 ------------------------------- */

// 配置页没填密码时，生成一个随机密码并持久化，避免空密码也能进
export function generatedPassword() {
  const saved = readJson(FILES.auth, null);
  if (saved && saved.password) return saved.password;
  const fresh = crypto.randomBytes(6).toString('hex');
  writeJson(FILES.auth, { password: fresh, createdAt: Date.now() });
  return fresh;
}

/* -------------------------------- 会话 --------------------------------- */

export function sessions() {
  const saved = readJson(FILES.sessions, null);
  if (saved && saved.items && typeof saved.items === 'object') return saved;
  return { items: {} };
}

export function saveSessions(value) {
  writeJson(FILES.sessions, value);
}

/* --------------------------------- 推送 --------------------------------- */

/**
 * 推送目标：{ entries: [{ id, app, domains }] }。
 * 老版本只存了 { ids: [...] }，这里统一升级成 entries（domains 空数组 = 全收）。
 */
export function hooks() {
  const saved = readJson(FILES.hooks, null) || {};
  const entries = [];
  const remember = (item) => {
    const id = String((item && item.id) || '').trim();
    if (!id || entries.some((entry) => entry.id === id)) return;
    entries.push({
      id,
      app: String((item && item.app) || '').trim(),
      domains: Array.isArray(item && item.domains) ? item.domains.filter(Boolean) : [],
    });
  };
  if (Array.isArray(saved.entries)) saved.entries.forEach(remember);
  if (Array.isArray(saved.ids)) saved.ids.forEach((id) => remember({ id }));
  const value = { entries };
  if (JSON.stringify(saved) !== JSON.stringify(value)) writeJson(FILES.hooks, value);
  return { ids: entries.map((entry) => entry.id), entries };
}

export function saveHooks(value) {
  const entries = Array.isArray(value && value.entries) ? value.entries : [];
  writeJson(FILES.hooks, { entries });
}
