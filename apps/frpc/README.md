# frpc 客户端（Home Assistant 应用）

把内网服务通过 frp 暴露到公网。一个应用里可以配多个 frps 服务端，每个服务端下配多条代理，面板里直接看每条隧道的状态和流量。

![面板预览](../../docs/preview-frpc.png)

## 功能

- **多连接**：每条连接 = 一个 frps，独立进程运行，一条挂了不影响其他。
- **多代理**：tcp / udp / http / https / tcpmux / stcp / sudp / xtcp / 客户端插件（socks5、http_proxy、static_file、http2https、https2http、https2https、tls2raw、unix_domain_socket）。
- **两种配置形态**：
  - TOML（默认）：用表单维护代理，面板生成 `frpc.toml`。
  - INI 原文：直接粘贴已有的 `frpc.ini` 由 frpc 原生解析，面板只补上管理端口。
- **状态与流量**：接 frpc 自带的管理接口（`/api/status`），不靠猜日志；接口取不到时降级为进程存活展示。
- **热加载**：改完配置先 `frpc reload`，失败自动重启该连接。
- **版本可自选**：全局一个 frpc 版本，内置 0.72.0 兜底，其余版本从 GitHub release 下载到 `/data/bin/<版本>/`，可回滚上一版。
- **导入**：粘贴 TOML / INI 全文，自动解析出连接与代理。

## 安装

1. 在 HA「加载项商店」里添加仓库：`https://github.com/shaonianzhentan/hass-apps`
2. 安装 `frpc 客户端`，启动。
3. 从侧边栏打开面板（走 ingress，无需映射端口）。

## 使用

1. 「配置」页 → 新增连接：填 frps 地址、端口、token。
2. 选中连接 → 新增代理：选类型，按类型填字段（高级项折叠，需要时展开）。
3. 回到「概览」看每条代理的在线状态、今日流量；「日志」页按连接查看 frpc 实时输出。

### 默认值约定

- 本地面板管理端口从 7400 起自动分配，只监听 `127.0.0.1`，不会暴露到局域网。
- 连接默认开启 TLS（frp 0.50 之后的默认行为），与服务端不一致时可关掉。
- 应用使用 host 网络，所以 `localIP = 127.0.0.1` 可以直接指到 HA 自己的 8123。

## 数据存放

| 路径 | 内容 |
| --- | --- |
| `/data/connections.json` | 连接、代理、全局设置 |
| `/data/frpc/<连接id>.toml|.ini` | 实际下发给 frpc 的配置（可只读排查） |
| `/data/bin/<版本>/frpc` | 额外下载的 frpc 二进制 |

## 版本策略

- 默认钉 `0.72.0`（当前同时支持 TOML 与 INI 的最新稳定版）。
- 版本是**全局**设置：切版本时所有运行中的连接一起重启，任一连接握手失败就整体回退上一版。
- 下载源支持 `{version}`、`{arch}` 占位符，默认 GitHub，国内可换成自己的 VPS 反代地址。

## 已知边界

- 不支持 visitors（stcp/xtcp 的访问端）表单配置：需要访问端时，可在 INI 原文里写 `[[visitors]]`，或用另一台设备跑 frpc。
- 只负责客户端；frps 需要自己部署（VPS 或另一台机器）。
- 不处理证书申请、DDNS。
