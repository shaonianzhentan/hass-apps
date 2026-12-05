# 浏览器凭据库

给 Home Assistant 跑一台**共享浏览器**：登录一次，处处复用。

- 一份浏览器存储（一个 Chromium profile），网易云、喜马拉雅、B 站、企业微信……全部登录在同一个浏览器里
- 浏览器**不常驻**，调接口或点面板才启动，空闲 15 分钟自动关闭并落盘
- 登录靠你自己：面板内嵌 noVNC 画面，扫码 / 输验证码和用真浏览器一样
- 登录态变化时主动推给集成（media_hub 等），也可以随时按域名取 cookie

## 端口

| 端口 | 用途 |
| --- | --- |
| 8765 | 面板（ingress）+ HTTP 接口 |
| 8766 | noVNC 画面（只在浏览器运行时可用） |

加载项开了 `host_network`，同机集成直接用 `http://127.0.0.1:8765`，不依赖任何 IP。

## 面板怎么用

HA 左侧菜单进「浏览器凭据库」：

1. 点「启动浏览器」，画面会出现在面板里（HTTPS 访问 HA 时改点「新窗口打开画面」）
2. 点某个站点的「打开登录」，在画面上扫码或输账号
3. 面板上状态变成「已登录」，cookie 自动落盘并推给集成
4. 不管它，空闲 15 分钟浏览器自己关掉，内存释放

## 接口

接口鉴权：面板需要登录（账号密码在加载项「配置」页的 `auth_user` / `auth_pass`，改完重启生效；留空会自动生成随机密码并写日志）。登录后会话 cookie 保持 7 天，面板右上角可退出。同机 `127.0.0.1` 调用免登录（只给 media_hub 用）。

画面：noVNC 通过面板的 `/vnc/` 反代访问，同样要求登录；`8766` 端口只监听回环，不对外暴露。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 版本 + 浏览器状态，免鉴权 |
| GET | `/api/state` | 面板用：站点、状态、token、端口 |
| GET | `/api/sites` | 站点列表与登录状态 |
| POST | `/api/sites` | 加站点 `{domain, loginUrl?}` |
| PUT | `/api/sites/{domain}` | 改登录页 |
| DELETE | `/api/sites/{domain}` | 删站点（不清浏览器登录态） |
| POST | `/api/open` | 打开登录页 `{domain}` 或 `{url}`，浏览器没开会先拉起 |
| GET | `/api/cookie-header?domain=` | 整段 cookie 头，浏览器没开就回上次快照 |
| GET | `/api/cookies?domain=` | 结构体 cookie + HttpOnly 名单 |
| GET | `/api/check?domain=` | 是否已登录 |
| GET | `/api/browser/status` | 运行状态、空闲剩余 |
| POST | `/api/browser/start` / `stop` | 手动启停 |
| GET | `/api/browser/screenshot` | 当前画面截图（base64） |
| GET/POST | `/api/snapshot` | 读快照 / 立即导出 |
| GET/POST/DELETE | `/api/hooks` | 集成登记的 webhook 目标 |
| POST | `/api/push` | 手动补推一次 `{domain}` |

示例：

```bash
curl -H "X-Vault-Token: $TOKEN" "http://127.0.0.1:8765/api/cookie-header?domain=music.163.com"
```

## 数据

```
/data/profile           Chromium 存储（等于一份浏览器数据）
/data/sites.json        站点登记
/data/snapshot/cookies.json  最近一次 cookie 快照（含 rev）
/data/vault.key        接口 token
/data/hooks.json       集成登记的 webhook
```

`/data` 里就是登录凭据，备份 `/data` 等同于备份密码。

## 已知边界

- 只支持一份 profile，同一时间只能有一个浏览器实例
- 登录态判定依赖内置配方（网易云 `MUSIC_U`、喜马拉雅 `token`、B 站 `SESSDATA`、企业微信 `wwrtx.sid`）；其他站点只能给出「有 cookie / 无 cookie」，想更准就在 `app/lib/cookies.js` 里加一条
- noVNC 只监听宿主机，且只在浏览器运行时存在；VNC 本身无密码，别把这个端口映射到公网
