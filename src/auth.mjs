// src/auth.mjs —— 登录编排：拼登录页 → 等回调 → 换 token → 抓 newapi key
//
// 流程照抄桌面端（0.6.7 实测）：
//   1. 生成 state（uuid），打开 https://floatboat.ai/desktop-sign-in?state=<uuid>
//   2. 网页登录后回跳 aoe://…?code=&state=（自定义协议）
//   3. POST /api/desktop/auth/exchange {code,state,deviceId} → access_token + refresh_token
//   4. GET  /api/desktop/user/me     → 账号 + 积分
//   5. POST /api/desktop/newapi/key  → 模型网关的 sk- key

import { randomUUID } from "node:crypto"
import { SIGN_IN_PATH, WEB_BASE } from "./config.mjs"
import { exchangeCode, fetchNewApiKey, fetchUser, persistentDeviceId, refreshTokens } from "./desktop-api.mjs"
import { claimSignupCredits } from "./signup-credits.mjs"

/** 拼登录页地址 */
export function buildSignInUrl(state) {
  const url = new URL(`${WEB_BASE}${SIGN_IN_PATH}`)
  url.searchParams.set("state", state)
  return url.toString()
}

/** 会话里的 access token：api 类型登录只有 key，没有 access */
export function tokenOf(auth) {
  return String(auth?.access || auth?.key || "").trim()
}

/** uid 兜底：没有账号 id 时用 token 尾巴区分账号 */
export function uidOf(auth) {
  const uid = String(auth?.uid || "").trim()
  if (uid) return uid
  const token = tokenOf(auth)
  return token ? `tok_${token.slice(-8)}` : "default"
}

/** expires_in 秒 → magpie 的毫秒时间戳；0 = 没有到期时间 */
export function expiresAt(seconds) {
  return seconds ? Date.now() + Number(seconds) * 1000 : 0
}

/** 从 JWT 的 exp 算剩余秒数；不是 JWT 就用兜底值 */
export function jwtExpiresIn(token, fallback = 15 * 60) {
  try {
    const payload = String(token).split(".")[1]
    if (!payload) return fallback
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
    const seconds = Number(data?.exp) - Math.floor(Date.now() / 1000)
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  } catch {
    return fallback
  }
}

/** 新的 state（uuid，和桌面端一致） */
export function newState() {
  return randomUUID()
}

/**
 * 账号显示名：邮箱 > 昵称 > 客户端里那串数字 id。
 * ⚠ 必须是字符串：宿主 `whoOf` 拿它当账号的「名字」去比对同一个账号
 * （settle / 同名合并），给个数字会让比较悄悄失配。
 */
export function accountLabelOf(user) {
  return String(user?.email || user?.name || user?.id || "Floatboat 账号")
}

/**
 * 用 token 补齐账号信息 + newapi key，拼成 magpie 的登录成功结果。
 * @param {{accessToken:string, refreshToken:string, expiresIn:number}} tokens
 * @param {{signal?:AbortSignal}} [o]
 */
export async function completeLogin(tokens, { signal } = {}) {
  let session = tokens
  const abortIfCancelled = () => {
    if (signal?.aborted) throw signal.reason ?? new DOMException("登录已取消", "AbortError")
  }
  abortIfCancelled()

  let profileError = null

  const loadProfile = async (current) => {
    const [user, key] = await Promise.all([
      fetchUser(current.accessToken, { signal }).catch((e) => {
        if (e?.name === "AbortError" || signal?.aborted) throw e
        profileError = e
        return null
      }),
      fetchNewApiKey(current.accessToken, { signal }).catch((e) => {
        if (e?.name === "AbortError" || signal?.aborted) throw e
        profileError = e
        return ""
      }),
    ])
    abortIfCancelled()
    return { user, key }
  }

  let profile = await loadProfile(session)
  const firstKey = profile.key

  // access token 可能已经过期；有 refresh token 就换一次再补齐
  if (!profile.user && session.refreshToken) {
    try {
      session = await refreshTokens({ refreshToken: session.refreshToken, signal })
      profile = await loadProfile(session)
      if (!profile.key) profile.key = firstKey
    } catch (e) {
      if (e?.name === "AbortError") throw e
    }
  }
  abortIfCancelled()

  const user = profile.user
  const newapiKey = profile.key
  if (!user && !newapiKey) {
    // 不允许把无效凭据先入账、等聊天才失败；刷新/资料/key 都没有成功结果
    throw profileError ?? new Error("Floatboat 登录失败：无法获取账号资料和模型网关 key")
  }
  const tail = session.accessToken ? session.accessToken.slice(-8) : ""
  // uid 是厂商侧的账号身份（宿主只认 string，见契约 uidOf）
  const uid = String(user?.id || user?.email || "").trim() || (tail ? `tok_${tail}` : randomUUID())
  // user/me 失败时也要给一个可区分的名字，避免两个坏账号被 whoOf 合并
  const accountId = user ? accountLabelOf(user) : tail ? `Floatboat ${tail}` : "Floatboat 账号"

  // 新手积分：登录时静默查一次，可领就领（不暴露签到入口）
  void claimSignupCredits({ accessToken: session.accessToken, uid, log: (m) => console.log(m), signal })

  return {
    type: "success",
    access: session.accessToken,
    refresh: session.refreshToken,
    // expires_in 是秒；magpie 要**毫秒时间戳**。
    // ⚠ 0 = 没有到期时间 → 宿主 `renewAt` 返回 0，这个账号永远不续期，
    //   只能等 401 触发重新登录。上游没给 expires_in 就是这种降级，别瞎填。
    expires: expiresAt(session.expiresIn),
    accountId,
    uid,
    metadata: {
      // gateway.mjs 的 keyFromAuth 读 newapiKey；fbk1.mjs 用 email 取加密公钥。
      newapiKey,
      ...(user?.email ? { email: user.email } : {}),
    },
  }
}

/** 用 code/state 完成一次登录 */
export async function loginWithCode({ code, state, deviceId, signal }) {
  const tokens = await exchangeCode({ code, state, deviceId: deviceId || persistentDeviceId(), signal })
  return completeLogin(tokens, { signal })
}
