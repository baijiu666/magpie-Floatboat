# CHANGELOG

## 0.1.10 — 2026-11-23

修「账号一多，额度卡片就固定一批读不出来」。

- **根因（宿主侧）**：`internal/provider/subscription_usage.go` 的 `fetchSubscriptionUsage`
  对每个账号各起一个 goroutine、**一次性全部发出**；而 `internal/plugin/host.go` 的
  `callLimit() = streamBudget/streamWindow + rpcReserve = 128 + 64 = 192`，第 193 个之后的调用
  当场得到 `too many plugin calls are in flight; try again shortly`，**不排队、不重试**。
  账号顺序稳定，于是每轮都是同一批失败（本机 441 个卡片里实测 195 个）。
- **加剧因素**：`GET /api/usage/quotas` 只等 12 秒，单账号读取却允许 20 秒；`apiFetch`
  默认还带 `retries=2`，最坏 60 秒。
- **新增 `src/usage-gate.mjs`**：账号级缓存（TTL 6 分钟 + 0–4 分钟抖动）、有界并发、
  **每分钟刷新预算**（默认 80，防止过期风暴二次打满槽位）、过期先回旧值后台刷新、
  失败沿用上次成功读数并标「N 分钟前」、磁盘缓存（`~/.cache/magpie/floatboat-quota-cache.json`，
  重启不再冷启动）、401/403 透传不掩盖登录过期。
- **单请求 5 秒、不重试**，慢读落成「正在读取」或旧值，而不是 error——
  宿主按 `q.error !== ""` 计「N 个读取失败」，这两类卡片都不带 error。
- 环境变量可调：`MAGPIE_FLOATBOAT_USAGE_TTL_MS`、`..._JITTER_MS`、`..._CONCURRENCY`、
  `..._WAIT_MS`、`..._RETRY_MS`、`..._REFRESH_PER_MINUTE`。
- 测试 103 项（新增 `tests/usage-gate.test.mjs` 9 项）；版本 0.1.10。

## 0.1.9 — 2026-11-23

- **去掉维护提示**：实现官方客户端的 FBK1 加密鉴权（`Authorization: Bearer fbk1...`）。根因是裸 `Bearer sk-` 被网关判成非官方客户端，与客户端版本 / 普通请求头无关。同一条 `gpt-6.2-sol` 请求改走 FBK1 后，非流式与流式回复都不再带 `### 💡 Tip: ...stop receiving maintenance...`（真实账号实测）。
- **FBK1 链路**：`POST /api/desktop/key-encryption/public-key` 取 RSA 公钥（HMAC-SHA256 签名 + AES-256-GCM 信封）→ 每请求 RSA-OAEP(SHA-256) 包 CEK、AES-256-GCM 生成 60 秒 token；公钥缓存到过期前 2 分钟，401 时先换公钥重试。
- **不拖垮聊天**：没有邮箱（例如只导入 `sk-` key）或公钥接口失败时，自动回退裸 `Bearer sk-`；这类账号仍会看到维护提示。
- **登录/续期**把 `email` 写进 `metadata`；老账号的 `accountId` 本身就是邮箱，也能直接走 FBK1。
- **FBK1 健壮性**：连续两次 401 后用同一把 sk- key 回退裸 Bearer 并临时禁用 FBK1 5 分钟；公钥 PEM 用 `createPublicKey` 校验、接口超时 3 秒、用户取消不触发冷却、sessionId 按账号稳定。
- **导入修复**：同一账号分行写时合并缺失字段；支持只有 `refresh_token` 的行；凭据密钥缺失时先试明文；`maxConcurrency` 非整数不再崩；本地导入回退并行且响应取消。
- **浏览器登录**：修复注册表路径反斜杠被模板吃掉（非标准安装的 Chrome 现在能查到）；拒绝相对路径；CDP 进程退出/端口被禁用时快速失败；`authorize` 的取消信号贯通到 exchange；关闭时清理 CDP 定时器。
- **安全/清理**：所有 `errorText` 统一 redact；图片等非文本 part 参与 `prompt_cache_key`；签到检查并发合并；删除死 passphrase 尝试、无用 `.gitignore` 规则与 FBK1 `invalidate` 回调。
- 测试 70 → 94；版本 0.1.9。

## 0.1.8 — 2026-11-23

- **长会话**：给 `/chat/completions` 注入稳定的 `prompt_cache_key`（`model + system + 第一条 user`，`fbc-<sha1:24>`）；客户端自带的不覆盖，`MAGPIE_FLOATBOAT_CACHE=0` 可关闭。
- **402**：不再原样透传，改成可执行的余额不足错误（字符数 / 估算 token、`/compact`、换长上下文模型、领积分）；不自己换号重试，交给宿主轮换。
- **模型**：`deepseek-v4.1-flash` 的 context 估计从 128K 调到 1,048,563（路由组实测通过值；1,048,576 被拒）。
- **批量导入**：宿主的「导入账号」现在解析文件内容，支持 JSON 数组 / `{accounts}` / JSONL / 回调链接 / `sk-` key / `access|refresh`；按 token/code/key 去重，坏行只报行号不带原文。解析不出凭据时退回读本机客户端。
- **多目录导入**：`FLOATBOAT_IMPORT_DIRS`（Windows `;`，其它 `:`）或插件选项 `importDirs`，多个客户端数据目录合并去重。
- **登录页**：打开后发现 `/desktop-sign-in` 缺 `state` 或页面出现 “Missing state” 时，自动补 state 重新导航（2 秒节流）。
- 测试 70 项；版本 0.1.8。

## 0.1.7 — 2026-11-23

- 登录方式只保留「浏览器登录」，并新增「从本机导入」：读取已登录 Floatboat 客户端的 `app.db`（SQLCipher），支持 Windows DPAPI 与 macOS Keychain / Linux libsecret 的候选密钥。
- 多账号：登录方法导入第一个账号；`auth.import` 一次读取 `user_auth` 的全部行并交给宿主批量导入。
- 本机导入加固：keychain/DPAPI 改异步（不阻塞宿主）、SQLCipher 初始化缓存、raw key 优先、凭据密钥缺失明确报错、多账号去重。
- 续期：上游 400/401/403 抛 `signIn="expired"`，不再无限退避；不再强制重取 `sk-` key；静默领取按 uid 节流。
- 网关：401 重取到的新 key 内存缓存优先，后续请求不再继续用旧 key。
- 业务错误不再一律映射 401；只有明确的登录问题才 401，其余 502。
- 删除「粘贴回调链接 / 授权码」和「Floatboat accessToken（粘贴）」两条，以及未引用的 `hook-test` / `live401` / `live-auth-paths` 脚本。
- 新增 `@7mind.io/sqlcipher-wasm` 依赖（WASM，无原生编译）；本机导入只读客户端文件；`tests` 纳入打包。
- 低收益清理：模型条目改为启动时建一次、每次只复制外层表；错误文案统一走 `errorText`。
- 测试 49 项；版本 0.1.7。

## 0.1.6 — 2026-11-23

- **去掉「签到」入口**：新手积分是注册后的两笔一次性奖励（首日 200 / 次日 300），不是每日签到。删除 `auth.checkin` 钩子和 `src/checkin.mjs`，宿主不再在每个账号旁画「立即签到」。
- **保留自动领取**：登录 / token 续期时静默查状态（`src/signup-credits.mjs`），可领就 POST；不写定时器、不增加界面入口。
- **积分改成进度条**：`auth.usage` 窗口从钱包型改成 `{used, amount, limit, unit}`；分母用新手总额 500，余额高于 500 时用余额，避免负的已用；没余额仍显示 aside 文本。
- 测试：`checkin` 契约用例改为「`auth.checkin` 不存在」；usage 进度条与静默领取用例；33 项全绿。

## 0.1.5 — 2026-11-22

清理版本：不改上游事实、不新增功能。删死代码、合并重复、去掉登录时的同步注册表扫描。

- **登录更快**：`findBrowser()` 先用固定安装路径做纯 `existsSync` 快路径，全部落空才查
  Windows 注册表（原来每次点击都会为 15 个 exe 同步 spawn `reg.exe`）；注册表结果进程内缓存。
- **受控浏览器少一半 CDP 往返**：`readCaptured` 一次 `Runtime.evaluate` 同时取注入钩子
  截获的地址和当前 `location.href`。
- **请求转发不再无谓重序列化**：model 没被别名改写时直接透传宿主原始 body。
- **合并重复**：`numberOrNull` / 错误 JSON Response 统一到 `http.mjs`；
  次日自动领取复用 `desktop-api.refreshTokens`，不再内联一份 refresh POST。
- **删死代码**：`GATEWAY_ORIGIN` / `DEEP_LINK_SCHEME` / `fetchEntitlements` /
  `providerModelTable` / `allModelIds` / `findModel` / `modelSupportsVision` /
  `usage.fmt` / 两处 `_internal`；`completeLogin` / `fetchUser` 里无人读取的字段。
- **健壮性**：自动领取的 `setTimeout` 超过 2^31-1 时不再调度（避免溢出后立即触发）。
- 新增 `tests/browser.test.mjs`（固定路径命中时不查注册表）与 body 原样透传用例；测试 33 → 36。

## 0.1.2 – 0.1.4 — 2026-11-20 ~ 2026-11-21

按提交主题归并（这几个版本没有逐条打 tag）：

- **额度卡片去掉顶层 `balance`**：窗口已经显示积分，顶层再写会重复（截图确认）。
- **签到按真实响应对齐**：`POST .../signup-credits/claim` body `{}`，不需要 `day`；
  `reason=already_processed` / 已领取归 `inactive`，不再误报登录过期。
- **签到 outcome 收敛到契约六值**：401 / 404 / 已领取各有明确落点。
- **登录回归修复**：`about:blank` / `chrome://` / 普通 https 链接不再被当成裸授权码。
- **次日奖励到点自动领取**：查状态拿到 `endsAt` 后调度定时器，到点刷新 token 领取；
  没有每日签到时返回 `inactive` 隐藏入口。

## 0.1.1 — 2026-11-20

与 magpie 插件契约全面对齐（核对面：本机 magpie **0.1.4445** 的内嵌契约源码，
逐项清单见 [docs/contract-alignment.md](./docs/contract-alignment.md)）。全部是
**静态**修正，没有改任何实测出来的上游事实（模型 id / 倍率 / 接口路径）。

修掉 7 处「宿主不报错、只是能力少一块或显示错」的地方：

- **`config` 钩子不再「已有就 return」**：宿主跑钩子前会先用用户自己的
  `config.provider.floatboat` 覆盖槽位，原来那一句会让 provider 永远缺 npm/api/模型表。
  改成逐字段 `??=` + `models` 取并集（用户的优先，可用 `disabled: true` 关掉单条）。
- **`auth.checkin` 的 outcome** 从自造的 `success` / `none` 改成契约六值里的
  `claimed` / `done` / `inactive` / `failed`；原来每次签到都会被宿主改写成失败。
  401 与 404 分开归类，内部调试字段 `raw` 不再漏出去。
- **`auth.usage` 顶层 `balance` 改字符串**（宿主 `text()` 只认字符串，数字会被丢成 `""`）。
- **上游没余额时不再报 `balance: 0`**：改一条 `aside` 文本窗口，不假装钱包空了。
- **模型条目补两套形状**：`config` 路径读顶层 `reasoning`/`attachment`/`tool_call`/`modalities`，
  `provider.models` 路径读 `capabilities.*` + `api`。原来只写 `capabilities`，
  于是 config 路径上工具调用/收图/思考档全部静默为假。
- **删掉空转的 `chat.headers`**：没有头要加，声明了只会让宿主每个请求多跑一次 `infoOf`。
- **`registry-entry.json` 补 `icon`**；`package.json` 版本 0.1.0 → 0.1.1。

另外：

- 模型条目新增 `rate`（客户端实测倍率），宿主据此画倍率胶囊；
- 删掉不是契约字段的 `apiId` 与 `access`（后者只留在源码注释里）；
- 登录方式补 `labels.en`；找不到 Chromium 时按契约返回 `{type:"failed"}` 而不是抛异常；
- 新增 `tests/contract.test.mjs` / `tests/checkin.test.mjs`，测试 16 → 32 项。

## 0.1.0 — 2026-11-20

首个版本。基于 Floatboat 桌面端 0.6.7 的逆向结果。

- 登录：浏览器登录（受控 Chromium + CDP 截 `aoe://` 深链）、粘贴回调链接、粘贴 accessToken
- 续期：`refresh_token` + 到期前 5 分钟
- 模型：13 个（lite / DeepSeek / Gemini 4 档 / GPT 4 档 / Claude）
- 请求：`/v1/chat/completions` 原样转发，SSE 透传，401 时重取 `sk-` key 重试一次
- 额度：积分余额（钱包型窗口）
- 签到：新手首日/次日积分领取（请求体形状未实机验证）
