import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';

const DATA_DIR = process.env.DATA_DIR || '/data';
const BIN_DIR = path.join(DATA_DIR, 'bin');

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 180000, ...opts }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

export function archName() {
  const map = { x64: 'amd64', arm64: 'arm64', arm: 'arm' };
  return map[os.arch()] || 'amd64';
}

export function builtin() {
  const bin = process.env.FRPC_BUILTIN_BIN || '/opt/frpc/bin/frpc';
  const versionFile = process.env.FRPC_BUILTIN_VERSION_FILE || '/opt/frpc/version';
  let version = '0.0.0';
  try {
    version = fs.readFileSync(versionFile, 'utf8').trim() || version;
  } catch {
    version = '0.0.0';
  }
  return { path: bin, version };
}

export function installed() {
  fs.mkdirSync(BIN_DIR, { recursive: true });
  return fs
    .readdirSync(BIN_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((v) => fs.existsSync(path.join(BIN_DIR, v, 'frpc')));
}

export function resolve(version) {
  if (process.env.FRPC_BIN) return { path: process.env.FRPC_BIN, version: 'dev', fallback: false };
  const base = builtin();
  if (!version || version === base.version) return { ...base, fallback: false };
  const candidate = path.join(BIN_DIR, version, 'frpc');
  if (fs.existsSync(candidate)) return { path: candidate, version, fallback: false };
  return { ...base, fallback: true };
}

export async function binaryVersion(file) {
  try {
    const { stdout } = await run(file, ['-v']);
    const out = `${stdout}`.trim();
    const m = out.match(/(\d+\.\d+\.\d+)/);
    return m ? m[1] : out.split(/\s+/).pop();
  } catch {
    return '';
  }
}

let releaseCache = { at: 0, url: '', data: [] };

export async function releases(apiUrl) {
  if (releaseCache.data.length && releaseCache.url === apiUrl && Date.now() - releaseCache.at < 10 * 60 * 1000) {
    return releaseCache;
  }
  const res = await fetch(apiUrl, {
    headers: { 'User-Agent': 'hass-apps-frpc', Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error(`获取版本列表失败：HTTP ${res.status}`);
  const list = await res.json();
  const data = (Array.isArray(list) ? list : [])
    .map((r) => ({
      version: String(r.tag_name || '').replace(/^v/, ''),
      published: r.published_at || '',
      prerelease: !!r.prerelease,
    }))
    .filter((r) => r.version);
  releaseCache = { at: Date.now(), url: apiUrl, data };
  return releaseCache;
}

export function sourceUrl(template, version, arch = archName()) {
  return String(template)
    .replaceAll('{version}', version)
    .replaceAll('{arch}', arch);
}

export async function install(template, version) {
  const target = path.join(BIN_DIR, version);
  if (fs.existsSync(path.join(target, 'frpc'))) return { version, reused: true };
  const tmp = path.join(DATA_DIR, 'tmp', `frp-${version}-${Date.now()}`);
  fs.mkdirSync(tmp, { recursive: true });
  const tarPath = path.join(tmp, 'frp.tar.gz');
  const url = sourceUrl(template, version);
  await run('curl', ['-fsSL', '--retry', '3', '--connect-timeout', '15', url, '-o', tarPath]);
  await run('tar', ['-xzf', tarPath, '-C', tmp]);
  const dirs = fs.readdirSync(tmp).filter((d) => d.startsWith('frp_'));
  const src = dirs.map((d) => path.join(tmp, d, 'frpc')).find((p) => fs.existsSync(p));
  if (!src) throw new Error('压缩包内没有找到 frpc 二进制');
  fs.mkdirSync(target, { recursive: true });
  fs.copyFileSync(src, path.join(target, 'frpc'));
  fs.chmodSync(path.join(target, 'frpc'), 0o755);
  fs.rmSync(tmp, { recursive: true, force: true });
  const actual = await binaryVersion(path.join(target, 'frpc'));
  return { version, actual, reused: false };
}

export async function remove(version) {
  const dir = path.join(BIN_DIR, version);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
}
