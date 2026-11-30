// src/desktop-api.mjs —— floatboat.ai 的桌面端接口（账号 / token / newapi key / 积分）
//
// 全部经 app.asar 实测确认存在（0.6.7）：
//   POST /api/desktop/auth/exchange   {code, state, deviceId, codeVerifier?} → {access_token, refresh_token, expires_in, refresh_expires_in}
//   POST /api/desktop/auth/refresh    {refresh_token}                        → 同上
//   GET  /api/desktop/user/me                                               → 用户 + 积分余额
//   POST /api/desktop/newapi/key                                            → {api_key}（GET 会 405）
//   GET  /api/desktop/features/entitlements                                 → 会员权益
//   GET|POST /api/v1/users/me/newapi/signup-credits/claim                   → 查询/领取首日、次日积分
//
// ⚠ 响应外层包裹各接口不统一（有的直接给对象，有的套 data / user），一律用 unwrap 归一。

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import { WEB_BASE } from "./config.mjs"
import { ApiError, apiFetch, deepFind, numberOrNull } from "./http.mjs"

const DEVICE_ID_FILE = join(homedir(), ".config", "magpie", "floatboat-device.json")
const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/iu

/** 剥掉 {code,message,data} / {success,data} 这类外层 */
export function unwrap(body) {
  if (!body || typeof body !== "object") return body
  if (body.data && typeof body.data === "object" && !Array.isArray(body.data)) return body.data
  return body
}

/** 本机设备 id：首次生成后写入用户配置目录，之后复用（客户端也是这么上报的） */
export function persistentDeviceId(file = DEVICE_ID_FILE) {
  try {
    const saved = JSON.parse(readFileSync(file, "utf8"))
    const value = String(saved?.deviceId ?? "").trim()
    if (DEVICE_ID_PATTERN.test(value)) return value
  } catch {}

  const created = `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ deviceId: created }), "utf8")
  } catch {}
  return created
}

function hex(length) {
  return Array.from({ length }, () => Math.floor(Math.random() * 16).toString(16)).join("")
}

function tokensOf(raw) {
  const body = unwrap(raw)
  const accessToken = body?.access_token ?? body?.accessToken
  const refreshToken = body?.refresh_token ?? body?.refreshToken
  const expiresIn = Number(body?.expires_in ?? body?.expiresIn ?? 0)
  if (!accessToken || !refreshToken) {
    throw new ApiError(502, "bad_response", "上游 token 响应无效（缺 access_token / refresh_token）", raw)
  }
  return { accessToken, refreshToken, expiresIn }
}

/** 一次性凭据换 token：不重试，避免 5xx 后把已经消费掉的 code/refresh 再打一遍 */
async function postTokens(path, json, signal) {
  const raw = await apiFetch(`${WEB_BASE}${path}`, {
    method: "POST",
    json,
    signal,
    timeoutMs: 30_000,
    retries: 0,
  })
  return tokensOf(raw)
}

/** 授权码换 token */
export async function exchangeCode({ code, state, deviceId, signal }) {
  return postTokens("/api/desktop/auth/exchange", { code, state, deviceId: deviceId ?? null }, signal)
}

/** refresh_token 换新 access_token */
export async function refreshTokens({ refreshToken, signal }) {
  return postTokens("/api/desktop/auth/refresh", { refresh_token: refreshToken }, signal)
}

/**
 * 当前用户 + 积分余额
 *
 * 实测（2026-11-20，本机账号 account-1）：user/me 返回 data 下
 *   id / name / email / image / isAdmin / canUseUnlimitedMode / newapiUserId
 *   credits {state, remainingCredits, canUseUnlimitedMode, source:"newapi", refreshedAt}
 *   billing {hasActiveSubscription, membershipLevel, planCode, expiresAt, ...}
 * 积分就是 New API 的 quota（credits.source="newapi"）。
 */
export async function fetchUser(accessToken, { signal } = {}) {
  const raw = await apiFetch(`${WEB_BASE}/api/desktop/user/me`, { token: accessToken, signal })
  const body = unwrap(raw)
  const user = body?.user ?? body

  const id = String(user?.id ?? user?.userId ?? "").trim()
  const email = typeof user?.email === "string" ? user.email : ""
  const name = typeof user?.name === "string" ? user.name : typeof user?.nickname === "string" ? user.nickname : ""

  const creditsObj = body?.credits ?? deepFind(body, "credits") ?? null
  const billing = body?.billing ?? deepFind(body, "billing") ?? null

  return {
    id,
    email,
    name,
    credits: numberOrNull(creditsObj?.remainingCredits),
    hasActiveSubscription: billing?.hasActiveSubscription === true,
    membershipLevel: typeof billing?.membershipLevel === "string" ? billing.membershipLevel : null,
  }
}

/** 取模型网关的 sk- key */
export async function fetchNewApiKey(accessToken, { signal } = {}) {
  // ⚠ 这个端点是 POST（GET 会 405）—— 实测 2026-11-20
  const raw = await apiFetch(`${WEB_BASE}/api/desktop/newapi/key`, {
    method: "POST",
    json: {},
    token: accessToken,
    signal,
    retries: 0,
  })
  const key = extractApiKey(raw)
  if (!key) {
    throw new ApiError(502, "bad_response", "上游没有返回 api_key（账号可能未开通模型网关）", raw)
  }
  return key
}

function extractApiKey(raw) {
  const body = unwrap(raw)
  const candidates = [body?.api_key, body?.apiKey, body?.key, deepFind(raw, "api_key"), deepFind(raw, "apiKey")]
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim()
  }
  return null
}
