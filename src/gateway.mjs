// src/gateway.mjs —— 模型网关（New API）侧的转发与 sk- key 管理
//
// 网关是标准 New API：OpenAI 协议 /v1/chat/completions + Anthropic 协议 /v1/messages。
// 鉴权用 /api/desktop/newapi/key 发的 sk- key（不是 floatboat 的 accessToken）。
//
// 这个模块只做两件事：
//   1. sk- key 的取用与失效重取（内存缓存 + auth.metadata 双份，换进程也不至于打空）；
//   2. 把宿主的请求原样转给网关，SSE 直接透传，401 时换一次 key 再重试一次。

import { CHAT_RETRIES, CHAT_RETRY_BASE_MS, CHAT_TIMEOUT_MS, DEBUG, DEBUG_LOG_FILE, GATEWAY_BASE, KEY_TTL_MS, USER_AGENT } from "./config.mjs"
import { appendFileSync, statSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { fetchNewApiKey } from "./desktop-api.mjs"
import { tokenOf } from "./auth.mjs"
import { errorResponse, errorText, jsonResponse, timeoutSignal } from "./http.mjs"

/** uid → { key, at } */
const keyCache = new Map()

/**
 * 给上游请求补一个稳定的 prompt_cache_key。
 *
 * 上游按 prompt 前缀缓存，命中部分按 input_cache_read 计费（实测 1/50 价，cached_tokens 155264/155332）。
 * 但 dsh 只在 api.openai.com 或显式 cacheRetention=long 时才发这个字段，走 magpie 永远不带 →
 * 每一轮都全价重算，免费额度被烧干后必然 402。
 *
 * key 取「会话前缀的身份」：system + 第一条 user。同一个会话每轮都算出同一个 key，
 * 不同会话算出不同的 key，互不污染缓存。上游不认识这个字段时忽略，不会造成 400。
 */
export function cacheKeyFor(body) {
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    return ""
  }
  if (!parsed || typeof parsed !== "object") return ""
  if (typeof parsed.prompt_cache_key === "string" && parsed.prompt_cache_key) return ""
  const msgs = Array.isArray(parsed.messages) ? parsed.messages : []
  let seed = ""
  let sawUser = false
  for (const m of msgs) {
    const role = m?.role
    if (role !== "system" && role !== "developer" && role !== "user") continue
    if (role === "user") {
      if (sawUser) continue
      sawUser = true
    }
    const c = m?.content
    const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (typeof p?.text === "string" ? p.text : "")).join("") : ""
    seed += `${role}:${text}\n`
    if (sawUser) break
  }
  if (!seed) return ""
  return `fbc-${createHash("sha1").update(seed.slice(0, 4000)).digest("hex").slice(0, 24)}`
}

/** 需要时把 prompt_cache_key 写进 body；返回可直接发出去的 body。客户端自带的不覆盖。 */
export function withCacheKey(body) {
  const key = cacheKeyFor(body)
  if (!key) return body
  try {
    const parsed = JSON.parse(body)
    parsed.prompt_cache_key = key
    return JSON.stringify(parsed)
  } catch {
    return body
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 502 / 503 / 504：上游过饱和，不是这条账号的错，重试有意义 */
const BUSY_STATUS = new Set([502, 503, 504])

/** 退避：优先听 Retry-After（上限 15s），否则基数翻倍并加 0~250ms 抖动 */
function retryDelay(res, attempt) {
  const ra = Number(res?.headers?.get?.("retry-after"))
  if (Number.isFinite(ra) && ra > 0) return Math.min(ra * 1000, 15_000)
  return CHAT_RETRY_BASE_MS * 2 ** attempt + Math.floor(Math.random() * 250)
}

/** 把上游的原始错误体写进日志（只记错误体，不记请求正文） */
async function logUpstream(kind, res, attempt) {
  if (!DEBUG && !BUSY_STATUS.has(res.status)) return
  try {
    const text = await res.clone().text()
    const line = `${new Date().toISOString()} upstream ${kind} status=${res.status} attempt=${attempt} body=${String(text).slice(0, 500)}\n`
    appendFileSync(DEBUG_LOG_FILE, line)
  } catch {}
}

/**
 * 4xx 留证：上游说「invalid request」时，只有请求体的结构摘要能说明是哪一部分不合它的规矩。
 * 只记形状（keys / model / max_tokens / reasoning_effort / tools 名 / 消息角色序列），不记正文。
 */
async function logRequest(kind, status, raw) {
  try {
    const parsed = JSON.parse(raw)
    const msgs = Array.isArray(parsed.messages) ? parsed.messages : []
    const bits = [`status=${status}`, `model=${parsed.model ?? "-"}`, `max_tokens=${parsed.max_tokens ?? parsed.max_completion_tokens ?? "-"}`]
    bits.push(`chars=${raw.length}`, `messages=${msgs.length}`)
    bits.push(`roles=${msgs.map((m) => m?.role ?? "?").join(",").slice(0, 400)}`)
    const images = msgs.reduce((n, m) => n + (Array.isArray(m?.content) ? m.content.filter((p) => p?.type === "image_url" || p?.type === "image").length : 0), 0)
    if (images) bits.push(`images=${images}`)
    if (parsed.reasoning_effort) bits.push(`reasoning_effort=${parsed.reasoning_effort}`)
    if (parsed.tool_choice) bits.push(`tool_choice=${JSON.stringify(parsed.tool_choice)}`)
    const tools = Array.isArray(parsed.tools) ? parsed.tools.map((t) => t?.function?.name ?? t?.name ?? "?").join(",") : ""
    if (tools) bits.push(`tools=${tools.slice(0, 200)}`)
    bits.push(`keys=${Object.keys(parsed).join(",")}`)
    appendFileSync(DEBUG_LOG_FILE, `${new Date().toISOString()} ${kind} ${bits.join(" ")}\n`)
  } catch {}
}

/** 缓存键：uid 优先，其次 accountId（和 invalidateKey 的入参保持一致） */
function cacheKeyOf(auth) {
  return String(auth?.uid || auth?.accountId || "default")
}

/** 从 auth 里取已有 key（登录时抓到的存在 metadata 里） */
export function keyFromAuth(auth) {
  const k = auth?.metadata?.newapiKey
  return typeof k === "string" && k.trim() ? k.trim() : ""
}

export function invalidateKey(uid) {
  if (uid) keyCache.delete(String(uid))
}

/**
 * 拿到可用的 sk- key：metadata → 内存缓存 → 向业务后端现取。
 * @returns {Promise<string>}
 */
export async function ensureNewApiKey(auth, { force = false } = {}) {
  const uid = cacheKeyOf(auth)
  const token = tokenOf(auth)

  if (!force) {
    // 401 重取后内存缓存里是新的，metadata 里可能还是旧的：缓存优先
    const hit = keyCache.get(uid)
    if (hit && Date.now() - hit.at < KEY_TTL_MS) return hit.key

    const fromAuth = keyFromAuth(auth)
    if (fromAuth) return fromAuth
  }

  if (!token) {
    throw Object.assign(new Error("Floatboat 未登录：拿不到模型网关的 key"), {
      status: 401,
      code: "sign_in_required",
    })
  }

  const key = await fetchNewApiKey(token)
  keyCache.set(uid, { key, at: Date.now() })
  return key
}

/**
 * 转发一次聊天请求。
 *
 * @param {object} o
 * @param {string} o.path 形如 /chat/completions
 * @param {string} o.method
 * @param {string} o.body 已改好 model 的 JSON 字符串
 * @param {Headers} o.headers 宿主给的（Accept / 其它头，透传给上游）
 * @param {object} o.auth
 * @param {() => Promise<object>} [o.getAuth] 401 时用它拿最新账号
 * @param {AbortSignal} [o.signal]
 * @returns {Promise<Response>}
 */
export async function forwardChat({ path, method, body, headers, auth, getAuth, signal }) {
  const target = `${GATEWAY_BASE}${path}`
  const combined = timeoutSignal(CHAT_TIMEOUT_MS, signal)
  // 上游按 prompt 前缀缓存；宿主不发这个字段（只在 api.openai.com 才发），这里补上
  const outgoing = withCacheKey(body)

  const send = async (key) => {
    const h = new Headers()
    // 透传能透的：accept（决定 SSE / JSON）、anthropic 版本头等
    for (const name of ["accept", "content-type", "anthropic-version", "anthropic-beta"]) {
      const v = headers?.get?.(name)
      if (v) h.set(name, v)
    }
    h.set("accept", h.get("accept") || "text/event-stream")
    h.set("content-type", "application/json")
    h.set("authorization", `Bearer ${key}`)
    h.set("user-agent", USER_AGENT)
    return fetch(target, { method, headers: h, body: outgoing, signal: combined })
  }

  let key = await ensureNewApiKey(auth)
  let res = await send(key)

  if (res.status === 401 || res.status === 403) {
    // key 被换掉 / 过期：换一次账号快照，重取 key，再试一次
    const fresh = getAuth ? await getAuth().catch(() => null) : null
    const effective = fresh ?? auth
    invalidateKey(effective?.uid || effective?.accountId || auth?.uid || auth?.accountId)
    try {
      key = await ensureNewApiKey({ ...effective, metadata: { ...(effective?.metadata || {}), newapiKey: "" } }, { force: true })
      res = await send(key)
    } catch (e) {
      return errorResponse(
        401,
        `模型网关鉴权失败，且无法重取 key：${errorText(e)}`,
        "authentication_error",
        "sign_in_required",
      )
    }
  }

  if (res.status === 401) {
    const text = await res.text().catch(() => "")
    return errorResponse(
      401,
      `模型网关拒绝了这个 key：${text.slice(0, 200)}`,
      "authentication_error",
      "sign_in_required",
      { "x-magpie-sign-in": "expired" },
    )
  }

  // 502/503/504：通道过饱和，不是这条账号的错。退避重试，每次重试前向宿主要一份新账号快照，
  // 让 magpie 的轮换把这次重试打到另一个账号/另一把 key 上。默认 CHAT_RETRIES=0（见 config.mjs）。
  for (let attempt = 0; BUSY_STATUS.has(res.status) && attempt < CHAT_RETRIES; attempt++) {
    await logUpstream("busy", res, attempt)
    const wait = retryDelay(res, attempt)
    try {
      await res.body?.cancel?.()
    } catch {}
    await sleep(wait)
    const fresh = getAuth ? await getAuth().catch(() => null) : null
    if (fresh) {
      auth = fresh
      try {
        key = await ensureNewApiKey({ ...fresh, metadata: { ...(fresh?.metadata || {}), newapiKey: "" } })
      } catch {}
    }
    res = await send(key)
  }
  await logUpstream("final", res, CHAT_RETRIES)

  // 402：newapi 按「prompt + max_tokens 的上限成本」预授权，余额不够就整条拒绝。
  // 不同账号剩余积分不同，先换一个账号重试一次，仍失败才报死。
  let quotaRetried = false
  if (res.status === 402) {
    quotaRetried = true
    try {
      await res.body?.cancel?.()
    } catch {}
    const fresh = getAuth ? await getAuth().catch(() => null) : null
    if (fresh) {
      auth = fresh
      try {
        key = await ensureNewApiKey({ ...fresh, metadata: { ...(fresh?.metadata || {}), newapiKey: "" } })
      } catch {}
      res = await send(key)
    }
  }

  if (res.status >= 400) await logRequest("resp", res.status, body)

  if (res.status === 402) {
    const chars = body?.length ?? 0
    const approxTokens = Math.ceil(chars / 1.15)
    return errorResponse(
      402,
      `Floatboat 免费池余额不足（402 credits_exhausted）。这次请求 ${chars} 字符 ≈ ${approxTokens} token，` +
        `预扣按 prompt + max_tokens 算，池里账号剩余积分不够这一笔${quotaRetried ? "（已换过一个账号重试）" : ""}。` +
        `实测同一批账号：13.9 万 token(16 万字符) 过、17.4 万 token(20 万字符) 过、20.9 万 token(24 万字符) 已被 402 拒；` +
        `跨过这条线不是模型上下文上限，是免费积分不够预扣。三条可执行的走法：` +
        `①这一轮先 /compact 把会话压到 17 万 token 以内；` +
        `②换 1M 窗口的通道继续同一个 deepseek-v4.1-flash；` +
        `③在 magpie 账号页领取当日积分再试。`,
      "insufficient_quota_error",
      "credits_exhausted",
    )
  }

  // 其余状态原样透传：网关的错误体本身就是标准 OpenAI 形状，改它只会丢信息
  return res
}

/** 给 GET /models 用（宿主偶尔会探） */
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
