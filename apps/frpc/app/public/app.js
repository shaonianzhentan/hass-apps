const state = {
  data: null,
  tab: 'overview',
  logConn: '',
  releases: [],
  releasesAt: 0,
  modal: null,
};

const el = (id) => document.getElementById(id);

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

function runtimeOf(conn) {
  return conn.runtime || {};
}

// INI 原文模式的连接没有结构化代理数组，用 frpc 状态里的代理名补齐展示
function listProxies(conn) {
  const real = conn.proxies || [];
  if (real.length) return { list: real, synthetic: false };
  const names = Object.keys(conn.proxyStatus || {});
  return {
    list: names.map((n) => ({ id: n, name: n, type: 'ini', enabled: true, synthetic: true })),
    synthetic: true,
  };
}

function targetOf(p) {
  if (p.type === 'plugin') return `插件 ${esc(p.plugin)}`;
  if (p.type === 'ini') return '见 INI 原文';
  return `${esc(p.localIP || '127.0.0.1')}:${esc(p.localPort ?? '-')}`;
}

function statusOf(conn, proxyName) {
  const ps = conn.proxyStatus && conn.proxyStatus[proxyName];
  if (!ps) return { text: runtimeOf(conn).apiOk ? '未连接' : '未知', cls: '' };
  if (ps.status === 'running') return { text: '在线', cls: 'on' };
  if (ps.status === 'waiting') return { text: '等待', cls: '' };
  return { text: ps.status === 'start error' ? '异常' : ps.status || '未知', cls: ps.status === 'start error' ? 'err' : '' };
}

/* ------------------------------- 渲染 ------------------------------- */

function renderOverview() {
  const list = el('overviewList');
  const conns = state.data?.connections || [];
  if (!conns.length) {
    list.innerHTML = '<div class="empty">还没有连接，去「配置」页新增一个 frps 服务端</div>';
    return;
  }
  list.innerHTML = conns
    .map((conn) => {
      const rt = runtimeOf(conn);
      const dot = rt.running ? (rt.apiOk ? 'on' : '') : rt.exitCode && rt.exitCode !== 0 ? 'err' : 'off';
      const proxies = listProxies(conn).list;
      const rows = proxies.length
        ? `<div class="proxy-table">
            <div class="proxy-row head"><span>代理</span><span>类型</span><div class="local">目标</div><span>状态</span><span>今日流量</span></div>
            ${proxies
              .map((p) => {
                const st = statusOf(conn, p.name);
                const ps = (conn.proxyStatus || {})[p.name] || {};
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
        : '<div class="muted" style="margin-top:10px">这条连接还没有代理</div>';
      return `<div class="card">
        <div class="card-head">
          <div class="card-title">
            <span class="dot ${dot}"></span>
            <div>
              <h3>${esc(conn.name)}</h3>
              <div class="card-sub">${esc(conn.server.serverAddr)}:${esc(conn.server.serverPort)} · frpc ${esc(rt.version || '—')}</div>
            </div>
          </div>
          <span class="pill ${rt.running ? 'on' : ''}">${rt.running ? '运行中' : rt.exitCode === null ? '未启动' : `已退出 ${rt.exitCode}`}</span>
        </div>
        ${rt.error ? `<div class="muted" style="color:var(--err);margin-top:8px">${esc(rt.error)}</div>` : ''}
        ${rows}
        ${rt.running && !rt.apiOk && rt.apiError ? `<div class="muted" style="margin-top:8px">管理接口不可用：${esc(rt.apiError)}（状态为估算）</div>` : ''}
      </div>`;
    })
    .join('');
}

function renderConfig() {
  const list = el('configList');
  const conns = state.data?.connections || [];
  if (!conns.length) {
    list.innerHTML = '<div class="empty">还没有连接，点右上「新增连接」开始</div>';
  } else {
    list.innerHTML = conns
      .map((conn) => {
        const rt = runtimeOf(conn);
        const { list: proxies, synthetic } = listProxies(conn);
        return `<div class="card">
          <div class="card-head">
            <div class="card-title">
              <span class="dot ${rt.running ? 'on' : 'off'}"></span>
              <div>
                <h3>${esc(conn.name)}</h3>
                <div class="card-sub">${esc(conn.server.serverAddr)}:${esc(conn.server.serverPort)} · ${conn.format.toUpperCase()} · 管理端口 ${esc(conn.webPort)}</div>
              </div>
            </div>
            <div class="row-actions">
              <button class="btn ghost small" data-act="start" data-id="${conn.id}">启动</button>
              <button class="btn ghost small" data-act="stop" data-id="${conn.id}">停止</button>
              <button class="btn ghost small" data-act="reload" data-id="${conn.id}">重载</button>
              <button class="btn ghost small" data-act="edit" data-id="${conn.id}">编辑</button>
              <button class="btn danger small" data-act="delconn" data-id="${conn.id}">删除</button>
            </div>
          </div>
          <div class="proxy-table">
            <div class="proxy-row head"><span>代理</span><span>类型</span><div class="local">目标</div><span>状态</span><span></span></div>
            ${
              proxies.length
                ? proxies
                    .map((p) => {
                      const st = statusOf(conn, p.name);
                      return `<div class="proxy-row">
                        <span class="name">${esc(p.name)}</span>
                        <span><span class="pill">${esc(p.type)}</span></span>
                        <span class="local">${targetOf(p)}</span>
                        <span><span class="pill ${st.cls}">${esc(st.text)}</span></span>
                        <span class="row-actions">
                          ${
                            p.synthetic
                              ? '<span class="muted">由原文定义</span>'
                              : `<button class="btn ghost small" data-act="editproxy" data-id="${conn.id}" data-pid="${p.id}">改</button>
                          <button class="btn danger small" data-act="delproxy" data-id="${conn.id}" data-pid="${p.id}">删</button>`
                          }
                        </span>
                      </div>`;
                    })
                    .join('')
                : '<div class="muted" style="padding:12px 0">暂无代理</div>'
            }
          </div>
          <div class="actions">
            ${
              conn.format === 'ini' && String(conn.raw || '').trim()
                ? '<span class="muted">代理写在你粘贴的 INI 原文里，改完点「重载」生效</span>'
                : `<button class="btn primary small" data-act="addproxy" data-id="${conn.id}">新增代理</button>`
            }
            <button class="btn ghost small" data-act="preview" data-id="${conn.id}">查看生成的配置</button>
          </div>
        </div>`;
      })
      .join('');
  }
  renderSettings();
  el('archHint').textContent = `镜像架构 ${state.data?.versions.arch || ''}`;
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
  if (![...installed].includes(s.frpcVersion) && s.frpcVersion !== v.builtin) {
    options.push(`<option value="${esc(s.frpcVersion)}" selected>当前 ${esc(s.frpcVersion)}</option>`);
  }
  const releaseOptions = (state.releases || [])
    .slice(0, 30)
    .map((r) => `<option value="${esc(r.version)}">${esc(r.version)} · ${esc((r.published || '').slice(0, 10))}</option>`)
    .join('');

  el('settingsCard').innerHTML = `
    <div class="row">
      <div>
        <div class="label">frpc 版本</div>
        <div class="desc">全局一个版本，改完全部连接一起重载</div>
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
      <div><div class="label">面板启动时自动拉起已启用的连接</div><div class="desc">关掉后需要手动启动</div></div>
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
          toast('版本设置已保存');
        } else {
          toast(`正在下载 ${version} …`);
          await api('version/install', { method: 'POST', body: { version } });
          toast(`已切换 frpc ${version}`);
        }
        await refresh(true);
      }
      if (source !== state.data.settings.downloadSource) {
        await api('settings', { method: 'PUT', body: { downloadSource: source } });
        toast('下载源已保存');
      }
      await api('settings', { method: 'PUT', body: { autoStart: el('setAuto').checked } });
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
      state.releasesAt = res.at;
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

function renderLogs() {
  const sel = el('logConn');
  const conns = state.data?.connections || [];
  if (!conns.length) {
    sel.innerHTML = '<option value="">无连接</option>';
    return;
  }
  const current = state.logConn || conns[0].id;
  sel.innerHTML = conns.map((c) => `<option value="${c.id}" ${c.id === current ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
}

async function loadLogs() {
  const id = el('logConn').value;
  if (!id) return;
  try {
    const res = await api(`connections/${id}/logs`);
    const box = el('logView');
    if (!res.logs.length) {
      box.textContent = res.running ? '（暂无输出）' : '（连接未运行）';
    } else {
      box.textContent = res.logs.map((l) => `[${fmtTime(l.t)}] ${l.line}`).join('\n');
      box.scrollTop = box.scrollHeight;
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

function openConnectionModal(conn) {
  const isNew = !conn;
  const c = conn || { name: '', server: { serverAddr: '', serverPort: 7000, token: '', tls: true, protocol: 'tcp' }, format: 'toml', user: '' };
  const body = `
    ${fieldHtml({ label: '连接名称', id: 'f_name', value: c.name, placeholder: '腾讯云轻量' })}
    <div class="grid-2">
      ${fieldHtml({ label: '服务端地址', id: 'f_addr', value: c.server.serverAddr, placeholder: '124.223.171.27' })}
      ${fieldHtml({ label: '服务端端口', id: 'f_port', value: c.server.serverPort, type: 'number' })}
    </div>
    <div class="grid-2">
      ${fieldHtml({ label: 'token', id: 'f_token', value: c.server.token, type: 'password' })}
      ${fieldHtml({ label: '用户标识（可选）', id: 'f_user', value: c.user, placeholder: 'home' })}
    </div>
    <div class="field">
      <label>连接协议</label>
      <select id="f_protocol">
        ${['tcp', 'kcp', 'quic', 'websocket', 'wss'].map((p) => `<option value="${p}" ${(c.server.protocol || 'tcp') === p ? 'selected' : ''}>${p}</option>`).join('')}
      </select>
    </div>
    <div class="field switch"><input type="checkbox" id="f_tls" ${c.server.tls === false ? '' : 'checked'} /><label for="f_tls">启用 TLS 连接</label></div>
    <div class="field">
      <label>配置格式</label>
      <select id="f_format">
        <option value="toml" ${c.format === 'toml' ? 'selected' : ''}>由面板生成 TOML（推荐）</option>
        <option value="ini" ${c.format === 'ini' ? 'selected' : ''}>自己维护 INI 原文</option>
      </select>
      <div class="help">选 INI 时，下面的代理表单不参与生成，直接使用原文；面板会自动补上管理端口</div>
    </div>
    <div class="field" id="f_raw_wrap" ${c.format === 'ini' ? '' : 'hidden'}>
      <label>INI 原文</label>
      <textarea id="f_raw" placeholder="[common]&#10;server_addr = ...">${esc(c.raw || '')}</textarea>
    </div>
    ${fieldHtml({ label: '本地面板管理端口', id: 'f_webport', value: c.webPort || '', type: 'number', help: '内部使用，留空自动分配' })}
    <div class="field switch"><input type="checkbox" id="f_enabled" ${c.enabled === false ? '' : 'checked'} /><label for="f_enabled">启用这条连接</label></div>`;

  openModal({
    title: isNew ? '新增连接' : '编辑连接',
    bodyHtml: body,
    saveText: isNew ? '创建' : '保存',
    onSave: async () => {
      const payload = {
        name: el('f_name').value.trim(),
        user: el('f_user').value.trim(),
        format: el('f_format').value,
        raw: el('f_raw').value,
        enabled: el('f_enabled').checked,
        server: {
          serverAddr: el('f_addr').value.trim(),
          serverPort: Number(el('f_port').value) || 7000,
          token: el('f_token').value,
          tls: el('f_tls').checked,
          protocol: el('f_protocol').value,
        },
      };
      const webPort = Number(el('f_webport').value);
      if (webPort) payload.webPort = webPort;
      if (!payload.name) throw new Error('连接名称必填');
      if (!payload.server.serverAddr) throw new Error('服务端地址必填');
      if (isNew) await api('connections', { method: 'POST', body: payload });
      else await api(`connections/${conn.id}`, { method: 'PUT', body: payload });
      closeModal();
      toast(isNew ? '连接已创建' : '已保存');
      await refresh(true);
    },
  });

  el('f_format').onchange = (e) => {
    el('f_raw_wrap').hidden = e.target.value !== 'ini';
  };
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

function openProxyModal(conn, proxy) {
  const types = state.data.meta.proxyTypes;
  const current = proxy || { name: '', type: 'tcp', enabled: true, localIP: '127.0.0.1' };
  const typeInfo = types.find((t) => t.value === current.type) || types[0];
  const body = `
    ${fieldHtml({ label: '代理名称', id: 'p_name', value: current.name, placeholder: 'ha-web', help: '同一连接内必须唯一' })}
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
      if (proxy) await api(`connections/${conn.id}/proxies/${proxy.id}`, { method: 'PUT', body: payload });
      else await api(`connections/${conn.id}/proxies`, { method: 'POST', body: payload });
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
    ${fieldHtml({ label: '连接名称', id: 'i_name', placeholder: '从配置导入' })}
    <div class="field">
      <label for="i_raw">把配置文件内容粘进来</label>
      <textarea id="i_raw" placeholder="frpc.toml 或 frpc.ini 全文"></textarea>
    </div>
    <div class="muted">导入后仍可在表单里逐条修改；INI 导入会保留原文。</div>`;
  openModal({
    title: '导入 frpc 配置',
    bodyHtml: body,
    saveText: '解析并创建',
    onSave: async () => {
      const raw = el('i_raw').value;
      if (!raw.trim()) throw new Error('请粘贴配置内容');
      const res = await api('import', {
        method: 'POST',
        body: { format: el('i_format').value, raw, name: el('i_name').value.trim() || `导入 ${new Date().toLocaleDateString()}` },
      });
      const conn = res.connection;
      await api('connections', { method: 'POST', body: { ...conn, proxies: conn.proxies, raw: conn.raw, server: conn.server } });
      closeModal();
      toast(`导入成功，解析到 ${conn.proxies.length} 条代理`);
      await refresh(true);
    },
  });
}

function openPreviewModal(conn) {
  openModal({
    title: `${conn.name} · 生成的配置`,
    bodyHtml: `<pre class="logbox" style="height:auto;max-height:52vh">${esc(conn.configPreview || '')}</pre>`,
    saveText: '复制',
    onSave: async () => {
      try {
        await navigator.clipboard.writeText(conn.configPreview || '');
        toast('已复制');
      } catch {
        toast('复制失败，请手动选择', true);
      }
      closeModal();
    },
  });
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
  const id = target.dataset.id;
  const pid = target.dataset.pid;
  const conn = (state.data.connections || []).find((c) => c.id === id);

  try {
    if (act === 'start') {
      await api(`connections/${id}/action`, { method: 'POST', body: { action: 'start' } });
      toast('已启动');
    } else if (act === 'stop') {
      await api(`connections/${id}/action`, { method: 'POST', body: { action: 'stop' } });
      toast('已停止');
    } else if (act === 'reload') {
      const res = await api(`connections/${id}/action`, { method: 'POST', body: { action: 'reload' } });
      toast(res.mode === 'restart' ? '热加载失败，已重启' : '已热加载');
    } else if (act === 'edit') {
      return openConnectionModal(conn);
    } else if (act === 'delconn') {
      if (!confirm(`删除连接「${conn.name}」及其所有代理？`)) return;
      await api(`connections/${id}`, { method: 'DELETE' });
      toast('已删除');
    } else if (act === 'addproxy') {
      return openProxyModal(conn, null);
    } else if (act === 'editproxy') {
      return openProxyModal(conn, conn.proxies.find((p) => p.id === pid));
    } else if (act === 'delproxy') {
      if (!confirm('删除这条代理？')) return;
      await api(`connections/${id}/proxies/${pid}`, { method: 'DELETE' });
      toast('已删除');
    } else if (act === 'preview') {
      return openPreviewModal(conn);
    }
    await refresh(true);
  } catch (err) {
    toast(err.message, true);
  }
});

el('btnAddConn').onclick = () => openConnectionModal(null);
el('btnImport').onclick = openImportModal;
el('btnRefreshLog').onclick = loadLogs;
el('logConn').onchange = loadLogs;
el('btnStartAll').onclick = async () => {
  try {
    await api('all/action', { method: 'POST', body: { action: 'start' } });
    toast('已全部启动');
    await refresh(true);
  } catch (err) {
    toast(err.message, true);
  }
};
el('btnStopAll').onclick = async () => {
  try {
    await api('all/action', { method: 'POST', body: { action: 'stop' } });
    toast('已全部停止');
    await refresh(true);
  } catch (err) {
    toast(err.message, true);
  }
};

/* ------------------------------- 数据 ------------------------------- */

async function refresh(force = false) {
  try {
    state.data = await api('state');
  } catch (err) {
    toast(err.message, true);
    return;
  }
    const v = state.data.versions;
  el('versionChip').textContent = `frpc ${state.data.settings.frpcVersion}`;
  el('brandSub').textContent = `${(state.data.connections || []).length} 条连接 · 内置 ${v.builtin}`;
  renderOverview();
  renderConfig();
  renderLogs();
  if (state.tab === 'logs') loadLogs();
}

refresh();
setInterval(() => {
  if (state.tab === 'overview') refresh();
}, 5000);
