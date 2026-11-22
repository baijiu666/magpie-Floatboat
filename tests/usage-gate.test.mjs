import test from "node:test"
import assert from "node:assert/strict"
import { createUsageGate } from "../src/usage-gate.mjs"
import { usagePending, withStaleNote } from "../src/usage.mjs"

const tick = () => new Promise((r) => setTimeout(r, 5))

test("命中缓存不再打上游", async () => {
  let n = 0
  const gate = createUsageGate({ ttlMs: 60_000, concurrency: 4, waitMs: 50, retryMs: 50 })
  const read = () => {
    n++
    return Promise.resolve({ credits: 100 })
  }
  const a = await gate.read("acct", {}, read)
  const b = await gate.read("acct", {}, read)
  assert.equal(n, 1)
  assert.equal(a.value.credits, 100)
  assert.equal(b.value.credits, 100)
  assert.equal(b.stale, false)
})

test("过期先回旧值，后台刷新后下一次读到新值", async () => {
  let clock = 1_000
  let n = 0
  const gate = createUsageGate({ ttlMs: 100, concurrency: 4, waitMs: 50, retryMs: 50, now: () => clock })
  const read = () => {
    n++
    return Promise.resolve({ credits: n })
  }

  await gate.read("acct", {}, read)
  clock += 101

  const stale = await gate.read("acct", {}, read)
  assert.ok(n >= 1) // 返回旧值的同时后台已发起刷新
  assert.equal(stale.stale, true)
  assert.equal(stale.value.credits, 1)

  await tick()
  const fresh = await gate.read("acct", {}, read)
  assert.equal(n, 2)
  assert.equal(fresh.value.credits, 2)
  assert.equal(fresh.stale, false)
})

test("上游并发收敛到 concurrency，不随账号数增长", async () => {
  let live = 0
  let peak = 0
  const gate = createUsageGate({ ttlMs: 60_000, concurrency: 3, waitMs: 5_000, retryMs: 50 })
  const read = async () => {
    live++
    peak = Math.max(peak, live)
    await tick()
    live--
    return { ok: true }
  }
  await Promise.all(Array.from({ length: 24 }, (_, i) => gate.read(`acct-${i}`, {}, read)))
  assert.equal(peak, 3)
})

test("没有旧值又排不到窗口：返回 pending，不返回 error", async () => {
  let release
  const blocker = new Promise((r) => (release = r))
  const gate = createUsageGate({ ttlMs: 60_000, concurrency: 1, waitMs: 20, retryMs: 50 })

  const first = gate.read("a", {}, async () => {
    await blocker
    return { ok: 1 }
  })
  const second = await gate.read("b", {}, async () => ({ ok: 2 }))
  assert.equal(second.pending, true)
  assert.equal(second.value, undefined)
  assert.equal(second.error, undefined)

  // 排队者也超时了：底层读取仍在飞，完成后落缓存
  const a = await first
  assert.equal(a.pending, true)
  release()
  await tick()
  await tick()
  const again = await gate.read("a", {}, async () => ({ ok: 3 }))
  assert.equal(again.value.ok, 1)
})

test("刷新失败沿用旧值，标 stale 且不抛给宿主", async () => {
  let clock = 1_000
  let fail = false
  const gate = createUsageGate({ ttlMs: 100, concurrency: 2, waitMs: 50, retryMs: 50, now: () => clock })
  const read = async () => {
    if (fail) throw new Error("fetch failed")
    return { credits: 42 }
  }

  await gate.read("acct", {}, read)
  clock += 101
  fail = true

  const first = await gate.read("acct", {}, read)
  assert.equal(first.stale, true)
  assert.equal(first.value.credits, 42)

  await tick()
  clock += 101
  const again = await gate.read("acct", {}, read)
  assert.equal(again.value.credits, 42) // 旧值还在
  assert.equal(again.stale, true)
  assert.match(String(again.error?.message), /fetch failed/)
})

test("401 不被旧值掩盖：清掉旧值并在冷却期透传给调用方", async () => {
  let clock = 1_000
  const gate = createUsageGate({ ttlMs: 100, concurrency: 2, waitMs: 50, retryMs: 50, now: () => clock })
  const unauthorized = Object.assign(new Error("unauthorized"), { status: 401 })
  const fatal = (e) => e?.status === 401

  await gate.read("acct", {}, async () => ({ credits: 1 }))
  clock += 101
  const stale = await gate.read("acct", {}, async () => { throw unauthorized }, fatal)
  assert.equal(stale.stale, true) // 这一轮先给旧值
  await tick()
  const r = await gate.read("acct", {}, async () => { throw unauthorized }, fatal)
  assert.equal(r.fatal, true)
  assert.equal(r.error.status, 401)
})

test("无旧值失败后进入冷却，冷却期内不再打上游", async () => {
  let clock = 1_000
  let n = 0
  const gate = createUsageGate({ ttlMs: 100, concurrency: 2, waitMs: 50, retryMs: 1_000, now: () => clock })
  const read = async () => {
    n++
    throw new Error("boom")
  }

  const a = await gate.read("acct", {}, read)
  assert.equal(a.error?.message, "boom")
  clock += 100
  const b = await gate.read("acct", {}, read)
  assert.equal(b.cooling, true)
  assert.equal(n, 1)
})

test("旧值卡片补一行分钟数，读取中卡片不带 error", () => {
  const card = withStaleNote({ plan: "Free", windows: [] }, Date.now() - 5 * 60_000)
  assert.equal(card.windows.length, 1)
  assert.equal(card.windows[0].aside, true)
  assert.match(card.windows[0].display, /5 分钟前/)

  const pending = usagePending()
  assert.equal(pending.error, undefined)
  assert.equal(pending.windows[0].aside, true)
})

test("刷新预算：每分钟只放行 N 个真实刷新，其余先拿旧值", async () => {
  let clock = 1_000
  let n = 0
  const gate = createUsageGate({
    ttlMs: 100,
    jitterMs: 0,
    concurrency: 4,
    waitMs: 30,
    retryMs: 50,
    refreshPerMinute: 2,
    now: () => clock,
  })
  const read = async () => {
    n++
    return { v: n }
  }

  const a = await gate.read("a", {}, read)
  const b = await gate.read("b", {}, read)
  assert.equal(a.value.v, 1)
  assert.equal(b.value.v, 2)

  clock += 101
  const c = await gate.read("c", {}, read)
  assert.equal(c.pending, true)
  assert.equal(c.throttled, true)

  const a2 = await gate.read("a", {}, read)
  assert.equal(a2.throttled, true)
  assert.equal(a2.value.v, 1)

  clock += 60_001
  const a3 = await gate.read("a", {}, read)
  assert.equal(a3.stale, true) // 预算恢复：先回旧值、后台刷新
  await tick()
  const a4 = await gate.read("a", {}, read)
  assert.equal(a4.value.v, 3)
})