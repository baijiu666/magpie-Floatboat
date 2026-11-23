import test from "node:test"
import assert from "node:assert/strict"
import { buildUsage, usageError } from "../src/usage.mjs"

test("有积分时上报真实余额，不编造总额或已用百分比", () => {
  const u = buildUsage(
    { credits: 200, membershipLevel: "free", hasActiveSubscription: false, email: "a@b.c" },
    { accountId: "a@b.c" },
  )
  assert.equal(u.plan, "Free")
  assert.equal(u.balance, undefined)
  assert.equal(u.windows.length, 1)
  assert.deepEqual(u.windows[0], { name: "积分", used: 0, balance: 200, unit: "积分" })
})

test("余额直接比较，500 以下和以上都不扭曲为百分比", () => {
  const small = buildUsage({ credits: 474 }).windows[0]
  const large = buildUsage({ credits: 700 }).windows[0]
  const empty = buildUsage({ credits: 0 }).windows[0]
  assert.equal(small.balance, 474)
  assert.equal(large.balance, 700)
  assert.equal(empty.balance, 0)
  for (const w of [small, large, empty]) {
    assert.equal(w.used, 0)
    assert.equal(w.amount, undefined)
    assert.equal(w.limit, undefined)
    assert.equal(w.aside, undefined)
  }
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
