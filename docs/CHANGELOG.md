# 变更记录

## 2026-12-05 21:45 browser-vault 0.7.0：删掉网页助手（豆包 / 元宝），回到纯 cookie 库
- 原因：元宝账号直连测试中被风控封停（`401 code 23000`、页面变「未登录」），豆包网页接口同样依赖真实设备参数与登录态、风险不划算。用户决定不再用网页登录态当对话引擎，「元宝跟豆包都删掉」。加载项回到本职：只负责登录与按域名提供 cookie。
- 改动：
  - 删除 `lib/assistant.js`（豆包标签页引擎）、`lib/yuanbao.js`（元宝直连，0.6.0 加入）、`lib/credential.js`（0.7.0 中间形态的凭据包接口）。
  - `server.js`：去掉 `CredentialStore` 与整段 `/api/credential/*` 路由；`/api/state` 去掉 `credentials` 字段。保留原有 `/api/cookies`、`/api/cookie-header`、`/api/check`、`/api/snapshot` 等纯 cookie 接口。
  - `lib/cookies.js`：删豆包、元宝两条登录配方（`sessionid` 系 / `hy_user` 系），只留通用站点配方。
  - `lib/cdp.js`：`typeIntoInput` 注释去掉豆包字样，泛化为自绘 contenteditable。
  - `config.yaml` / `app/package.json` → 0.7.0；config 描述改回「按需启动、扫码登录，对外按域名提供 cookie」，删掉废弃的 `assistant_idle_minutes` 选项。
  - `README.md`：删「网页助手」与「凭据接口」两节、接口表里的 5 条 `/api/assistant/*`，登录配方列表去掉豆包。
- 验证（笔记本 Chrome 158）：
  - `node --check` server.js / cookies.js / cdp.js 全通过。
  - 全仓库 grep `assistant|助手|doubao|豆包|yuanbao|元宝|uskey` 只剩 `homeassistant_api` 字段与 CHANGELOG 历史条目。
- 备份：0.6.1 见提交 `766395f`。

## 2026-12-05 20:52 browser-vault 0.6.1：软拒不再一律当「凭据失效」，改用探针区分
- 原因：0.6.0 里见到「抱歉，我无法回答这个问题，让我们换个话题再聊聊吧」就直接判 X-Uskey 过期、重抓再重放。但这句话不光登录态失效会出，**话题被内容策略拦下时也是同一句**（用户举的例子：VPN 之类的敏感提问）。后果有两个——敏感话题会白开一次元宝首页、多等几秒；而且真正被内容拒绝的提问会被反复重发一遍。
- 改动：`chat()` 命中软拒后不再立刻重抓，先调 `verifyCred()` 探一次（`PROBE_TEXT='你好'`，单开一个探针会话，不污染用户会话）。
  - 探针正常出答案 → 判定「内容拦截」：原样返回那句软拒，附 `refusal:'content'`，**不重抓、不重放**（对用户来说这就是模型给的答复）。
  - 探针也软拒 → 判定「凭据/账号失效」：重抓 X-Uskey 后重放一次；仍软拒则抛明确错误「仅问候也被软拒，请重新扫码」。
  - 探针成功一次后 `verifiedAt` 缓存 5 分钟，短期连续敏感提问不会每次都探。
  - 快路径零开销：没有软拒就完全不探。
- 验证（笔记本 Chrome 158 + 真实登录态）：
  - A 正常提问「用一句话介绍杭州」：1.74s 出「西湖畔，三秋桂子，十里荷花」，探针次数 0（正常链路没被拖慢）。
  - B 塞假 Uskey `deadbeef`：软拒 → 探针也软拒 → 自动重抓（681 字符）→ 重放成功，总 3.57s，正文「六朝古都，十朝都会，博爱之都。」
  - C 内容拦截（模拟：提问返回软拒、探针正常）：原样返回那句软拒、`refusal=content`、refresh 调用 0 次。
  - D 凭据真失效（模拟：探针也软拒、refresh 后恢复）：refresh 1 次后正常出答案。
  - 附带发现：同一个假 Uskey `deadbeef` 两次测试结果不一致（一次直接出答案、一次被软拒）→ 说明 X-Uskey **不是严格的逐请求签名**，服务端校验不稳定，「软拒不等于掉登录」这个判断确实站不住。
- 备份：0.6.0 见提交 `7d399c5`。

## 2026-12-05 20:40 browser-vault 0.6.0：元宝改走 cookie 直连（不再开标签页）
- 原因：0.5.6 的内存回收已经没问题，但链路慢——开页 + 填字 + 点发送 + 等首字要 5~6 秒；而元宝网页接口本身是普通 HTTP，首字只要 1 秒出头。用户要求「不要再走网页」。
- 结论（实测，不是推测）：元宝不需要签名参数，只要 `cookie` + 一个 `X-Uskey` 头就能直接 `POST /api/chat/{会话id}`。
  - `X-Uskey` 由腾讯 Qimei SDK 用 `h38`（设备指纹，cookie `_qimei_h38`）+ 时间戳算出来；**不是逐请求签名**，一次抓到的值可以跨会话、跨提问复用（实测十分钟后仍有效）。
  - 没有 `X-Uskey` 时服务端不报错，只回一句「抱歉，我无法回答这个问题，让我们换个话题再聊聊吧」的软拒——必须当凭据失效处理，不能当模型拒答。
  - 新建会话 `POST /api/user/agent/conversation/create`（空体）纯 cookie 即可，93ms 返回 id。
- 改动：
  - 新增 `app/lib/yuanbao.js`（`YuanbaoDirect`）：cookie 走 `Storage.getCookies` 读；会话表 `one HA conversation_id → one 元宝 conversation`；`chat()` 直连 `/api/chat/{id}` 并逐条解析 `data: {"type":"text","msg":"..."}` 增量推 `onDelta`；去掉 `[citation:n]`、重复的「正在搜索资料」、「（全文N字）」。
  - `refresh()`：只在需要凭据时开一次首页，靠 CDP 的 `Network.requestWillBeSent` 捡页面自己发出的 `X-Uskey`，捡完立刻关标签页（不聊天、不消耗提问）。
  - 软拒自动恢复：第一次命中软拒 → 判定凭据过期 → 重新抓 `X-Uskey` → 重放一次；仍软拒则抛明确错误，绝不把拒答当答案返回。
  - `server.js`：按站点分流（`yuanbao` 走直连、`doubao` 仍是标签页方案），新增 `POST /api/assistant/refresh`。
  - 版本 0.5.6 → 0.6.0。
- 验证（笔记本 Chrome 158 + 用户真实扫码登录态）：
  - 首次运行自动取凭据：`probe` 显示 `logged_in=true / 13 条 cookie / uskey 空` → `refresh()` 从页面捡到 681 字符 Uskey → 落盘。
  - 单轮：问「用一句话介绍苏州」，新建会话 `0Sd8gozEJ8a`，**首片 1281ms、10 个片段、总 1.7s**，正文「苏州，一座东方水城，千年姑苏风雅。」
  - 多轮：同一会话再问「刚才问的是哪座城市」，1.44s 回「苏州」，上下文正确。
  - 对照：豆包直连首字 3.4s、页面方案 5~6s；元宝直连 1.1~1.3s。
- 备份：0.5.6 见提交 `c6d490a`。

## 2026-12-06 00:35 browser-vault 0.5.6：采集改成拦 SSE（不再抓 DOM）
- 原因：0.5.5 虽然跑通了，但正文是从 `[class*="md-box-root"]` 读出来的，豆包一改版就失效。改为在页面里只给对话那一条响应套 `fetch`/`XHR` 的克隆，直接解析 `/chat/completion` 的 `text/event-stream`：`{"text":"..."}` 是逐字增量，`patch_value.content_block[].content.text_block.text` 是块内增量，`end_type>=2` 表示这轮说完。DOM 读取保留为兜底（拦不到流时用）。
- 改动：
  - `app/lib/assistant.js` 注入脚本新增网络层：`readSse()/feedSsePart()/handleSseObject()` 解析流；`appendChunk()` 直接把片段以 `{type:'append'}` 推给 Node（Node 侧追加，不再用前后缀做差量）；`__vaultProbe()` 带出 `net:{turn,events,chars,done}`。
  - 按「代次」隔离：每次发送前 `resetStream()` 让 `stream.turn += 1`；请求发起时记下代次，上一轮没结束的迟到片段和 `end_type` 一律丢弃，避免两轮的正文串在一起。
  - `__vaultClearInput()` + 发送前核对：豆包发完一轮输入框常残留一个换行，不清理会把两句拼成一条消息；现在发前清空、并核对输入框内容等于要发的话。
  - `readUserMessage()`：从服务端回显的提问（`message.content`）取「实际发出去的文本」，回传 `{type:'usertext'}`；`chat()` 发现实际文本比预期多了前缀就报错，不把错误答案当成功返回。
  - 错误提示细化：一个流都没拦到 → 「站点换了接口/消息没发出去」；拦到了但没有正文 → 「模型返回结构变了」。
  - 正文末尾「（全文196字）」在 `cleanTail` 里去掉。
  - 版本 0.5.5 → 0.5.6。
- 验证（真实登录态，Chrome 158 可见窗口 + CDP，笔记本本机）：
  - 单轮：问「用三句话讲讲苏州园林的特点」，收到 12 个 append 片段（首片在发送后约 5.1 秒，模型先搜索再吐字），`done` 为 47 字三段，与页面正文一致。
  - 连续两轮：苏州园林（15 片，74 字）→ 杭州西湖（16 片，83 字），服务端回显提问与发送内容逐字一致，两轮正文无互相污染。
  - 对照结论：`Network.getResponseBody` 在流没结束时取不到（`No data found`），流结束后能取到完整 10475 字——所以只能走页面内克隆，不能靠 CDP 事后取 body。
- 备份：0.5.5 见提交 `7085f23`。

## 2026-12-05 19:40 browser-vault 0.5.5：登录态真机跑通，采集改读消息正文块（这才是“没采集到回复”的真因）
- 原因：在用户的真实登录态页面上（Chrome 158 可见窗口 + CDP，笔记本本机）实测，发送其实一直是好的，问题全在采集。`document.body.innerText` 里，左侧会话列表在发消息后会插入新条目，整个前缀直接变了；用前后缀差量切出来的“新增文字”只剩底栏那几行（实测只有 35 字：`生成 PPT 生成 帮我写作 音乐生成 图片生成 更多技能 快速`），所以永远报「没采集到回复内容」。同时顺带确认：页面里 `execCommand` 填的字，豆包的自绘 contenteditable 编辑器不一定认，用 CDP 的 `Input.insertText` 敲进去才稳。
- 改动：
  - `app/lib/cdp.js` 新增 `typeIntoInput(targetId, text)`：先聚焦并把光标落到末尾，再发 `Input.insertText`，作为页面内填字的上游手段。
  - `app/lib/assistant.js` 注入脚本新增 `answerBlocks()/readAnswer(message)`：豆包对话区是虚拟列表 `div.list_items > div.v_list_row`，正文在行内 `[class*="md-box-root"]`；`readAnswer` 先定位自己那条提问块，取其后第一块非空正文，`cleanTail` 去掉“复制/重新生成/免费”等尾巴。采集与流式增量全改走这里，不再碰 `body.innerText`。
  - `__vaultSend(text, options)` 支持 `options.typed`：字已由 CDP 敲进去时页面里不再重复填；`chat()` 先 `typeIntoInput`，失败再退回页面内填字。
  - 稳定性判定 1.3 秒 → 2.2 秒（实测两段文字之间可能隔 1 秒以上）；`stalled` 诊断改为报告“是否已出现正文块”。
  - 版本 0.5.4 → 0.5.5。
- 验证（真实登录态，逐步实测）：
  - 发送：`Input.insertText` + 点 `button[aria-label=发送]`，连续两轮都正常上屏（提问气泡出现在消息列表）。
  - 回复：容器取到 `我是豆包，字节跳动自研的 AI 助手。…`（100 字）；`md-box-root` 取的正文不含时间、“免费”、追问推荐等杂项。
  - 流式：提问「用三百字介绍西湖历史」，0.4 秒采样，正文从 0 长到 331 字，抓到 11 次递增（单次 +12～+71 字），证明是一段段吐出来的。
  - 未登录对比：全新 profile 下点发送后站点直接 `passport/web/logout` 并跳 `?from_logout=1`，无回复——网页版匿名不可用，必须先登录。
- 备份：0.5.4 见提交 `0fad29a`。

## 2026-12-05 23:20 browser-vault 0.5.4：真机上验出来的两个坑（发送要按钮、签名只认登录 cookie）
- 原因：拿真实豆包页面（Chrome + CDP，注：未登录态）跑了一遍注入脚本，发现两件事：合成 Enter 根本发不出去（填完字按回车，字还留在输入框里，页面只多了输入框里的那几个字）；而「每 5 秒登录态变化」在 0.5.3 排序后仍会出现——豆包的埋点 cookie 值本身就在变，整串 header 比较挡不住。
- 改动：
  - `app/lib/assistant.js` 的 `__vaultSend` 改成 async：填字后等 150ms 找 `aria-label=发送` 的按钮点击，点完检查输入框是否被清空；没清空就补字重试最多 6 次，还不行就返回「点了发送但输入框没清空」而不是假装成功。合成 Enter 只留作兜底。
  - `app/lib/cookies.js` 新增 `loginSignature()`：有配方的站点只取标记 cookie（豆包是 `sessionid/sessionid_ss/sid_tt/uid_tt/uid_tt_ss`），其余站点只取 cookie 名单；`describeDomain` 带出 `signature`。
  - `app/lib/browser.js` 快照变化改用 signature 比较（老快照没有 signature 时退回 header 比一次），推送也按 signature 判断。
  - `waitReady` 超时从 20s 提到 30s，页面正文几乎为空时重载一次；失败时把真实页面状态写进错误：URL、正文字数、末尾 120 字，并识别「页面上有登录入口」。
  - 版本 0.5.3 → 0.5.4。
- 验证：真实豆包页面（`www.doubao.com/chat/`，Chrome 158 headless + CDP）实测——`findInput` 能找到 `DIV[contenteditable]`；`__vaultSend` 返回 `{ok:true, method:'button'}`，发送按钮 `aria-label=发送` 在输入框右侧；未登录时点发送只会弹登录、拿不到回复。签名测试：埋点 cookie 换值后 header 变、signature 不变；换 sessionid 后 signature 变。
- 备份：0.5.3 见提交 `2d9f992`。

## 2026-12-05 22:10 browser-vault 0.5.3：登录态不再假变化、推送按域名投递、目标不累积
- 原因：日志里每 5 秒一次「登录态变化 rev=57…62」并重推 cookie，media_hub 回 HTTP 400 刷屏；「4 个目标」说明 webhook 登记有残留。
- 改动：
  - `app/lib/cookies.js`：`cookiesFor()` 按 `name/domain/path` 排序后再拼 header。CDP 返回的 cookie 顺序不稳定，整串比较就会每次判「变了」。
  - `app/lib/store.js`：hooks 存储从 `{ ids }` 升级为 `{ entries: [{ id, app, domains }] }`，老文件自动迁移，旧格式仍可读。
  - `app/server.js`：`POST /api/hooks` 接受 `app` 与 `domains`；同一 `app` 换 id 再登记时自动摘掉旧目标，避免累积；`GET /api/hooks` 一并返回 entries。
  - `app/lib/push.js`：按 payload 的 `domain` 只投递给关心它的目标（没声明 domains 的老登记仍全收），日志里的失败项用 id 前 8 位，便于对照。
  - 版本 0.5.2 → 0.5.3。
- 验证：`node --check` 三个文件全过；store 迁移与域名过滤用临时 DATA_DIR 跑过（老 `{ids:[...]}` 能读成 entries、豆包域只命中声明了豆包的目标）。
- 备份：0.5.2 见提交 `237f47f`。

## 2026-12-05 21:20 browser-vault 0.5.2：修回复采集（前缀+后缀差量）与失败原因可读化
- 原因：语音小助手首次真机提问报「没采集到回复内容」，拿不到任何回答；日志无法区分“消息没发出去”和“发出去了但没识别出回复”。
- 改动：
  - `app/lib/assistant.js` 注入脚本新增 `extractAdded()`：同时砍掉共同前缀和共同后缀，只取中间新增段。原来只按前缀切，会把输入框、底栏等页面固定部分的文字混进回复，也会漏掉插在列表中间的新内容。
  - 新增 `stalled` 事件：发送后 6 秒仍无新增文字时回报“页面是否发生变化”，`chat()` 失败信息据此分成两种——页面无变化（消息没发出去/被风控）与页面有变化（回复没识别出来）。
  - `__vaultProbe()` 增加 `input.value`、`bodyLen`，便于对照判断输入框是否真被填上。
  - 版本 0.5.1 → 0.5.2。
- 验证：`node --check app/lib/assistant.js` 通过；真实页面采集需在容器内用 `/api/assistant/probe?site=doubao` + 一次真实提问复核。
- 备份：0.5.1 见提交 `18fb2a5`。

## 2026-12-05 18:50 browser-vault 0.5.1：网页助手支持流式（SSE 增量下发）
- 原因：语音小助手要做流式回答，后端不能等整段再返回。
- 改动：`app/lib/assistant.js` 的 `chat()` 支持 `onDelta` 回调，把页面累计文本按前缀差量切成增量；`app/server.js` 的 `/api/assistant/chat` 在 `stream: true`（或 `Accept: text/event-stream`）时改为 SSE，事件为 `delta` / `done` / `error`，每 15 秒打一个 `: ping` 心跳防代理掐断；非流式请求行为不变。版本 0.5.0 → 0.5.1。
- 验证：`node --check server.js` 通过；本机启动服务后非流式接口路径不变（Windows 无 Chromium，真实增量待容器验证）。
- 备份：0.5.0 见提交 `b1d3f7d`。

## 2026-12-05 18:20 browser-vault 0.5.0：给语音小助手当网页对话后端（豆包 / 元宝）
- 原因：官方 API 收费，网页版免费；语音小助手的「聊天引擎」需要一个能复用网页登录态、按对话开标签页的后端。
- 改动：新增 `app/lib/assistant.js`——一个 `conversation_id` 对应一个标签页、新对话新开页、空闲 8 分钟回收；页面注入脚本负责填字、点发送、读屏幕新增文字，通过 `Runtime.addBinding` 回传；不碰站点请求与签名。`app/lib/cdp.js` 补 CDP 事件监听与多标签页（`createTarget/closeTarget/connectTarget/evaluateIn`）。`app/server.js` 新增 `/api/assistant/session`（POST 开页 / DELETE 关页）、`/api/assistant/chat`、`/api/assistant/probe`、`/api/assistant/sessions`，并在停止时清理标签页。`app/lib/cookies.js` 补豆包（`sessionid` 系）与元宝（`hy_user` 系）登录标记，`/api/check` 据此给出登录结论。`config.yaml` 新增 `assistant_idle_minutes`（默认 8）。版本 0.4.6 → 0.5.0。
- 验证：本机用 node 动态导入 `cdp.js` / `assistant.js` 通过，导出项完整；Windows 上无 Chromium 环境，页面填字与采集未在容器内实测，需用 `/api/assistant/probe?site=doubao` 复核输入框与发送按钮。
- 备份：0.4.6 见提交 `4792eb5`。

## 2026-12-05 15:45 browser-vault 0.4.6：再挖三个隐患（登录页路径、Core API 权限、noVNC 目录自检）
- 登录页路径：登录页会被服务端在任意路径下直接吐出（比如未登录时访问 `/…/vnc/vnc.html`），之前按「去掉最后一段文件名」算前缀，会把 `/vnc` 也当成前缀，登录请求打到 `…/vnc/api/login`。改成只认 `/api/hassio_ingress/<token>` 这一段，页面路径再怪也算得对；`app/public/app.js` 与 `login.html` 同规则。
- Core API 权限：`config.yaml` 之前没有 `homeassistant_api: true`，`push.js` 用 `SUPERVISOR_TOKEN` 调 `/core/api/webhook/...` 会被 401，media_hub 的登录态推送实际到不了。已补上该权限。
- noVNC 自检：启动时打印 `NOVNC_DIR` 是否存在 `vnc.html`，以后画面页 404 一眼能看出是镜像里缺文件还是路径问题。
- 验证：前缀提取函数按六种真实路径跑过——`/`、`/index.html`、`/vnc/vnc.html` 得空前缀；`/api/hassio_ingress/TOK`、`…/TOK/`、`…/TOK/vnc/vnc.html`、`…/TOK/api/state` 全部得 `/api/hassio_ingress/TOK`；`node --check` 通过。
- 备份：0.4.5 见提交 `123b36f`。

## 2026-12-05 15:10 browser-vault 0.4.5：全盘排查路径拼接，接口/登录/返回按钮一起收口
- 排查范围：`public/index.html` 与 `public/app.js`、`public/login.html` 里的所有资源引用与请求地址，以及后端 `serveStatic`、`proxyVnc` 的路径处理。
- 已确认没问题的：`index.html` 的 `style.css` / `app.js` 都是相对引用，ingress 下自动带前缀；`serveStatic` 已过滤 `..`；`/vnc/*` 静态读盘带目录越权校验；子进程失败不会崩服务。
- 这次修的：`api()` 所有接口请求改为 `${pageBase()}/api/...`，页面地址末尾有没有斜杠都不会拼错；`login.html` 的登录请求同样按当前路径拼（原来写相对 `api/login`，页面不在斜杠结尾时会指错一级）；「返回」按钮的兜底跳转从写死的 `/` 改成 `${pageBase()}/`，ingress 下回面板而不是回 HA 首页。
- 验证：本机 8809 端口模拟 ingress——`/`、`/api/hassio_ingress/TOK/`、`/api/hassio_ingress/TOK/api/health`、`/style.css`、`/api/hassio_ingress/TOK/style.css` 全部 200；`node --check` 通过。
- 备份：0.4.4 见提交 `4695190`。

## 2026-12-05 14:40 browser-vault 0.4.4：画面地址按前端路径拼，修 ingress 下的 404
- 现象：从 HA 面板（域名/8123）进加载项，画面 iframe 请求的是 `https://<域名>:8123/vnc/vnc.html`，HA 回 404，根本没有走到加载项，也就没有 WebSocket。
- 原因：画面地址是后端拼的，靠 `req.url` 里有没有 `/api/hassio_ingress/<token>` 判断前缀；但 Supervisor 转发给加载项时会把这段前缀剥掉，后端永远判不出前缀，于是返回了一个从根路径开始的 `/vnc/vnc.html`，浏览器按 HA 域名根目录去解析，必然 404。局域网直开 8765 时路径就是根，所以那种访问一直正常。
- 改动：`app/public/app.js` 新增 `pageBase()` / `vncUrl()`，用 `location.pathname` 去掉末尾斜杠后拼 `…/vnc/vnc.html?autoconnect=1&resize=scale&path=<相对 ws 路径>`；iframe 与新窗口都改用它；接口页「画面地址」也显示实际地址。后端 `state.novnc.direct` 保留但不再被前端使用。
- 验证：`node --check` 通过；拼接函数直接跑——根路径得 `/vnc/vnc.html?path=vnc%2Fwebsocket`，ingress 得 `/api/hassio_ingress/ABC123/vnc/vnc.html?path=api%2Fhassio_ingress%2FABC123%2Fvnc%2Fwebsocket`，两种形态都落在正确位置。
- 备份：0.4.3 见提交 `397c336`。

## 2026-12-05 14:05 browser-vault 0.4.3：画面页自带，修「新窗口 404」和黑屏
- 现象：局域网 IP 进面板后画面一直黑；点「新窗口打开画面」变成 404 Not Found。
- 原因：画面页与 noVNC 静态资源全靠 8766 上的 websockify `--web` 转发，`/vnc`、`/vnc/` 这类不带文件名的路径它直接回 404；同时 websockify/x11vnc 没起来时，`proxyVnc` 只回一个 503 文本，页面上看着就是黑的。另发现子进程 spawn 失败（比如没有 Xvfb）会抛未捕获的 `error`，把整个 Node 进程带崩，HA 里表现就是加载项反复重启。
- 改动：`app/server.js` 的 `/vnc/*` GET 请求先从容器内 `NOVNC_DIR` 直接读文件返回（带目录越权校验），读不到才回落上游；打开画面页时顺手异步拉起浏览器；`app/lib/browser.js` 给 `spawnProcess` 补 `error` 监听，进程起不来只记日志。
- 验证：本机 8808 端口 + 假 noVNC 目录——`/vnc/vnc.html` 200、`/vnc/app/ui.js` 200、不存在的 `/vnc/nope.js` 503 且服务不再崩溃（日志出现 `spawn Xvfb ENOENT` 但 alive=True）。
- 备份：0.4.2 见提交 `4fb3fcd`。

## 2026-12-05 13:20 browser-vault 0.4.2：启动直接开网易云，画面不再等手动启动
- 现象：启动浏览器后画面里是 HA 的页面；局域网打开画面是黑屏。
- 原因：浏览器用的是持久 profile（`/data/profile`），停止时是直接 kill，Chromium 把这次退出记成「异常退出」，下次启动顺手恢复上次标签，就把之前浏览过的 HA 页面翻出来了；启动参数又固定是 `about:blank`，等于没指定要开什么。黑屏是画面页在浏览器没跑起来时只回一个 503 提示，页面本身看着就是黑的。
- 改动：`app/lib/browser.js` 启动参数改为传入目标网址（默认取第一个站点的登录地址，即网易云），补 `--disable-session-crashed-bubble` / `--hide-crash-restore-bubble`，启动前把 `Default/Preferences` 里的 `exit_type` 重置为 `Normal`；`app/server.js` `/api/browser/start` 支持可选 `url/domain`，不传就用第一个站点；`/vnc/*` 打开时若浏览器没运行会自动拉起，失败才回 503。
- 验证：`node --check` 通过；启动目标与默认站点取值在 0.4.1 的本地测试链路上确认可用（浏览器进程本身只能在容器里起，本机 Windows 无 Chromium 环境）。
- 备份：0.4.1 见提交 `5922e00`。

## 2026-12-05 12:40 browser-vault 0.4.1：修「登录后看不到画面」
- 原因：0.4.0 里 HTTPS 访问时面板主动隐藏了画面框（还按旧的跨域 http 画面写的判断），实际画面已走同源 `/vnc` 反代，不该再隐藏；另外 noVNC 的 `path` 参数带了前导斜杠，会拼出 `//vnc/websocket`，WebSocket 路由匹配不上，导致画面一直黑着。
- 改动：`app/public/app.js` 去掉 HTTPS 分支，浏览器运行就显示画面框；`app/server.js` 画面地址的 `path` 改为 `vnc/websocket`（ingress 下为 `api/hassio_ingress/<tok>/vnc/websocket`，同样无前导斜杠）；新增 `normalizePath()` 收敛重复斜杠与 ingress 前缀，HTTP 与 WebSocket 反代都走它，`/websockify` 也接受；反代失败、WS 未登录、浏览器未运行都写面板日志。
- 验证：本机 8802 端口（stub noVNC 上游）——登录 200；`/vnc/vnc.html` 与 `/api/hassio_ingress/TOK/vnc/vnc.html` 均 200；`/vnc/websocket` 与 `//vnc/websocket`、`//api/hassio_ingress/TOK/vnc/websocket` 三种写法都能收到回显；`/api/state` 返回 `path=vnc%2Fwebsocket`。
- 备份：0.4.0 见提交 `c9c5daa`。

## 2026-12-05 11:10 browser-vault 0.4.0：面板加账号密码登录，画面收进反代
- 原因：取消鉴权后端口完全敞开，需要「进入要输账号密码」，并要求账号密码在加载项「配置」页维护。
- 改动：`config.yaml` 新增 options `auth_user`（默认 admin）/ `auth_pass`（password 类型）+ schema；`app/server.js` 读 `/data/options.json`（顺带让 idle_timeout / 分辨率真正生效）、会话鉴权（`vault_session` cookie，7 天，HttpOnly、存 `/data/sessions.json`）、`POST /api/login`、`POST /api/logout`、`GET /api/session`、登录失败 5 次锁 5 分钟、常数时间比较；`/vnc/*` 走 8765 反代（HTTP + WebSocket），8766 只听 127.0.0.1，不再对外；未登录访问任何页面都回登录页；`127.0.0.1` 同机调用免登录，媒体中心无需改动。
- 新增 `app/public/login.html`（浅色单卡片，账号/密码/回车提交、错误提示），面板顶栏加「退出」，`app.js` 遇 401 自动回登录页，画面地址改为 `/vnc/vnc.html`。
- 验证：本机 8799 端口（options 账号 admin / 密码 test1234）——LAN IP 打开首页回登录页、`/api/state` 401、错误密码 401、正确登录 200 且拿到 1 个 cookie、带会话访问面板 200（含 siteList）、`/api/state` 200、`127.0.0.1` 直连 200、未登录访问 `/vnc/vnc.html` 回登录页。
- 备份：0.3.0 见提交 `8fa1c9f`。

## 2026-12-05 09:40 browser-vault 0.3.0：取消鉴权，端口直开
- 原因：用户明确要求「不需要鉴权，直接打开」，不想在 HA 侧栏之外还要处理口令。
- 改动：`app/server.js` 删除 `tokenFromRequest` / `tokenOk` / `isLoopback` / `sendAuthError`，`/api/*` 与面板、静态资源全部不校验；`app/public/app.js` 去掉 `x-vault-token` 注入与 401 口令弹窗；token 字段保留仅作标识（媒体中心仍可带，服务端忽略）。
- 风险说明：`8765` 监听 `0.0.0.0`，同一局域网内任何能访问该端口的设备都能读 cookie；仅限家用内网、未做端口映射时使用。
- 验证：本机 8797 端口——`GET /` 200、`/api/state` 200、`/api/cookies` 200，均不带任何凭据；用 LAN IP 访问同样 200。
- 备份：0.2.0 见提交 `f4eebf0`。

## 2026-12-05 08:10 browser-vault 0.2.0：面板不再要地址带 token
- 原因：用户反馈打开面板必须在地址后加 `?token=...`，太麻烦。
- 改动：`app/server.js` 去掉面板页/静态资源的 401 拦截，改为直接可打开；接口鉴权规则改为「ingress（HA 已鉴权）或本机回环 127.0.0.1 直接放行，其余来源才校验 token（`X-Vault-Token` / `Authorization: Bearer` / cookie 任一）」；`app/public/app.js` 增加 request 头自动带 `x-vault-token`（从 localStorage），遇到 401 弹一次口令输入并记住，不再要求改地址。
- 验证：本机 8797 端口自测——`GET /` 200、`/api/state` 回环 200、`/api/cookies` 回环 200；用本机 LAN IP 访问 `/api/state` 返回 401、带 `x-vault-token` 返回 200，确认跨机仍需口令。
- 备份：0.1.0 见提交 `77c1d78`。

## 2026-12-04 21:50 CI 改为多应用自动发现
- 原因：`build.yml` 原先硬编码 `apps/frpc`，新增 `apps/browser-vault` 后 Actions 显示 success 但根本没构建新应用（GHCR 上 `amd64-browser-vault` 匿名拉取 DENIED 即由此而来）。
- 改动：`.github/workflows/build.yml` 改写——`meta` 作业用 python 扫描 `apps/*/config.yaml` 与 `build.yaml`，产出「应用 × 架构」矩阵；`build` 作业按矩阵逐个构建推送 `ghcr.io/<owner>/<arch>-<应用目录名>:<version>` 与 `:latest`，缓存 scope 按应用隔离。
- 验证：目标仓库 `amd64-frpc` 匿名 manifest 200，`amd64-browser-vault` 重新构建后应可拉；以 Actions 结果为准。
- 备份：旧工作流见提交 `b3a0227`。

## 2026-12-04（browser-vault 0.1.0）

- 新增应用 `apps/browser-vault`（显示名「浏览器凭据库」）：给 HA 跑一台共享浏览器，登录一次、按域名对外提供 cookie。
  原因：media_hub 需要网易云 `MUSIC_U`、喜马拉雅登录态等 cookie，现在靠手动复制粘贴，频繁失效；希望由一台浏览器统一登录并对外供凭据。
  改动：
  - `config.yaml`：`slug: browser_vault`，`host_network: true`，ingress 面板走 8765，`ports` 由宿主网络直接暴露 8765/8766，选项 `idle_timeout`（默认 15 分钟）/`display_width`/`display_height`。
  - `Dockerfile`：`node:20-bookworm-slim` + Debian chromium、Xvfb、x11vnc、noVNC、websockify、`fonts-noto-cjk`；`ws` 依赖。
  - `app/lib/cookies.js`：域名匹配、cookie 头拼装、内置登录配方（网易云 `MUSIC_U`、喜马拉雅 `token`、B 站 `SESSDATA`、企业微信 `wwrtx.sid`）。
  - `app/lib/cdp.js`：只用 CDP（`Storage.getCookies` / `Page.navigate` / `Page.captureScreenshot`），不引入 Playwright，镜像更小。
  - `app/lib/browser.js`：按需拉起 Xvfb + Chromium + x11vnc + websockify，空闲自动停、停之前先导出快照；清理上次残留的 `SingletonLock`。
  - `app/lib/push.js`：用加载项自带的 `SUPERVISOR_TOKEN` POST 到 `http://supervisor/core/api/webhook/<id>`，地址不随宿主 IP 变化。
  - `app/server.js`：接口（health/state/sites/open/cookies/cookie-header/check/snapshot/hooks/push/browser）、token 鉴权（ingress 由 HA 鉴权、直连需 token 或 cookie）、面板同端口托管。
  - `app/public/*`：浅色主题面板，站点列表 + 任意网址打开 + 内嵌 noVNC（HTTPS 下降级为新窗口）。
  - 根 `README.md` 应用清单加一行。
  验证（本机 Windows，node 22）：
  - `node --check` 全部通过；仓库内 `npm install ws` 后起 8799 端口自测：`/api/health` 免鉴权 200、无 token 调 `/api/cookies` 401、带 token 取空快照 200、站点增删 200、面板注入 token 后渲染正常（无头 Chrome 截图确认）。
  - 浏览器启停、CDP 取 cookie、noVNC 画面需在 HA 真机（amd64/aarch64 镜像）上复核。
  改动文件：`apps/browser-vault/**`、`README.md`、`.gitignore`。
  备份：新增目录，无历史版本；frpc 仍为 0.5.0（提交 `2ad0877`）。

## 2026-12-04（0.5.0）

- `apps/frpc` 版本 0.4.0 → 0.5.0：修正「← 返回」的去向。
  原因：0.4.0 的返回直接跳 HA 首页，用户真实诉求是回到上一个页面（比如进来之前的加载项详情页）。
  改动：
  - `app/public/app.js`：返回逻辑改为优先 `window.top.history.back()`（面板与 HA 同源，可直接操作顶层窗口历史），顶层没有历史时退回自身 `history.back()`，两处都没有历史才兜底跳 `/`。
  - `config.yaml`、`app/package.json`、根 `README.md` 版本号 → 0.5.0。
  验证：`node --check` 通过；本地 8099 起面板，ingress 路径（`/api/hassio_ingress/faketoken/`）下页面与 `app.js` 正常返回，按钮显示条件未变；顶层历史的真实回退行为需在 HA 真机上确认。
  改动文件：`apps/frpc/app/public/app.js`、`apps/frpc/config.yaml`、`apps/frpc/app/package.json`、`README.md`。
  备份：0.4.0 代码在 git 提交 `f506603`。

## 2026-12-04（0.4.0）

- `apps/frpc` 版本 0.3.0 → 0.4.0：面板右上角加「← 返回」。
  原因：ingress 面板嵌在 HA 页面里，进面板后没有回 HA 的入口，只能靠浏览器后退。
  改动：
  - `app/public/index.html`：顶栏加 `#btnBack`，默认隐藏。
  - `app/public/app.js`：检测到路径里有 `/api/hassio_ingress/<token>` 才显示；点击时把顶层窗口带回 HA 首页（`window.top.location.href = '/'`），跨域被拦时退回 `history.back()`。
  - `config.yaml`、`app/package.json`、根 `README.md` 版本号 → 0.4.0。
  验证（本机 8099，frpc 0.72.0）：
  - `http://127.0.0.1:8099/` 直开：无返回按钮。
  - `http://127.0.0.1:8099/api/hassio_ingress/faketoken/`：按钮出现，页面与 `app.js`、`api/state` 在 ingress 前缀下均 200。
  改动文件：`apps/frpc/**`、`README.md`。
  备份：0.3.0 代码在 git 提交 `d6c7dd8`。

## 2026-12-04（0.3.0）

- `apps/frpc` 版本 0.2.0 → 0.3.0：界面换浅色主题；启动前增加配置体检；版本号显示在面板顶部。
  原因：需求方要求浅色主题、每次更新升版本号，并且「启动时先配置服务端，配置不正常不让启动」。
  改动：
  - `app/public/style.css`：整套配色改浅色（白卡片 + 浅灰底 + 紫色主色），表单聚焦态、禁用态、提示条、日志区、弹窗、toast 全部重配。
  - 新增 `app/lib/validate.js`：服务端地址/端口/token、INI 原文完整性、代理必填字段（域名/本地端口/远端端口/重名）逐项校验。
  - `app/lib/manager.js`：`start()` 先跑校验，不通过直接拒绝并写日志；`app/server.js` 的 `restart`/`reload` 同样拦截，`server` 保存时若校验不通过不下发（运行中的 frpc 保持原样）；开机自动启动也走校验。
  - `app/server.js`：从 `package.json` 读应用版本，通过 `/api/state` 的 `appVersion` 暴露。
  - 前端：顶部 chip 显示 `v0.3.0 · frpc 0.72.0`；未配置时首屏自动进「配置」页；校验不通过时「启动/重载」禁用，页顶红条列出问题；保存不完整配置给红色提示。
  - `config.yaml`、`app/package.json`、根 `README.md` 版本号 → 0.3.0。
  验证（本机 Windows，frpc/frps 0.72.0）：
  - 空配置：`validation.ok=false`（3 条问题），`start` 返回 400 并带 `problems`，未拉起进程。
  - 只填服务端：仍拦「至少需要一条启用的代理」。
  - 补两条 TCP 代理后启动成功，`apiOk=true`、两条 `running`，隧道 18080 返回 200。
  - 无头浏览器截图确认浅色概览/配置/日志三页正常，顶栏版本号正确；`docs/preview-frpc.png` 换成 0.3.0 浅色配置页。
  改动文件：`apps/frpc/**`、`docs/preview-frpc.png`、`README.md`。
  备份：0.2.0 代码在 git 提交 `bcf0a5d`。

## 2026-12-04

- `apps/frpc` 版本 0.1.0 → 0.2.0：架构从「多连接（多 frps）」收敛为「单服务端 + 多代理」。
  原因：需求方明确「只支持配置一个连接服务器的实例，然后就是多个连接项」，避免一个应用里多 frps 造成状态与版本混乱。
  改动：
  - `app/lib/store.js`：数据结构改为 `{settings, server, proxies}`，数据文件 `/data/config.json`；读取时自动把 v0.1.0 的 `connections[0]` 迁移成单连接结构。
  - `app/lib/manager.js`：单进程单例，去掉 id 参数；新增「配置文件路径变化（TOML↔INI）时强制重启」判断——`frpc reload` 只会重读启动时那个文件。
  - `app/lib/toml.js`：`toToml/toIni/renderConfig` 改为接收 `(server, user, proxies, webPort, logLevel)`；INI/TOML 解析结果补 `format`/`raw`。
  - `app/server.js`：路由收敛为 `/api/state`、`/api/server`、`/api/server/action`、`/api/proxies`、`/api/proxies/bulk`、`/api/settings`、`/api/logs`、`/api/releases`、`/api/version/install|rollback`、`/api/import`；保留 ingress 前缀剥离。
  - 前端 `app/public/{index.html,app.js}`：顶部改为全局「启动/停止/重载」，配置页为「服务端表单 + 代理列表 + 运行设置」；INI 原文模式下代理行来自状态接口并按只读展示。
  - `config.yaml`、`app/package.json` 版本号 0.2.0，描述更新。
  验证（本机 Windows，frpc/frps 0.72.0）：
  - 单服务端 + 两条 TCP 代理启动，管理接口 `apiOk=true`，两条 `running`，经隧道 `18080` 访问面板返回 200。
  - 编辑代理 remotePort 后热加载：日志出现 `/api/reload code [200]`、`proxy removed/added`，状态随即恢复。
  - TOML 切 INI 原文：自动重启，磁盘落下 `frpc.ini` 且含自动补的 `admin_port=7400`，状态只剩 INI 里定义的代理；切回 TOML 后两条代理恢复。
  - 导入解析：TOML（含 tcpmux 多域名）解析出服务端 + 2 条代理，字段正确。
  - `/api/releases` 拉取 GitHub 成功（100 条）。
  - 修复前端首屏 `renderServerCard()` 在 `state.data` 未加载时调用导致整页白屏的报错。
  - 无头浏览器截图确认概览/配置/日志三页渲染正常，`docs/preview-frpc.png` 更新为 0.2.0 配置页。
  改动文件：`apps/frpc/**`、`docs/preview-frpc.png`。
  备份：改动前代码在 git 提交 `38ae5cb`，可随时 `git show` 取回。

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
