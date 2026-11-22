// src/cache-key.mjs —— 稳定的 prompt 前缀缓存 key

import { createHash } from "node:crypto"

/**
 * 用「model + system/developer + 第一条 user」算一个稳定 key。
 * 同一会话每轮相同，不同会话不同；客户端已经带了 prompt_cache_key 就不覆盖。
 *
 * @param {object} parsed 已解析的 chat/completions 请求体
 * @returns {string} `fbc-<sha1:24>`，算不出来返回空串
 */
export function promptCacheKey(parsed) {
  if (!parsed || typeof parsed !== "object") return ""
  if (typeof parsed.prompt_cache_key === "string" && parsed.prompt_cache_key) return ""

  const messages = Array.isArray(parsed.messages) ? parsed.messages : []
  const parts = [`model:${parsed.model ?? ""}`]

  for (const message of messages) {
    const role = message?.role
    if (role !== "system" && role !== "developer" && role !== "user") continue
    const content = message?.content
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("")
          : ""
    // 每条消息取全文摘要，避免长 system 把第一条 user 挤出 seed（不同会话会撞 key）
    const digest = createHash("sha1").update(text).digest("hex").slice(0, 16)
    parts.push(`${role}:${text.length}:${digest}`)
    if (role === "user") break
  }

  if (parts.length === 1) return ""
  return `fbc-${createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 24)}`
}