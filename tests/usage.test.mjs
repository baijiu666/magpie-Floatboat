import test from "node:test"
import assert from "node:assert/strict"
import { buildUsage, usageError } from "../src/usage.mjs"

test("有积分时出进度条窗口（used/amount/limit/unit）", () => {
  const u = buildUsage(
    { credits: 200, membershipLevel: "free", hasActiveSubscription: false, email: "a@b.c" },
    { accountId: "a@b.c" },
  )
  assert.equal(u.plan, "Free")
  assert.equal(u.balance, undefined)
  assert.equal(u.windows.length, 1)
  const w = u.windows[0]
  assert.equal(w.name, "积分")
  assert.equal(w.unit, "积分")
  assert.equal(w.limit, 500)
  assert.equal(w.amount, 300)
  assert.equal(w.used, 60)
  assert.equal(w.balance, undefined)
  assert.equal(w.aside, undefined)
})

test("474 按 500 算剩余；超过 500 时用余额当分母", () => {
  const w474 = buildUsage({ credits: 474 }).windows[0]
  assert.deepEqual({ used: w474.used, amount: w474.amount, limit: w474.limit }, { used: 5, amount: 26, limit: 500 })

  const w700 = buildUsage({ credits: 700 }).windows[0]
  assert.deepEqual({ used: w700.used, amount: w700.amount, limit: w700.limit }, { used: 0, amount: 0, limit: 700 })
})

test("上游没说余额时不报 0，给一条 aside 文本窗口", () => {
  const u = buildUsage({}, {})
  assert.equal(u.balance, undefined) // 顶层不给：0 会变成「钱包空了」的谎
  assert.equal(u.windows.length, 1)
  assert.equal(u.windows[0].aside, true)
  assert.equal(u.windows[0].used, 0)
  assert.equal(u.windows[0].balance, undefined)
  assert.match(u.windows[0].display, /没有返回余额/)
})

test("会员等级映射到 plan", () => {
  assert.equal(buildUsage({ credits: 1, membershipLevel: "pro" }).plan, "Pro")
  assert.equal(buildUsage({ credits: 1, hasActiveSubscription: true }).plan, "会员")
  assert.equal(buildUsage({ credits: 1 }).plan, "免费")
})

test("错误卡片不夹带 token，signIn 只认契约三个值", () => {
  const u = usageError("登录过期了", { signIn: "expired" })
  assert.equal(u.error, "登录过期了")
  assert.equal(u.signIn, "expired")
  assert.deepEqual(u.windows, [])
  assert.equal(usageError("x", { signIn: "whatever" }).signIn, undefined)
})
