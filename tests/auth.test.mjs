import test from "node:test"
import assert from "node:assert/strict"
import { FloatboatPlugin } from "../index.mjs"
import { expiresAt, jwtExpiresIn, uidOf } from "../src/auth.mjs"
import { json, withStubFetch } from "./helpers.mjs"

test("refresh：上游拒绝 refresh_token 时抛 signIn=expired", async () => {
  const plugin = await FloatboatPlugin({}, {})
  await withStubFetch(
    () => json({ error: { message: "invalid refresh_token" } }, 400),
    async () => {
      await assert.rejects(
        () => plugin.auth.refresh({ refresh: "bad" }, "floatboat"),
        (e) => e.signIn === "expired",
      )
    },
  )
})

test("refresh：没有 refresh token 时直接返回 undefined，不联网", async () => {
  const plugin = await FloatboatPlugin({}, {})
  let hits = 0
  await withStubFetch(
    () => {
      hits++
      return json({})
    },
    async () => {
      assert.equal(await plugin.auth.refresh({ access: "a" }, "floatboat"), undefined)
      assert.equal(hits, 0)
    },
  )
})

test("uid / expires / JWT 剩余时间兜底", () => {
  assert.equal(uidOf({ uid: "u1" }), "u1")
  assert.equal(uidOf({ access: "abcdefgh1234" }), "tok_efgh1234")
  assert.equal(uidOf({}), "default")
  assert.equal(expiresAt(0), 0)
  assert.ok(expiresAt(900) > Date.now())

  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 120 })).toString("base64url")
  const left = jwtExpiresIn(`x.${payload}.sig`)
  assert.ok(left >= 118 && left <= 120)
  assert.equal(jwtExpiresIn("opaque-token"), 15 * 60)
})