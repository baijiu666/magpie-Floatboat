// src/usage-gate.mjs —— 额度读取闸门：账号级缓存 + 有界并发 + 后台刷新 + 失败沿用旧值
//
// 为什么需要这一层：
//
//   magpie 的用量页一次刷新会把**每个账号**的 auth.usage 同时调起：
//   internal/provider/subscription_usage.go 的 fetchSubscriptionUsage 对每个
//   登录各起一个 goroutine，没有并发上限。整页的 HTTP 请求只等 12 秒
//   （internal/gui/usage.go: context.WithTimeout(ctx, 12*time.Second)），
//   而单个账号的读取内部允许 20 秒。182 个账号一起打上游时，落在队尾的
//   那批必然在 12 秒后被截断，卡片就记成「读取失败」——每轮刷新都是同一批
//   位置靠后的账号，看起来像「总是那几个读不出来」。
//
//   这里不改宿主，只在插件内做三件事：
//     1. 每个账号的读数缓存 TTL 秒；命中直接返回，不打上游；
//     2. 过期时先回旧值，后台刷新（stale-while-revalidate），界面不会等；
//     3. 真正打上游的请求收敛到固定并发；没有旧值又排不到窗口时，返回
//        「正在读取」而不是 error（宿主只按 error 计「读取失败」）。
//
//   失败不抛给宿主：有旧值就沿用并标记 stale（调用方补一行「N 分钟前的读数」），
//   没旧值才把错误交出去。401/403 例外，直接透传，让账号被标成要重新登录。
//
// 环境变量（毫秒 / 个数）：
//   MAGPIE_FLOATBOAT_USAGE_TTL_MS         默认 180000（3 分钟）
//   MAGPIE_FLOATBOAT_USAGE_CONCURRENCY    默认 16
//   MAGPIE_FLOATBOAT_USAGE_WAIT_MS        默认 4000（无旧值时最多排队这么久）
//   MAGPIE_FLOATBOAT_USAGE_RETRY_MS       默认 30000（读失败后多久才再打上游）

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

const DEFAULTS = {
  ttlMs: 180_000,
  jitterMs: 0,
  concurrency: 16,
  waitMs: 4_000,
  retryMs: 30_000,
  refreshPerMinute: 0, // 0 = 不限；>0 时每分钟最多这么多个账号真的打上游
}

function envInt(name, fallback) {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

const TIMED_OUT = Symbol("timed out")
const ABORTED = Symbol("aborted")

/** 稳定的 per-key 偏移：同一账号每次算出来一样，不同账号错开 */
function hashOf(s) {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/** 等 promise，但最多等 ms；signal 中止时立刻返回 ABORTED（不取消底层读取） */
function withDeadline(promise, ms, signal) {
  if (signal?.aborted) return Promise.resolve(ABORTED)
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", onAbort)
      resolve(v)
    }
    const onAbort = () => finish(ABORTED)
    const timer = setTimeout(() => finish(TIMED_OUT), Math.max(0, ms))
    signal?.addEventListener?.("abort", onAbort, { once: true })
    promise.then(finish, () => finish(TIMED_OUT))
  })
}

/**
 * @param {object} [o]
 * @param {number} [o.ttlMs] 读数新鲜期
 * @param {number} [o.concurrency] 同时在飞的上游请求数
 * @param {number} [o.waitMs] 没有旧值时，调用方最多等多久
 * @param {number} [o.retryMs] 失败后的冷却，期间不再打上游
 * @param {() => number} [o.now] 测试注入时钟
 */
export function createUsageGate(o = {}) {
  const ttlMs = o.ttlMs ?? envInt("MAGPIE_FLOATBOAT_USAGE_TTL_MS", DEFAULTS.ttlMs)
  const jitterMs = o.jitterMs ?? envInt("MAGPIE_FLOATBOAT_USAGE_JITTER_MS", DEFAULTS.jitterMs)
  const concurrency = Math.max(1, o.concurrency ?? envInt("MAGPIE_FLOATBOAT_USAGE_CONCURRENCY", DEFAULTS.concurrency))
  const waitMs = o.waitMs ?? envInt("MAGPIE_FLOATBOAT_USAGE_WAIT_MS", DEFAULTS.waitMs)
  const retryMs = o.retryMs ?? envInt("MAGPIE_FLOATBOAT_USAGE_RETRY_MS", DEFAULTS.retryMs)
  const refreshPerMinute = o.refreshPerMinute ?? envInt("MAGPIE_FLOATBOAT_USAGE_REFRESH_PER_MINUTE", DEFAULTS.refreshPerMinute)
  const now = o.now ?? (() => Date.now())

  /** 同一账号的 TTL 固定错开，避免一整批同时过期、同时打上游 */
  const ttlOf = (key) => ttlMs + (jitterMs > 0 ? hashOf(key) % jitterMs : 0)

  // 刷新预算：即使一大批账号同时过期，每分钟也只有 N 个真的打上游，
  // 其余先拿旧值。没有它，300+ 个账号一起过期仍会把宿主的 192 个槽位打满。
  const refreshTimes = []
  function mayRefresh() {
    if (!refreshPerMinute) return true
    const t = now()
    while (refreshTimes.length && t - refreshTimes[0] > 60_000) refreshTimes.shift()
    if (refreshTimes.length >= refreshPerMinute) return false
    refreshTimes.push(t)
    return true
  }

  /** key → { at, value, inflight, failedAt, error } */
  const cache = new Map()
  let active = 0
  const waiting = []
  const persistPath = o.persistPath ?? ""
  let saveTimer = null

  // 磁盘缓存：重启 magpie 后先命中上一次的读数，不必从零再打一轮
  // （否则每次重启都要经历一次「397 个调用抢 192 个槽位」的冷启动）。
  function loadPersisted() {
    if (!persistPath) return
    try {
      const raw = JSON.parse(readFileSync(persistPath, "utf8"))
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v.at === "number" && v.value !== undefined && v.value !== null) {
          cache.set(k, { at: v.at, value: v.value })
        }
      }
    } catch {
      /* 没有或坏了：当空缓存 */
    }
  }

  function savePersisted() {
    if (!persistPath) return
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      try {
        const out = {}
        for (const [k, v] of cache) if (v.value !== undefined) out[k] = { at: v.at, value: v.value }
        mkdirSync(dirname(persistPath), { recursive: true })
        writeFileSync(persistPath, JSON.stringify(out))
      } catch {
        /* 写不进去不影响读取 */
      }
    }, 300)
    saveTimer.unref?.()
  }

  loadPersisted()

  function release() {
    active--
    const next = waiting.shift()
    if (next) {
      active++
      next()
    }
  }

  function acquire() {
    if (active < concurrency) {
      active++
      return Promise.resolve()
    }
    return new Promise((resolve) => waiting.push(resolve))
  }

  function flight(key, readFn, fatal) {
    const entry = cache.get(key) ?? {}
    const run = (async () => {
      await acquire()
      try {
        const value = await readFn()
        const at = now()
        cache.set(key, { at, value })
        savePersisted()
        return { value, at, stale: false }
      } catch (error) {
        if (fatal?.(error)) {
          // 登录过期：旧余额不能继续冒充当前值，清掉并记住，冷却期内直接透传
          cache.set(key, { failedAt: now(), error, fatal: true })
          return { error, fatal: true }
        }
        const kept = cache.get(key)
        if (kept && kept.value !== undefined) {
          // 有旧值：留着，标 stale，把失败原因带给调用方（不抛）
          cache.set(key, { at: kept.at, value: kept.value, failedAt: now(), error })
          return { value: kept.value, at: kept.at, stale: true, error }
        }
        cache.set(key, { failedAt: now(), error })
        return { error }
      } finally {
        release()
      }
    })()
    cache.set(key, { ...entry, inflight: run })
    run.finally(() => {
      const e = cache.get(key)
      if (e && e.inflight === run) cache.set(key, { ...e, inflight: null })
    })
    return run
  }

  function ensure(key, readFn, fatal) {
    const hit = cache.get(key)
    if (hit?.inflight) return hit.inflight
    if (hit && hit.value === undefined && hit.failedAt && now() - hit.failedAt < retryMs) {
      // 刚失败过且没有旧值：冷却期内不再打上游
      return Promise.resolve({ error: hit.error, cooling: true, fatal: hit.fatal })
    }
    return flight(key, readFn, fatal)
  }

  /**
   * @param {string} key 账号标识
   * @param {{signal?: AbortSignal}} [opts] 宿主给的取消信号
   * @param {() => Promise<any>} readFn 真正打上游的读取
   * @param {(e:any) => boolean} [fatal] 哪些错误不该被旧值掩盖（登录过期）
   */
  async function read(key, opts, readFn, fatal) {
    const hit = cache.get(key)
    const hasValue = hit && hit.value !== undefined

    if (hasValue && now() - hit.at < ttlOf(key)) {
      return { value: hit.value, at: hit.at, stale: false }
    }
    if (hasValue) {
      // 过期：先回旧值，后台刷新。不 await，界面不等第二轮上游。
      // 刷新预算用完就这轮先不刷，旧值继续用，下一轮再试。
      if (!hit.inflight && !mayRefresh()) {
        return { value: hit.value, at: hit.at, stale: true, throttled: true, error: hit.error }
      }
      void ensure(key, readFn, fatal)
      return { value: hit.value, at: hit.at, stale: true, error: hit.error }
    }

    if (!hit?.inflight && !mayRefresh()) return { pending: true, throttled: true }
    const result = await withDeadline(ensure(key, readFn, fatal), waitMs, opts?.signal)
    if (result === ABORTED) return { aborted: true }
    if (result === TIMED_OUT) return { pending: true }
    return result
  }

  return { read, cache, stats: () => ({ active, waiting: waiting.length, keys: cache.size }) }
}