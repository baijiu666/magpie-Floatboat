# Floatboat 0.6.7 接口地图（逆向记录）

来源：解包 `Floatboat-Setup-0.6.7-x64.exe` → `resources/app.asar` → `.vite/build/mainRuntime-*.js`
（javascript-obfuscator 混淆，字符串表用自定义字母表 base64，已解码）
+ `%APPDATA%\floatboat\logs\main-*.log` + 实测打点（2026-11-20，全部返回可复现）。

## 域名

| 用途 | 地址 |
|---|---|
| 业务后端 | `https://floatboat.ai` |
| 模型网关（New API） | `https://newapi.aoe.chat` |
| IM / MQTT | `imapi.floatboat.ai` / `mqttchannel.floatboat.ai:443` |
| 更新 | `release.aoe.chat` |

## 账号 / token

```
POST /api/desktop/auth/exchange        {code, state, deviceId, codeVerifier?}
     → {access_token, refresh_token, expires_in, refresh_expires_in}
POST /api/desktop/auth/refresh         {refresh_token}
     → 同上
GET  /api/desktop/user/me              Bearer access_token
     → data{id,name,email,image,isAdmin,...}
       + credits{state, remainingCredits, source:"newapi", refreshedAt}
       + billing{hasActiveSubscription, membershipLevel, planCode, expiresAt, ...}
       + canUseUnlimitedMode / userContext
POST /api/desktop/newapi/key           Bearer access_token   ← 必须 POST，GET 返回 405
     → {api_key: "sk-…"}
GET  /api/desktop/features/entitlements
GET  /api/desktop/user/context
GET|POST /api/v1/users/me/newapi/signup-credits/claim
     GET  → {claimable, amount, endsAt, ...} 查询领取状态
     POST → body {} 领取（首日 200 / 次日 300 由上游按注册时间决定，无需 day 参数）
```

设备配对（另一条链路，本插件没用）：
`POST /api/desktop/auth/device-pair/create` → `{pairing_token, pairing_code, qr_payload, expires_at_ms}`，
`GET /api/desktop/auth/device-pair/status?pairing_token=` 轮询，
`POST /api/desktop/auth/device-pair/{approve,reject}`。

## 登录页

```
https://floatboat.ai/desktop-sign-in?state=<uuid>
```
登录成功后回跳 `aoe://…?code=…&state=…`（`deepLinkScheme: "aoe"`，安装包注册）。
渲染层 `handleOAuthCallback` 还会识别 `apikey` / `api_key` 参数。

## 模型网关

标准 New API：
- `POST /v1/chat/completions`（OpenAI 协议）
- `POST /v1/messages`（Anthropic 协议，`x-api-key` + `anthropic-version`）
- `GET /v1/models` → **上游关闭**：`404 {"code":"feature_not_supported"}`
- `/api/*` 走 New API 自己的会话鉴权（`/api/status` 公开，`/api/pricing` 被 nginx 挡）
- 鉴权：裸 `Bearer sk-…` 可用，但会被注入维护提示；官方客户端用
  `Bearer fbk1.<5 段>`（token 带 `appVersion` / `email`）。公钥接口
  `POST /api/desktop/key-encryption/public-key`（HMAC 签名，响应是 AES-GCM 信封）。
- 业务接口不校验 User-Agent；模型网关与 CDN 会看。插件用 Electron 形状的 UA。
  `CLIENT_VERSION` 0.6.7 决定网关是否注入维护提示。

错误体统一带 `X-Aoe-Error-Code` / `X-Oneapi-Request-Id` 头。

## 其它事实

- 桌面端把数据放在 `%APPDATA%\floatboat\.floatboat\app.db`，**SQLCipher 加密**；
  密钥在 `db-encryption-key.enc`，`v10` + AES-256-GCM，主密钥由 Chromium
  `Local State` 的 `os_crypt.encrypted_key` 经 DPAPI 解开。插件「从本机导入」时
  **只读**这些文件，不修改、不上传。
- `db-encryption-key.enc` 解出 64 位 hex 的 raw key，不是 passphrase。打开数据库用
  `PRAGMA key = "x'…'"`。
- 凭据密文可能是 `v10` / `v11` / `v20`。32 字节 key 用 AES-256-GCM；16 字节 key
  用 AES-128-CBC（固定 IV，或前 16 字节 IV）。
- macOS / Linux 的平台密钥来自 Keychain / libsecret：可能是 PBKDF2 派生值，也可能是
  base64 或原文的 16 / 32 字节 key。Linux 没有 keyring 时 Chromium 用硬编码密码 `peanuts`。
- 登录页丢失 `state` 时只显示 `Missing state`；插件会把 `state` 补回 `/desktop-sign-in`。
- 深链同时认 `aoe:` 与 `dsagent:`。
- 本地服务端口：`19824`（主版本）/ `19825`（DeepSeek Agent 变体）。
- 客户端模型选择器里的倍率是 New API 的 model ratio，只用于展示。

## 插件侧事实

- 插件不注入任何官方系统提示词。网关只做模型转发，system 是宿主自己写的那一份。
- 业务接口的错误体有三种形状：`{code,message}`、`{error:{...}}`、`{data:{...}}`。
  HTTP 200 也可能是业务失败（`{"code":-1,"message":"no auth"}`）。
  只有明确的登录问题才映射 401，其余业务错误用 502。
- `auth.checkin` 故意不实现：新手积分是注册后的两笔一次性奖励，不是每日签到。
  改为登录和 token 续期时静默领取（`src/signup-credits.mjs`）。
- `chat.headers` 故意不实现：网关不认 magpie 的会话头，声明了只会让宿主每请求多跑
  一次 `infoOf(provider)`。
- `FLOATBOAT_IMPORT_DIRS` 额外扫描客户端目录（Windows 用 `;` 分隔，其它平台用 `:`）。
  `MAGPIE_FLOATBOAT_CACHE=0` 关闭 `prompt_cache_key` 注入。
- 一次性凭据（授权码 / refresh_token）换 token 不重试，避免 5xx 后重复消费。
- FBK1 token 里的 `sessionId` 由插件生成，并按账号稳定复用。
- FBK1 被 401 拒绝但裸 Bearer 可用时，该账号 5 分钟内改用裸 Bearer。
- 账号文件：JSON 数组 / `{accounts:[]}` / JSONL / 单对象；每行也认回调链接、
  sk- key、`access|refresh`。按 code / access / refresh / apiKey 去重。
- 不支持的端点回 501；插件只提供 `/chat/completions` 与 `/models`。
