import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { configPath } from './store.js';
import { renderConfig } from './toml.js';
import * as versions from './versions.js';
import { validate } from './validate.js';

const MAX_LOG_LINES = 800;

function stripAnsi(text) {
  return String(text).replace(/\u001b\[[0-9;]*m/g, '');
}

// 单连接 = 单进程：一个 frps 服务端下挂多条代理
export class Manager {
  constructor(getData) {
    this.getData = getData;
    this.proc = null;
    this.logs = [];
    this.state = { running: false, startedAt: 0, exitCode: null, error: '', pid: 0, version: '', status: null };
  }

  pushLog(line) {
    for (const part of stripAnsi(line).split('\n')) {
      if (!part.trim()) continue;
      // 面板每 5 秒轮询一次状态，frpc 会把这类请求打在 info 日志里，过滤掉避免刷屏
      if (part.includes('[/api/status]') || part.includes('[/api/healthz]')) continue;
      this.logs.push({ t: Date.now(), line: part });
    }
    while (this.logs.length > MAX_LOG_LINES) this.logs.shift();
  }

  logsFor() {
    return this.logs;
  }

  clearLogs() {
    this.logs = [];
  }

  writeConfig() {
    const data = this.getData();
    const format = data.server.format === 'ini' ? 'ini' : 'toml';
    const file = configPath(format);
    fs.writeFileSync(file, renderConfig(data, data.settings.adminPort, data.settings.logLevel));
    return file;
  }

  start() {
    if (this.proc) return { ok: true, already: true };
    const data = this.getData();
    const check = validate(data);
    if (!check.ok) {
      const error = check.problems[0] || '配置未完成';
      this.state.error = error;
      this.pushLog(`[app] 拒绝启动：${check.problems.join('；')}`);
      return { ok: false, error, problems: check.problems };
    }
    const file = this.writeConfig();
    const bin = versions.resolve(data.settings.frpcVersion);
    if (bin.fallback) this.pushLog(`[app] 指定版本 ${data.settings.frpcVersion} 不可用，回退到内置 ${bin.version}`);
    this.pushLog(`[app] 启动 ${bin.path} -c ${file}`);

    const proc = spawn(bin.path, ['-c', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    this.configFile = file;
    this.state.running = true;
    this.state.startedAt = Date.now();
    this.state.pid = proc.pid || 0;
    this.state.exitCode = null;
    this.state.error = '';
    this.state.version = bin.version;
    this.state.status = null;

    proc.stdout.on('data', (d) => this.pushLog(d.toString()));
    proc.stderr.on('data', (d) => this.pushLog(d.toString()));
    proc.on('error', (err) => {
      this.state.error = err.message;
      this.pushLog(`[app] 进程错误：${err.message}`);
    });
    proc.on('exit', (code, signal) => {
      this.proc = null;
      this.state.running = false;
      this.state.exitCode = code;
      this.state.status = null;
      this.pushLog(`[app] 进程退出 code=${code} signal=${signal || '-'}`);
    });

    return { ok: true, pid: this.state.pid, binary: bin.version, fallback: !!bin.fallback };
  }

  async stop(timeoutMs = 4000) {
    const proc = this.proc;
    if (!proc) return { ok: true, already: true };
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
    this.state.running = false;
    return { ok: true };
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  async reload() {
    const data = this.getData();
    if (!this.proc) return this.start();
    const file = this.writeConfig();
    // frpc reload 只会重读它启动时用的那个文件，格式（toml/ini）变了就必须重启
    if (this.configFile && this.configFile !== file) {
      this.pushLog('[app] 配置格式已切换，改为重启');
      return { ...(await this.restart()), mode: 'restart', reason: 'format-changed' };
    }
    const bin = versions.resolve(data.settings.frpcVersion);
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
      this.pushLog('[app] 配置已热加载');
      return { ok: true, mode: 'reload' };
    } catch (err) {
      this.pushLog(`[app] 热加载失败，改为重启：${err.message}`);
      return { ...(await this.restart()), mode: 'restart', reason: err.message };
    }
  }

  async pollStatus() {
    if (!this.proc) {
      this.state.status = null;
      return this.state;
    }
    const data = this.getData();
    const url = `http://127.0.0.1:${data.settings.adminPort}/api/status`;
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
      this.state.status = { at: Date.now(), proxies, ok: true };
    } catch (err) {
      this.state.status = {
        at: Date.now(),
        proxies: {},
        ok: false,
        error: err.name === 'AbortError' ? '管理接口超时' : err.message,
      };
    } finally {
      clearTimeout(timer);
    }
    return this.state;
  }

  snapshot() {
    return {
      running: !!this.proc,
      pid: this.state.pid,
      startedAt: this.state.startedAt,
      exitCode: this.state.exitCode,
      error: this.state.error,
      version: this.state.version,
      status: this.state.status,
    };
  }
}
