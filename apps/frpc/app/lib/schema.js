// 代理类型的字段定义，前端表单和后端配置生成共用一份
export const LOCAL_FIELDS = [
  { key: 'localIP', label: '本地地址', type: 'text', placeholder: '127.0.0.1', def: '127.0.0.1' },
  { key: 'localPort', label: '本地端口', type: 'number', placeholder: '8123', required: true },
];

const TRANSPORT_FIELDS = [
  { key: 'useEncryption', label: '加密传输', type: 'bool', advanced: true },
  { key: 'useCompression', label: '压缩传输', type: 'bool', advanced: true },
  { key: 'bandwidthLimit', label: '带宽限制', type: 'text', placeholder: '1MB', advanced: true },
  { key: 'proxyProtocolVersion', label: 'proxy protocol 版本', type: 'text', placeholder: 'v1 / v2', advanced: true },
];

const HTTP_FIELDS = [
  { key: 'customDomains', label: '自定义域名', type: 'list', placeholder: 'ha.example.com', required: true },
  { key: 'subdomain', label: '子域名', type: 'text', placeholder: 'ha' },
  { key: 'locations', label: '路径', type: 'list', placeholder: '/', advanced: true },
  { key: 'httpUser', label: 'HTTP 用户', type: 'text', advanced: true },
  { key: 'httpPassword', label: 'HTTP 密码', type: 'password', advanced: true },
  { key: 'hostHeaderRewrite', label: 'Host 重写', type: 'text', advanced: true },
  { key: 'routeByHTTPUser', label: '按用户路由', type: 'text', advanced: true },
];

const P2P_FIELDS = [
  { key: 'secretKey', label: '共享密钥（secretKey）', type: 'password', placeholder: '与服务端一致' },
  { key: 'allowUsers', label: '允许的用户', type: 'list', placeholder: 'user1', advanced: true },
];

export const PROXY_TYPES = [
  {
    value: 'tcp',
    label: 'TCP',
    hint: '端口映射，最常用',
    fields: [...LOCAL_FIELDS, { key: 'remotePort', label: '公网端口', type: 'number', required: true }],
  },
  {
    value: 'udp',
    label: 'UDP',
    hint: 'UDP 端口映射',
    fields: [...LOCAL_FIELDS, { key: 'remotePort', label: '公网端口', type: 'number', required: true }],
  },
  {
    value: 'http',
    label: 'HTTP',
    hint: '按域名转发，frps 需配 vhostHTTPPort',
    fields: [...LOCAL_FIELDS, ...HTTP_FIELDS],
  },
  {
    value: 'https',
    label: 'HTTPS',
    hint: '按域名转发，frps 需配 vhostHTTPSPort',
    fields: [...LOCAL_FIELDS, ...HTTP_FIELDS],
  },
  {
    value: 'tcpmux',
    label: 'TCPMUX',
    hint: '一个端口复用多条隧道',
    fields: [
      ...LOCAL_FIELDS,
      { key: 'customDomains', label: '自定义域名', type: 'list', placeholder: 'svc.example.com' },
      { key: 'multiplexer', label: '复用器', type: 'text', placeholder: 'httpconnect' },
      { key: 'httpUser', label: 'HTTP 用户', type: 'text', advanced: true },
      { key: 'httpPassword', label: 'HTTP 密码', type: 'password', advanced: true },
    ],
  },
  {
    value: 'stcp',
    label: 'STCP',
    hint: '点对点安全转发，需要访问方配置 visitor',
    fields: [...LOCAL_FIELDS, ...P2P_FIELDS],
  },
  {
    value: 'sudp',
    label: 'SUDP',
    hint: 'UDP 版点对点，需要访问方配置 visitor',
    fields: [...LOCAL_FIELDS, ...P2P_FIELDS],
  },
  {
    value: 'xtcp',
    label: 'XTCP',
    hint: 'P2P 打洞，流量不经服务器',
    fields: [...LOCAL_FIELDS, ...P2P_FIELDS],
  },
  {
    value: 'plugin',
    label: '客户端插件',
    hint: '由 frpc 本地提供 socks5 / http_proxy 等出口',
    fields: [
      {
        key: 'plugin',
        label: '插件',
        type: 'select',
        options: ['socks5', 'http_proxy', 'static_file', 'http2https', 'https2http', 'https2https', 'tls2raw', 'unix_domain_socket'],
        required: true,
      },
      { key: 'pluginLocalAddr', label: '插件本地地址', type: 'text', placeholder: '127.0.0.1:1080', advanced: true },
      { key: 'pluginUnixPath', label: 'Unix socket 路径', type: 'text', placeholder: '/var/run/docker.sock', advanced: true },
      { key: 'remotePort', label: '公网端口', type: 'number', advanced: true },
      { key: 'pluginUserName', label: '插件用户名', type: 'text', advanced: true },
      { key: 'pluginPassword', label: '插件密码', type: 'password', advanced: true },
    ],
  },
].map((t) => ({ ...t, fields: [...t.fields, ...TRANSPORT_FIELDS] }));

export function proxyType(value) {
  return PROXY_TYPES.find((t) => t.value === value) || PROXY_TYPES[0];
}

export function allowedProxyKeys(type) {
  const t = proxyType(type);
  return new Set(['name', 'type', 'enabled', ...t.fields.map((f) => f.key)]);
}

export const CONNECTION_TOML_FIELDS = [
  { key: 'user', label: '用户标识', type: 'text', placeholder: 'home', advanced: true },
];
