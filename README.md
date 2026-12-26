# hass-apps

个人 Home Assistant OS 应用集合。

## 安装方式

在 Home Assistant 的「加载项商店」里添加仓库地址：

```
https://github.com/shaonianzhentan/hass-apps
```

## 应用清单

| 应用 | 目录 | 版本 | 说明 |
| --- | --- | --- | --- |
| frpc 客户端 | `apps/frpc` | 0.5.0 | 单服务端多代理的 frp 客户端，带面板 |
| 浏览器凭据库 | `apps/browser-vault` | 0.1.0 | 一份共享浏览器，按需启动、扫码登录、对外按域名给 cookie |
| 小米 NAS | `apps/xiaomi-nas` | 0.11.0 | P2P 隧道把小米智能存储接进 HA：文件管理器（浏览/上传/下载/在线编辑/预览/压缩解压）+ WebDAV + HTTP 接口 |

## 目录约定

```
apps/<slug>/          单个应用，slug 与 config.yaml 中一致
├─ config.yaml        应用定义（HA 必需）
├─ build.yaml         多架构基础镜像
├─ Dockerfile         构建脚本
├─ icon.png / logo.png
├─ README.md
└─ app/               应用源码
```

新增应用时复制 `apps/frpc` 的结构，改 `config.yaml` 的 `slug`、`name`、`version` 与 `image` 即可。
