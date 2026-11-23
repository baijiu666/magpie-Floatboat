# AGENTS.md — magpie-Floatboat

## 这个仓库在干什么

把 Floatboat 桌面端背后的 New API 网关接进 magpie。只有一个 provider：`floatboat`。

`index.mjs` 只做装配（六个钩子；`chat.headers` / `checkin` 故意不实现），实现全在 `src/`。

## 事实边界（改之前先看这一段）

| 结论 | 可信度 | 来源 |
|---|---|---|
| 登录页 `/desktop-sign-in?state=` | 实测 | 客户端日志 + 渲染层 bundle |
| 回跳走 `aoe://` 深链 | 实测（推断路径） | `isRegisteredDesktopDeepLinkScheme`、`handleOAuthCallback` |
| `POST /api/desktop/auth/exchange {code,state,deviceId}` | 实测 | bundle + 实打（返回 `invalid or expired code`） |
| `POST /api/desktop/auth/refresh {refresh_token}` | 实测 | 实打（返回 `invalid refresh_token`，说明字段名对） |
| `GET /api/desktop/user/me` | 实测 | 日志里的 `GET /api/desktop/:id/:id` + 实打 401 |
| `POST /api/desktop/newapi/key` | 实测 | **必须是 POST**，GET 会 405 |
| 网关 `newapi.aoe.chat` 同时吃 OpenAI / Anthropic 协议 | 实测 | `/v1/chat/completions` 与 `/v1/messages` 都返回标准 401 |
| 网关官方鉴权是 FBK1 加密 token | 实测 | bundle + 实打：裸 `Bearer sk-` 会被注入维护提示，`Bearer fbk1...` 不会（非流式 / 流式） |
| `POST /api/desktop/key-encryption/public-key` | 实测 | bundle + 实打；HMAC-SHA256 签名，响应是 AES-256-GCM 信封，里面是 RSA 公钥 |
| `/v1/models` 被上游关掉 | 实测 | 404 `feature_not_supported` |
| 积分领取的请求体 | 实测 | `GET|POST /api/v1/users/me/newapi/signup-credits/claim`；POST body `{}`，不需要 `day`（2026-11-21 新账号） |
| 本机导入 | 实测（仅 Windows） | `%APPDATA%\floatboat\.floatboat\app.db` 是 SQLCipher；DPAPI → 主密钥 → DB key → v2 token（详见 `docs/live-findings.md`） |
| 各模型的 context / output | 插件估计（`deepseek-v4.1-flash` 例外：路由组实测 1M） | 网关不给目录 |

改数据前先确认自己在改哪一栏 —— **别把插件常量写成厂商限制**。

## 硬规则

- **不打印 secret**：`sk-`、`access_token`、`refresh_token`、`aoe://…?code=` 一律 redact。
- **不静默降级**：拿不到 key 就抛 401 / 明确错误，不要拿空 key 去打网关。
- **FBK1 失败不阻断聊天**：公钥接口失败或账号没有邮箱时回退裸 `Bearer sk-`（会重新出现维护提示），不要因为加密鉴权失败让对话报错。
- **不暴露签到入口**：新手积分是注册后的两笔一次性奖励，不是每日签到；不实现 `auth.checkin`，只在登录/续期时静默领取。
- **续期失败要分类**：400/401/403 抛 `signIn="expired"`；网络/5xx 返回 `undefined`，不要无限退避。
- **本机导入只读**：只读客户端的 `Local State` / `db-encryption-key.enc` / `app.db`，不修改、不上传，不打印 secret。
- **不注入系统提示词**：网关只做转发，system 由宿主决定。
- **模型表永远不能空**：`config` 钩子在未登录时也要有内容。
- **五个模态键必须显式写布尔**：省略 `image` ≠ 不支持图片。
- **改了代码必须 bump `version`**，否则命中 bun 缓存，重打包行为不变。

## 目录

```
index.mjs            六个钩子的装配
src/config.mjs       上游事实（URL / SDK / UA / 图标）
src/models.mjs       模型目录 + magpie 条目
src/http.mjs         fetch 封装（超时 / 重试 / 错误归一 / JSON Response）
src/desktop-api.mjs  floatboat.ai 的桌面端接口
src/auth.mjs         登录编排（拼 state → 换 token → 补齐账号）
src/browser-login.mjs 受控 Chromium + CDP 截深链
src/gateway.mjs      sk- key 管理 + 聊天转发
src/fbk1.mjs         官方 FBK1 加密鉴权（公钥缓存 / token 生成 / 裸 Bearer 回退）
src/usage.mjs        积分进度条 + 真实余额辅助窗口（不能用余额替换进度条）
src/signup-credits.mjs 新手积分静默领取（登录/续期检查）
src/client-import.mjs 从本机 Floatboat 客户端导入（SQLCipher/DPAPI/Keychain）
src/bulk-import.mjs  批量账号文件解析（JSON / JSONL / 回调 / sk- / access|refresh）
src/cache-key.mjs    稳定的 prompt_cache_key
```

## 文档

- [docs/api-map.md](./docs/api-map.md) —— 0.6.7 接口地图（域名 / 鉴权 / 本地存储 / 端口）
- [docs/live-findings.md](./docs/live-findings.md) —— 实测记录（含长会话 / 缓存 / 积分）
- [docs/contract-alignment.md](./docs/contract-alignment.md) —— 与 magpie 宿主的契约对齐

## 定义完成

- `node scripts/smoke.mjs` 绿
- `node --test tests/*.test.mjs` 绿
- 新增的上游事实要能指出证据（日志行 / 实打返回 / bundle 里的字符串）
