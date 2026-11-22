// src/bulk-import.mjs —— 批量账号解析
//
// 目标：宿主的「导入账号」一次给多份文件内容（texts 数组），这里把它们统一解析成
// 凭据条目，再并发换 token，一次登录多个账号。支持的输入形状（可混排）：
//
//   1. JSON 数组：[{"access":"…","refresh":"…","apiKey":"sk-…","label":"a@x.com"}]
//   2. JSON 对象：{"accounts":[…]}（同上元素）
//   3. JSONL：一行一个对象
//   4. 回调链接：aoe://auth/callback?code=…&state=… 或 https://floatboat.ai/…?code=…&state=…
//   5. 只有网关 key：sk-…
//   6. access|refresh：竖线分隔的两段（无空格）
//
// 解析是纯函数，不发请求；换取 token / 校验在调用方并发做。

const SK_RE = /^sk-[A-Za-z0-9._~-]+$/

function toEntry(obj, raw) {
  if (!obj || typeof obj !== "object") return null
  const access = String(obj.access ?? obj.accessToken ?? obj.access_token ?? "").trim()
  const refresh = String(obj.refresh ?? obj.refreshToken ?? obj.refresh_token ?? "").trim()
  const apiKey = String(obj.apiKey ?? obj.api_key ?? obj.key ?? "").trim()
  const label = String(obj.label ?? obj.email ?? obj.name ?? "").trim()
  if (!access && !refresh && !apiKey) return null
  return { access, refresh, apiKey, label, raw }
}

/** 单行解析；认不出来返回 null */
export function parseCredentialLine(line) {
  const text = String(line ?? "").trim()
  if (!text || text.startsWith("#") || text.startsWith("//")) return null

  // 回调链接（深链或 https 都认；只要带 code）
  if (/^(aoe|dsagent):\/\//i.test(text) || /[?&]code=/.test(text)) {
    try {
      const url = new URL(text)
      const code = url.searchParams.get("code")
      if (code) {
        return {
          access: "",
          refresh: "",
          apiKey: "",
          label: "",
          code,
          state: url.searchParams.get("state") ?? "",
          raw: text,
        }
      }
    } catch {
      const m = /[?&]code=([^&#\s]+)/.exec(text)
      if (m) {
        const s = /[?&]state=([^&#\s]+)/.exec(text)
        return {
          access: "",
          refresh: "",
          apiKey: "",
          label: "",
          code: decodeURIComponent(m[1]),
          state: s ? decodeURIComponent(s[1]) : "",
          raw: text,
        }
      }
    }
    return null
  }

  // 只有 sk- key
  if (SK_RE.test(text)) {
    return { access: "", refresh: "", apiKey: text, label: "", raw: text }
  }

  // access|refresh
  if (text.includes("|") && !text.includes(" ")) {
    const [a, r] = text.split("|").map((x) => x.trim())
    if (a) return { access: a, refresh: r || "", apiKey: "", label: "", raw: text }
  }

  // 单行 JSON 对象
  if (text.startsWith("{") && text.endsWith("}")) {
    try {
      return toEntry(JSON.parse(text), text)
    } catch {
      return null
    }
  }

  return null
}

/**
 * 解析一份或多份文本。
 * @param {string|string[]} input
 * @returns {{entries: Array<object>, errors: Array<{line:number, reason:string, raw:string}>}}
 */
export function parseCredentialBlob(input) {
  const texts = Array.isArray(input) ? input : [input]
  const entries = []
  const errors = []
  let lineNo = 0

  for (const text of texts) {
    const body = String(text ?? "").replace(/^\uFEFF/, "").trim()
    if (!body) continue

    // 整份 JSON（数组或 {accounts:[]}）
    if (body.startsWith("[") || body.startsWith("{")) {
      try {
        const data = JSON.parse(body)
        const list = Array.isArray(data) ? data : Array.isArray(data?.accounts) ? data.accounts : null
        if (list) {
          list.forEach((item, i) => {
            const e = toEntry(item, JSON.stringify(item))
            if (e) entries.push(e)
            else errors.push({ line: i + 1, reason: "缺少 access / refresh / apiKey", raw: String(item) })
          })
          continue
        }
        // 单个对象
        const single = toEntry(data, body)
        if (single) {
          entries.push(single)
          continue
        }
      } catch {
        // 不是整体 JSON：按行继续（JSONL 等）
      }
    }

    for (const line of body.split(/\r?\n/)) {
      lineNo++
      const t = line.trim()
      if (!t || t.startsWith("#") || t.startsWith("//")) continue
      const e = parseCredentialLine(t)
      if (e) entries.push(e)
      else errors.push({ line: lineNo, reason: "无法识别的行", raw: t.slice(0, 120) })
    }
  }

  // 按内容去重（同一条凭据/同一条回调不重复导入）
  const seen = new Set()
  const unique = []
  for (const e of entries) {
    const key = e.code ? `code:${e.code}` : e.access ? `a:${e.access}` : `k:${e.apiKey}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(e)
  }

  return { entries: unique, errors }
}

/**
 * 有并发上限的 map；顺序与输入一致，单项失败不影响其它。
 * @template T,R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item:T, index:number)=>Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  const workers = new Array(Math.max(1, Math.min(limit, items.length))).fill(0).map(async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return out
}
