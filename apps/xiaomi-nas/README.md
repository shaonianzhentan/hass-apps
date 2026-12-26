# 小米 NAS（Home Assistant 加载项）

把小米智能存储 NAS 的**文件列表 / 上传 / 下载**接进 Home Assistant。
走小米官方 P2P（miss/CS2）隧道，**不需要局域网、不需要家里电脑常开客户端、不需要端口映射**。

装好之后有三处入口，**用的是同一套用户名 + 密码**（加载项配置里的 `auth_user` / `auth_password`）：

| 入口 | 位置 | 用途 |
|---|---|---|
| 侧边栏面板 | HA 侧边栏「小米 NAS」（Ingress，`:8109`） | 图形化浏览 / 上传 / 下载 / 在线编辑 / 预览 / 重命名 / 删除 |
| HTTP 接口 | `:8109/api/*` | 给插件、automation、RESTful 用 |
| WebDAV | `:5005` | 给 Windows 映射、Infuse、文件管理器用 |

面板打开后是一张登录卡片（用户名默认 `admin` + 密码），验证通过才进文件界面；浏览器会记住凭据，下次直接进。**本机访问也不豁免**。

## 它怎么工作的

```
HA 加载项(arm64 Linux 容器, host_network)
  ├─ python3（musl）— 面板 :8109 / HTTP 接口 / WebDAV 反代 :5005
  │    └─ 本机 TCP 回环 ↔ 桥进程：替 SDK 做 /nas/miss_get_vendor 云端签名
  └─ 桥进程 axon_bridge（bionic，独立进程，通过 /system/bin/linker64 跑）
       ├─ dlopen /system/lib64/libaxon.so（小米 P2P SDK，arm64）
       ├─ axon_connect → 云端授权 → CS2 中继 + P2P 打洞
       └─ axon_portmap(443) + axon_portmap(5000) → 两个本机 127.0.0.1:<随机端口>
          写进 /data/axon-status.json 的 {"ports":{"443":…,"5000":…}}
```

一条隧道同时映射两个设备端口，各有分工：

| 设备端口 | 用途 | 鉴权 |
|---|---|---|
| 5000 | WebDAV 数据通道（列表/上传/下载） | Basic（`u<uid>` + 设备口令） |
| 443 | LuCI 控制口，只用来读上面那个口令 | **mTLS 客户端证书**（加载项自签，见下） |


**为什么 SDK 必须单独起进程**：`libaxon.so` 是 Android arm64 二进制，依赖 bionic 的
`libc/libdl/libm`。直接塞进 musl 的 python3 会在 `axon_set_log_path` 段错误——两者
pthread/mutex/TLS 的布局是二进制级不兼容，补兼容垫片解决不了（实测）。所以镜像里
带一套 bionic 运行时（`linker64` + `libc/libm/libdl`，来自 AOSP，Apache-2.0），
SDK 与厂商库一起放 `/system/lib64`，跟容器自己的 musl 完全隔离。

关键事实（真机实测，2026-12）：

| 环节 | 结论 |
|---|---|
| 设备文件通道 | 设备 **5000 端口 WebDAV**（`DAV: 1,2`），只要 Basic 鉴权，**不需要客户端证书** |
| WebDAV 路径 | **必须带 `/pool0/data/` 前缀**；请求根 `/` 一律返回 451（nginx，非标准 WebDAV 根） |
| 隧道 | `axon_portmap` 出来的本机端口直连即可；`state` 常年为 0，**不能拿它当就绪信号**，靠重试 portmap |
| 打洞耗时 | 冷启动 20~90 s；刚连过则几秒内复用 |
| 设备 443 | 是 luci JSON API，强制 mTLS（`ssl_verify_client`），**无证书一律 400**；带了证书才通 |
| 锁 | 设备**真支持** `LOCK/UNLOCK`，返回 `Lock-Token`；但它把超时压成 60 秒，反代里改写成 3600 |
| MOVE/COPY | `Destination` 必须是**绝对 URL**，相对路径直接 404；反代统一改写 |
| 吞吐 | 20 MB 上传 ≈ 2–3 s（~9 MB/s），下载 ≈ 3–4 s（~6 MB/s）；瓶颈是小米中继带宽 |

## 配置项

加载项配置里**只有两项**，其余全部在代码里写死或由面板引导填写。

| 键 | 说明 |
|---|---|
| `auth_user` | 面板 / HTTP 接口 / WebDAV 共用的用户名，默认 `admin`，可改 |
| `auth_password` | **必填**。共用密码；留空则三处都拒绝访问 |

不在配置里的东西：

| 项 | 从哪来 |
|---|---|
| `cuser` / `service_token` / `ssecurity` / `did` / `model` | 扫码绑定后写 `/data/nas-auth.json` |
| 设备访问口令（`u<uid>` + 设备生成串） | **自动读取**：走 443 读 `data.webDAV`，缓存到 `/data/device-dav.json` |
| 数据根 `/pool0/data`、设备 WebDAV 端口 `5000`、本地反代 `127.0.0.1:5005`、日志级别 | 代码常量 |

> 小米账号的 `cuser` / `service_token` / `ssecurity` / `did` / `model` 都不在配置里出现，全部由扫码写入 `/data/nas-auth.json`。
> 面板、HTTP 接口、WebDAV 三处都按 Basic 校验同一套账号密码，面板登录错 5 次同样会被封 5 分钟。

## 扫码绑定小米账号

不用手抄 `cuser` / `service_token` / `ssecurity`。界面是两段式：**先登录面板，登录后才谈绑定**。

1. 打开侧边栏「小米 NAS」，用 `auth_user` / `auth_password` 登录
2. 登录通过后检查绑定状态：
   - 没绑定 → 停在「绑定小米账号」页，自动出二维码
   - 已绑定 → 直接进文件管理器
3. 手机上的**米家 / 小米账号 App** 扫码并确认
4. 二维码位置变对勾 + 「绑定成功，正在连接设备…」，隧道连上后自动进文件管理器
5. 之后每次打开只需面板密码；要换号点绑定页/看板上的「退出登录」回登录页

如果账号已绑定但设备一时没连上，会停在「正在连接设备」页，可以点「重新检查」重试。

背后做的事：`serviceLogin(sid=nas_client)` → `longPolling/loginUrl` 取二维码 → 长轮询到确认 → 跟随 `sts` 拿 `serviceToken`（`ssecurity` 在确认响应里）→ 打 `/nas/v2/home/device_list_page` 自动发现 `did` / `model` → 全部写入 `/data/nas-auth.json`（权限 600）→ 立即重连隧道。

凭证落盘后重启加载项也会自动复用，不需要重扫；`service_token` 失效时重新扫一次即可。

相关接口（同样要 Basic 认证）：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/account/qr` | 生成二维码，返回 `{qr: "data:image/png;base64,…", expires_in}` |
| GET | `/api/account/qr` | `{state: idle/wait/scanned/ok/expired/error, message}` |
| DELETE | `/api/account/qr` | 取消当前扫码 |
| GET | `/api/account` | 当前账号与设备状态（同 `/api/health`） |

## 设备口令是自动读出来的

设备 WebDAV 的账号是 `u<uid>`，口令是设备生成的随机串，不是小米账号密码、也不是面板密码。
它只能从设备 443 控制口的 `POST /cgi-bin/luci/filemgr/get_pool_info`（返回 `data.webDAV`）拿到，
而这个口强制客户端证书。加载项把整条链路都做完了，用户侧零操作：

1. **本地生成密钥对 + CSR**：Ed25519，subject `C=CN, O=Mijia Device, CN=nas.<uid>.<sha1(did)>.2`
2. **云端签发**：`GET https://nas.api.mijia.tech/app/nas/get_user_cert`，参数 `{"csr": "<base64 PEM>"}`，
   用已登录小米账号的 `cuser` / `serviceToken` / `ssecurity` 签名（同一套签名见 `app/cloud.py`），
   云端用 `MIOT CENTRAL GATEWAY` 的 CA 签回来，有效期约 **21 天**，私钥始终留在本地
3. **落盘**：`/data/central/{cert.pem,key.pem,meta.json}`（key 权限 600）
4. **读口令**：隧道 443 + 这张证书 → `get_pool_info` → `data.webDAV.username/password`
5. **缓存**：写 `/data/device-dav.json`，证书/控制口临时不通时用它兜底
6. **续期**：每次连接前检查到期时间，**剩余不足 7 天自动重签**（一次约 0.2 s）；uid/did 变了也会重签

> 签发只认账号态，跟桌面客户端无关：装好加载项、扫码一次，之后证书和口令全自动。
> 这也是为什么面板上不会再出现「填写设备访问口令」。

## 侧边栏面板

从 HA 侧边栏点「小米 NAS」进入，界面是文件管理器形态：

- 顶栏：新建文件、新建文件夹、平铺/列表切换、显示大小与时间、刷新、上传队列
- 面包屑导航 + 搜索框（按名称过滤当前目录）
- 网格或列表视图，支持拖拽上传、右键菜单（打开 / 编辑 / 预览 / 下载 / 重命名 / 删除 / 信息）
- 文本文件在线编辑：语法高亮、行号、格式化、语法体检、保存
- 图片 / 视频预览：适应窗口 / 原始大小 / 上一张下一张
- 文档预览：PDF（浏览器自带阅读器）、Word `.docx`（docx-preview）、Excel `.xlsx/.xlsm/.xls` 与 CSV（SheetJS）
- 压缩包：右键「压缩为 zip」/「解压」，**解压和压缩都在设备本机完成**，加载项只发一条控制口请求，数据不经过面板
- 中文界面（内置语言包，不依赖 HA 的集成翻译）

文档预览在前端解析，后端只出原始字节：`docx-preview`、`JSZip`、`SheetJS` 三个库放在
`app/static/modules/vendor/`，首次打开对应类型时才加载，不占首屏。超过 20 MB 的 Word/Excel
不解析（改了只提示下载），PDF 不受此限；`.doc/.xls/.ppt` 这类二进制老格式浏览器端无法渲染，
同理给下载。Excel 公式按文件里的缓存值显示，缓存值缺失（有些程序导出时不留）才退回显示公式文本。

Word 和 Excel/CSV 的渲染跑在 `app/static/viewer.html` 这个同源 iframe 沙箱里：面板本身是不带
iframe 的自定义元素，脚本和 HA 主页面共用一个 `window`，直接加载上面三个库会把 `XLSX`、`JSZip`、
`docx` 挂到 HA 的全局上，跟别的卡片撞名（`JSZip` 尤其常见）且常驻不回收。放进 iframe 后这三个库
只活在那个文档里，预览关闭即销毁。PDF 不需要沙箱——本来就是 `<iframe src="blob:">` 交给浏览器
自带阅读器；文本编辑器只用到几十 KB 的 Prism，留在面板内。

## 用面板方式打开（没有 HA 的顶栏）

默认入口是 Ingress：HA 把加载项塞进一个 iframe，页面上那行「小米 NAS」标题由 HA 自己画，
手机窄屏下尤其明显。如果不想要那行、想让文件管理器自己占满整页，可以把它注册成一个 HA 自定义面板：

如果 `configuration.yaml` 里**已经有** `panel_custom:` 这一段（别的项目在用），不要写第二个
`panel_custom:` 键，只把下面这个列表项追加到已有列表里：

```yaml
# configuration.yaml
panel_custom:
  - name: xiaomi-nas-app
    url_path: xiaomi-nas            # 侧边栏链接变成 /xiaomi-nas；与已有条目重名就换一个
    sidebar_title: 小米 NAS
    sidebar_icon: mdi:nas
    module_url: http://<你的 HA 地址>:8109/static/panel.js
    embed_iframe: false             # 关键：面板就是 HA 页面里的元素，不是 iframe
    trust_external_script: true     # 脚本来自加载项，不是 HA 自己的前端
    require_admin: true             # 文件管理器属于敏感功能，只给管理员看
```

改完重启 HA，侧边栏会多一个「小米 NAS」。这个入口的行为：

- 页面上不再有 HA 的标题栏，整页归文件管理器，顶栏高度自动对齐侧边栏；
- 手机窄屏下顶栏左侧出现菜单键，点它开 HA 侧边栏（事件按 HA 的 `hass-toggle-menu` 往上抛）；
- 第一次进要输一次面板账号密码（就是 `auth_user` / `auth_password`），之后记住；
- 已经绑定过设备就直接是文件列表，没绑定则给一个「打开绑定页」的按钮跳到扫码流程。
- 侧边栏只有这一条：`config.yaml` 里不再写 `panel_icon` / `panel_title`，避免 Ingress 也登记一条同名条目。

`module_url` 里的 `8109` 是加载项的监听端口。HA 页面是 `https://` 时，浏览器会拦 `http://…:8109`
这种混合内容，那种情况下需要自己给 8109 套一层 https 反代，再把 `module_url` 指到反代地址。

Ingress 仍然开着，只是不再占侧边栏：从「设置 → 加载项 → 小米 NAS → 打开 WEB UI」进，
扫码绑定这类设置流程走那里更省事。面板模式下跨源请求靠 `Authorization: Basic`，不依赖 Cookie，
所以加载项的接口回显了 CORS 头（`Access-Control-Expose-Headers` 带上 `Content-Range` 等，
视频和 PDF 要 Range）。

## HTTP 接口

所有请求都要 `Authorization: Basic base64(auth_user:auth_password)`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | `{ok, state, dav_port, root_path, did, error}` |
| GET | `/api/list?path=/我的照片` | `{ok, path, items:[{name,path,is_dir,size,modified}]}` |
| GET | `/api/file?path=/a.iso` | 二进制下载，支持 `Range` → 206 |
| GET | `/api/text?path=/a.txt` | 取文本内容（≤ 2 MB，UTF-8 失败回落 gb18030） |
| PUT | `/api/text?path=/a.txt` | 写回文本，body 为 UTF-8 文本 |
| PUT | `/api/upload?path=/a.txt` | body 即文件，**必须带 `Content-Length`** |
| DELETE | `/api/file?path=/a.txt` | 删除文件 / 空目录 |
| POST | `/api/mkdir` | JSON `{"path":"/新目录"}` |
| POST | `/api/move` | JSON `{"from":"/a.txt","to":"/dir/b.txt"}` |
| POST | `/api/unzip` | JSON `{"path":"/资料包.zip"}`，设备本机解压，只回“已受理” |
| POST | `/api/zip` | JSON `{"path":"/周报.docx"}`，设备本机压成 zip，包名由设备决定 |

面板页面与静态资源（`/`、`/static/*`）不校验密码，它们只是空壳，数据全在 `/api/*` 后面。

### 调用示例

```bash
curl -u admin:你的密码 "http://127.0.0.1:8109/api/list?path=/pool0/data"
curl -u admin:你的密码 -T big.iso "http://127.0.0.1:8109/api/upload?path=/pool0/data/我的文档/big.iso"
curl -u admin:你的密码 "http://127.0.0.1:8109/api/file?path=/pool0/data/我的文档/big.iso" -o big.iso
```

## WebDAV 挂载

地址：`http://<HA地址>:5005/pool0/data/`，用户名密码填 `auth_user` / `auth_password`。

**macOS Finder**：前往 → 连接服务器 → `http://<HA地址>:5005/pool0/data`

**Windows**（系统默认禁止 http 上的 Basic 认证，需要先放开）：

```bat
reg add HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings\BasicAuthLevel /t REG_DWORD /d 2 /f
net use Z: http://<HA地址>:5005/pool0/data /user:<auth_user> <auth_password>
```

`<HA地址>` 在 `webdav_bind=127.0.0.1` 时只能是 `127.0.0.1`；要给局域网其它设备用，先把 `webdav_bind` 改成 `0.0.0.0`，再用防火墙限制来源。

**Infuse / 群晖 / 手机文件管理器**：选 WebDAV，地址填 `http://<HA地址>:5005`，路径 `/pool0/data`，再填账号密码。

## 已知限制

- **仅 aarch64**：`libaxon.so` 只有 arm64 版本。amd64 需要另找 x86_64 的 SDK。
- **登录态会过期**：`service_token` 失效后，面板会提示「设备未就绪」，重新扫码一次即可；凭证在 `/data/nas-auth.json`，不用改配置。
- **设备 DAV 口令**：不用手填，加载项自己申请客户端证书并从 443 读出（见上一节）。只有连续读不到时才会退回用上次缓存的口令。
- **WebDAV 走的是 http**：设备 5000 端口本身没有 TLS，客户端到加载项这段也没 TLS。要在公网用，必须由外层反代（HA 的 https 入口）终结 TLS。
- **目录删除**：设备端不支持递归删除非空目录，删之前先清空。
- **面板下载目录**：浏览器端不打包 zip，选目录下载会提示不支持；目录里的文件可以逐个下载（WebDAV 侧不受影响）。
- **压缩包**：解压/压缩交给设备的 `filemgr` 控制口，面板只负责发指令并轮询结果，所以是异步的——大包可能等十几秒才出现在列表里。解压**只认 zip**（rar/7z 设备不认，右键只给下载）；压缩产物名由设备决定（`周报.docx` → `周报.zip`），统一压到同目录，不能选目标位置。
- **二进制来源**：`libaxon.so`、`libsodium.so` 取自小米官方 Android 客户端 APK（1.0.10.531）的 arm64 目录，版权归小米所有，此处仅作个人自用集成，不构成任何授权。为避免把厂商二进制写进 git 历史，这两个文件**不在仓库里**，改由 Release [`xiaomi-nas-native-1.0.10.531`](../../releases/tag/xiaomi-nas-native-1.0.10.531) 附件分发，Dockerfile 构建时下载并逐个校验 sha256。

## 构建

仓库根目录已有 CI（`.github/workflows/build.yml`）按 `apps/*` 自动构建 `ghcr.io/shaonianzhentan/aarch64-xiaomi-nas`。
本地手工构建：

```bash
docker build --build-arg BUILD_FROM=ghcr.io/home-assistant/aarch64-base:3.20 -t xiaomi-nas apps/xiaomi-nas
```

`native/` 下没有 `.so` 时构建会自动从上面的 Release 拉取并校验 sha256；想用自己的版本就先把文件放进 `native/`，构建会优先使用本地文件（仍会校验 hash，换版本需同步改 `Dockerfile` 里的 `NATIVE_BASE_URL` / `*_SHA256`）。
