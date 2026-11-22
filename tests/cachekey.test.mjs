import test from "node:test"
import assert from "node:assert/strict"
import { cacheKeyFor, withCacheKey } from "../src/gateway.mjs"

const mk = (sys, user) => JSON.stringify({ model: "x", messages: [{ role: "system", content: sys }, { role: "user", content: user }] })

test("同一会话前缀算出同一个 cache key（换轮次、加消息都不变）", () => {
  const a = mk("你是助手", "长会话第 1 轮".repeat(200))
  const b = JSON.stringify({
    model: "x",
    messages: [
      { role: "system", content: "你是助手" },
      { role: "user", content: "长会话第 1 轮".repeat(200) },
      { role: "assistant", content: "回复" },
      { role: "user", content: "第 2 轮" },
    ],
  })
  assert.equal(cacheKeyFor(a), cacheKeyFor(b))
  assert.match(cacheKeyFor(a), /^fbc-[0-9a-f]{24}$/)
})

test("不同会话算出不同 cache key，不会互相污染", () => {
  const a = mk("你是助手", "会话 A".repeat(400))
  const b = mk("你是助手", "会话 B".repeat(400))
  assert.notEqual(cacheKeyFor(a), cacheKeyFor(b))
})

test("客户端已带 prompt_cache_key 时不覆盖，坏 body 原样返回", () => {
  const own = JSON.stringify({ messages: [{ role: "user", content: "hi" }], prompt_cache_key: "client-own" })
  assert.equal(cacheKeyFor(own), "")
  assert.equal(withCacheKey(own), own)
  assert.equal(withCacheKey("not json"), "not json")
})

test("注入后 body 仍是合法 JSON 且带上了 key", () => {
  const out = withCacheKey(mk("你是助手", "hi"))
  const parsed = JSON.parse(out)
  assert.match(parsed.prompt_cache_key, /^fbc-/)
  assert.equal(parsed.messages.length, 2)
})

test("数组形态的 content 也能取到前缀文本", () => {
  const body = JSON.stringify({
    messages: [{ role: "user", content: [{ type: "text", text: "第一段" }, { type: "text", text: "第二段" }] }],
  })
  assert.match(cacheKeyFor(body), /^fbc-/)
})