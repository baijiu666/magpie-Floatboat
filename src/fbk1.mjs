// src/fbk1.mjs —— 官方客户端的 FBK1 加密鉴权
//
// 裸 `Bearer sk-` 能用，但网关会把请求当成非官方客户端，在回复末尾注入
// 「客户端即将停止维护」的提示。官方桌面端改为发
//   Authorization: Bearer fbk1.<header>.<encKey>.<iv>.<ciphertext>.<tag>
// token 里带 appVersion / email；实测同一条回复不再带维护提示。
//
// 流程（0.6.7 mainRuntime bundle）：
//   1. POST /api/desktop/key-encryption/public-key
//      body {email, platform, appVersion, timestamp, signature}
//      signature = HMAC-SHA256(secret, `${timestamp}:${email}:${platform}:${appVersion}`)
//   2. 响应是 AES-256-GCM 包着的 RSA 公钥（key 也是同一 HMAC 派生）
//   3. 每个请求用 RSA-OAEP(SHA-256) 包一个 32 字节 CEK，AES-256-GCM 加密 token
//   4. token 有效期 60 秒，公钥缓存到 expiresAt 前 2 分钟
//
// 任何一步失败都退回裸 Bearer —— FBK1 只影响维护提示，不该影响能不能聊天。

import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPublicKey,
  publicEncrypt,
  randomBytes,
  randomUUID,
} from "node:crypto"
import {
  CLIENT_VERSION,
  GATEWAY_BASE,
  KEY_ENCRYPTION_PATH,
  KEY_ENCRYPTION_SECRET,
  KEY_ENCRYPTION_TIMEOUT_MS,
} from "./config.mjs"
import { timeoutSignal } from "./http.mjs"

const TOKEN_TTL_SECONDS = 60
const PUBLIC_KEY_REFRESH_SKEW_SECONDS = 120

/** context → { kid, alg, enc, publicKeyPem, expiresAt } */
const publicKeyCache = new Map()
/** context → { promise, generation }；generation 让强制刷新能区分新旧任务 */
const publicKeyInflight = new Map()
/** context → 已作废旧任务的代数 */
const publicKeyGenerations = new Map()
/** context → 失败后的冷却截止时间（ms），避免公钥接口挂了时每个请求都等超时 */
const publicKeyCooldown = new Map()
const PUBLIC_KEY_FAILURE_COOLDOWN_MS = 60_000

function hmac(message) {
  return createHmac("sha256", KEY_ENCRYPTION_SECRET).update(message, "utf8").digest()
}

function base64url(value) {
  return Buffer.isBuffer(value)
    ? value.toString("base64url")
    : Buffer.from(String(value), "utf8").toString("base64url")
}

function originOf(endpoint) {
  try {
    return new URL(endpoint).origin
  } catch {
    return String(endpoint).replace(/\/+$/, "")
  }
}

function publicKeyContext({ endpoint, email, appVersion }) {
  return JSON.stringify([originOf(endpoint), email.trim().toLowerCase(), process.platform.toLowerCase(), appVersion])
}

function validatePublicKey(body, now = Math.floor(Date.now() / 1000)) {
  if (!body || typeof body !== "object") throw new Error("FBK1 公钥响应无效")
  if (typeof body.kid !== "string" || !body.kid) throw new Error("FBK1 公钥缺少 kid")
  if (body.alg !== "RSA-OAEP-256" || body.enc !== "A256GCM") throw new Error("FBK1 公钥算法不支持")
  if (typeof body.publicKeyPem !== "string" || !body.publicKeyPem.includes("BEGIN PUBLIC KEY")) {
    throw new Error("FBK1 公钥 PEM 无效")
  }
  // 只查开头不够：截断/乱码 PEM 也能通过 includes，后面 publicEncrypt 才炸
  try {
    createPublicKey(body.publicKeyPem)
  } catch {
    throw new Error("FBK1 公钥 PEM 无效")
  }
  if (!Number.isFinite(body.expiresAt) || body.expiresAt <= now) throw new Error("FBK1 公钥已过期")
  return {
    kid: body.kid,
    alg: body.alg,
    enc: body.enc,
    publicKeyPem: body.publicKeyPem,
    expiresAt: body.expiresAt,
  }
}

/** 解开公钥接口的 AES-GCM 信封 */
export function decryptPublicKeyResponse(envelope, canonical, now = Math.floor(Date.now() / 1000)) {
  if (!envelope || envelope.encrypted !== true || envelope.alg !== "A256GCM" || envelope.kdf !== "HMAC-SHA256") {
    throw new Error("FBK1 公钥响应使用了不支持的加密信封")
  }
  if (typeof envelope.ciphertext !== "string" || typeof envelope.nonce !== "string") {
    throw new Error("FBK1 公钥响应缺少密文")
  }

  const packed = Buffer.from(envelope.ciphertext, "base64url")
  if (packed.length <= 16) throw new Error("FBK1 公钥响应密文无效")
  const ciphertext = packed.subarray(0, packed.length - 16)
  const tag = packed.subarray(packed.length - 16)

  const key = hmac(`desktop-public-key-response:${canonical}`)
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.nonce, "base64url"))
  decipher.setAAD(Buffer.from(canonical, "utf8"))
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8")
  return validatePublicKey(JSON.parse(plaintext), now)
}

/** 取公钥（带缓存 / 并发合并）；force 只忽略旧任务，不复用它的结果 */
export async function getPublicKey({ endpoint, email, appVersion = CLIENT_VERSION, fetchImpl, signal, force = false } = {}) {
  const trimmedEmail = String(email ?? "").trim()
  if (!trimmedEmail) throw new Error("FBK1 需要账号邮箱")

  const context = publicKeyContext({ endpoint, email: trimmedEmail, appVersion })
  const now = Math.floor(Date.now() / 1000)
  const hit = publicKeyCache.get(context)
  if (!force && hit && hit.expiresAt > now + PUBLIC_KEY_REFRESH_SKEW_SECONDS) return hit

  if (!force && (publicKeyCooldown.get(context) ?? 0) > Date.now()) {
    throw new Error("FBK1 公钥接口刚刚失败，暂时回退裸 Bearer")
  }

  const pending = publicKeyInflight.get(context)
  const currentGeneration = publicKeyGenerations.get(context) ?? 1
  if (!force && pending) return pending.promise
  const generation = currentGeneration + (force ? 1 : 0)
  publicKeyGenerations.set(context, generation)

  const task = (async () => {
    const timestamp = Math.floor(Date.now() / 1000)
    const canonical = `${timestamp}:${trimmedEmail}:${process.platform.toLowerCase()}:${appVersion.trim()}`
    const body = {
      email: trimmedEmail,
      platform: process.platform,
      appVersion,
      timestamp,
      signature: hmac(canonical).toString("hex"),
    }

    const doFetch = fetchImpl ?? fetch
    const res = await doFetch(`${originOf(endpoint)}${KEY_ENCRYPTION_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: timeoutSignal(KEY_ENCRYPTION_TIMEOUT_MS, signal),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      throw new Error(`FBK1 公钥接口 ${res.status}${text ? `：${text.slice(0, 200)}` : ""}`)
    }

    const envelope = await res.json()
    const publicKey = decryptPublicKeyResponse(envelope, canonical)
    if (publicKeyGenerations.get(context) === generation) {
      publicKeyCache.set(context, publicKey)
      publicKeyCooldown.delete(context)
    }
    return publicKey
  })()
    .catch((e) => {
      // 用户取消不是接口故障：不要因此把 FBK1 冷却 60 秒。
      // 旧任务的结果也不能覆盖已作废旧任务之后的新一轮状态。
      if (e?.name !== "AbortError" && publicKeyGenerations.get(context) === generation) {
        publicKeyCooldown.set(context, Date.now() + PUBLIC_KEY_FAILURE_COOLDOWN_MS)
      }
      throw e
    })
    .finally(() => {
      if (publicKeyInflight.get(context)?.promise === task) publicKeyInflight.delete(context)
    })

  publicKeyInflight.set(context, { promise: task, generation })
  return task
}

/** 丢弃某个账号/端点缓存的公钥（401 时用） */
export function invalidatePublicKey({ endpoint, email, appVersion = CLIENT_VERSION } = {}) {
  if (!email) return
  const context = publicKeyContext({ endpoint, email, appVersion })
  publicKeyCache.delete(context)
  publicKeyInflight.delete(context)
  publicKeyCooldown.delete(context)
  publicKeyGenerations.set(context, (publicKeyGenerations.get(context) ?? 0) + 1)
}

/** 测试用：清空所有公钥缓存 */
export function resetFbk1Cache() {
  publicKeyCache.clear()
  publicKeyInflight.clear()
  publicKeyCooldown.clear()
  publicKeyGenerations.clear()
}

/**
 * 生成官方格式的 fbk1 token。
 * 结构：fbk1.<header>.<encKey>.<iv>.<ciphertext>.<tag>（JWE 紧凑序列化）
 */
export function buildFbk1Token({ rawApiKey, sessionId, email, appVersion = CLIENT_VERSION, publicKey, now = Date.now() }) {
  if (!publicKey?.publicKeyPem) throw new Error("FBK1 缺少公钥")
  const iat = Math.floor(now / 1000)
  const payload = {
    v: 1,
    rawApiKey,
    sessionId: sessionId || randomUUID(),
    appVersion,
    email,
    iat,
    exp: iat + TOKEN_TTL_SECONDS,
  }

  const header = base64url(
    JSON.stringify({ typ: "fbk1", alg: publicKey.alg, enc: publicKey.enc, kid: publicKey.kid }),
  )

  const cek = randomBytes(32)
  const encryptedKey = publicEncrypt(
    { key: publicKey.publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    cek,
  )

  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", cek, iv)
  cipher.setAAD(Buffer.from(header, "utf8"))
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()

  return `fbk1.${[header, base64url(encryptedKey), base64url(iv), base64url(ciphertext), base64url(tag)].join(".")}`
}

/**
 * 给一次网关请求挑 Authorization。
 *
 * 没邮箱 / 公钥接口失败时返回裸 `Bearer sk-`；拿到公钥时返回 FBK1。
 * 网关回 401 时调用方传 `force: true`，重新取公钥。
 */
export async function fbk1Authorization({
  endpoint = GATEWAY_BASE,
  rawApiKey,
  email,
  sessionId,
  appVersion = CLIENT_VERSION,
  fetchImpl,
  signal,
  force = false,
} = {}) {
  const fallback = { authorization: `Bearer ${rawApiKey}`, usesFbk1: false }
  const trimmedKey = String(rawApiKey ?? "").trim()
  const trimmedEmail = String(email ?? "").trim()
  if (!trimmedKey || !trimmedEmail) return fallback

  const options = { endpoint, email: trimmedEmail, appVersion, fetchImpl, signal, force }

  let publicKey
  try {
    publicKey = await getPublicKey(options)
  } catch {
    return fallback
  }

  try {
    const token = buildFbk1Token({
      rawApiKey: trimmedKey,
      sessionId,
      email: trimmedEmail,
      appVersion,
      publicKey,
    })
    return { authorization: `Bearer ${token}`, usesFbk1: true }
  } catch {
    // 缓存的公钥加密失败（PEM 损坏 / 算法不匹配）：丢掉缓存，下轮重取
    invalidatePublicKey(options)
    return fallback
  }
}

/** 从账号里找邮箱：登录时写入 metadata.email，老账号的 accountId / uid 本身就是邮箱 */
export function emailOfAuth(auth) {
  const metadataEmail = typeof auth?.metadata?.email === "string" ? auth.metadata.email.trim() : ""
  if (metadataEmail) return metadataEmail
  const candidates = [auth?.accountId, auth?.uid, auth?.email]
  for (const value of candidates) {
    const text = typeof value === "string" ? value.trim() : ""
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return text
  }
  return ""
}