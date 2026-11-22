import test from "node:test"
import assert from "node:assert/strict"
import { claimSignupCredits } from "../src/signup-credits.mjs"
import { json, withStubFetch } from "./helpers.mjs"

test("可领时静默领取", async () => {
  let posts = 0
  await withStubFetch(
    (_url, init) => {
      if (init?.method === "POST") {
        posts++
        return json({ code: 0, data: { creditBalance: { remainingCredits: 200 } } })
      }
      return json({ code: 0, data: { claimable: true, amount: 200 } })
    },
    async () => {
      await claimSignupCredits({ accessToken: "tok", uid: "u-claim" })
      assert.equal(posts, 1)
    },
  )
})

test("不可领时只查状态，不发领取请求", async () => {
  let posts = 0
  await withStubFetch(
    (_url, init) => {
      if (init?.method === "POST") posts++
      return json({ code: 0, data: { claimable: false } })
    },
    async () => {
      await claimSignupCredits({ accessToken: "tok", uid: "u-wait" })
      assert.equal(posts, 0)
    },
  )
})

test("同一 uid 在下次检查前不重复查", async () => {
  let hits = 0
  await withStubFetch(
    () => {
      hits++
      return json({ code: 0, data: { claimable: false } })
    },
    async () => {
      await claimSignupCredits({ accessToken: "tok", uid: "u-throttle" })
      await claimSignupCredits({ accessToken: "tok", uid: "u-throttle" })
      assert.equal(hits, 1)
    },
  )
})

test("同一 uid 并发检查只发一轮请求", async () => {
  let hits = 0
  await withStubFetch(
    async () => {
      hits++
      await new Promise((resolve) => setTimeout(resolve, 20))
      return json({ code: 0, data: { claimable: false } })
    },
    async () => {
      await Promise.all([
        claimSignupCredits({ accessToken: "tok", uid: "u-inflight" }),
        claimSignupCredits({ accessToken: "tok", uid: "u-inflight" }),
      ])
      assert.equal(hits, 1)
    },
  )
})

test("401 / 已领取都不抛错", async () => {
  await withStubFetch(
    () => json({ error: { message: "invalid token" } }, 401),
    async () => {
      await assert.doesNotReject(() => claimSignupCredits({ accessToken: "tok", uid: "u-401" }))
    },
  )
})