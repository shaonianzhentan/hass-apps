const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/;

const NEEDS_REMOTE_PORT = new Set(['tcp', 'udp']);

// 启动前的配置体检：不通过就不拉起 frpc，避免跑起来一路报错
export function validate(data) {
  const problems = [];
  const s = data.server || {};

  const addr = String(s.serverAddr || '').trim();
  if (!addr) problems.push('服务端地址未填写');
  else if (/^https?:\/\//i.test(addr)) problems.push('服务端地址不要带 http:// 或 https://');
  else if (addr.includes(':')) problems.push('服务端地址只填域名或 IP，端口请写在端口字段');
  else if (!HOST_RE.test(addr)) problems.push('服务端地址格式不对');

  const port = Number(s.serverPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push('服务端端口需是 1-65535 的整数');

  if ((s.authMethod || 'token') === 'token' && !String(s.token || '').trim()) {
    problems.push('认证方式是 token，但 token 为空');
  }

  if (s.format === 'ini') {
    const raw = String(s.raw || '').trim();
    if (!raw) {
      problems.push('配置格式是 INI 原文，但原文为空');
    } else {
      if (!/\[(common|default)\]/i.test(raw)) problems.push('INI 原文缺少 [common] 段');
      if (!/^\s*server_addr\s*=\s*\S+/im.test(raw)) problems.push('INI 原文缺少 server_addr');
    }
    return { ok: problems.length === 0, problems };
  }

  const proxies = (data.proxies || []).filter((p) => p.enabled !== false);
  if (!proxies.length) {
    problems.push('至少需要一条启用的代理');
    return { ok: false, problems };
  }

  const names = new Set();
  for (const p of proxies) {
    const label = p.name || '(未命名)';
    if (!p.name) problems.push('有代理没填名称');
    else if (names.has(p.name)) problems.push(`代理名称重复：${p.name}`);
    names.add(p.name);

    if (p.type === 'plugin') {
      if (!p.plugin) problems.push(`代理 ${label} 没选插件类型`);
      continue;
    }
    if (p.type === 'http' || p.type === 'https' || p.type === 'tcpmux') {
      const domains = Array.isArray(p.customDomains) ? p.customDomains.filter(Boolean) : [];
      if (!domains.length && !String(p.subdomain || '').trim()) {
        problems.push(`代理 ${label} 需要填自定义域名或子域名`);
      }
    }
    const lp = Number(p.localPort);
    if (!p.localPort || !Number.isInteger(lp) || lp < 1 || lp > 65535) {
      problems.push(`代理 ${label} 的本地端口不对`);
    }
    if (NEEDS_REMOTE_PORT.has(p.type)) {
      const rp = Number(p.remotePort);
      if (!p.remotePort || !Number.isInteger(rp) || rp < 1 || rp > 65535) {
        problems.push(`代理 ${label} 的远端端口不对`);
      }
    }
  }

  return { ok: problems.length === 0, problems };
}
