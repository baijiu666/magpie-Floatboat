# CHANGELOG

## 0.1.12 — 2026-11-23

- **Windows 双击脚本**：`scripts/login-accounts.cmd`、`scripts/export-accounts.cmd`，不用碰命令行。
  - 自动找 `node`（PATH → `%ProgramFiles%\nodejs` → `%LOCALAPPDATA%\Programs\nodejs`）；
  - 缺 `node_modules` 时尝试 `npm install --omit=dev`；
  - 默认输出到桌面 `accounts.jsonl`，结束后在资源管理器里定位该文件；
  - `export-accounts.cmd` 支持把文件夹拖上去当作额外数据目录。
- 无逻辑改动（版本号 bump 仅为让宿主重新打包，见 AGENTS.md）。

## 0.1.11 — 2026-11-23

- **批量浏览器登录脚本** `scripts/login-accounts.mjs`：给「每个号都要收验证码 / 走 Google」的场景用。
  - 一次只弹一个受控窗口，登录成功自动关窗、记一条、接着弹下一个；
  - 每登完一个询问是否继续（`--yes` 可连续开），`--count N` 限定个数，`--out` 指定输出；
  - 逐条追加写文件，Ctrl+C 中断也不丢已登录的；不打印 token。
- 编排逻辑抽到 `src/batch-login.mjs`（`runBatchLogin` / `buildAccountRecord`），注入式依赖，可单测。
- 单测 +7，合计 72 项。

## 0.1.10 — 2026-11-23

- **多目录 / 多份拷贝导入**：本机导入不再只看一个目录。
  - `candidateDataDirs()`：按「插件选项 `importDirs` → `FLOATBOAT_IMPORT_DIRS`（Windows 用 `;` 分隔）→ 平台默认目录」汇总，
    只保留看起来像客户端数据目录的（`.floatboat/app.db` 或 `Local State`）。
  - 每个目录独立读取，某个失败不影响其它；结果按 `access` 去重（`dedupeAccounts()`）。
  - 「从本机导入」方法与 `auth.import` 都走多目录。
- 新增 `scripts/export-accounts.mjs`：把本机/多份拷贝里的账号导出成账号文件（默认写 `accounts.jsonl`，
  不打印 token），再配合 0.1.9 的批量导入一次入库。
- 单测 +3（含 Windows 分号分隔、去重、目录过滤），合计 65 项。

## 0.1.9 — 2026-11-23

- **批量导入账号**：宿主的「导入账号」现在会解析文件内容，一个文件一次导入多个账号，不再一个个登录。
  - 新增 `src/bulk-import.mjs`：`parseCredentialBlob()` 支持 JSON 数组 / `{accounts:[]}` / JSONL /
    每行 `aoe://…?code=&state=` 回调链接 / 每行 `sk-` key / `access|refresh`，可混排；按内容去重，逐行报错。
  - `auth.import` 改为并发 4 路换取 token（`mapLimit`），成功结果再按 uid 去重；文件解析不出凭据时
    退回读本机客户端（原行为）。
  - 只有 `sk-` key 的条目也能入账：`loginFromImported` 会把 access/refresh 归一成字符串，不再塞 undefined。
  - 单测 +9（`tests/bulk-import.test.mjs`），合计 62 项。

## 0.1.8 — 2026-11-23

- **修「Missing state」死路**：登录页（客户端渲染）在没有 `?state=` 时只显示
  “Missing state. Please re-open login from floatboat Desktop.”，之后不再有任何动作。
  受控浏览器现在做两件事：
  1. 把 `state` 记住并给 SPA 的 `history.pushState/replaceState` 与 `location.assign/replace` 补 `state`，
     防止语言切换 / 路由重写把 query 丢掉；
  2. 每轮巡检当前地址与页面文本：一旦落到 `/desktop-sign-in` 但缺 `state`，或页面上出现
     “Missing state”，就带 `state` 自动重新导航一次（2 秒节流，避免打转）。
- 新增纯函数 `ensureStateInUrl(url, state)`（导出，含单测），供兜底重导航复用。
- 测试 49 → 53 项。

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
