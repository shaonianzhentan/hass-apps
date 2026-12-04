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

/* --------------------------------- 推送 --------------------------------- */

export function hooks() {
  const saved = readJson(FILES.hooks, null);
  if (saved && Array.isArray(saved.ids)) return saved;
  const fresh = { ids: [] };
  writeJson(FILES.hooks, fresh);
  return fresh;
}

export function saveHooks(value) {
  writeJson(FILES.hooks, value);
}
