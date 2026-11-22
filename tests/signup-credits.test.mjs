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
      await claimSignupCredits({ accessToken: "tok" })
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
      await claimSignupCredits({ accessToken: "tok" })
      assert.equal(posts, 0)
    },
  )
})

test("401 / 已领取都不抛错", async () => {
  await withStubFetch(
    () => json({ error: { message: "invalid token" } }, 401),
    async () => {
      await assert.doesNotReject(() => claimSignupCredits({ accessToken: "tok" }))
    },
  )
})