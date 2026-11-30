import test from "node:test"
import assert from "node:assert/strict"
import { buildUsage, usageError } from "../src/usage.mjs"

test("有积分时保留进度条，并另给真实余额供路由", () => {
  const usage = buildUsage(
    { credits: 200, membershipLevel: "free", hasActiveSubscription: false, email: "a@b.c" },
    { accountId: "a@b.c" },
  )
  assert.equal(usage.plan, "Free")
  assert.equal(usage.balance, undefined)
  assert.equal(usage.windows.length, 2)
  assert.deepEqual(usage.windows[0], { name: "积分", used: 60, amount: 300, limit: 500, unit: "积分" })
  assert.deepEqual(usage.windows[1], { name: "积分余额", aside: true, balance: 200, unit: "积分" })
})

test("474 按 500 算剩余；超过 500 时以余额为分母", () => {
  const [small, smallBalance] = buildUsage({ credits: 474 }).windows
  const [large, largeBalance] = buildUsage({ credits: 700 }).windows
  assert.deepEqual({ used: small.used, amount: small.amount, limit: small.limit }, { used: 5, amount: 26, limit: 500 })
  assert.deepEqual({ used: large.used, amount: large.amount, limit: large.limit }, { used: 0, amount: 0, limit: 700 })
  assert.equal(smallBalance.balance, 474)
  assert.equal(largeBalance.balance, 700)
  assert.equal(smallBalance.aside, true)
  assert.equal(largeBalance.aside, true)
})

test("上游没说余额时不报 0，给一条 aside 文本窗口", () => {
  const usage = buildUsage({}, {})
  assert.equal(usage.balance, undefined)
  assert.equal(usage.windows.length, 1)
  assert.equal(usage.windows[0].aside, true)
  assert.equal(usage.windows[0].used, 0)
  assert.equal(usage.windows[0].balance, undefined)
  assert.match(usage.windows[0].display, /没有返回余额/)
})

test("会员等级映射到 plan", () => {
  assert.equal(buildUsage({ credits: 1, membershipLevel: "pro" }).plan, "Pro")
  assert.equal(buildUsage({ credits: 1, hasActiveSubscription: true }).plan, "会员")
  assert.equal(buildUsage({ credits: 1 }).plan, "免费")
})

test("错误卡片不夹带 token，signIn 只认契约三个值", () => {
  const usage = usageError("登录过期了", { signIn: "expired" })
  assert.equal(usage.error, "登录过期了")
  assert.equal(usage.signIn, "expired")
  assert.deepEqual(usage.windows, [])
  assert.equal(usageError("x", { signIn: "whatever" }).signIn, undefined)
})
