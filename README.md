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
| frpc 客户端 | `apps/frpc` | 0.1.0 | 多服务端、多代理的 frp 客户端，带面板 |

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
