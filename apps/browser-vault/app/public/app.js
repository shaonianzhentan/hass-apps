const $ = (id) => document.getElementById(id);
const isIngress = /hassio_ingress/.test(location.pathname);

let state = null;
let timer = null;
let lastShot = '';

/* --------------------------------- 请求 --------------------------------- */

async function api(path, options = {}) {
  // 所有接口都拼在当前页面所在的路径下，ingress 前缀不会丢
  const response = await fetch(`${pageBase()}/${path}`, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (response.status === 401) {
    // 会话过期就直接回登录页
    location.reload();
    throw new Error('登录已失效');
  }
  const data = await response.json().catch(() => ({ ok: false, error: '响应不是 JSON' }));
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

/* --------------------------------- 渲染 --------------------------------- */

function badgeFor(loggedIn, cookieCount) {
  if (loggedIn === true) return '<span class="badge ok">已登录</span>';
  if (cookieCount > 0) return '<span class="badge">有 cookie · 未确认</span>';
  return '<span class="badge idle">未登录</span>';
}

function renderSites(sites) {
  const box = $('siteList');
  if (!sites.length) {
    box.innerHTML = '<div class="card muted">还没有站点，先在下面添加一个域名。</div>';
    return;
  }
  box.innerHTML = sites
    .map(
      (site) => `
      <div class="site-row">
        <div class="site-main">
          <div class="site-name">${escapeHtml(site.domain)} ${badgeFor(site.status.loggedIn, site.status.cookieCount)}</div>
          <div class="site-meta">${escapeHtml(site.loginUrl)} · ${site.status.cookieCount} 条 cookie · rev ${site.status.rev}</div>
        </div>
        <div class="row-actions">
          <button class="btn ghost small" data-act="open" data-domain="${escapeHtml(site.domain)}">打开登录</button>
          <button class="btn ghost small" data-act="copy" data-domain="${escapeHtml(site.domain)}">复制 cookie</button>
          <button class="btn danger small" data-act="del" data-domain="${escapeHtml(site.domain)}">删除</button>
        </div>
      </div>`,
    )
    .join('');

  box.querySelectorAll('button[data-act]').forEach((button) => {
    button.addEventListener('click', () => onSiteAction(button.dataset.act, button.dataset.domain));
  });
}

// 画面地址按当前页面实际路径拼：HA 的 ingress 前缀只有前端知道
// （Supervisor 转发时会把它剥掉，后端 req.url 里根本没有）
function pageBase() {
  // HA 的面板挂在 /api/hassio_ingress/<token>/ 下；直开端口时就是根。
  // 只认这一段前缀，别去猜后面的文件名，登录页、画面页都能算对。
  const matched = location.pathname.match(/^\/(?:api\/)?hassio_ingress\/[^/]+/);
  return matched ? matched[0] : '';
}

function vncUrl() {
  const base = pageBase();
  const ws = `${base.replace(/^\//, '')}${base ? '/' : ''}vnc/websocket`;
  return `${base}/vnc/vnc.html?autoconnect=1&resize=scale&path=${encodeURIComponent(ws)}`;
}

function renderBrowser(browser, novnc) {
  const dot = $('browserDot');
  dot.className = 'dot';
  if (browser.starting) {
    dot.classList.add('busy');
    $('browserTitle').textContent = '浏览器启动中…';
  } else if (browser.running) {
    dot.classList.add('on');
    $('browserTitle').textContent = '浏览器运行中';
  } else {
    $('browserTitle').textContent = '浏览器未启动';
  }

  const parts = [];
  if (browser.running) {
    parts.push(`空闲还有 ${formatSeconds(browser.idleRemaining)} 自动关闭`);
    parts.push(`画面 ${browser.size}`);
  }
  if (browser.error) parts.push(browser.error);
  $('browserMeta').textContent = parts.join(' · ');

  $('btnStart').disabled = !!browser.running || !!browser.starting;
  $('btnStop').disabled = !browser.running;

  const frame = $('novncFrame');
  const wrap = $('screenWrap');
  if (browser.running) {
    // 画面走同源反代，HTTPS 下也能直接内嵌，不再有混合内容问题
    wrap.hidden = false;
    const url = vncUrl();
    if (frame.dataset.url !== url) {
      frame.dataset.url = url;
      frame.src = url;
    }
    $('screenHint').textContent = '画面里可以直接点、输入、扫码；空闲到期会自动关闭。若一直黑屏，点右上「新窗口打开画面」看具体报错。';
  } else {
    wrap.hidden = true;
    frame.src = 'about:blank';
    $('screenHint').textContent = '启动浏览器后这里会显示画面，可以直接在画面上扫码或输入账号。';
  }
}

function renderApi(data) {
  const base = `http://127.0.0.1:${data.ports.api}`;
  $('apiCard').innerHTML = `
    <div class="k">调用地址</div><div class="v">${escapeHtml(base)}</div>
    <div class="k">token</div><div class="v">${escapeHtml(data.token)}</div>
    <div class="k">画面地址</div><div class="v">${escapeHtml(vncUrl())}</div>
    <div class="k">快照</div><div class="v">rev ${data.snapshot.rev} · ${data.snapshot.domains.length} 个域名</div>
    <div class="k">空闲关闭</div><div class="v">${data.idleMinutes} 分钟</div>
    <div class="k">应用版本</div><div class="v">${escapeHtml(data.appVersion)}</div>`;

  $('hookList').innerHTML = data.hooks.length
    ? data.hooks.map((id) => `<div class="card muted">webhook · ${escapeHtml(id.slice(0, 8))}…</div>`).join('')
    : '<div class="card muted">还没有集成登记，media_hub 启动时会自己加进来。</div>';
}

function formatSeconds(total) {
  const value = Math.max(0, Number(total) || 0);
  const minutes = Math.floor(value / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
  if (minutes > 0) return `${minutes} 分`;
  return `${value} 秒`;
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
}

/* --------------------------------- 刷新 --------------------------------- */

async function refresh() {
  try {
    state = await api('api/state');
    $('versionChip').textContent = `版本 ${state.appVersion}`;
    renderBrowser(state.browser, state.novnc);
    renderSites(state.sites);
    renderApi(state);
    scheduleRefresh();
  } catch (err) {
    $('browserMeta').textContent = `读取状态失败：${err.message}`;
  }
}

function scheduleRefresh() {
  if (timer) clearTimeout(timer);
  const delay = state?.browser?.running ? 5000 : 15000;
  timer = setTimeout(refresh, delay);
}

async function loadLogs() {
  try {
    const data = await api('api/logs');
    $('logView').textContent = data.logs.length ? data.logs.slice(-200).join('\n') : '暂无日志';
  } catch (err) {
    $('logView').textContent = `读取失败：${err.message}`;
  }
}

/* --------------------------------- 动作 --------------------------------- */

async function onSiteAction(action, domain) {
  try {
    if (action === 'open') {
      await api('api/open', { method: 'POST', body: { domain } });
      await refresh();
      focusScreen();
      return;
    }
    if (action === 'copy') {
      const data = await api(`api/cookie-header?domain=${encodeURIComponent(domain)}`);
      if (!data.cookie_header) throw new Error('还没有拿到这个站点的 cookie');
      await copy(data.cookie_header);
      return;
    }
    if (action === 'del') {
      if (!confirm(`删除站点 ${domain}？浏览器里的登录态不会一起清掉。`)) return;
      await api(`api/sites/${encodeURIComponent(domain)}`, { method: 'DELETE' });
      await refresh();
    }
  } catch (err) {
    showModal('操作失败', err.message);
  }
}

function focusScreen() {
  const wrap = $('screenWrap');
  if (!wrap.hidden) wrap.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  showModal('已复制', `${text.slice(0, 120)}${text.length > 120 ? '…' : ''}`);
}

function showModal(title, message) {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = `<p class="muted" style="word-break:break-all">${escapeHtml(message)}</p>`;
  $('modalMask').hidden = false;
}

/* --------------------------------- 事件 --------------------------------- */

$('btnStart').addEventListener('click', async () => {
  $('btnStart').disabled = true;
  try {
    await api('api/browser/start', { method: 'POST' });
    await refresh();
  } catch (err) {
    showModal('启动失败', err.message);
  } finally {
    $('btnStart').disabled = false;
  }
});

$('btnStop').addEventListener('click', async () => {
  try {
    await api('api/browser/stop', { method: 'POST' });
    await refresh();
  } catch (err) {
    showModal('关闭失败', err.message);
  }
});

$('btnOpenUrl').addEventListener('click', async () => {
  const value = $('openUrl').value.trim();
  if (!value) return;
  try {
    await api('api/open', { method: 'POST', body: { url: value } });
    await refresh();
    focusScreen();
  } catch (err) {
    showModal('打开失败', err.message);
  }
});

$('openUrl').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $('btnOpenUrl').click();
});

$('btnAddSite').addEventListener('click', async () => {
  const domain = $('newDomain').value.trim();
  if (!domain) return;
  try {
    await api('api/sites', { method: 'POST', body: { domain, loginUrl: $('newLoginUrl').value.trim() } });
    $('newDomain').value = '';
    $('newLoginUrl').value = '';
    await refresh();
  } catch (err) {
    showModal('添加失败', err.message);
  }
});

$('btnScreenshot').addEventListener('click', async () => {
  try {
    const data = await api('api/browser/screenshot');
    lastShot = data.image;
    showModal('当前画面', '截图已获取，可右键另存。');
    $('modalBody').innerHTML = `<img src="${data.image}" style="width:100%;border-radius:10px" />`;
  } catch (err) {
    showModal('截图失败', err.message);
  }
});

$('btnOpenWindow').addEventListener('click', () => {
  if (!state) return;
  window.open(vncUrl(), '_blank', 'noopener');
});

$('btnLogout').addEventListener('click', async () => {
  await api('api/logout', { method: 'POST' }).catch(() => {});
  location.reload();
});

$('btnRefresh').addEventListener('click', loadLogs);
$('btnClearLog').addEventListener('click', async () => {
  await api('api/logs', { method: 'DELETE' }).catch(() => {});
  await loadLogs();
});

$('modalClose').addEventListener('click', () => ($('modalMask').hidden = true));
$('modalOk').addEventListener('click', () => ($('modalMask').hidden = true));
$('modalMask').addEventListener('click', (event) => {
  if (event.target === $('modalMask')) $('modalMask').hidden = true;
});

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((item) => item.classList.toggle('active', item === tab));
    document.querySelectorAll('.panel').forEach((panel) => panel.classList.toggle('active', panel.id === `tab-${tab.dataset.tab}`));
    if (tab.dataset.tab === 'logs') loadLogs();
  });
});

$('btnBack').hidden = !isIngress;
$('btnBack').addEventListener('click', () => {
  const target = window.top !== window ? window.top : window;
  try {
    target.history.back();
  } catch {
    /* 跨域时退化成自跳 */
  }
  setTimeout(() => {
    if (!document.hidden && location.pathname.includes('hassio_ingress')) location.href = `${pageBase()}/`;
  }, 1500);
});

refresh();
