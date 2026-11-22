import test from "node:test"
import assert from "node:assert/strict"
import { mapLimit, parseCredentialBlob, parseCredentialLine } from "../src/bulk-import.mjs"

test("JSON 数组：一次解析多个 token 账号", () => {
  const blob = JSON.stringify([
    { access: "a1", refresh: "r1", label: "one@x.com" },
    { accessToken: "a2", refresh_token: "r2", email: "two@x.com" },
    { apiKey: "sk-abc" },
  ])
  const { entries, errors } = parseCredentialBlob(blob)
  assert.equal(errors.length, 0)
  assert.equal(entries.length, 3)
  assert.equal(entries[0].access, "a1")
  assert.equal(entries[1].refresh, "r2")
  assert.equal(entries[1].label, "two@x.com")
  assert.equal(entries[2].apiKey, "sk-abc")
})

test("JSON 对象 accounts 字段", () => {
  const { entries } = parseCredentialBlob(JSON.stringify({ accounts: [{ access: "a" }, { access: "b" }] }))
  assert.deepEqual(entries.map((e) => e.access), ["a", "b"])
})

test("JSONL：一行一个对象", () => {
  const blob = ['{"access":"a1"}', '{"access":"a2"}'].join("\n")
  const { entries } = parseCredentialBlob(blob)
  assert.equal(entries.length, 2)
})

test("回调链接：aoe:// 与 https 都认，取 code/state", () => {
  const a = parseCredentialLine("aoe://auth/callback?code=c1&state=s1")
  assert.equal(a.code, "c1")
  assert.equal(a.state, "s1")
  const b = parseCredentialLine("https://floatboat.ai/en/desktop-callback?code=c2&state=s2")
  assert.equal(b.code, "c2")
  assert.equal(b.state, "s2")
})

test("纯 sk- key / access|refresh", () => {
  assert.equal(parseCredentialLine("sk-abc.def_123").apiKey, "sk-abc.def_123")
  const pair = parseCredentialLine("access-token|refresh-token")
  assert.equal(pair.access, "access-token")
  assert.equal(pair.refresh, "refresh-token")
})

test("重复凭据去重，注释与空行跳过", () => {
  const blob = ["# 我的账号", "sk-abc", "", "sk-abc", "access1|refresh1"].join("\n")
  const { entries } = parseCredentialBlob(blob)
  assert.equal(entries.length, 2)
})

test("无法识别的行进 errors，不影响其它行", () => {
  const blob = ["这行不是凭据", "sk-ok"].join("\n")
  const { entries, errors } = parseCredentialBlob(blob)
  assert.equal(entries.length, 1)
  assert.equal(errors.length, 1)
  assert.match(errors[0].reason, /无法识别/)
})

test("多份文本（多选文件）合并解析", () => {
  const { entries } = parseCredentialBlob(["sk-a", '{"access":"b"}'])
  assert.equal(entries.length, 2)
})

test("mapLimit：保持顺序且不超过并发上限", async () => {
  let active = 0
  let peak = 0
  const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
    active++
    peak = Math.max(peak, active)
    await new Promise((r) => setTimeout(r, 5))
    active--
    return n * 2
  })
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12])
  assert.ok(peak <= 2, `并发峰值 ${peak} 超过 2`)
})
