import test from "node:test"
import assert from "node:assert/strict"
import { apiFetch } from "../src/http.mjs"
import { json, withStubFetch } from "./helpers.mjs"

test("业务错误里的登录问题映射 401", async () => {
  await withStubFetch(
    () => json({ code: -1, message: "no auth" }),
    async () => {
      await assert.rejects(
        () => apiFetch("https://example.invalid/api"),
        (e) => e.status === 401 && /no auth/.test(e.message),
      )
    },
  )
})

test("其它业务错误映射 502，不误报登录过期", async () => {
  await withStubFetch(
    () => json({ code: -1, message: "insufficient credits" }),
    async () => {
      await assert.rejects(
        () => apiFetch("https://example.invalid/api"),
        (e) => e.status === 502 && /insufficient credits/.test(e.message),
      )
    },
  )
})

test("HTTP 400 不重试、不映射成 401", async () => {
  let hits = 0
  await withStubFetch(
    () => {
      hits++
      return json({ error: { message: "bad request" } }, 400)
    },
    async () => {
      await assert.rejects(
        () => apiFetch("https://example.invalid/api"),
        (e) => e.status === 400,
      )
      assert.equal(hits, 1)
    },
  )
})