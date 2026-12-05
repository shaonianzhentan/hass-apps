/**
 * 元宝直连引擎（0.6.0）
 * 不走标签页、不抓 DOM：只凭 cookie + X-Uskey 直接 POST 元宝的对话接口。
 * - cookie 从容器里的浏览器读（Storage.getCookies），浏览器只负责登录
 * - X-Uskey 是腾讯 Qimei SDK 按设备指纹算的，抓一次可复用；过期时表现为软拒
 * - 一个 HA 会话对应一个元宝会话；元宝会话由 /api/user/agent/conversation/create 新建
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import * as cdp from './cdp.js';

export const YUANBAO = {
  site: 'yuanbao',
  name: '元宝',
  domain: 'yuanbao.tencent.com',
  chatUrl: 'https://yuanbao.tencent.com/chat/',
  agentId: 'naQivTmsDa',
};

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

/** 元宝在凭据失效时不报错，只回这一句软拒 */
const SOFT_REFUSAL = '抱歉，我无法回答这个问题，让我们换个话题再聊聊吧';
const REFUSAL_PREFIX = '抱歉，我无法回答这个问题';

/** 软拒有两种来源：凭据失效会让「所有提问」都软拒；话题被内容策略拦下只有「这一条」软拒。
 *  所以不能一见到软拒就当凭据过期，得先用一句无害的话探一下（0.6.1）。 */
const PROBE_TEXT = '你好';
const CRED_VERIFY_TTL = 5 * 60 * 1000;

/** 请求体模板：字段取自真实抓包，去掉与具体提问无关的会话残留 */
function bodyTemplate() {
  return {
    model: 'gpt_175B_0404',
    prompt: '',
    plugin: '',
    displayPrompt: '',
    displayPromptType: 1,
    agentId: YUANBAO.agentId,
    isTemporary: false,
    projectId: '',
    chatModelId: 'hunyuan_gpt_175B_0404',
    supportFunctions: ['openAutoSearchSwitch', 'autoInternetSearch'],
    docOpenid: '',
    options: {
      imageIntention: { needIntentionModel: true, backendUpdateFlag: 2, intentionStatus: true },
    },
    multimedia: [],
    supportHint: 1,
    chatModelExtInfo: JSON.stringify({
      modelId: 'hunyuan_gpt_175B_0404',
      agentModeModelSetting: { modelId: 'hunyuan_gpt_175B_0404' },
      supportFunctions: { internetSearch: '' },
      internetSearch: 'autoInternetSearch',
    }),
    applicationIdList: [],
    version: 'v2',
    extReportParams: null,
    isAtomInput: false,
    conversationId: '',
    offsetOfHour: 8,
    offsetOfMinute: 0,
  };
}

function tidy(text) {
  return String(text || '')
    .replace(/\[citation:\d+\]/g, '')
    .replace(/(正在搜索资料){2,}/g, '')
    .replace(/（全文\d+字）/g, '')
    .trim();
}

export class YuanbaoDirect {
  constructor({ manager, idleMinutes = 8, log = () => {}, dataDir = null } = {}) {
    this.manager = manager;
    this.idleMinutes = idleMinutes;
    this.log = log;
    this.dataDir = dataDir || process.env.VAULT_DATA_DIR || '/data';
    this.credPath = path.join(this.dataDir, 'assistant-yuanbao.json');
    this.sessions = new Map();
    this.cred = this.loadCred();
    this.sweeper = setInterval(() => this.reap(), 60 * 1000);
    if (this.sweeper.unref) this.sweeper.unref();
  }

  loadCred() {
    try {
      const raw = fs.readFileSync(this.credPath, 'utf8');
      const data = JSON.parse(raw);
      if (data && data.uskey) return data;
    } catch {
      /* 没有就空着 */
    }
    return { uskey: '', at: 0 };
  }

  saveCred() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.credPath, JSON.stringify(this.cred, null, 2));
    } catch (err) {
      this.log(`[yuanbao] 保存凭据失败：${err.message}`);
    }
  }

  async cookieHeader() {
    if (!this.manager.running) {
      const started = await this.manager.start(YUANBAO.chatUrl);
      if (!started.ok && !started.already) throw new Error(started.error || '浏览器启动失败');
    }
    this.manager.touch();
    const cookies = await cdp.getAllCookies();
    const mine = cookies.filter((c) => /(^|\.)(yuanbao\.tencent\.com|tencent\.com|qq\.com)$/.test(c.domain || ''));
    return mine.map((c) => `${c.name}=${c.value}`).join('; ');
  }

  /** 打开一次首页，从页面自己的 /api 请求里捡 X-Uskey；捡完就把标签页关掉 */
  async refresh({ keepTab = false } = {}) {
    if (!this.manager.running) {
      const started = await this.manager.start(YUANBAO.chatUrl);
      if (!started.ok && !started.already) throw new Error(started.error || '浏览器启动失败');
    }
    this.manager.touch();

    const created = await cdp.createTarget(YUANBAO.chatUrl);
    if (!created.targetId) throw new Error('新建标签页失败');
    const { client } = await cdp.connectTarget(created.targetId);

    let uskey = '';
    const off = client.on('Network.requestWillBeSent', (params) => {
      const url = params?.request?.url || '';
      if (!/yuanbao\.tencent\.com\/api\//.test(url) || uskey) return;
      const headers = params.request.headers || {};
      const key = Object.keys(headers).find((h) => h.toLowerCase() === 'x-uskey');
      // 抓到的就是页面已经 percent-encode 过的形态，解码会出现换行导致非法头，原样保留
      if (key) uskey = String(headers[key] || '').replace(/[\r\n]/g, '');
    });

    try {
      await client.send('Network.enable', {});
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline && !uskey) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!uskey) {
        // 首页有时不自己发请求，重载一次再等
        await client.send('Page.navigate', { url: YUANBAO.chatUrl }).catch(() => {});
        const again = Date.now() + 20000;
        while (Date.now() < again && !uskey) {
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
    } finally {
      off();
      client.close();
      if (!keepTab) await cdp.closeTarget(created.targetId).catch(() => {});
    }

    if (!uskey) throw new Error('没取到元宝的 X-Uskey，请确认浏览器里元宝是登录状态');
    this.cred = { uskey, at: Date.now() };
    this.saveCred();
    this.log(`[yuanbao] 已获取凭据，长度 ${uskey.length}`);
    return this.cred;
  }

  async ensureCred() {
    if (this.cred && this.cred.uskey) return this.cred.uskey;
    await this.refresh();
    return this.cred.uskey;
  }

  async createConversation() {
    const cookie = await this.cookieHeader();
    if (!cookie) throw new Error('读不到元宝 cookie，浏览器没在运行或没登录');
    const res = await fetch('https://yuanbao.tencent.com/api/user/agent/conversation/create', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: '*/*',
        'accept-encoding': 'identity',
        origin: 'https://yuanbao.tencent.com',
        referer: 'https://yuanbao.tencent.com/chat/',
        'user-agent': UA,
        cookie,
        'x-instance-id': '5',
      },
      body: '{}',
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => null);
    if (!data || !data.id) throw new Error(`新建元宝会话失败（HTTP ${res.status}）`);
    return data.id;
  }

  async open({ conversationId = 'default' } = {}) {
    const key = `yuanbao:${conversationId || 'default'}`;
    const existing = this.sessions.get(key);
    if (existing) {
      existing.lastActive = Date.now();
      return existing;
    }
    const session = {
      id: crypto.randomUUID(),
      key,
      site: YUANBAO,
      targetId: null,
      conversation: '',
      turn: 0,
      lastActive: Date.now(),
      reply: '',
    };
    this.sessions.set(key, session);
    this.log(`[yuanbao] 新建直连会话 key=${key}`);
    return session;
  }

  async chat({ conversationId = 'default', text, prompt = '', timeout = 45000, onDelta = null } = {}) {
    const session = await this.open({ conversationId });
    session.lastActive = Date.now();
    const question = session.turn === 0 && prompt ? `${prompt}\n\n${text}` : text;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const uskey = await this.ensureCred();
      if (!session.conversation) session.conversation = await this.createConversation();
      const reply = await this.streamOnce({ session, uskey, question, timeout, onDelta });
      const soft = reply.startsWith(REFUSAL_PREFIX);
      if (soft) {
        // 先分清是「登录态废了」还是「这条话题被内容策略拦了」，别一软拒就去重抓
        const credOk = await this.verifyCred(uskey);
        if (credOk) {
          this.log('[yuanbao] 软拒但探针正常 → 判定为内容拦截，原样返回，不重抓凭据');
          session.turn += 1;
          session.reply = reply;
          session.lastActive = Date.now();
          return { reply, refusal: 'content', session: session.id, conversation: session.conversation };
        }
        if (attempt === 0) {
          this.log('[yuanbao] 软拒且探针也软拒 → 判定凭据失效，重新抓 X-Uskey 再试一次');
          this.cred = { uskey: '', at: 0 };
          await this.refresh();
          continue;
        }
        throw new Error('元宝登录态已失效（仅问候也被软拒），请重新扫码登录元宝后再试');
      }
      session.turn += 1;
      session.reply = reply;
      session.lastActive = Date.now();
      return { reply, session: session.id, conversation: session.conversation };
    }
    throw new Error('元宝对话失败');
  }

  /** 探针：用同一凭据问一句无关紧要的话，判断软拒是「凭据失效」还是「话题拦截」。
   *  为了不污染用户会话，探针单开一个会话；确认凭据可用后 5 分钟内不再重复探。 */
  async verifyCred(uskey) {
    if (this.cred && this.cred.verifiedAt && Date.now() - this.cred.verifiedAt < CRED_VERIFY_TTL) {
      return true;
    }
    try {
      const conversation = await this.createConversation();
      const reply = await this.streamOnce({
        session: { conversation },
        uskey,
        question: PROBE_TEXT,
        timeout: 20000,
        onDelta: null,
      });
      if (reply && !reply.startsWith(REFUSAL_PREFIX)) {
        if (this.cred) this.cred.verifiedAt = Date.now();
        this.log(`[yuanbao] 探针正常（${reply.slice(0, 20)}）→ 凭据可用`);
        return true;
      }
      return false;
    } catch (err) {
      this.log(`[yuanbao] 探针请求失败：${err.message}`);
      return false;
    }
  }

  async streamOnce({ session, uskey, question, timeout, onDelta }) {
    const cookie = await this.cookieHeader();
    const body = bodyTemplate();
    body.prompt = question;
    body.displayPrompt = question;
    body.conversationId = session.conversation;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    let res;
    try {
      res = await fetch(`https://yuanbao.tencent.com/api/chat/${session.conversation}`, {
        method: 'POST',
        headers: {
          'content-type': 'text/plain;charset=UTF-8',
          accept: '*/*',
          'accept-encoding': 'identity',
          origin: 'https://yuanbao.tencent.com',
          referer: `https://yuanbao.tencent.com/chat/${YUANBAO.agentId}/${session.conversation}`,
          'user-agent': UA,
          cookie,
          'x-instance-id': '5',
          'x-event-input-type': '11',
          'x-commit-tag': '76914464',
          'x-uskey': uskey,
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      throw new Error(`元宝请求失败：${err.message}`);
    }
    if (!res.ok) {
      clearTimeout(timer);
      throw new Error(`元宝返回 HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let reply = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() || '';
        for (const part of parts) {
          const line = part.split('\n').find((item) => item.trim().startsWith('data:'));
          if (!line) continue;
          let payload;
          try {
            payload = JSON.parse(line.trim().slice(5));
          } catch {
            continue;
          }
          if (typeof payload.msg === 'string' && payload.msg) {
            reply += payload.msg;
            const piece = payload.msg.replace(/\[citation:\d+\]/g, '');
            if (piece && onDelta) onDelta(piece);
          } else if (typeof payload.content === 'string' && payload.content) {
            reply += payload.content;
            if (onDelta) onDelta(payload.content);
          }
        }
      }
    } catch (err) {
      if (err.name !== 'AbortError') throw err;
    } finally {
      clearTimeout(timer);
      reader.cancel().catch(() => {});
    }

    const clean = tidy(reply);
    if (!clean) throw new Error('元宝没有返回正文（可能被风控或会话失效）');
    // 软拒是一整句一次性回来的，真答案通常有多条增量
    if (clean === SOFT_REFUSAL || clean.startsWith(REFUSAL_PREFIX)) return clean;
    return clean;
  }

  list() {
    return [...this.sessions.values()].map((session) => ({
      id: session.id,
      key: session.key,
      site: 'yuanbao',
      target_id: null,
      turn: session.turn,
      conversation: session.conversation,
      idle_seconds: Math.floor((Date.now() - session.lastActive) / 1000),
      last_reply_chars: (session.reply || '').length,
    }));
  }

  async close(id) {
    for (const [key, session] of this.sessions) {
      if (session.id === id) {
        this.sessions.delete(key);
        return true;
      }
    }
    return false;
  }

  async probe() {
    let cookieCount = 0;
    let loggedIn = false;
    try {
      const cookies = await cdp.getAllCookies();
      const mine = cookies.filter((c) => /(^|\.)(yuanbao\.tencent\.com|tencent\.com|qq\.com)$/.test(c.domain || ''));
      cookieCount = mine.length;
      loggedIn = mine.some((c) => c.name === 'hy_user');
    } catch (err) {
      return { site: 'yuanbao', ok: false, error: err.message };
    }
    return {
      site: 'yuanbao',
      ok: loggedIn && Boolean(this.cred && this.cred.uskey),
      logged_in: loggedIn,
      cookie_count: cookieCount,
      uskey: this.cred && this.cred.uskey ? `${this.cred.uskey.slice(0, 8)}…(${this.cred.uskey.length})` : '',
      uskey_age_seconds: this.cred && this.cred.at ? Math.floor((Date.now() - this.cred.at) / 1000) : null,
      mode: 'direct',
    };
  }

  reap() {
    const limit = Date.now() - this.idleMinutes * 60 * 1000;
    for (const [key, session] of this.sessions) {
      if (session.lastActive < limit) {
        this.sessions.delete(key);
        this.log(`[yuanbao] 回收空闲会话 ${key}`);
      }
    }
  }

  async shutdown() {
    clearInterval(this.sweeper);
    this.sessions.clear();
  }
}
