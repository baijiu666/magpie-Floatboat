// src/bulk-import.mjs —— 批量账号文件解析
//
// 支持混排：
//   · JSON 数组 / {accounts:[]} / JSONL / 单个对象
//   · 每行 aoe://…?code=&state= 或 https://floatboat.ai/…?code=&state=
//   · 每行 sk-…
//   · 每行 access|refresh
//
// 纯解析，不发请求；去重按 code / access / apiKey。

import { parseCallback } from "./browser-login.mjs"

function entryOf(obj) {
  if (!obj || typeof obj !== "object") return null
  const access = String(obj.access ?? obj.accessToken ?? obj.access_token ?? "").trim()
  const refresh = String(obj.refresh ?? obj.refreshToken ?? obj.refresh_token ?? "").trim()
  const apiKey = String(obj.apiKey ?? obj.api_key ?? obj.key ?? "").trim()
  const code = String(obj.code ?? "").trim()
  const state = String(obj.state ?? "").trim()
  if (!access && !refresh && !apiKey && !code) return null
  return { access, refresh, apiKey, code, state }
}

/** 单行解析；认不出来返回 null */
export function parseCredentialLine(line) {
  const text = String(line ?? "").trim()
  if (!text || text.startsWith("#") || text.startsWith("//")) return null

  if (/^(aoe|dsagent):\/\//i.test(text) || /[?&]code=/.test(text)) {
    const hit = parseCallback(text)
    if (hit?.code) return { access: "", refresh: "", apiKey: "", code: hit.code, state: hit.state || "" }
  }

  if (/^sk-[A-Za-z0-9._~-]+$/.test(text)) {
    return { access: "", refresh: "", apiKey: text, code: "", state: "" }
  }

  if (text.startsWith("{") && text.endsWith("}")) {
    try {
      return entryOf(JSON.parse(text))
    } catch {
      return null
    }
  }

  if (text.split("|").length === 2 && !/\s/.test(text)) {
    const [access, refresh = ""] = text.split("|").map((part) => part.trim())
    if (access) return { access, refresh, apiKey: "", code: "", state: "" }
  }

  return null
}

/**
 * @param {string|string[]} input
 * @returns {{entries: Array<object>, errors: Array<{line:number, reason:string}>}}
 */
export function parseCredentialBlob(input) {
  const texts = Array.isArray(input) ? input : [input]
  const entries = []
  const errors = []
  let lineNo = 0

  for (const text of texts) {
    lineNo = 0
    const body = String(text ?? "").replace(/^\uFEFF/, "").trim()
    if (!body) continue

    if (body.startsWith("[") || body.startsWith("{")) {
      try {
        const data = JSON.parse(body)
        const list = Array.isArray(data) ? data : Array.isArray(data?.accounts) ? data.accounts : null
        if (list) {
          list.forEach((item, index) => {
            const entry = entryOf(item)
            if (entry) entries.push(entry)
            else errors.push({ line: index + 1, reason: "缺少 access / refresh / apiKey / code" })
          })
          continue
        }
        const single = entryOf(data)
        if (single) {
          entries.push(single)
          continue
        }
      } catch {
        // JSONL：按行继续
      }
    }

    for (const line of body.split(/\r?\n/)) {
      lineNo++
      if (!line.trim() || line.trim().startsWith("#") || line.trim().startsWith("//")) continue
      const entry = parseCredentialLine(line)
      if (entry) entries.push(entry)
      else errors.push({ line: lineNo, reason: "无法识别的行" })
    }
  }

  // 同一个账号可能分几行写（access|refresh 一行、sk- 一行）：任意字段相同就合并缺字段。
  const byField = { code: new Map(), access: new Map(), refresh: new Map(), apiKey: new Map() }
  const unique = []
  for (const entry of entries) {
    let existing = null
    for (const field of ["code", "access", "refresh", "apiKey"]) {
      if (entry[field]) {
        existing = byField[field].get(entry[field]) ?? null
        if (existing) break
      }
    }
    if (!existing) {
      existing = { ...entry }
      unique.push(existing)
      for (const field of ["code", "access", "refresh", "apiKey"]) {
        if (existing[field]) byField[field].set(existing[field], existing)
      }
    } else {
      for (const field of ["code", "access", "refresh", "apiKey", "state"]) {
        if (!existing[field] && entry[field]) {
          existing[field] = entry[field]
          if (field !== "state") byField[field].set(entry[field], existing)
        }
      }
    }
  }

  return { entries: unique, errors }
}

/** 有并发上限的 map；顺序与输入一致，单项失败不影响其它 */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  const width = Math.max(1, Math.min(Math.trunc(Number(limit)) || 1, items.length))
  const workers = new Array(width).fill(0).map(async () => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      out[index] = await fn(items[index], index)
    }
  })
  await Promise.all(workers)
  return out
}