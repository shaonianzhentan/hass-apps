const state = {
  data: null,
  tab: 'overview',
  releases: [],
  modal: null,
};

const el = (id) => document.getElementById(id);
let firstLoad = true;

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function api(path, options = {}) {
  const res = await fetch(`api/${path}`, {
    headers: { 'content-type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  let payload = {};
  try {
    payload = await res.json();
  } catch {
    payload = { ok: false, error: `HTTP ${res.status}` };
  }
  if (!res.ok || payload.ok === false) throw new Error(payload.error || `HTTP ${res.status}`);
  return payload;
}

function toast(text, isError = false) {
  const node = el('toast');
  node.textContent = text;
  node.className = `toast${isError ? ' err' : ''}`;
  node.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (node.hidden = true), 2600);
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function statusOf(name) {
  const ps = (state.data.proxyStatus || {})[name];
  if (!ps) return { text: state.data.runtime.apiOk ? '未连接' : '未知', cls: '' };
  if (ps.status === 'running') return { text: '在线', cls: 'on' };
  if (ps.status === 'waiting') return { text: '等待', cls: '' };
  if (ps.status === 'start error') return { text: '异常', cls: 'err' };
  return { text: ps.status || '未知', cls: '' };
}

// INI 原文模式下代理定义在原文里，用 frpc 状态里的代理名补齐展示
function listProxies() {
  const real = state.data.proxies || [];
  if (real.length) return real;
  return Object.keys(state.data.proxyStatus || {}).map((n) => ({
    id: n,
    name: n,
    type: 'ini',
    enabled: true,
    synthetic: true,
  }));
}

function targetOf(p) {
  if (p.synthetic || p.type === 'ini') return '见 INI 原文';
  if (p.type === 'plugin') return `插件 ${esc(p.plugin)}`;
  return `${esc(p.localIP || '127.0.0.1')}:${esc(p.localPort ?? '-')}`;
}

/* ------------------------------- 渲染 ------------------------------- */

function renderNotice() {
  const v = state.data.validation || { ok: true, problems: [] };
  for (const [id, withButton] of [['overviewNotice', true], ['configNotice', false]]) {
    const box = el(id);
    if (!box) continue;
    if (v.ok) {
      box.innerHTML = '';
      continue;
    }
    const title = state.data.runtime.running ? '配置有变动，但还没下发' : '还不能启动，先把配置补全';
    box.innerHTML = `<div class="notice">
      <div>
        <div class="notice-title">${title}</div>
        <ul>${v.problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>
      </div>
      ${withButton ? '<div class="spacer"></div><button class="btn ghost small" data-act="gotoconfig">去配置</button>' : ''}
    </div>`;
  }
}

function renderOverview() {
  const list = el('overviewList');
  const s = state.data.server;
  const rt = state.data.runtime;
  const proxies = listProxies();

  const dot = rt.running ? (rt.apiOk ? 'on' : '') : rt.exitCode && rt.exitCode !== 0 ? 'err' : 'off';
  const rows = proxies.length
    ? `<div class="proxy-table">
        <div class="proxy-row head"><span>代理</span><span>类型</span><div class="local">目标</div><span>状态</span><span>今日流量</span></div>
        ${proxies
          .map((p) => {
            const st = statusOf(p.name);
            const ps = (state.data.proxyStatus || {})[p.name] || {};
            return `<div class="proxy-row">
              <span class="name">${esc(p.name)}${p.enabled ? '' : ' <span class="pill">已停用</span>'}</span>
              <span><span class="pill">${esc(p.type)}</span></span>
              <span class="local">${targetOf(p)}</span>
              <span><span class="pill ${st.cls}">${esc(st.text)}</span></span>
              <span class="muted">↓${fmtBytes(ps.todayIn)} ↑${fmtBytes(ps.todayOut)}</span>
            </div>`;
          })
          .join('')}
      </div>`
    : '<div class="muted" style="margin-top:10px">还没有配置代理</div>';

  list.innerHTML = `<div class="card">
    <div class="card-head">
      <div class="card-title">
        <span class="dot ${dot}"></span>
        <div>
          <h3>${esc(s.serverAddr || '未配置服务端')}${s.serverAddr ? `:${esc(s.serverPort)}` : ''}</h3>
          <div class="card-sub">${s.serverAddr ? `frpc ${esc(rt.version || '—')} · ${esc(s.protocol || 'tcp')} 协议` : '去「配置」页填写 frps 地址'} · 共 ${proxies.length} 条代理</div>
        </div>
      </div>
      <span class="pill ${rt.running ? 'on' : ''}">${rt.running ? '运行中' : rt.exitCode === null ? '未启动' : `已退出 ${rt.exitCode}`}</span>
    </div>
    ${rt.error ? `<div class="muted" style="color:var(--err);margin-top:8px">${esc(rt.error)}</div>` : ''}
    ${rows}
    ${rt.running && !rt.apiOk && rt.apiError ? `<div class="muted" style="margin-top:8px">管理接口不可用：${esc(rt.apiError)}（状态可能不准）</div>` : ''}
  </div>`;
}

function renderServerCard() {
  const s = state.data.server;
  el('serverCard').innerHTML = `
    <div class="grid-2">
      ${fieldHtml({ label: '服务端地址', id: 'f_addr', value: s.serverAddr, placeholder: '124.223.171.27' })}
      ${fieldHtml({ label: '服务端端口', id: 'f_port', value: s.serverPort, type: 'number' })}
    </div>
    <div class="grid-2">
      ${fieldHtml({ label: 'token', id: 'f_token', value: s.token, type: 'password' })}
      ${fieldHtml({ label: '用户标识（可选）', id: 'f_user', value: s.user, placeholder: 'home', help: '同名代理会变成 user.name' })}
    </div>
    <div class="grid-2">
      <div class="field">
        <label for="f_protocol">连接协议</label>
        <select id="f_protocol">
          ${['tcp', 'kcp', 'quic', 'websocket', 'wss'].map((p) => `<option value="${p}" ${(s.protocol || 'tcp') === p ? 'selected' : ''}>${p}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label for="f_format">配置格式</label>
        <select id="f_format">
          <option value="toml" ${s.format === 'toml' ? 'selected' : ''}>由面板生成 TOML（推荐）</option>
          <option value="ini" ${s.format === 'ini' ? 'selected' : ''}>自己维护 INI 原文</option>
        </select>
      </div>
    </div>
    <div class="field switch"><input type="checkbox" id="f_tls" ${s.tls === false ? '' : 'checked'} /><label for="f_tls">启用 TLS 连接</label></div>
    <div class="field" id="f_raw_wrap" ${s.format === 'ini' ? '' : 'hidden'}>
      <label for="f_raw">INI 原文</label>
      <textarea id="f_raw" placeholder="[common]&#10;server_addr = ...">${esc(s.raw || '')}</textarea>
      <div class="help">选 INI 时，代理列表不参与生成，直接下发原文；面板只补管理端口</div>
    </div>`;

  el('f_format').onchange = (e) => {
    el('f_raw_wrap').hidden = e.target.value !== 'ini';
  };
}

function renderProxyList() {
  const list = el('proxyList');
  const proxies = listProxies();
  if (!proxies.length) {
    list.innerHTML = '<div class="empty">还没有代理，点右上「新增代理」</div>';
    return;
  }
  list.innerHTML = proxies
    .map((p) => {
      const st = statusOf(p.name);
      return `<div class="card">
        <div class="card-head">
          <div class="card-title">
            <span class="dot ${st.cls === 'on' ? 'on' : st.cls === 'err' ? 'err' : 'off'}"></span>
            <div>
              <h3>${esc(p.name)}</h3>
              <div class="card-sub"><span class="pill">${esc(p.type)}</span> ${targetOf(p)}</div>
            </div>
          </div>
          <div class="row-actions">
            <span class="pill ${st.cls}">${esc(st.text)}</span>
            ${
              p.synthetic
                ? '<span class="muted">由原文定义</span>'
                : `<button class="btn ghost small" data-act="editproxy" data-pid="${p.id}">改</button>
                   <button class="btn danger small" data-act="delproxy" data-pid="${p.id}">删</button>`
            }
          </div>
        </div>
      </div>`;
    })
    .join('');
}

function renderSettings() {
  const s = state.data.settings;
  const v = state.data.versions;
  const installed = new Set(v.installed || []);
  const options = [
    `<option value="${esc(v.builtin)}" ${s.frpcVersion === v.builtin ? 'selected' : ''}>内置 ${esc(v.builtin)}</option>`,
    ...[...installed]
      .filter((x) => x !== v.builtin)
      .map((x) => `<option value="${esc(x)}" ${s.frpcVersion === x ? 'selected' : ''}>已下载 ${esc(x)}</option>`),
  ];
  if (!installed.has(s.frpcVersion) && s.frpcVersion !== v.builtin) {
    options.push(`<option value="${esc(s.frpcVersion)}" selected>当前 ${esc(s.frpcVersion)}</option>`);
  }
  const releaseOptions = (state.releases || [])
    .slice(0, 40)
    .map((r) => `<option value="${esc(r.version)}">${esc(r.version)} · ${esc((r.published || '').slice(0, 10))}</option>`)
    .join('');

  el('settingsCard').innerHTML = `
    <div class="row">
      <div>
        <div class="label">frpc 版本</div>
        <div class="desc">全局一个版本，升级后自动重启</div>
      </div>
      <div class="row-actions">
        <select class="select" id="setVersion">${options.join('')}</select>
        <select class="select" id="setVersionPick"><option value="">从 GitHub 选…</option>${releaseOptions}</select>
        <button class="btn ghost small" id="btnLoadReleases">拉取版本列表</button>
      </div>
    </div>
    <div class="row">
      <div>
        <div class="label">下载源模板</div>
        <div class="desc">支持 {version} 与 {arch} 占位符，国内可换成 VPS 反代地址</div>
      </div>
    </div>
    <input type="text" id="setSource" value="${esc(s.downloadSource)}" style="width:100%;background:var(--bg-soft);border:1px solid var(--line);border-radius:10px;color:var(--text);padding:9px 11px;font-size:13px" />
    <div class="row">
      <div><div class="label">面板启动时自动拉起 frpc</div><div class="desc">关掉后需要手动点启动</div></div>
      <span class="switch"><input type="checkbox" id="setAuto" ${s.autoStart ? 'checked' : ''} /></span>
    </div>
    <div class="row">
      <div class="desc">当前生效：${esc(v.resolved.version)}${v.resolved.fallback ? '（指定版本不可用，已回退内置）' : ''} · ${esc(v.resolved.path)}</div>
      <div class="row-actions">
        <button class="btn ghost small" id="btnRollback" ${s.previousVersion ? '' : 'disabled'}>回滚到 ${esc(s.previousVersion || '—')}</button>
        <button class="btn primary small" id="btnSaveSettings">保存设置</button>
      </div>
    </div>`;

  el('btnSaveSettings').onclick = async () => {
    const version = el('setVersion').value;
    const source = el('setSource').value.trim();
    try {
      if (version !== state.data.settings.frpcVersion) {
        if (installed.has(version) || version === v.builtin) {
          await api('settings', { method: 'PUT', body: { frpcVersion: version } });
          if (state.data.runtime.running) await api('server/action', { method: 'POST', body: { action: 'restart' } });
          toast('版本已切换');
        } else {
          toast(`正在下载 ${version} …`);
          await api('version/install', { method: 'POST', body: { version } });
          toast(`已切换 frpc ${version}`);
        }
        await refresh(true);
      }
      await api('settings', {
        method: 'PUT',
        body: { downloadSource: source, autoStart: el('setAuto').checked },
      });
      toast('设置已保存');
      await refresh();
    } catch (err) {
      toast(err.message, true);
    }
  };

  el('btnLoadReleases').onclick = async () => {
    try {
      toast('正在读取 GitHub releases …');
      const res = await api('releases');
      state.releases = res.releases || [];
      renderSettings();
      toast(`已获取 ${state.releases.length} 个版本`);
    } catch (err) {
      toast(err.message, true);
    }
  };

  el('setVersionPick').onchange = (e) => {
    if (!e.target.value) return;
    el('setVersion').innerHTML = `<option value="${esc(e.target.value)}" selected>${esc(e.target.value)}</option>`;
  };

  el('btnRollback').onclick = async () => {
    try {
      await api('version/rollback', { method: 'POST', body: {} });
      toast('已回滚');
      await refresh(true);
    } catch (err) {
      toast(err.message, true);
    }
  };
}

async function loadLogs() {
  try {
    const res = await api('logs');
    const box = el('logView');
    if (!res.logs.length) {
      box.textContent = res.running ? '（暂无输出）' : '（frpc 未运行）';
    } else {
      const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
      box.textContent = res.logs.map((l) => `[${fmtTime(l.t)}] ${l.line}`).join('\n');
      if (nearBottom) box.scrollTop = box.scrollHeight;
    }
  } catch (err) {
    el('logView').textContent = err.message;
  }
}

/* ------------------------------- 弹窗 ------------------------------- */

function openModal({ title, bodyHtml, onSave, saveText = '保存' }) {
  state.modal = { onSave };
  el('modalTitle').textContent = title;
  el('modalBody').innerHTML = bodyHtml;
  el('modalSave').textContent = saveText;
  el('modalMask').hidden = false;
}

function closeModal() {
  state.modal = null;
  el('modalMask').hidden = true;
}

el('modalClose').onclick = closeModal;
el('modalCancel').onclick = closeModal;
el('modalSave').onclick = async () => {
  if (!state.modal) return;
  el('modalSave').disabled = true;
  try {
    await state.modal.onSave();
  } catch (err) {
    toast(err.message, true);
  } finally {
    el('modalSave').disabled = false;
  }
};

function fieldHtml({ label, id, value = '', type = 'text', placeholder = '', help = '' }) {
  const inputType = type === 'password' ? 'password' : type === 'number' ? 'number' : 'text';
  return `<div class="field">
    <label for="${id}">${esc(label)}</label>
    <input id="${id}" type="${inputType}" value="${esc(value)}" placeholder="${esc(placeholder)}" />
    ${help ? `<div class="help">${esc(help)}</div>` : ''}
  </div>`;
}

function proxyFieldHtml(field, value) {
  const id = `p_${field.key}`;
  if (field.type === 'select') {
    return `<div class="field"><label for="${id}">${esc(field.label)}</label>
      <select id="${id}">${(field.options || []).map((o) => `<option value="${esc(o)}" ${value === o ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>
      ${field.help ? `<div class="help">${esc(field.help)}</div>` : ''}</div>`;
  }
  if (field.type === 'bool') {
    return `<div class="field switch"><input type="checkbox" id="${id}" ${value ? 'checked' : ''} /><label for="${id}">${esc(field.label)}</label></div>`;
  }
  if (field.type === 'list') {
    return `<div class="field"><label for="${id}">${esc(field.label)}</label>
      <input id="${id}" type="text" value="${esc(Array.isArray(value) ? value.join(', ') : value || '')}" placeholder="${esc(field.placeholder || '多个用逗号分隔')}" />
      <div class="help">多个值用逗号分隔</div></div>`;
  }
  return fieldHtml({
    label: field.label,
    id,
    value: value ?? field.def ?? '',
    type: field.type === 'password' ? 'password' : field.type,
    placeholder: field.placeholder || '',
    help: field.help || '',
  });
}

function openProxyModal(proxy) {
  const types = state.data.meta.proxyTypes;
  const current = proxy || { name: '', type: 'tcp', enabled: true, localIP: '127.0.0.1' };
  const body = `
    ${fieldHtml({ label: '代理名称', id: 'p_name', value: current.name, placeholder: 'ha-web', help: '同一服务端内必须唯一' })}
    <div class="field">
      <label for="p_type">代理类型</label>
      <select id="p_type">${types.map((t) => `<option value="${t.value}" ${t.value === current.type ? 'selected' : ''}>${t.label} — ${t.hint}</option>`).join('')}</select>
    </div>
    <div class="switch" style="margin-bottom:10px"><input type="checkbox" id="p_enabled" ${current.enabled === false ? '' : 'checked'} /><label for="p_enabled">启用这条代理</label></div>
    <div id="proxyFields"></div>
    <button type="button" class="advanced-toggle" id="toggleAdvanced">显示高级项</button>`;

  openModal({
    title: proxy ? '编辑代理' : '新增代理',
    bodyHtml: body,
    saveText: proxy ? '保存' : '添加',
    onSave: async () => {
      const type = el('p_type').value;
      const payload = { name: el('p_name').value.trim(), type, enabled: el('p_enabled').checked };
      for (const f of types.find((t) => t.value === type).fields) {
        const node = el(`p_${f.key}`);
        if (!node) continue;
        if (f.type === 'bool') payload[f.key] = node.checked;
        else if (f.type === 'number') payload[f.key] = node.value === '' ? undefined : Number(node.value);
        else if (f.type === 'list') payload[f.key] = node.value.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
        else payload[f.key] = node.value;
      }
      if (!payload.name) throw new Error('代理名称必填');
      if (proxy) await api(`proxies/${proxy.id}`, { method: 'PUT', body: payload });
      else await api('proxies', { method: 'POST', body: payload });
      closeModal();
      toast(proxy ? '已保存' : '代理已添加');
      await refresh(true);
    },
  });

  const renderFields = () => {
    const type = el('p_type').value;
    const info = types.find((t) => t.value === type) || types[0];
    const base = proxy && proxy.type === type ? proxy : {};
    const normal = info.fields.filter((f) => !f.advanced);
    const advanced = info.fields.filter((f) => f.advanced);
    el('proxyFields').innerHTML =
      normal.map((f) => proxyFieldHtml(f, base[f.key])).join('') +
      `<div id="advancedFields" hidden>${advanced.map((f) => proxyFieldHtml(f, base[f.key])).join('')}</div>`;
    el('toggleAdvanced').textContent = '显示高级项';
    el('toggleAdvanced').onclick = () => {
      const box = el('advancedFields');
      box.hidden = !box.hidden;
      el('toggleAdvanced').textContent = box.hidden ? '显示高级项' : '收起高级项';
    };
  };
  renderFields();
  el('p_type').onchange = renderFields;
}

function openImportModal() {
  const body = `
    <div class="field">
      <label for="i_format">配置格式</label>
      <select id="i_format"><option value="toml">TOML</option><option value="ini">INI</option></select>
    </div>
    <div class="field">
      <label for="i_raw">把配置文件内容粘进来</label>
      <textarea id="i_raw" placeholder="frpc.toml 或 frpc.ini 全文"></textarea>
    </div>
    <div class="muted">导入会覆盖当前的服务端设置与代理列表；INI 会保留原文。</div>`;
  openModal({
    title: '导入 frpc 配置',
    bodyHtml: body,
    saveText: '导入',
    onSave: async () => {
      const raw = el('i_raw').value;
      if (!raw.trim()) throw new Error('请粘贴配置内容');
      const res = await api('import', { method: 'POST', body: { format: el('i_format').value, raw } });
      await api('server', { method: 'PUT', body: res.server });
      if (res.proxies.length) {
        await api('proxies/bulk', { method: 'POST', body: { proxies: res.proxies } }).catch(() => null);
      }
      closeModal();
      toast(`导入完成：${res.proxies.length} 条代理`);
      await refresh(true);
      renderServerCard();
    },
  });
}

function openPreviewModal() {
  openModal({
    title: '生成的配置',
    bodyHtml: `<pre class="logbox" style="height:auto;max-height:52vh">${esc(state.data.configPreview || '')}</pre>`,
    saveText: '复制',
    onSave: async () => {
      try {
        await navigator.clipboard.writeText(state.data.configPreview || '');
        toast('已复制');
      } catch {
        toast('复制失败，请手动选择', true);
      }
      closeModal();
    },
  });
}

/* ------------------------------- 返回 ------------------------------- */

// ingress 面板被嵌在 HA 页面的 iframe 里，页内没有返回入口，这里补一个。
// 优先退回上一页（加载项详情等），只有确实没有历史时才回 HA 首页。
const ingressMatch = location.pathname.match(/\/api\/hassio_ingress\/[^/]+/);
if (ingressMatch) {
  const back = el('btnBack');
  back.hidden = false;
  back.onclick = () => {
    // 面板与 HA 前端同源（同一个 host、都在 /api/hassio_ingress 下），
    // 所以可以直接操作顶层窗口的历史，回到进入面板前的那个页面
    try {
      if (window.top && window.top !== window && window.top.history.length > 1) {
        window.top.history.back();
        // 真的回退了的话，这个 iframe 会被卸载、下面的定时器不会执行；
        // 还活着说明历史是空的或回退没生效，兜底去首页
        setTimeout(() => {
          try {
            window.top.location.href = '/';
          } catch {
            window.location.href = '/';
          }
        }, 1500);
        return;
      }
    } catch {
      // 拿不到顶层窗口，退回自己的历史
    }
    if (history.length > 1) {
      history.back();
      return;
    }
    try {
      if (window.top && window.top !== window) {
        window.top.location.href = '/';
        return;
      }
    } catch {
      // 忽略
    }
    window.location.href = '/';
  };
}

/* ------------------------------- 交互 ------------------------------- */

function setTab(name) {
  state.tab = name;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`));
  if (name === 'logs') loadLogs();
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.onclick = () => {
    setTab(btn.dataset.tab);
    history.replaceState(null, '', btn.dataset.tab === 'overview' ? location.pathname : `#${btn.dataset.tab}`);
  };
});

const initialTab = location.hash.replace('#', '');
if (['config', 'logs'].includes(initialTab)) setTab(initialTab);

document.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-act]');
  if (!target) return;
  const act = target.dataset.act;
  const pid = target.dataset.pid;
  try {
    if (act === 'gotoconfig') {
      setTab('config');
      return;
    }
    if (act === 'editproxy') {
      return openProxyModal(state.data.proxies.find((p) => p.id === pid));
    }
    if (act === 'delproxy') {
      if (!confirm('删除这条代理？')) return;
      await api(`proxies/${pid}`, { method: 'DELETE' });
      toast('已删除');
      await refresh(true);
    }
  } catch (err) {
    toast(err.message, true);
  }
});

async function serverAction(action) {
  try {
    const res = await api('server/action', { method: 'POST', body: { action } });
    if (action === 'reload') toast(res.mode === 'restart' ? '热加载失败，已重启' : '已热加载');
    else toast(action === 'start' ? '已启动' : action === 'stop' ? '已停止' : '已重启');
    await refresh(true);
  } catch (err) {
    toast(err.message, true);
    if (action === 'start' || action === 'restart' || action === 'reload') setTab('config');
    await refresh();
  }
}

el('btnStart').onclick = () => serverAction('start');
el('btnStop').onclick = () => serverAction('stop');
el('btnReload').onclick = () => serverAction('reload');

el('btnSaveServer').onclick = async () => {
  const payload = {
    serverAddr: el('f_addr').value.trim(),
    serverPort: Number(el('f_port').value) || 7000,
    token: el('f_token').value,
    user: el('f_user').value.trim(),
    protocol: el('f_protocol').value,
    format: el('f_format').value,
    tls: el('f_tls').checked,
    raw: el('f_raw') ? el('f_raw').value : '',
  };
  if (!payload.serverAddr) return toast('服务端地址必填', true);
  try {
    const res = await api('server', { method: 'PUT', body: payload });
    const check = res.validation || { ok: true, problems: [] };
    if (!check.ok) toast(`已保存，但还不能启动：${check.problems[0]}`, true);
    else toast('服务端已保存');
    await refresh(true);
  } catch (err) {
    toast(err.message, true);
  }
};

el('btnAddProxy').onclick = () => openProxyModal(null);
el('btnImport').onclick = openImportModal;
el('btnPreview').onclick = () => openPreviewModal();
el('btnRefreshLog').onclick = loadLogs;
el('btnClearLog').onclick = async () => {
  try {
    await api('logs', { method: 'DELETE' });
    await loadLogs();
  } catch (err) {
    toast(err.message, true);
  }
};

/* ------------------------------- 数据 ------------------------------- */

async function refresh(renderServerForm = false) {
  try {
    state.data = await api('state');
  } catch (err) {
    toast(err.message, true);
    return;
  }
  if (firstLoad) {
    firstLoad = false;
    if (!state.data.server.serverAddr) setTab('config');
  }
  const v = state.data.versions;
  const check = state.data.validation || { ok: true, problems: [] };
  el('versionChip').textContent = `v${state.data.appVersion} · frpc ${state.data.settings.frpcVersion}`;
  el('versionChip').title = `内置 frpc ${v.builtin} · 架构 ${v.arch}`;
  el('brandSub').textContent = `${(state.data.proxies || []).length} 条代理 · ${state.data.server.serverAddr || '未配置服务端'}`;
  el('archHint').textContent = `镜像架构 ${v.arch}`;
  el('btnStart').disabled = !check.ok || state.data.runtime.running;
  el('btnStart').title = check.ok ? '' : check.problems[0] || '';
  el('btnStop').disabled = !state.data.runtime.running;
  el('btnReload').disabled = !check.ok;
  renderNotice();
  renderOverview();
  if (renderServerForm) renderServerCard();
  renderProxyList();
  renderSettings();
  if (state.tab === 'logs') loadLogs();
}

refresh(true);
setInterval(() => {
  if (state.tab === 'overview') refresh();
}, 5000);
