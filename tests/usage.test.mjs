import test from "node:test"
import assert from "node:assert/strict"
import { buildUsage, usageError } from "../src/usage.mjs"

test("只有余额时给 balance + balanceText，不伪造总量与已用", () => {
  const usage = buildUsage(
    { credits: 448, membershipLevel: "free", hasActiveSubscription: false, email: "a@b.c" },
    { accountId: "a@b.c" },
  )
  assert.equal(usage.plan, "Free")
  assert.equal(usage.user, "a@b.c")
  assert.equal(usage.balance, undefined)
  assert.equal(usage.windows.length, 1)
  assert.deepEqual(usage.windows[0], { name: "积分", balance: 448, unit: "积分", balanceText: "448" })
})

test("大数字带千分位，宿主原样输出", () => {
  const window = buildUsage({ credits: 12996 }).windows[0]
  assert.equal(window.balance, 12996)
  assert.equal(window.balanceText, "12,996")
})

test("上游没说余额时不报 0，给一条 aside 文本窗口", () => {
  const usage = buildUsage({}, {})
  assert.equal(usage.balance, undefined)
  assert.equal(usage.windows.length, 1)
  assert.equal(usage.windows[0].aside, true)
  assert.equal(usage.windows[0].limit, undefined)
  assert.equal(usage.windows[0].used, undefined)
  assert.match(usage.windows[0].display, /没有返回余额/)
})

test("套餐名来自清单的 plans，按 membershipLevel 取", () => {
  assert.equal(buildUsage({ credits: 1, membershipLevel: "free" }).plan, "Free")
  assert.equal(buildUsage({ credits: 1, membershipLevel: "pro" }).plan, "Pro")
  assert.equal(buildUsage({ credits: 1, membershipLevel: "max" }).plan, "Max")
  assert.equal(buildUsage({ credits: 1, membershipLevel: "unknown" }).plan, "Free")
  assert.equal(buildUsage({ credits: 1, hasActiveSubscription: true }).plan, "Max")
})

test("到期时间来自 billing.expiresAt", () => {
  const usage = buildUsage({ credits: 1, expiresAt: "2026-12-31T00:00:00.000Z" })
  assert.equal(usage.until, "2026-12-31T00:00:00.000Z")
  assert.equal(buildUsage({ credits: 1 }).until, undefined)
})

test("错误卡片不夹带 token，signIn 只认契约三个值", () => {
  const usage = usageError("登录过期了", { signIn: "expired" })
  assert.equal(usage.error, "登录过期了")
  assert.equal(usage.signIn, "expired")
  assert.deepEqual(usage.windows, [])
  assert.equal(usageError("x", { signIn: "whatever" }).signIn, undefined)
})
