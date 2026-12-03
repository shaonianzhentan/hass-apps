import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { configPath } from './store.js';
import { renderConfig } from './toml.js';
import * as versions from './versions.js';

const MAX_LOG_LINES = 600;

function stripAnsi(text) {
  return String(text).replace(/\u001b\[[0-9;]*m/g, '');
}

export class Manager {
  constructor(store, logLevel = () => 'info') {
    this.store = store;
    this.logLevel = logLevel;
    this.procs = new Map();
    this.logs = new Map();
    this.runtime = new Map();
  }

  pushLog(id, line) {
    const buf = this.logs.get(id) || [];
    for (const part of stripAnsi(line).split('\n')) {
      if (!part.trim()) continue;
      // 面板自己每 5 秒轮询一次状态，frpc 会把这类请求也打在 info 日志里，过滤掉避免刷屏
      if (part.includes('[/api/status]') || part.includes('[/api/healthz]')) continue;
      buf.push({ t: Date.now(), line: part });
    }
    while (buf.length > MAX_LOG_LINES) buf.shift();
    this.logs.set(id, buf);
  }

  logsFor(id) {
    return this.logs.get(id) || [];
  }

  rt(id) {
    if (!this.runtime.has(id)) {
      this.runtime.set(id, { running: false, startedAt: 0, exitCode: null, error: '', status: null, pid: 0 });
    }
    return this.runtime.get(id);
  }

  writeConfig(conn) {
    const level = this.logLevel();
    const file = configPath(conn);
    fs.writeFileSync(file, renderConfig(conn, conn.webPort, level));
    return file;
  }

  start(conn) {
    if (this.procs.has(conn.id)) return { ok: true, already: true };
    const rt = this.rt(conn.id);
    const file = this.writeConfig(conn);
    const bin = versions.resolve(conn.version || this.store.load().settings.frpcVersion);
    if (bin.fallback) this.pushLog(conn.id, `[app] 指定版本不可用，回退到内置 ${bin.version}`);
    this.pushLog(conn.id, `[app] 启动 ${bin.path} -c ${file}`);

    const proc = spawn(bin.path, ['-c', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    this.procs.set(conn.id, proc);
    rt.running = true;
    rt.startedAt = Date.now();
    rt.pid = proc.pid || 0;
    rt.exitCode = null;
    rt.error = '';
    rt.version = bin.version;

    proc.stdout.on('data', (d) => this.pushLog(conn.id, d.toString()));
    proc.stderr.on('data', (d) => this.pushLog(conn.id, d.toString()));
    proc.on('error', (err) => {
      rt.error = err.message;
      this.pushLog(conn.id, `[app] 进程错误：${err.message}`);
    });
    proc.on('exit', (code, signal) => {
      this.procs.delete(conn.id);
      rt.running = false;
      rt.exitCode = code;
      rt.status = null;
      this.pushLog(conn.id, `[app] 进程退出 code=${code} signal=${signal || '-'}`);
    });

    return { ok: true, pid: rt.pid, binary: bin.version, fallback: !!bin.fallback };
  }

  async stop(id, timeoutMs = 4000) {
    const proc = this.procs.get(id);
    if (!proc) return { ok: true, already: true };
    const rt = this.rt(id);
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      proc.once('exit', finish);
      proc.kill('SIGTERM');
      setTimeout(() => {
        if (!done) {
          try {
            proc.kill('SIGKILL');
          } catch {}
        }
        finish();
      }, timeoutMs);
    });
    rt.running = false;
    return { ok: true };
  }

  async restart(conn) {
    await this.stop(conn.id);
    return this.start(conn);
  }

  async reload(conn) {
    const file = this.writeConfig(conn);
    const bin = versions.resolve(conn.version || this.store.load().settings.frpcVersion);
    if (!this.procs.has(conn.id)) return this.start(conn);
    try {
      await new Promise((resolve, reject) => {
        const p = spawn(bin.path, ['reload', '-c', file], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        p.stdout.on('data', (d) => (out += d.toString()));
        p.stderr.on('data', (d) => (out += d.toString()));
        p.on('error', reject);
        p.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(out || `reload 退出码 ${code}`))));
        setTimeout(() => {
          try {
            p.kill();
          } catch {}
        }, 15000);
      });
      this.pushLog(conn.id, '[app] 配置已热加载');
      return { ok: true, mode: 'reload' };
    } catch (err) {
      this.pushLog(conn.id, `[app] 热加载失败，改为重启：${err.message}`);
      return { ...(await this.restart(conn)), mode: 'restart', reason: err.message };
    }
  }

  async pollStatus(conn) {
    const rt = this.rt(conn.id);
    if (!this.procs.has(conn.id)) {
      rt.status = null;
      return rt;
    }
    const url = `http://127.0.0.1:${conn.webPort}/api/status`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const proxies = {};
      for (const value of Object.values(json || {})) {
        if (!Array.isArray(value)) continue;
        for (const item of value) {
          if (!item || !item.name) continue;
          proxies[item.name] = {
            status: item.status || (item.curConns > 0 ? 'running' : 'waiting'),
            curConns: item.curConns ?? 0,
            todayIn: item.todayTrafficIn ?? 0,
            todayOut: item.todayTrafficOut ?? 0,
            lastStart: item.lastStartTime || '',
            lastClose: item.lastCloseTime || '',
          };
        }
      }
      rt.status = { at: Date.now(), proxies, ok: true };
    } catch (err) {
      rt.status = { at: Date.now(), proxies: {}, ok: false, error: err.name === 'AbortError' ? '管理接口超时' : err.message };
    } finally {
      clearTimeout(timer);
    }
    return rt;
  }

  snapshot(conn) {
    const rt = this.rt(conn.id);
    return {
      running: !!this.procs.has(conn.id),
      pid: rt.pid,
      startedAt: rt.startedAt,
      exitCode: rt.exitCode,
      error: rt.error,
      version: rt.version,
      status: rt.status,
    };
  }
}
