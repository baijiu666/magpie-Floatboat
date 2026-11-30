// 上游事实集中放这里。完整来源见 docs/api-map.md。

/** magpie 里的 provider id（小写，全局唯一）。 */
export const PROVIDER = "floatboat"

export const PROVIDER_NAME = "Floatboat"

/** 业务后端（账号、积分、newapi key）。 */
export const WEB_BASE = "https://floatboat.ai"

/** 模型网关（New API）。magpie 走 OpenAI 兼容协议，所以 baseURL 带 /v1。 */
export const GATEWAY_BASE = "https://newapi.aoe.chat/v1"

/** 网页登录入口；真正要带 ?state=<uuid>。 */
export const SIGN_IN_PATH = "/desktop-sign-in"

export const SDK = "@ai-sdk/openai-compatible"

/** 官方客户端版本。网关按它决定是否注入维护提示。 */
export const CLIENT_VERSION = "0.6.7"

/** 桌面端是 Electron；业务接口不校验 UA，但网关/CDN 会看。 */
export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  `Floatboat/${CLIENT_VERSION} Chrome/140.0.7339.133 Electron/39.4.0 Safari/537.36`

/** FBK1 公钥接口与 HMAC 密钥，来自 0.6.7 mainRuntime bundle。 */
export const KEY_ENCRYPTION_PATH = "/api/desktop/key-encryption/public-key"
export const KEY_ENCRYPTION_SECRET = "e51eb4f6a98ab2a6b1fbd1b1086f581c3bd85615e07262c13f8c20a544706d5a"
export const KEY_ENCRYPTION_TIMEOUT_MS = 3_000

export const API_TIMEOUT_MS = 20_000

export const CHAT_TIMEOUT_MS = 600_000

export const KEY_TTL_MS = 30 * 60_000

/** 默认给请求注入 prompt_cache_key；MAGPIE_FLOATBOAT_CACHE=0 可关闭。 */
export const PROMPT_CACHE = process.env.MAGPIE_FLOATBOAT_CACHE !== "0"

/** 必须与 package.json 的 magpie.icon 一致。 */
export const ICON =
  "data:image/svg+xml;base64," +
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
<rect width="64" height="64" rx="14" fill="#141210"/>
<path d="M33 10 L33 42 L15 42 Z" fill="#F5A524"/>
<path d="M37 18 L37 42 L52 42 Z" fill="#C97B12"/>
<path d="M11 47 h42 l-6 8 H17 Z" fill="#F5A524"/>
</svg>`,
  ).toString("base64")
