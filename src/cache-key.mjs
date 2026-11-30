// 稳定的 prompt 前缀缓存 key。

import { createHash } from "node:crypto"

/** 用 model + system/developer + 第一条 user 算稳定 key；已有 prompt_cache_key 就不覆盖。 */
export function promptCacheKey(parsed) {
  if (!parsed || typeof parsed !== "object") return ""
  if (typeof parsed.prompt_cache_key === "string" && parsed.prompt_cache_key) return ""

  const messages = Array.isArray(parsed.messages) ? parsed.messages : []
  const parts = [`model:${parsed.model ?? ""}`]

  for (const message of messages) {
    const role = message?.role
    if (role !== "system" && role !== "developer" && role !== "user") continue
    const content = message?.content
    // 数组要连图片 / 工具调用一起算，否则只有图片不同的会话会撞 key。
    const serialized = typeof content === "string" ? content : JSON.stringify(content ?? "")
    // 每条消息取摘要，避免长 system 把第一条 user 挤出 seed。
    const digest = createHash("sha1").update(serialized).digest("hex").slice(0, 16)
    parts.push(`${role}:${serialized.length}:${digest}`)
    if (role === "user") break
  }

  if (parts.length === 1) return ""
  return `fbc-${createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 24)}`
}