import { spawn } from 'node:child_process';
import fs from 'node:fs';

import * as store from './store.js';
import { browserReady, getAllCookies, navigate } from './cdp.js';
import { describeDomain, normalizeDomain, looksLikeUrl } from './cookies.js';
import { pushPayload } from './push.js';

const DISPLAY = process.env.DISPLAY || ':99';
const DEBUG_PORT = Number(process.env.CHROME_DEBUG_PORT || 9222);
const VNC_PORT = Number(process.env.VNC_PORT || 8766);
const PROFILE_DIR = store.dirs.profile;
const CHROMIUM_BIN = process.env.CHROMIUM_BIN || '/usr/bin/chromium';

export class BrowserManager {
  constructor({ idleMinutes = 15, width = 1280, height = 800, log = () => {} } = {}) {
    this.idleMinutes = idleMinutes;
    this.width = width;
    this.height = height;
    this.log = log;
    this.procs = {};
    this.running = false;
    this.starting = false;
    this.startedAt = 0;
    this.lastActivity = 0;
    this.error = '';
    this.idleTimer = null;
    this.watchTimer = null;
    this.reason = '';
  }

  status() {
    const idleSeconds = this.idleMinutes * 60;
    return {
      running: this.running,
      starting: this.starting,
      startedAt: this.startedAt,
      lastActivity: this.lastActivity,
      idleSeconds,
      idleRemaining: this.running ? Math.max(0, idleSeconds - Math.floor((Date.now() - this.lastActivity) / 1000)) : 0,
      error: this.error,
      reason: this.reason,
      vncPort: VNC_PORT,
      display: DISPLAY,
      size: `${this.width}x${this.height}`,
    };
  }

  /* --------------------------------- 进程 -------------------------------- */

  spawnProcess(name, command, args) {
    const proc = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    this.procs[name] = proc;
    const forward = (stream, level) => {
      stream.on('data', (chunk) => {
        const text = chunk.toString().trim();
        if (text) this.log(`[${name}${level}] ${text.slice(0, 300)}`);
      });
    };
    forward(proc.stdout, '');
    forward(proc.stderr, ':err');
    proc.on('error', (err) => {
      this.log(`[${name}] 启动失败：${err.message}`);
      if (this.procs[name] === proc) delete this.procs[name];
    });
    proc.on('exit', (code, signal) => {
      this.log(`[${name}] 退出 code=${code} signal=${signal || ''}`);
      if (this.procs[name] === proc) delete this.procs[name];
      if (this.running && name === 'chromium') {
        this.running = false;
        this.error = `浏览器进程退出（code=${code}）`;
        this.stop('浏览器进程退出').catch(() => {});
      }
    });
    return proc;
  }

  async ensureDisplay() {
    if (this.procs.xvfb) return;
    this.spawnProcess('xvfb', 'Xvfb', [
      DISPLAY,
      '-screen', '0', `${this.width}x${this.height}x24`,
      '-nolisten', 'tcp',
      '-ac',
    ]);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  startVnc() {
    if (!this.procs.x11vnc) {
      this.spawnProcess('x11vnc', 'x11vnc', [
        '-display', DISPLAY,
        '-rfbport', '5900',
        '-localhost',
        '-nopw',
        '-forever',
        '-shared',
        '-noxdamage',
        '-quiet',
      ]);
    }
    if (!this.procs.websockify && process.env.NOVNC_DIR) {
      this.spawnProcess('websockify', 'websockify', [
        `127.0.0.1:${VNC_PORT}`,
        '127.0.0.1:5900',
        `--web=${process.env.NOVNC_DIR}`,
      ]);
    }
  }

  /* --------------------------------- 生命周期 ----------------------------- */

  async start(target = '') {
    if (this.running) {
      this.touch();
      return { ok: true, already: true, status: this.status() };
    }
    if (this.starting) return { ok: true, starting: true, status: this.status() };

    this.starting = true;
    this.error = '';
    this.reason = '';
    try {
      await this.ensureDisplay();

      // 上次异常退出可能留下单实例锁，留着会让 Chromium 直接退出
      for (const lock of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
        try {
          fs.unlinkSync(`${PROFILE_DIR}/${lock}`);
        } catch {
          /* 不存在就跳过 */
        }
      }

      // 上次是被 kill 掉的，profile 里还留着实「异常退出」，浏览器会顺手恢复旧标签
      try {
        const prefFile = `${PROFILE_DIR}/Default/Preferences`;
        if (fs.existsSync(prefFile)) {
          const raw = JSON.parse(fs.readFileSync(prefFile, 'utf8'));
          raw.profile = { ...(raw.profile || {}), exit_type: 'Normal', exited_cleanly: true };
          fs.writeFileSync(prefFile, JSON.stringify(raw));
        }
      } catch {
        /* 读坏了不影响启动 */
      }

      this.spawnProcess('chromium', CHROMIUM_BIN, [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-features=Translate,MediaRouter',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--lang=zh-CN',
        `--user-data-dir=${PROFILE_DIR}`,
        `--remote-debugging-port=${DEBUG_PORT}`,
        `--window-size=${this.width},${this.height}`,
        // 上次是被 kill 掉的，Chromium 会以「崩溃后恢复」方式把旧标签带回来（比如把 HA 页面翻出来）
        '--disable-session-crashed-bubble',
        '--hide-crash-restore-bubble',
        String(target || 'about:blank'),
      ]);

      await browserReady();
      this.startVnc();

      this.running = true;
      this.startedAt = Date.now();
      this.lastActivity = Date.now();
      this.scheduleIdle();
      this.startWatcher();
      this.log('[browser] 浏览器已启动');
      return { ok: true, status: this.status() };
    } catch (err) {
      this.error = err.message;
      this.log(`[browser] 启动失败：${err.message}`);
      await this.stop('启动失败');
      return { ok: false, error: err.message, status: this.status() };
    } finally {
      this.starting = false;
    }
  }

  touch() {
    if (!this.running) return;
    this.lastActivity = Date.now();
    this.scheduleIdle();
  }

  scheduleIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (!this.running) return;
    this.idleTimer = setTimeout(() => {
      this.stop(`空闲 ${this.idleMinutes} 分钟`).catch(() => {});
    }, this.idleMinutes * 60 * 1000);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  startWatcher() {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = setInterval(() => {
      this.exportSnapshot({ push: true }).catch((err) => this.log(`[watch] ${err.message}`));
    }, 5000);
    if (this.watchTimer.unref) this.watchTimer.unref();
  }

  async stop(reason = '手动停止') {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.idleTimer = null;
    this.watchTimer = null;

    if (this.running) {
      this.reason = reason;
      await this.exportSnapshot({ push: true }).catch((err) => this.log(`[stop] 导出失败：${err.message}`));
      this.log(`[browser] 停止：${reason}`);
    }

    const order = ['websockify', 'x11vnc', 'chromium', 'xvfb'];
    for (const name of order) {
      const proc = this.procs[name];
      if (!proc) continue;
      try {
        proc.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
    for (const name of order) {
      const proc = this.procs[name];
      if (!proc) continue;
      try {
        proc.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }
    this.procs = {};
    this.running = false;
    this.startedAt = 0;
    return { ok: true, reason, status: this.status() };
  }

  /* --------------------------------- 动作 -------------------------------- */

  async open(target) {
    let url = String(target || '').trim();
    if (!looksLikeUrl(url)) {
      const site = store.sites().items.find((item) => normalizeDomain(item.domain) === normalizeDomain(url));
      url = site?.loginUrl || (url ? `https://${normalizeDomain(url)}/` : '');
    }
    if (!url) throw new Error('请输入要打开的网址或已登记的域名');
    if (!/^https?:\/\//i.test(url)) url = `https://${url.replace(/^\/+/, '')}`;
    if (!this.running) await this.start(url);
    this.touch();
    await navigate(url);
    this.log(`[browser] 打开 ${url}`);
    return { ok: true, url, status: this.status() };
  }

  /* --------------------------------- 快照 -------------------------------- */

  async exportSnapshot({ push = false } = {}) {
    if (!this.running) return { ok: false, error: '浏览器未运行' };
    const cookies = await getAllCookies();
    const items = store.sites().items;
    const previous = store.snapshot();
    const domains = {};
    for (const site of items) {
      domains[normalizeDomain(site.domain)] = describeDomain(site.domain, cookies);
    }
    const changed = items.some((site) => {
      const key = normalizeDomain(site.domain);
      const now = domains[key]?.signature || '';
      const before = previous.domains?.[key]?.signature;
      // 老快照只有 header、没有 signature：这次先按 header 比，之后就都按签名比
      if (before === undefined) return (domains[key]?.cookieHeader || '') !== (previous.domains?.[key]?.cookieHeader || '');
      return now !== before;
    });

    if (!changed) {
      store.saveSnapshot({ ...previous, cookies, updatedAt: Date.now() });
      return { ok: true, changed: false, rev: previous.rev };
    }

    const rev = (previous.rev || 0) + 1;
    const snapshot = { rev, updatedAt: Date.now(), domains, cookies };
    store.saveSnapshot(snapshot);
    this.log(`[snapshot] 登录态变化 rev=${rev}`);

    if (push) {
      for (const site of items) {
        const key = normalizeDomain(site.domain);
        const current = domains[key];
        if (!current || !current.cookieHeader) continue;
        const before = previous.domains?.[key]?.signature;
        if (before === undefined) {
          if (current.cookieHeader === (previous.domains?.[key]?.cookieHeader || '')) continue;
        } else if (current.signature === before) {
          continue;
        }
        const result = await pushPayload({
          domain: key,
          cookie_header: current.cookieHeader,
          cookies: current.names.map((name) => cookies.find((cookie) => cookie.name === name)).filter(Boolean),
          logged_in: current.loggedIn,
          rev,
          updated_at: snapshot.updatedAt,
        }, this.log);
        this.log(`[push] ${key} → ${result.sent || 0} 个目标`);
      }
    }
    return { ok: true, changed: true, rev };
  }

  /** 只读快照：浏览器没开也能取上一次登录态 */
  cached(domain) {
    const snapshot = store.snapshot();
    const key = normalizeDomain(domain);
    if (snapshot.domains?.[key]) return snapshot.domains[key];
    const list = (snapshot.cookies || []).filter((cookie) => {
      const cd = String(cookie.domain || '').replace(/^\.+/, '');
      return cd === key || key.endsWith(`.${cd}`) || cd.endsWith(`.${key}`);
    });
    return describeDomain(domain, list);
  }
}

