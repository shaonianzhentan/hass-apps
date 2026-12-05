import { WebSocket } from 'ws';

const DEBUG_PORT = Number(process.env.CHROME_DEBUG_PORT || 9222);

async function endpoint(pathname, timeout = 3000) {
  const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/${pathname}`, {
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`CDP ${pathname} ${response.status}`);
  return response.json();
}

export class Client {
  constructor(url) {
    this.url = url;
    this.socket = null;
    this.seq = 0;
    this.pending = new Map();
    this.handlers = new Map();
  }

  /** 监听 CDP 事件，例如 Runtime.bindingCalled */
  on(method, fn) {
    const list = this.handlers.get(method) || [];
    list.push(fn);
    this.handlers.set(method, list);
    return () => {
      const current = this.handlers.get(method) || [];
      this.handlers.set(method, current.filter((item) => item !== fn));
    };
  }

  connect() {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url, { perMessageDeflate: false, handshakeTimeout: 4000 });
      this.socket = socket;
      socket.on('open', resolve);
      socket.on('error', reject);
      socket.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        const item = msg.id ? this.pending.get(msg.id) : null;
        if (item) {
          this.pending.delete(msg.id);
          clearTimeout(item.timer);
          if (msg.error) item.reject(new Error(msg.error.message || 'CDP error'));
          else item.resolve(msg.result);
          return;
        }
        if (msg.method) {
          const list = this.handlers.get(msg.method) || [];
          for (const fn of list) {
            try {
              fn(msg.params || {});
            } catch {
              /* 事件回调异常不影响连接 */
            }
          }
        }
      });
      socket.on('close', () => {
        for (const [, item] of this.pending) {
          clearTimeout(item.timer);
          item.reject(new Error('CDP 连接已关闭'));
        }
        this.pending.clear();
      });
    });
  }

  send(method, params = {}, timeout = 8000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.socket?.close();
    } catch {
      /* ignore */
    }
  }
}

async function withClient(pathname, fn) {
  const info = await endpoint(pathname);
  const client = new Client(info.webSocketDebuggerUrl);
  await client.connect();
  try {
    return await fn(client, info);
  } finally {
    client.close();
  }
}

/** 浏览器级接口：读全部 cookie（含 HttpOnly） */
export async function getAllCookies() {
  const result = await withClient('json/version', (client) => client.send('Storage.getCookies', {}));
  return result.cookies || [];
}

/** 页面级接口：当前页面地址、跳转、截图 */
async function withPage(fn) {
  const targets = await endpoint('json/list');
  let page = targets.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
  if (!page) {
    await withClient('json/version', (client) =>
      client.send('Target.createTarget', { url: 'about:blank' }),
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    const again = await endpoint('json/list');
    page = again.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
  }
  if (!page) throw new Error('找不到浏览器页面');
  const client = new Client(page.webSocketDebuggerUrl);
  await client.connect();
  try {
    return await fn(client, page);
  } finally {
    client.close();
  }
}

export async function navigate(url) {
  return withPage(async (client) => {
    const result = await client.send('Page.navigate', { url });
    return result;
  });
}

export async function currentUrl() {
  return withPage(async (client) => {
    try {
      const result = await client.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
      return result.result?.value || '';
    } catch {
      return '';
    }
  });
}

export async function screenshot() {
  return withPage(async (client) => {
    const result = await client.send('Page.captureScreenshot', { format: 'png', quality: 80 }, 12000);
    return result.data || '';
  });
}

export async function browserReady(timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const info = await endpoint('json/version', 1500);
      if (info && info.webSocketDebuggerUrl) return info;
    } catch {
      /* 还没起来 */
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error('浏览器调试端口没有就绪');
}

export async function browserAlive() {
  try {
    const info = await endpoint('json/version', 1200);
    return !!(info && info.webSocketDebuggerUrl);
  } catch {
    return false;
  }
}

/** 列出所有标签页 */
export async function listTargets() {
  return endpoint('json/list');
}

/** 新开一个标签页 */
export async function createTarget(url = 'about:blank') {
  return withClient('json/version', (client) => client.send('Target.createTarget', { url }));
}

/** 关掉指定标签页 */
export async function closeTarget(targetId) {
  try {
    return await withClient('json/version', (client) => client.send('Target.closeTarget', { targetId }));
  } catch {
    return null;
  }
}

/** 按 targetId 连一个长期保持的页面会话，用来接 CDP 事件（绑定回调、页面加载等） */
export async function connectTarget(targetId) {
  const targets = await endpoint('json/list');
  const target = targets.find((item) => item.id === targetId && item.webSocketDebuggerUrl);
  if (!target) throw new Error('标签页不存在或已关闭');
  const client = new Client(target.webSocketDebuggerUrl);
  await client.connect();
  return { client, target };
}

/**
 * 把文字“敲”进页面输入框：
 * 页面里 execCommand 填的字，编辑器（豆包用的是自绘 contenteditable）可能不认，发送会被吞；
 * 走 CDP 的 Input.insertText 才是真实输入事件，实测豆包点发送后能把字正常带走。
 */
export async function typeIntoInput(targetId, text, timeout = 8000) {
  const findInput = `([...document.querySelectorAll('div[contenteditable="true"], textarea')]
    .filter((el) => { const rect = el.getBoundingClientRect(); return rect.width > 0 && rect.height > 0; })
    .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0] || null)`;
  const { client } = await connectTarget(targetId);
  try {
    const focused = await client.send(
      'Runtime.evaluate',
      {
        expression: `(() => {
          const el = ${findInput};
          if (!el) return false;
          el.focus();
          try {
            const range = document.createRange();
            range.selectNodeContents(el);
            range.collapse(false);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
          } catch (err) { /* textarea 之类没有 selection 也照样能输入 */ }
          return true;
        })()`,
        returnByValue: true,
      },
      timeout,
    );
    if (!focused.result || focused.result.value !== true) throw new Error('页面上没找到输入框');
    await client.send('Input.insertText', { text: String(text) }, timeout);
    return true;
  } finally {
    client.close();
  }
}

/** 在指定标签页里执行一段表达式，返回值取 value */
export async function evaluateIn(targetId, expression, timeout = 8000) {
  const { client } = await connectTarget(targetId);
  try {
    const result = await client.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      timeout,
    );
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text || '页面脚本执行失败');
    }
    return result.result?.value;
  } finally {
    client.close();
  }
}
