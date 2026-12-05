/**
 * 网页助手：把浏览器里的豆包/元宝当成一个"对话引擎"。
 * - 一个会话（HA 的 conversation_id）对应一个标签页，不保留历史
 * - 新对话开新页，空闲 N 分钟自动关页
 * - 页面内注入脚本：负责填字、点发送、把回复增量通过 CDP 绑定回传给 Node
 */
import crypto from 'node:crypto';

import * as cdp from './cdp.js';

export const ASSISTANT_SITES = {
  doubao: {
    site: 'doubao',
    name: '豆包',
    domain: 'doubao.com',
    chatUrl: 'https://www.doubao.com/chat/',
  },
  yuanbao: {
    site: 'yuanbao',
    name: '元宝',
    domain: 'yuanbao.tencent.com',
    chatUrl: 'https://yuanbao.tencent.com/chat/',
  },
};

const BINDING = '__vaultEmit';

// 注入到页面里的脚本：填字 / 点发送，正文以「拦 SSE 增量」为主、DOM 读取兜底
export const HOOK = String.raw`(() => {
  if (window.__vaultAssistantReady) return;
  window.__vaultAssistantReady = true;

  const emit = (payload) => {
    try {
      if (window.__vaultEmit) window.__vaultEmit(JSON.stringify(payload));
    } catch (err) { /* 绑定断了就算了 */ }
  };
  const visible = (el) => {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const textOf = (el) => String((el && (el.innerText || el.textContent)) || '').trim();
  const bodyText = () => String(document.body ? document.body.innerText : '').replace(/\u00a0/g, ' ');

  // 豆包的对话区是虚拟列表（div.list_items > div.v_list_row），每条消息的正文在行内的 [class*="md-box-root"]。
  // 之前拿 document.body.innerText 做前后缀差量，左侧会话列表一插新条目整个前缀就变了，差量只剩底栏几行字，
  // 于是永远“没采集到回复”。这里只读消息正文块，跟左侧列表无关。
  function answerBlocks() {
    return [...document.querySelectorAll('[class*="md-box-root"]')]
      .filter(visible)
      .map((el) => textOf(el));
  }

  function readAnswer(message) {
    const blocks = answerBlocks();
    if (!blocks.length) return '';
    // 找到自己那条提问所在块，后面的第一块非空正文就是回答
    let idx = -1;
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const text = blocks[i];
      if (message && (text === message || text.includes(message))) { idx = i; break; }
    }
    const after = idx >= 0 ? blocks.slice(idx + 1) : blocks;
    for (let i = after.length - 1; i >= 0; i -= 1) {
      const text = cleanTail(after[i]);
      if (text && text !== message) return text;
    }
    return '';
  }

  function findInput() {
    const list = [
      ...document.querySelectorAll('div[contenteditable="true"]'),
      ...document.querySelectorAll('textarea'),
    ].filter(visible);
    return list.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0] || null;
  }

  function setText(el, text) {
    el.focus();
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
      if (desc && desc.set) desc.set.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return 'value';
    }
    try {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.execCommand('insertText', false, text);
    } catch (err) { /* 老页面可能不支持 */ }
    if (textOf(el) !== text) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    }
    return 'editable';
  }

  function pressEnter(el) {
    for (const type of ['keydown', 'keypress', 'keyup']) {
      el.dispatchEvent(new KeyboardEvent(type, {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
      }));
    }
  }

  function findSendButton() {
    const buttons = [...document.querySelectorAll('button, [role="button"]')].filter(visible);
    return buttons.find((btn) => {
      const label = (btn.getAttribute('aria-label') || '') + ' ' + (btn.getAttribute('title') || '') + ' ' + textOf(btn);
      return /发送|send/i.test(label);
    }) || null;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function commonPrefix(a, b) {
    const max = Math.min(a.length, b.length);
    let i = 0;
    while (i < max && a[i] === b[i]) i += 1;
    return i;
  }

  function commonSuffix(a, b) {
    const max = Math.min(a.length, b.length);
    let i = 0;
    while (i < max && a[a.length - 1 - i] === b[b.length - 1 - i]) i += 1;
    return i;
  }

  // 新消息插在对话列表中间，前后都会和发送前一致：
  // 砍掉共同前缀和共同后缀，中间那段才是新增内容，避免把输入框、底栏一起带出来。
  function extractAdded(base, current) {
    const prefix = commonPrefix(base, current);
    const maxSuffix = Math.min(base.length - prefix, current.length - prefix);
    let suffix = 0;
    while (suffix < maxSuffix && base[base.length - 1 - suffix] === current[current.length - 1 - suffix]) {
      suffix += 1;
    }
    return current.slice(prefix, current.length - suffix);
  }

  const NOISE = ['停止生成', '复制', '重新生成', '分享', '点赞', '点踩', '展开', '收起', '深度思考', '编辑', '删除', '引用'];
  function cleanTail(raw) {
    let text = String(raw || '').trim();
    // 豆包会在正文末尾附一句「（全文196字）」，不是回答内容
    text = text.replace(/[（(]全文\s*\d+\s*字[）)]\s*$/, '').trim();
    for (let i = 0; i < 8; i += 1) {
      const before = text;
      for (const word of NOISE) {
        if (text.endsWith(word)) text = text.slice(0, -word.length).trim();
        if (text.startsWith(word) && text.length > word.length) text = text.slice(word.length).trim();
      }
      if (text === before) break;
    }
    return text;
  }

  // ---------- 网络层：直接拦 SSE，拿模型输出的逐字增量 ----------
  // 豆包 /chat/completion 是 text/event-stream，事件里 {"text":"..."} 就是新增的字，
  // patch_value.content_block[].content.text_block.text 是块内新增的字，end_type>=2 表示这轮说完。
  // 这样取正文不依赖 DOM 层级，页面改版不影响；DOM 只留作兜底。
  const stream = { text: '', done: false, events: 0, startedAt: 0, turn: 0, mid: '', userText: '' };

  function resetStream() {
    stream.text = '';
    stream.done = false;
    stream.events = 0;
    stream.startedAt = 0;
    stream.mid = '';
    stream.userText = '';
    // 代次 +1：之后新建的请求才算这一轮，上一轮迟到的尾巴一律忽略
    stream.turn += 1;
  }

  // 从服务端回显的用户消息里取「实际发出去的文本」，用来自查有没有把上一轮的话拼进去
  function readUserMessage(message) {
    if (!message || typeof message.content !== 'string') return;
    try {
      const blocks = JSON.parse(message.content);
      for (const block of blocks || []) {
        const tb = block && block.content && block.content.text_block;
        if (tb && typeof tb.text === 'string' && tb.text) {
          stream.userText = tb.text;
          emit({ type: 'usertext', text: tb.text });
          return;
        }
      }
    } catch (err) { /* ignore */ }
  }

  function trace(text, mid) {
    if (!window.__vaultDebug) return;
    window.__vaultSse = window.__vaultSse || [];
    if (window.__vaultSse.length > 2000) return;
    window.__vaultSse.push({ t: Date.now(), gen: stream.turn, mid: mid || stream.mid, text });
  }

  function appendChunk(text, gen, mid) {
    if (!text) return;
    if (gen !== stream.turn) return; // 上一轮没结束的尾巴，不算这一轮
    stream.text += text;
    trace(text, mid);
    if (active) emit({ type: 'append', text });
  }

  function blockTexts(list, gen, mid) {
    for (const block of list || []) {
      if (!block || block.block_type !== 10000) continue; // 10000=正文，10101=搜索进度这类提示块
      const tb = block.content && block.content.text_block;
      if (tb && typeof tb.text === 'string') appendChunk(tb.text, gen, mid);
    }
  }

  function handleSseObject(obj, gen) {
    if (!obj || typeof obj !== 'object' || gen !== stream.turn) return;
    stream.events += 1;
    if (obj.message) readUserMessage(obj.message);
    const mid = typeof obj.message_id === 'string' ? obj.message_id : '';
    if (mid) stream.mid = mid;
    if (typeof obj.text === 'string') appendChunk(obj.text, gen, mid || stream.mid);
    if (obj.content) blockTexts(obj.content.content_block, gen, mid || stream.mid);
    if (Array.isArray(obj.patch_op)) {
      for (const op of obj.patch_op) {
        if (op && op.patch_object === 1 && op.patch_value) blockTexts(op.patch_value.content_block, gen, mid || stream.mid);
      }
    }
    if (obj.end_type !== undefined && Number(obj.end_type) >= 2) {
      stream.done = true;
      if (active) finish('stream');
    }
  }

  function feedSsePart(part, gen) {
    for (const line of String(part || '').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const raw = trimmed.slice(5).trim();
      if (!raw) continue;
      if (raw === '[DONE]') {
        if (gen !== stream.turn) continue;
        stream.done = true;
        if (active) finish('stream-end');
        continue;
      }
      let obj = null;
      try { obj = JSON.parse(raw); } catch (err) { continue; }
      if (gen === stream.turn && !stream.startedAt) stream.startedAt = Date.now();
      handleSseObject(obj, gen);
    }
  }

  async function readSse(body, gen) {
    let reader = null;
    try { reader = body.getReader(); } catch (err) { return; }
    const decoder = new TextDecoder();
    let buf = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split('\n\n');
        buf = parts.pop() || '';
        for (const part of parts) feedSsePart(part, gen);
      }
      if (buf) feedSsePart(buf, gen);
    } catch (err) { /* 流被中断就算了 */ }
  }

  const isChatStream = (url, type) => {
    const contentType = String(type || '').toLowerCase();
    if (contentType.includes('text/event-stream')) return true;
    return /\/chat\/completion|\/completion(\?|$)|\/conversation/i.test(String(url || ''));
  };

  // 只复制（clone）对话流那一条响应，页面自己照常消费，行为不受影响
  if (!window.__vaultNetHooked && typeof window.fetch === 'function') {
    window.__vaultNetHooked = true;
    const origFetch = window.fetch;
    window.fetch = function (...args) {
      const request = args[0];
      const gen = stream.turn; // 请求发起时的代次，回复也算在这一代
      return origFetch.apply(this, args).then((response) => {
        try {
          const url = typeof request === 'string' ? request : (request && request.url) || '';
          const type = response && response.headers && response.headers.get('content-type');
          if (response && response.body && typeof response.clone === 'function' && isChatStream(url, type)) {
            readSse(response.clone().body, gen);
          }
        } catch (err) { /* 拦不到就退回 DOM 采集 */ }
        return response;
      });
    };
  }

  // XHR 版本（站点换实现时兜一层），用 progress 事件增量读 responseText
  if (!window.__vaultXhrHooked && window.XMLHttpRequest) {
    window.__vaultXhrHooked = true;
    const proto = window.XMLHttpRequest.prototype;
    const origOpen = proto.open;
    const origSend = proto.send;
    proto.open = function (method, url, ...rest) {
      this.__vaultUrl = String(url || '');
      return origOpen.call(this, method, url, ...rest);
    };
    proto.send = function (...args) {
      try {
        const gen = stream.turn;
        this.__vaultGen = gen;
        this.__vaultConsumed = 0;
        this.addEventListener('progress', () => {
          const url = this.__vaultUrl || '';
          const type = this.getResponseHeader ? this.getResponseHeader('content-type') : '';
          if (!isChatStream(url, type)) return;
          const full = String(this.responseText || '');
          const consumed = this.__vaultConsumed || 0;
          if (full.length <= consumed) return;
          const fresh = full.slice(consumed);
          this.__vaultConsumed = full.length;
          for (const part of fresh.split('\n\n')) feedSsePart(part, this.__vaultGen);
        });
      } catch (err) { /* ignore */ }
      return origSend.apply(this, args);
    };
  }

  let active = false;
  let sentText = '';
  let baseText = '';
  let lastReply = '';
  let pollTimer = null;
  let stableTimer = null;
  let startedAt = 0;
  let stalledSent = false;
  let sentConfirmed = false;

  function stopPoll() {
    if (pollTimer) clearInterval(pollTimer);
    if (stableTimer) clearTimeout(stableTimer);
    pollTimer = null;
    stableTimer = null;
  }

  function finish(reason) {
    if (!active) return;
    active = false;
    stopPoll();
    const streamText = cleanTail(stream.text);
    const text = streamText || lastReply;
    lastReply = text;
    emit({ type: 'done', text, reason, via: streamText ? 'stream' : 'dom' });
  }

  function restartStable() {
    if (stableTimer) clearTimeout(stableTimer);
    stableTimer = setTimeout(() => finish('stable'), 2200);
  }

  function poll() {
    if (!active) return;
    if (Date.now() - startedAt > 90000) {
      finish('timeout');
      return;
    }
    // 网络层已经在吐字：以 SSE 为准，DOM 不再参与，避免两套来源打架
    if (stream.text) {
      if (stream.done) finish('stream');
      return;
    }
    const answer = readAnswer(sentText);
    if (answer) sentConfirmed = true;
    if (!answer) {
      // 发出去 6 秒还没有任何正文：告诉 Node 侧，好在失败时报准确的因
      if (!stalledSent && !lastReply && Date.now() - startedAt > 6000) {
        stalledSent = true;
        emit({ type: 'stalled', bodyChanged: answerBlocks().length > 0, chars: bodyText().length, sseEvents: stream.events });
      }
      return;
    }
    if (answer !== lastReply) {
      lastReply = answer;
      emit({ type: 'delta', text: answer });
      restartStable();
    }
  }

  // 清空输入框：上一轮发完后这里常常还留一个换行，不清掉下一句就会接在后面变成一条消息
  window.__vaultClearInput = () => {
    const input = findInput();
    if (!input) return { ok: false, error: '页面上没找到输入框' };
    input.focus();
    if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
      const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value');
      if (desc && desc.set) desc.set.call(input, '');
      else input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      try {
        const range = document.createRange();
        range.selectNodeContents(input);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        document.execCommand('delete');
      } catch (err) { /* ignore */ }
      if (textOf(input)) {
        input.textContent = '';
        input.dispatchEvent(new InputEvent('input', { bubbles: true, data: '', inputType: 'deleteContentBackward' }));
      }
    }
    return { ok: true, text: textOf(input) };
  };

  // options.typed = 由 Node 侧用 CDP 的 Input.insertText 真实敲进去的，页面里就不用再填一遍
  window.__vaultSend = async (text, options) => {
    const input = findInput();
    if (!input) return { ok: false, error: '页面上没找到输入框' };
    const message = String(text || '').trim();
    if (!message) return { ok: false, error: '要发送的内容是空的' };
    const opts = options || {};

    baseText = bodyText();
    sentText = message;
    input.focus();
    if (!opts.typed) setText(input, message);
    // 不论谁填的字，发之前核对一遍输入框内容，防止上一轮残留把两条消息拼成一条
    if (textOf(input) !== message) setText(input, message);

    // 点发送之前把上一轮的流清空，新请求的事件从 0 开始累计
    resetStream();

    // 豆包的发送按钮要等编辑器拿到内容后才会出现/可点，
    // 而且合成 Enter 它不认（实测填字后按回车，字还在框里），所以以点按钮为准，点完用“输入框是否被清空”验证真的发出去了
    let method = '';
    let cleared = false;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await sleep(attempt === 0 ? 150 : 250);
      const button = findSendButton();
      if (button && !button.disabled) {
        button.click();
        method = 'button';
      } else if (attempt >= 2) {
        pressEnter(input);
        method = method || 'enter';
      }
      await sleep(200);
      if (textOf(input) === '') {
        cleared = true;
        break;
      }
      // 内容被清掉又被填回（或压根没动），补一次再试
      if (textOf(input) !== message) setText(input, message);
    }

    if (!cleared) {
      return { ok: false, error: '点了发送但输入框没清空，消息很可能没发出去（可能要登录，或页面改版）' };
    }

    active = true;
    lastReply = '';
    startedAt = Date.now();
    stalledSent = false;
    sentConfirmed = false;
    stopPoll();
    pollTimer = setInterval(poll, 250);
    emit({ type: 'sent', method: method || 'button' });
    // 点按钮到确认清空之间有几百毫秒，这期间流可能已经吐了字，补发一次
    if (stream.text) {
      emit({ type: 'append', text: stream.text });
      restartStable();
    }
    if (stream.done) {
      finish('stream');
      return { ok: true, method: method || 'button' };
    }
    setTimeout(poll, 300);
    return { ok: true, method: method || 'button' };
  };

  window.__vaultProbe = () => {
    const input = findInput();
    const buttons = [...document.querySelectorAll('button, [role="button"]')]
      .filter(visible)
      .map((btn) => ({
        text: textOf(btn).slice(0, 40),
        aria: btn.getAttribute('aria-label') || '',
        disabled: Boolean(btn.disabled),
      }))
      .slice(-30);
    return {
      url: location.href,
      title: document.title,
      input: input ? {
        tag: input.tagName,
        editable: input.getAttribute('contenteditable'),
        value: textOf(input).slice(0, 40),
      } : null,
      buttons,
      bodyLen: bodyText().length,
      bodyTail: bodyText().slice(-800),
      net: { turn: stream.turn, events: stream.events, chars: stream.text.length, done: stream.done },
    };
  };

  let announced = false;
  const readyTimer = setInterval(() => {
    if (announced) return;
    if (findInput()) {
      announced = true;
      clearInterval(readyTimer);
      emit({ type: 'ready', url: location.href });
    }
  }, 500);
  if (readyTimer.unref) readyTimer.unref();
})();`;

export class AssistantHub {
  constructor({ manager, idleMinutes = 8, log = () => {} } = {}) {
    this.manager = manager;
    this.idleMinutes = idleMinutes;
    this.log = log;
    this.sessions = new Map();
    this.sweeper = setInterval(() => this.reap(), 60 * 1000);
    if (this.sweeper.unref) this.sweeper.unref();
  }

  siteOf(name) {
    const site = ASSISTANT_SITES[String(name || 'doubao').toLowerCase()];
    if (!site) throw new Error(`不支持的网页助手：${name}`);
    return site;
  }

  list() {
    return [...this.sessions.values()].map((session) => ({
      id: session.id,
      key: session.key,
      site: session.site.site,
      target_id: session.targetId,
      turn: session.turn,
      idle_seconds: Math.floor((Date.now() - session.lastActive) / 1000),
      last_reply_chars: (session.reply || '').length,
    }));
  }

  async alive(session) {
    try {
      const targets = await cdp.listTargets();
      return targets.some((item) => item.id === session.targetId);
    } catch {
      return false;
    }
  }

  async open({ site: siteName, conversationId }) {
    const site = this.siteOf(siteName);
    const key = `${site.site}:${conversationId || 'default'}`;
    const existing = this.sessions.get(key);
    if (existing) {
      if (await this.alive(existing)) {
        existing.lastActive = Date.now();
        return existing;
      }
      await this.close(existing.id);
    }

    if (!this.manager.running) {
      const started = await this.manager.start(site.chatUrl);
      if (!started.ok && !started.already) throw new Error(started.error || '浏览器启动失败');
    }
    this.manager.touch();

    const created = await cdp.createTarget(site.chatUrl);
    if (!created.targetId) throw new Error('新建标签页失败');
    await new Promise((resolve) => setTimeout(resolve, 250));

    const { client } = await cdp.connectTarget(created.targetId);
    const session = {
      id: crypto.randomUUID(),
      key,
      site,
      targetId: created.targetId,
      client,
      lastActive: Date.now(),
      turn: 0,
      reply: '',
      done: null,
    };

    client.on('Runtime.bindingCalled', (params) => {
      if (params.name !== BINDING) return;
      let payload = {};
      try {
        payload = JSON.parse(params.payload || '{}');
      } catch {
        return;
      }
      this.handleEvent(session, payload);
    });

    await client.send('Runtime.enable');
    await client.send('Page.enable');
    await client.send('Runtime.addBinding', { name: BINDING });
    await client.send('Page.addScriptToEvaluateOnNewDocument', { source: HOOK });
    await client.send('Page.navigate', { url: site.chatUrl });
    await this.waitReady(session);

    this.sessions.set(key, session);
    this.log(`[assistant] 新标签页 ${site.name} key=${key}`);
    return session;
  }

  handleEvent(session, payload) {
    // 网络层拦截到的是「一个片段」，直接追加，不用前后缀做差量
    if (payload.type === 'append' && payload.text) {
      session.reply = (session.reply || '') + payload.text;
      session.emitted = session.reply;
      session.lastActive = Date.now();
      if (session.onDelta) session.onDelta(payload.text);
    }
    if (payload.type === 'delta' && payload.text) {
      const previous = session.emitted || '';
      const next = payload.text;
      let delta = next;
      if (next.startsWith(previous)) delta = next.slice(previous.length);
      session.emitted = next;
      session.reply = next;
      session.lastActive = Date.now();
      if (delta && session.onDelta) session.onDelta(delta);
    }
    if (payload.type === 'usertext' && payload.text) {
      session.userText = payload.text;
    }
    if (payload.type === 'stalled') {
      session.stalled = payload;
    }
    if (payload.type === 'done') {
      const next = payload.text || session.reply || '';
      const previous = session.reply || '';
      let delta = '';
      if (next !== previous) {
        if (next.startsWith(previous)) delta = next.slice(previous.length);
        // 只是把尾部噪声（如「（全文196字）」）裁掉时，不再补发
        else if (!previous.startsWith(next)) delta = next;
      }
      session.reply = next;
      session.emitted = next;
      if (delta && session.onDelta) session.onDelta(delta);
      const done = session.done;
      session.done = null;
      if (done) done(session.reply || '');
    }
  }

  async waitReady(session, timeout = 30000) {
    const startedAt = Date.now();
    const deadline = startedAt + timeout;
    let reloaded = false;
    while (Date.now() < deadline) {
      try {
        const probe = await cdp.evaluateIn(
          session.targetId,
          '(window.__vaultProbe ? window.__vaultProbe() : null)',
          3000,
        );
        if (probe && probe.input) {
          this.log(`[assistant] 页面就绪 ${session.site.name}`);
          return true;
        }
        // 页面还是白的（正文几乎为空），且已经给了 10 秒：重载一次再等
        if (probe && !reloaded && (probe.bodyLen || 0) < 60 && Date.now() - startedAt > 10000) {
          reloaded = true;
          this.log(`[assistant] 页面几乎是空的，重载一次`);
          await cdp.evaluateIn(session.targetId, 'location.reload()', 3000).catch(() => {});
        }
      } catch {
        /* 页面还在加载 */
      }
      await new Promise((resolve) => setTimeout(resolve, 600));
    }

    // 失败时把页面真实状态带进错误里，别只说一句“没找到输入框”
    let detail = '';
    try {
      const probe = await cdp.evaluateIn(
        session.targetId,
        '(window.__vaultProbe ? window.__vaultProbe() : null)',
        3000,
      );
      if (probe) {
        const tail = String(probe.bodyTail || '').replace(/\s+/g, ' ').slice(-120);
        const looksLogin = /登录|扫码|登录后/.test(String(probe.bodyTail || ''));
        detail = `（当前页 ${probe.url || '?'}，正文 ${probe.bodyLen || 0} 字${looksLogin ? '，页面上有登录入口，基本是没登录' : ''}：${tail}）`;
      }
    } catch {
      detail = '（页面脚本执行不通，标签页可能已经崩了）';
    }
    throw new Error(`${session.site.name} 页面没准备好（没找到输入框）${detail}`);
  }

  async chat({ site, conversationId, text, prompt, timeout = 45000, onDelta = null }) {
    const session = await this.open({ site, conversationId });
    session.lastActive = Date.now();
    this.manager.touch();

    const message = session.turn === 0 && prompt ? `${prompt}\n\n用户说：${text}` : text;
    session.turn += 1;
    session.emitted = '';
    session.reply = '';
    session.onDelta = onDelta;
    session.stalled = null;
    session.userText = null;

    // 先挂好"等回复"的回调，再发送，避免回复太快把 done 事件漏掉
    if (session.done) throw new Error('上一轮还没结束，等它回答完再发');
    const replyPromise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        session.done = null;
        resolve(session.reply || '');
      }, timeout);
      session.done = (value) => {
        clearTimeout(timer);
        resolve(value || '');
      };
    });

    // 先把字用 CDP 的 Input.insertText 真实敲进输入框（页面里 execCommand 填的字编辑器可能不认），
    // 再让页面脚本点发送；敲不进去就退回页面内自己填
    // 敲之前先把输入框清干净（页面常常留一个换行），否则这一轮的话会接在残留后面变成一条拼接消息
    try {
      await cdp.evaluateIn(
        session.targetId,
        '(window.__vaultClearInput ? window.__vaultClearInput() : null)',
        5000,
      );
    } catch (err) {
      this.log(`[assistant] 清空输入框失败（继续尝试）：${err.message}`);
    }

    let typed = true;
    try {
      await cdp.typeIntoInput(session.targetId, message, 5000);
    } catch (err) {
      typed = false;
      this.log(`[assistant] CDP 输入失败，退回页面内填字：${err.message}`);
    }

    const sent = await cdp.evaluateIn(
      session.targetId,
      `window.__vaultSend ? window.__vaultSend(${JSON.stringify(message)}, ${JSON.stringify({ typed })}) : {ok:false,error:'页面脚本没注入'}`,
      5000,
    );
    if (!sent || sent.ok !== true) {
      if (session.done) session.done('');
      session.onDelta = null;
      throw new Error((sent && sent.error) || '发送失败');
    }

    try {
      const reply = await replyPromise;
      // 用服务端回显的提问核对：如果实际发出去的文本比预期多了前缀，说明输入框有残留，这一轮回答是不能用的
      if (session.userText) {
        const norm = (value) => String(value).replace(/\s+/g, '');
        const actual = norm(session.userText);
        const expect = norm(message);
        if (actual !== expect) {
          if (actual.endsWith(expect)) {
            throw new Error(`发出去的消息前面粘了上一轮的内容（实际：${String(session.userText).slice(0, 60)}…）`);
          }
          this.log(`[assistant] 服务端记录的提问与预期不同：${String(session.userText).slice(0, 60)}`);
        }
      }
      if (!reply) {
        const stalled = session.stalled;
        let hint = `（等了 ${timeout} 毫秒没有新增文字）`;
        if (stalled) {
          if (Number(stalled.sseEvents || 0) === 0) {
            hint = '（一个 /chat/completion 流都没拦到，可能站点换了接口，或者消息没真的发出去）';
          } else {
            hint = stalled.bodyChanged
              ? '（拦到了对话流，但里面没有正文，可能模型换了返回结构）'
              : '（消息看起来发出去了，但没拿到正文，可能是页面结构变了）';
          }
        }
        throw new Error(`没采集到回复内容${hint}`);
      }
      return { reply, session: session.id, site: session.site.site };
    } finally {
      session.onDelta = null;
    }
  }

  async probe(siteName) {
    const session = await this.open({ site: siteName, conversationId: `probe-${Date.now()}` });
    const detail = await cdp.evaluateIn(session.targetId, 'window.__vaultProbe()', 5000);
    await this.close(session.id);
    return detail;
  }

  async close(id) {
    for (const [key, session] of this.sessions) {
      if (session.id !== id) continue;
      this.sessions.delete(key);
      try {
        session.client.close();
      } catch {
        /* ignore */
      }
      await cdp.closeTarget(session.targetId);
      this.log(`[assistant] 关闭标签页 ${session.site.name}`);
      return true;
    }
    return false;
  }

  reap() {
    const limit = this.idleMinutes * 60 * 1000;
    for (const session of this.sessions.values()) {
      if (session.done) continue;
      if (Date.now() - session.lastActive < limit) continue;
      this.close(session.id).catch(() => {});
      this.log(`[assistant] 空闲 ${this.idleMinutes} 分钟，回收标签页`);
    }
  }

  async shutdown() {
    if (this.sweeper) clearInterval(this.sweeper);
    for (const session of [...this.sessions.values()]) {
      await this.close(session.id).catch(() => {});
    }
  }
}
