# frpc 客户端（Home Assistant 应用）

把内网服务通过 frp 暴露到公网。一个应用对应一台 frps：填好服务端后，在下面挂任意多条代理（隧道），面板里直接看每条隧道的状态和今日流量。

![面板预览](../../docs/preview-frpc.png)

## 功能

- **单服务端**：整个应用只连一台 frps，只跑一个 frpc 进程，配置和状态都只有一份，不会出现"连了哪台、走的哪条"的混乱。
- **多代理**：tcp / udp / http / https / tcpmux / stcp / sudp / xtcp / 客户端插件（socks5、http_proxy、static_file、http2https、https2http、https2https、tls2raw、unix_domain_socket）。
- **两种配置形态**：
  - TOML（默认）：用表单维护代理，面板生成 `frpc.toml`。
  - INI 原文：直接粘贴已有的 `frpc.ini` 由 frpc 原生解析，面板只补上管理端口。
- **状态与流量**：接 frpc 自带的管理接口（`/api/status`），不靠猜日志；接口取不到时降级为进程存活展示。
- **热加载**：改代理后先 `frpc reload`（返回 200 即生效），失败自动重启；切换 TOML/INI 格式时直接重启。
- **版本全局自选**：内置 0.72.0 兜底，其余版本从 GitHub release 下载到 `/data/bin/<版本>/`，可回滚上一版。
- **导入**：粘贴 TOML / INI 全文，自动解析出服务端与代理。

## 安装

1. 在 HA「加载项商店」里添加仓库：`https://github.com/shaonianzhentan/hass-apps`
2. 安装 `frpc 客户端`，启动。
3. 从侧边栏打开面板（走 ingress，无需映射端口）。

## 使用

1. 「配置」页顶部填一次服务端：地址、端口、token、协议、TLS。
2. 「代理列表」→ 新增代理：选类型，按类型填字段（高级项折叠，需要时展开）。
3. 右上角启动；回到「概览」看每条代理的在线状态和今日流量；「日志」页看 frpc 实时输出。
4. 之后改动都会自动热加载，不用手动重启。

### 默认值约定

- 面板管理端口固定 `7400`，只监听 `127.0.0.1`，不会暴露到局域网。
- 默认开启 TLS（frp 0.50 之后的默认行为），与服务端不一致时关掉。
- 应用使用 host 网络，所以 `localIP = 127.0.0.1` 可以直接指到 HA 自己的 8123。
- 配置格式默认 TOML。

## 数据存放

| 路径 | 内容 |
| --- | --- |
| `/data/config.json` | 服务端、代理列表、全局设置 |
| `/data/frpc/frpc.toml` \| `frpc.ini` | 实际下发给 frpc 的配置（可只读排查） |
| `/data/bin/<版本>/frpc` | 额外下载的 frpc 二进制 |

## 版本策略

- 默认钉 `0.72.0`（同时支持 TOML 与 INI 的最新稳定版）。
- 版本是**全局**设置：切版本会重启当前 frpc，任一代理握手失败就整体回退上一版。
- 下载源支持 `{version}`、`{arch}` 占位符，默认 GitHub，国内可换成自己的 VPS 反代地址。

## 已知边界

- 不支持 visitors（stcp/xtcp 的访问端）表单配置：需要访问端时，可在 INI 原文里写 `[[visitors]]`，或用另一台设备跑 frpc。
- 只负责客户端；frps 需要自己部署（VPS 或另一台机器）。
- 不处理证书申请、DDNS。
