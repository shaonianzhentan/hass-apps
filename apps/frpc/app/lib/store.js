import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = process.env.DATA_DIR || '/data';
export const CONFIG_DIR = path.join(DATA_DIR, 'frpc');
const DATA_FILE = path.join(DATA_DIR, 'connections.json');

export const DEFAULTS = {
  settings: {
    frpcVersion: String(process.env.FRPC_DEFAULT_VERSION || '0.72.0'),
    previousVersion: '',
    downloadSource: 'https://github.com/fatedier/frp/releases/download/v{version}/frp_{version}_linux_{arch}.tar.gz',
    releaseApi: 'https://api.github.com/repos/fatedier/frp/releases?per_page=100',
    autoStart: true,
    panelTitle: 'frpc',
  },
  connections: [],
};

function ensure(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function init() {
  ensure(DATA_DIR);
  ensure(CONFIG_DIR);
  if (!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE, JSON.stringify(DEFAULTS, null, 2));
  migrateEnvOptions();
}

// HA 的 options 通过环境变量传入，首次启动时写进数据文件
function migrateEnvOptions() {
  const envVersion = process.env.FRPC_VERSION;
  const envSource = process.env.DOWNLOAD_SOURCE;
  if (!envVersion && !envSource) return;
  const data = load();
  if (envVersion && !data._seeded) data.settings.frpcVersion = envVersion;
  if (envSource) data.settings.downloadSource = envSource;
  data._seeded = true;
  save(data);
}

export function load() {
  ensure(DATA_DIR);
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return {
      ...DEFAULTS,
      ...raw,
      settings: { ...DEFAULTS.settings, ...(raw.settings || {}) },
      connections: Array.isArray(raw.connections) ? raw.connections : [],
    };
  } catch {
    return structuredClone(DEFAULTS);
  }
}

export function save(data) {
  ensure(DATA_DIR);
  const tmp = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

export function configPath(conn) {
  ensure(CONFIG_DIR);
  const ext = conn.format === 'ini' ? 'ini' : 'toml';
  return path.join(CONFIG_DIR, `${conn.id}.${ext}`);
}

export function newId(prefix) {
  return `${prefix}_${Math.random().toString(16).slice(2, 8)}`;
}
