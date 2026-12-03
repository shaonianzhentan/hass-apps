# 变更记录

## 2026-12-03

- 新建仓库骨架：`repository.json`、`apps/` 目录约定、`docs/`、构建工作流。
- 新增应用 `apps/frpc`（slug: `frpc`，版本 0.1.0）：frp 客户端，支持多服务端、多代理、面板查看状态与日志。
  原因：需求方要求在一个 HA 应用里管理多个 frp 代理服务。
  验证：
  - 本机 Windows 用 frpc 0.72.0 跑通端到端：面板 → 生成配置 → 本地 frps 连接成功 → 通过 18080 端口经隧道访问到面板，返回 200。
  - `frpc verify` 校验通过：TOML 全类型（tcp/udp/http/https/tcpmux/stcp/sudp/xtcp/plugin）与 INI 生成结果均为 `syntax is ok`。
  - 热加载走 `frpc /api/reload` 返回 200；INI 原文连接的管理端口自动补齐、状态读取正常。
  - 无头浏览器截图确认概览、配置、日志三页渲染正常。
  改动文件：`apps/frpc/**`、`.github/workflows/build.yml`、`repository.json`、`README.md`。
  备份：新建仓库，无历史版本需备份。
- 补充 `docs/preview-frpc.png` 面板预览图，并在应用 README 引用；日志里过滤面板自身的 `/api/status` 轮询记录。
- 首次构建通过：GitHub Actions（commit `89164c4`）meta / amd64 / aarch64 三个 job 全部 success，镜像已推 GHCR
  `ghcr.io/shaonianzhentan/amd64-frpc:0.1.0`、`ghcr.io/shaonianzhentan/aarch64-frpc:0.1.0`（另带 latest），
  已匿名拉取 manifest 验证为 linux/amd64 与 linux/arm64，且与 `config.yaml` 的 `image` 字段一致。
