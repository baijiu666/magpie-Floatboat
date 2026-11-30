// 模型网关（New API）侧的转发与 sk- key 管理。网关事实见 docs/api-map.md。

import { randomUUID } from "node:crypto"
import { CHAT_TIMEOUT_MS, GATEWAY_BASE, KEY_TTL_MS, USER_AGENT } from "./config.mjs"
import { fetchNewApiKey } from "./desktop-api.mjs"
import { tokenOf } from "./auth.mjs"
import { emailOfAuth, fbk1Authorization } from "./fbk1.mjs"
import { errorResponse, errorText, jsonResponse, redact, timeoutSignal } from "./http.mjs"

/** uid → { key, at, source } */
const keyCache = new Map()
/** 同账号并发 401 只换一次 key。 */
const keyInflight = new Map()
/** uid → key 刷新代际；旧任务不能覆盖新 key。 */
const keyGenerations = new Map()

/** uid → FBK1 禁用截止时间。 */
const fbk1Off = new Map()
const FBK1_OFF_MS = 5 * 60_000

/** uid → 稳定的会话 id（官方 token 里的 sessionId）。 */
const sessionIds = new Map()

function sessionIdOf(auth) {
  const key = cacheKeyOf(auth)
  let id = sessionIds.get(key)
  if (!id) {
    id = randomUUID()
    sessionIds.set(key, id)
  }
  return id
}

function fbk1Allowed(auth) {
  const key = cacheKeyOf(auth)
  const until = fbk1Off.get(key)
  if (!until) return true
  if (until > Date.now()) return false
  fbk1Off.delete(key)
  return true
}

/** 重试前放掉上一条响应体，别让 undici 占着连接。 */
async function discardResponse(res) {
  try {
    await res.body?.cancel()
  } catch {}
}

/** 缓存键：uid 优先，其次 accountId。 */
function cacheKeyOf(auth) {
  return String(auth?.uid || auth?.accountId || "default")
}

/** 从 auth 里取登录时抓到的 key。 */
export function keyFromAuth(auth) {
  const k = auth?.metadata?.newapiKey
  return typeof k === "string" && k.trim() ? k.trim() : ""
}

export function invalidateKey(uid) {
  if (uid) {
    keyCache.delete(String(uid))
    keyInflight.delete(String(uid))
    keyGenerations.set(String(uid), (keyGenerations.get(String(uid)) ?? 0) + 1)
  }
}

/** 拿到可用的 sk- key：metadata → 内存缓存 → 向业务后端现取。 */
export async function ensureNewApiKey(auth, { force = false, signal } = {}) {
  const uid = cacheKeyOf(auth)
  const token = tokenOf(auth)

  if (!force) {
    // 401 重取后内存缓存里是新的，metadata 里可能还是旧的：缓存优先
    const hit = keyCache.get(uid)
    if (hit && Date.now() - hit.at < KEY_TTL_MS) return hit.key

    const fromAuth = keyFromAuth(auth)
    if (fromAuth && !token) return fromAuth
    if (fromAuth && !hit) {
      keyCache.set(uid, { key: fromAuth, at: Date.now(), source: "metadata" })
      return fromAuth
    }
    if (fromAuth && hit.source === "metadata") {
      if (hit.key !== fromAuth) {
        keyCache.set(uid, { key: fromAuth, at: Date.now(), source: "metadata" })
        return fromAuth
      }
    }
  }

  if (!token) {
    throw Object.assign(new Error("Floatboat 未登录：拿不到模型网关的 key"), {
      status: 401,
      code: "sign_in_required",
    })
  }

  const running = keyInflight.get(uid)
  if (running) {
    keyCache.delete(uid)
    return running
  }
  const generation = keyGenerations.get(uid) ?? 0
  const task = fetchNewApiKey(token, { signal }).then((key) => {
    if ((keyGenerations.get(uid) ?? 0) === generation) keyCache.set(uid, { key, at: Date.now(), source: "fetched" })
    return key
  })
  keyInflight.set(uid, task)
  try {
    return await task
  } finally {
    if (keyInflight.get(uid) === task) keyInflight.delete(uid)
  }
}

/**
 * 转发一次聊天请求。
 */
export async function forwardChat({ path, method, body, headers, auth, getAuth, signal }) {
  const target = `${GATEWAY_BASE}${path}`
  const combined = timeoutSignal(CHAT_TIMEOUT_MS, signal)

  // 账号快照可能在 401 后更新，send() 始终用最新一份。
  let currentAuth = auth
  const isAuthFailure = (r) => r.status === 401 || r.status === 403

  const send = async (key, { forceFbk1 = false, useFbk1 = true } = {}) => {
    const h = new Headers()
    // 透传 accept（决定 SSE / JSON）与 anthropic 版本头。
    for (const name of ["accept", "content-type", "anthropic-version", "anthropic-beta"]) {
      const v = headers?.get?.(name)
      if (v) h.set(name, v)
    }
    h.set("accept", h.get("accept") || "text/event-stream")
    h.set("content-type", "application/json")
    h.set("user-agent", USER_AGENT)

    // 官方客户端发 FBK1；没邮箱或公钥接口失败时回退裸 Bearer。
    const allowFbk1 = useFbk1 && fbk1Allowed(currentAuth)
    const authz = await fbk1Authorization({
      endpoint: GATEWAY_BASE,
      rawApiKey: key,
      email: allowFbk1 ? emailOfAuth(currentAuth) : "",
      sessionId: sessionIdOf(currentAuth),
      fetchImpl: fetch,
      signal: combined,
      force: forceFbk1,
    })
    h.set("authorization", authz.authorization)

    const res = await fetch(target, { method, headers: h, body, signal: combined })
    return { res, authz }
  }

  let key = await ensureNewApiKey(auth, { signal: combined })
  let { res, authz } = await send(key)

  const retryWithBareBearer = async () => {
    if (!isAuthFailure(res) || !authz.usesFbk1) return false
    await discardResponse(res)
    ;({ res, authz } = await send(key, { useFbk1: false }))
    if (isAuthFailure(res)) return false
    fbk1Off.set(cacheKeyOf(currentAuth), Date.now() + FBK1_OFF_MS)
    return true
  }

  // 401 也可能只是 FBK1 token / 公钥失效：先强制重取公钥再试。
  if (isAuthFailure(res) && authz.usesFbk1) {
    await discardResponse(res)
    ;({ res, authz } = await send(key, { forceFbk1: true }))
  }

  // 两次 FBK1 都 401：用同一把 key 走裸 Bearer，确认是不是 FBK1 的问题。
  if (await retryWithBareBearer()) return res

  if (isAuthFailure(res)) {
    // key 被换掉 / 过期：换一次账号快照，重取 key，再试一次。
    await discardResponse(res)
    const fresh = getAuth ? await getAuth().catch(() => null) : null
    const effective = fresh ?? auth
    currentAuth = effective
    invalidateKey(effective?.uid || effective?.accountId || auth?.uid || auth?.accountId)
    try {
      key = await ensureNewApiKey(
        { ...effective, metadata: { ...(effective?.metadata || {}), newapiKey: "" } },
        { force: true, signal: combined },
      )
    } catch (e) {
      const expired = e?.status === 400 || e?.status === 401 || e?.status === 403
      const status = expired ? 401 : e?.status || 502
      return errorResponse(
        status,
        `模型网关鉴权失败，且无法重取 key：${redact(errorText(e))}`,
        expired ? "authentication_error" : "upstream_error",
        expired ? "sign_in_required" : e?.code || "key_refresh_failed",
        expired ? { "x-magpie-sign-in": "expired" } : {},
      )
    }
    // 重试请求的错误保持原始取消/网络分类。
    ;({ res, authz } = await send(key))
    // 新 key 仍被 FBK1 拒、但裸 Bearer 能用：临时关掉 FBK1。
    await retryWithBareBearer()
  }

  if (res.status === 401) {
    const text = await res.text().catch(() => "")
    return errorResponse(
      401,
      `模型网关拒绝了这个 key：${redact(text.slice(0, 200))}`,
      "authentication_error",
      "sign_in_required",
      { "x-magpie-sign-in": "expired" },
    )
  }

  // 其余状态原样透传：网关错误体本身就是标准 OpenAI 形状。
  return res
}

/** 给 GET /models 用。 */
export function modelsResponse(table) {
  const data = Object.values(table).map((m) => ({
    id: m.id,
    object: "model",
    created: 0,
    owned_by: "floatboat",
    name: m.name,
  }))
  return jsonResponse({ object: "list", data }, 200, { "content-type": "application/json; charset=utf-8" })
}
