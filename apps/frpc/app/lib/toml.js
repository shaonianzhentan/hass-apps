import { allowedProxyKeys, proxyType } from './schema.js';

const PLUGIN_BASE_TYPE = {
  socks5: 'tcp',
  http_proxy: 'tcp',
  unix_domain_socket: 'tcp',
  static_file: 'tcp',
  http2https: 'http',
  https2http: 'https',
  https2https: 'https',
  tls2raw: 'tcp',
};

function q(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function tomlValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    return `[${value.map((v) => (typeof v === 'number' ? String(v) : q(v))).join(', ')}]`;
  }
  return q(value);
}

const TOML_KEY_MAP = {
  useEncryption: 'transport.useEncryption',
  useCompression: 'transport.useCompression',
  bandwidthLimit: 'transport.bandwidthLimit',
  proxyProtocolVersion: 'transport.proxyProtocolVersion',
  secretKey: 'secretKey',
};

function cleanNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function normalizeProxy(proxy) {
  const out = { ...proxy };
  for (const key of ['localPort', 'remotePort']) {
    if (out[key] !== undefined && out[key] !== '') out[key] = cleanNumber(out[key]);
  }
  if (typeof out.customDomains === 'string') out.customDomains = out.customDomains.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  if (typeof out.allowUsers === 'string') out.allowUsers = out.allowUsers.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  if (typeof out.locations === 'string') out.locations = out.locations.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  if (out.localIP === '') delete out.localIP;
  return out;
}

export function toToml(server, user, proxies, webPort, logLevel = 'info') {
  const lines = [];
  const s = server || {};
  lines.push(`serverAddr = ${q(s.serverAddr || '127.0.0.1')}`);
  lines.push(`serverPort = ${Number(s.serverPort) || 7000}`);
  if (user) lines.push(`user = ${q(user)}`);
  if (s.authMethod === 'token' && s.token) {
    lines.push('auth.method = "token"');
    lines.push(`auth.token = ${q(s.token)}`);
  }
  lines.push(`log.level = ${q(logLevel)}`);
  lines.push('log.to = "console"');
  if (s.protocol && s.protocol !== 'tcp') lines.push(`transport.protocol = ${q(s.protocol)}`);
  if (s.tls === false) lines.push('transport.tls.enable = false');
  if (s.proxyURL) lines.push(`transport.proxyURL = ${q(s.proxyURL)}`);
  lines.push('webServer.addr = "127.0.0.1"');
  lines.push(`webServer.port = ${webPort}`);
  lines.push('');

  for (const raw of proxies || []) {
    if (!raw.enabled || !raw.name) continue;
    const p = normalizeProxy(raw);
    lines.push('[[proxies]]');
    lines.push(`name = ${q(p.name)}`);
    if (p.type === 'plugin') {
      lines.push(`type = ${q(PLUGIN_BASE_TYPE[p.plugin] || 'tcp')}`);
      if (p.remotePort !== undefined) lines.push(`remotePort = ${p.remotePort}`);
      lines.push('transport.useEncryption = false');
      lines.push('');
      lines.push('[proxies.plugin]');
      lines.push(`type = ${q(p.plugin)}`);
      if (p.plugin === 'unix_domain_socket') {
        if (p.pluginUnixPath) lines.push(`unixPath = ${q(p.pluginUnixPath)}`);
      } else {
        if (p.pluginLocalAddr) lines.push(`localAddr = ${q(p.pluginLocalAddr)}`);
        if (p.plugin === 'socks5') {
          if (p.pluginUserName) lines.push(`username = ${q(p.pluginUserName)}`);
          if (p.pluginPassword) lines.push(`password = ${q(p.pluginPassword)}`);
        } else if (p.plugin === 'http_proxy') {
          if (p.pluginUserName) lines.push(`httpUser = ${q(p.pluginUserName)}`);
          if (p.pluginPassword) lines.push(`httpPassword = ${q(p.pluginPassword)}`);
        }
      }
      lines.push('');
      continue;
    }

    lines.push(`type = ${q(p.type)}`);
    const allowed = allowedProxyKeys(p.type);
    for (const key of Object.keys(p)) {
      if (!allowed.has(key) || key === 'name' || key === 'type' || key === 'enabled') continue;
      if (key === 'plugin' || key.startsWith('plugin')) continue;
      const value = p[key];
      if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) continue;
      const outKey = TOML_KEY_MAP[key] || key;
      lines.push(`${outKey} = ${tomlValue(value)}`);
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd() + '\n';
}

const INI_KEY_MAP = {
  useEncryption: 'use_encryption',
  useCompression: 'use_compression',
  bandwidthLimit: 'bandwidth_limit',
  proxyProtocolVersion: 'proxy_protocol_version',
  secretKey: 'sk',
  localIP: 'local_ip',
  localPort: 'local_port',
  remotePort: 'remote_port',
  customDomains: 'custom_domains',
  httpUser: 'http_user',
  httpPassword: 'http_pwd',
  hostHeaderRewrite: 'host_header_rewrite',
  routeByHTTPUser: 'route_by_http_user',
  allowUsers: 'allow_users',
};

function iniValue(value) {
  if (Array.isArray(value)) return value.join(',');
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

export function toIni(server, user, proxies, webPort, logLevel = 'info') {
  const s = server || {};
  const lines = ['[common]'];
  lines.push(`server_addr = ${s.serverAddr || '127.0.0.1'}`);
  lines.push(`server_port = ${Number(s.serverPort) || 7000}`);
  if (s.token) lines.push(`token = ${s.token}`);
  if (user) lines.push(`user = ${user}`);
  lines.push(`log_level = ${logLevel}`);
  lines.push('admin_addr = 127.0.0.1');
  lines.push(`admin_port = ${webPort}`);
  if (s.protocol && s.protocol !== 'tcp') lines.push(`protocol = ${s.protocol}`);
  if (s.tls === false) lines.push('tls_enable = false');
  if (s.proxyURL) lines.push(`http_proxy = ${s.proxyURL}`);
  lines.push('');

  for (const raw of proxies || []) {
    if (!raw.enabled || !raw.name) continue;
    const p = normalizeProxy(raw);
    lines.push(`[${p.name}]`);
    if (p.type === 'plugin') {
      lines.push(`type = ${PLUGIN_BASE_TYPE[p.plugin] || 'tcp'}`);
      if (p.remotePort !== undefined) lines.push(`remote_port = ${p.remotePort}`);
      lines.push(`plugin = ${p.plugin}`);
      if (p.pluginLocalAddr) lines.push(`plugin_local_addr = ${p.pluginLocalAddr}`);
      if (p.pluginUserName) lines.push('plugin_user = ' + p.pluginUserName);
      if (p.pluginPassword) lines.push('plugin_passwd = ' + p.pluginPassword);
      if (p.pluginUnixPath) lines.push(`plugin_unix_path = ${p.pluginUnixPath}`);
      lines.push('');
      continue;
    }
    lines.push(`type = ${p.type}`);
    const allowed = allowedProxyKeys(p.type);
    for (const key of Object.keys(p)) {
      if (!allowed.has(key) || ['name', 'type', 'enabled'].includes(key) || key.startsWith('plugin')) continue;
      const value = p[key];
      if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) continue;
      lines.push(`${INI_KEY_MAP[key] || key} = ${iniValue(value)}`);
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd() + '\n';
}

// 用户直接粘贴 INI 原文时：只补上 admin 配置，保证能读取状态和热重载
export function ensureIniAdmin(raw, webPort) {
  const text = String(raw || '').replace(/\r\n/g, '\n');
  if (!/\[(common|default)\]/i.test(text)) {
    return `[common]\nadmin_addr = 127.0.0.1\nadmin_port = ${webPort}\n${text}`;
  }
  if (/admin_port\s*=/.test(text)) return text;
  return text.replace(/\[(common|default)\]/i, (m) => `${m}\nadmin_addr = 127.0.0.1\nadmin_port = ${webPort}`);
}

export function renderConfig(data, webPort, logLevel) {
  const server = data.server || {};
  const user = server.user || '';
  const proxies = data.proxies || [];
  if (server.format === 'ini') {
    if (String(server.raw || '').trim()) return ensureIniAdmin(server.raw, webPort);
    return toIni(server, user, proxies, webPort, logLevel);
  }
  return toToml(server, user, proxies, webPort, logLevel);
}

/* ------------------------- 导入：粗略解析 ------------------------- */

function splitList(value) {
  return String(value).split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
}

function pickServer(target, key, value) {
  const map = {
    server_addr: 'serverAddr',
    server_port: 'serverPort',
    token: 'token',
    protocol: 'protocol',
    tls_enable: 'tls',
    http_proxy: 'proxyURL',
  };
  if (!map[key]) return;
  if (key === 'server_port') target.serverPort = Number(value) || 7000;
  else if (key === 'tls_enable') target.tls = value === 'true';
  else target[map[key]] = value;
}

function applyProxyField(proxy, key, value) {
  const map = {
    local_ip: 'localIP',
    local_port: 'localPort',
    remote_port: 'remotePort',
    custom_domains: 'customDomains',
    subdomain: 'subdomain',
    http_user: 'httpUser',
    http_pwd: 'httpPassword',
    http_password: 'httpPassword',
    host_header_rewrite: 'hostHeaderRewrite',
    route_by_http_user: 'routeByHTTPUser',
    locations: 'locations',
    sk: 'secretKey',
    secret_key: 'secretKey',
    allow_users: 'allowUsers',
    use_encryption: 'useEncryption',
    use_compression: 'useCompression',
    bandwidth_limit: 'bandwidthLimit',
    proxy_protocol_version: 'proxyProtocolVersion',
    plugin: 'plugin',
    plugin_local_addr: 'pluginLocalAddr',
    plugin_user: 'pluginUserName',
    plugin_passwd: 'pluginPassword',
    plugin_unix_path: 'pluginUnixPath',
    multiplexer: 'multiplexer',
  };
  const target = map[key];
  if (!target) return;
  if (['localPort', 'remotePort'].includes(target)) proxy[target] = Number(value) || 0;
  else if (['customDomains', 'locations', 'allowUsers'].includes(target)) proxy[target] = splitList(value);
  else if (['useEncryption', 'useCompression'].includes(target)) proxy[target] = value === 'true';
  else proxy[target] = value;
}

export function parseIni(text) {
  const conn = {
    format: 'ini',
    server: { serverAddr: '', serverPort: 7000, authMethod: 'token', token: '', tls: true, format: 'ini', raw: String(text || '') },
    proxies: [],
  };
  let section = '';
  let current = null;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const header = line.match(/^\[(.+)\]$/);
    if (header) {
      section = header[1].trim();
      if (section === 'common' || section === 'default') {
        current = null;
      } else {
        const typeFromSection = section.split('.')[0];
        current = { name: section.includes('.') ? section.split('.').slice(1).join('.') : section, enabled: true, type: 'tcp' };
        if (['tcp', 'udp', 'http', 'https', 'tcpmux', 'stcp', 'sudp', 'xtcp', 'plugin'].includes(typeFromSection) && section.includes('.')) {
          current.type = typeFromSection;
        }
        conn.proxies.push(current);
      }
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const value = line.slice(eq + 1).trim();
    if (!current) {
      if (section === 'common' || section === 'default') pickServer(conn.server, key, value);
      continue;
    }
    if (key === 'type') {
      const v = value.toLowerCase();
      current.type = v === 'plugin' ? 'plugin' : v;
      continue;
    }
    applyProxyField(current, key, value);
    if (key === 'plugin') current.type = 'plugin';
  }
  return conn;
}

export function parseToml(text) {
  const conn = {
    format: 'toml',
    server: { serverAddr: '', serverPort: 7000, authMethod: 'token', token: '', tls: true, format: 'toml', raw: '' },
    proxies: [],
  };
  let current = null;
  let inPluginTable = false;
  const serverMap = {
    'auth.token': 'token',
    'transport.tls.enable': 'tls',
    'transport.protocol': 'protocol',
    'transport.proxyURL': 'proxyURL',
  };
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line === '[[proxies]]') {
      current = { name: '', enabled: true, type: 'tcp' };
      conn.proxies.push(current);
      inPluginTable = false;
      continue;
    }
    if (line === '[proxies.plugin]') {
      inPluginTable = true;
      if (current) current.type = 'plugin';
      continue;
    }
    if (line.startsWith('[')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    if (value.startsWith('[') && value.endsWith(']')) {
      value = splitList(value.slice(1, -1));
      value = value.map((v) => (v.startsWith('"') ? v.slice(1, -1) : v));
    }
    if (!current) {
      if (key === 'serverAddr') conn.server.serverAddr = value;
      else if (key === 'serverPort') conn.server.serverPort = Number(value) || 7000;
      else if (key === 'user') conn.user = value;
      else if (serverMap[key]) {
        if (key === 'transport.tls.enable') conn.server.tls = value === 'true';
        else conn.server[serverMap[key]] = value;
      }
      continue;
    }
    const flat = {
      name: 'name',
      type: 'type',
      localIP: 'localIP',
      localPort: 'localPort',
      remotePort: 'remotePort',
      customDomains: 'customDomains',
      subdomain: 'subdomain',
      locations: 'locations',
      httpUser: 'httpUser',
      httpPassword: 'httpPassword',
      hostHeaderRewrite: 'hostHeaderRewrite',
      routeByHTTPUser: 'routeByHTTPUser',
      secretKey: 'secretKey',
      allowUsers: 'allowUsers',
      multiplexer: 'multiplexer',
      'transport.useEncryption': 'useEncryption',
      'transport.useCompression': 'useCompression',
      'transport.bandwidthLimit': 'bandwidthLimit',
      'transport.proxyProtocolVersion': 'proxyProtocolVersion',
      'plugin.type': 'plugin',
      'plugin.localAddr': 'pluginLocalAddr',
      'plugin.username': 'pluginUserName',
      'plugin.password': 'pluginPassword',
      'plugin.httpUser': 'pluginUserName',
      'plugin.httpPassword': 'pluginPassword',
      'plugin.unixPath': 'pluginUnixPath',
    };
    if (inPluginTable) {
      const pluginMap = {
        type: 'plugin',
        localAddr: 'pluginLocalAddr',
        unixPath: 'pluginUnixPath',
        username: 'pluginUserName',
        password: 'pluginPassword',
        httpUser: 'pluginUserName',
        httpPassword: 'pluginPassword',
      };
      const target = pluginMap[key];
      if (target) current[target] = value;
      continue;
    }
    const target = flat[key];
    if (!target) continue;
    if (target === 'name') current.name = value;
    else if (target === 'type') current.type = value === 'plugin' ? 'plugin' : value;
    else if (['localPort', 'remotePort'].includes(target)) current[target] = Number(value) || 0;
    else if (['useEncryption', 'useCompression'].includes(target)) current[target] = value === 'true';
    else current[target] = value;
  }
  if (!conn.server.token) conn.server.authMethod = 'token';
  return conn;
}

export function parseConfig(text, format) {
  return format === 'ini' ? parseIni(text) : parseToml(text);
}

export function describe(proxies) {
  return (proxies || []).map((p) => {
    if (p.type === 'plugin') return `${p.name} · 插件 ${p.plugin}`;
    const t = proxyType(p.type);
    const local = `${p.localIP || '127.0.0.1'}:${p.localPort ?? '-'}`;
    return `${p.name} · ${t.label} ${local}`;
  });
}
