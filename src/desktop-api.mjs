import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import { WEB_BASE } from "./config.mjs"
import { ApiError, apiFetch, deepFind, numberOrNull } from "./http.mjs"

const DEVICE_ID_FILE = join(homedir(), ".config", "magpie", "floatboat-device.json")
const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/iu

export function unwrap(body) {
  if (!body || typeof body !== "object") return body
  if (body.data && typeof body.data === "object" && !Array.isArray(body.data)) return body.data
  return body
}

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

export async function exchangeCode({ code, state, deviceId, signal }) {
  return postTokens("/api/desktop/auth/exchange", { code, state, deviceId: deviceId ?? null }, signal)
}

export async function refreshTokens({ refreshToken, signal }) {
  return postTokens("/api/desktop/auth/refresh", { refresh_token: refreshToken }, signal)
}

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

export async function fetchNewApiKey(accessToken, { signal } = {}) {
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
