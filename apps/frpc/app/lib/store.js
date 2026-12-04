import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = process.env.DATA_DIR || '/data';
export const CONFIG_DIR = path.join(DATA_DIR, 'frpc');
export const CONFIG_FILE = path.join(CONFIG_DIR, 'frpc.toml');
export const CONFIG_FILE_INI = path.join(CONFIG_DIR, 'frpc.ini');
const DATA_FILE = path.join(DATA_DIR, 'config.json');

export const DEFAULTS = {
  settings: {
    frpcVersion: String(process.env.FRPC_VERSION || '0.72.0'),
    previousVersion: '',
    downloadSource: 'https://github.com/fatedier/frp/releases/download/v{version}/frp_{version}_linux_{arch}.tar.gz',
    releaseApi: 'https://api.github.com/repos/fatedier/frp/releases?per_page=100',
    autoStart: true,
    logLevel: 'info',
    adminPort: 7400,
  },
  server: {
    serverAddr: '',
    serverPort: 7000,
    authMethod: 'token',
    token: '',
    tls: true,
    protocol: 'tcp',
    proxyURL: '',
    user: '',
    format: 'toml',
    raw: '',
  },
  proxies: [],
};

function ensure(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function init() {
  ensure(DATA_DIR);
  ensure(CONFIG_DIR);
  if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, JSON.stringify(DEFAULTS, null, 2));
  seedFromOptions();
}

// HA 的 options 通过环境变量传入，首次启动写进数据文件
function seedFromOptions() {
  const envSource = process.env.DOWNLOAD_SOURCE;
  const envLevel = process.env.LOG_LEVEL;
  if (!envSource && !envLevel) return;
  const data = load();
  if (envSource) data.settings.downloadSource = envSource;
  if (envLevel) data.settings.logLevel = envLevel;
  save(data);
}

export function load() {
  ensure(DATA_DIR);
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    raw = {};
  }
  // 兼容 v0.1.0 的多连接数据：取第一条连接转成单连接结构
  if (!raw.server && Array.isArray(raw.connections) && raw.connections.length) {
    const first = raw.connections[0];
    raw.server = { ...DEFAULTS.server, ...(first.server || {}), user: first.user || '', format: first.format || 'toml', raw: first.raw || '' };
    raw.proxies = Array.isArray(first.proxies) ? first.proxies : [];
    delete raw.connections;
  }
  return {
    ...DEFAULTS,
    ...raw,
    settings: { ...DEFAULTS.settings, ...(raw.settings || {}) },
    server: { ...DEFAULTS.server, ...(raw.server || {}) },
    proxies: Array.isArray(raw.proxies) ? raw.proxies : [],
  };
}

export function save(data) {
  ensure(DATA_DIR);
  const tmp = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

export function configPath(format) {
  ensure(CONFIG_DIR);
  return format === 'ini' ? CONFIG_FILE_INI : CONFIG_FILE;
}

export function newId(prefix) {
  return `${prefix}_${Math.random().toString(16).slice(2, 8)}`;
}
