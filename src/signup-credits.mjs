// src/signup-credits.mjs —— 静默领取新手两笔奖励（首日 200 / 次日 300）
//
// 不实现 auth.checkin：宿主只在 auth 上有 checkin 函数时才画「立即签到」。
// 登录和 token 续期时查一次状态，可领就 POST；不可领就等下一次，不需要定时器。

import { WEB_BASE } from "./config.mjs"
import { apiFetch, errorText, numberOrNull } from "./http.mjs"
import { unwrap } from "./desktop-api.mjs"

const CLAIM_PATH = "/api/v1/users/me/newapi/signup-credits/claim"
const HOUR = 3600_000
const ALREADY = /already|claimed|已领取|重复/i

/** uid → 下次允许检查的时间；领完后 24h 内不再打状态接口 */
const nextCheck = new Map()
/** uid → 正在跑的检查；登录和续期同时触发时只发一轮请求 */
const inflight = new Map()

async function request(accessToken, method = "GET", signal) {
  return apiFetch(`${WEB_BASE}${CLAIM_PATH}`, {
    method,
    token: accessToken,
    signal,
    ...(method === "POST" ? { json: {}, retries: 0 } : {}),
  })
}

/** 静默检查并领取；失败只写日志，不影响登录或对话 */
export async function claimSignupCredits({ accessToken, uid, log, signal } = {}) {
  if (!accessToken) return

  const key = String(uid || accessToken.slice(-12) || "default")
  const now = Date.now()
  if (now < (nextCheck.get(key) ?? 0)) return
  const running = inflight.get(key)
  if (running) return running

  const task = (async () => {
    try {
      const status = unwrap(await request(accessToken, "GET", signal))
      if (status?.claimable) {
        const body = unwrap(await request(accessToken, "POST", signal))
        const credit = numberOrNull(body?.creditsAmount) ?? numberOrNull(body?.amount)
        const balance = numberOrNull(body?.creditBalance?.remainingCredits)
        const detail = credit !== null ? `：${credit}` : balance !== null ? `，当前余额 ${balance}` : ""
        log?.(`[floatboat] 新手积分已领取${detail}`)
        // 首日领完后按下一次开放时间去查，不能固定睡 24h 而错过次日奖励
        const nextAt = Date.parse(body?.endsAt)
        nextCheck.set(key, Number.isFinite(nextAt) ? Math.max(now, nextAt) + 2000 : now + 24 * HOUR)
        return
      }

      const endsAt = status?.endsAt ? Date.parse(status.endsAt) : NaN
      nextCheck.set(key, Number.isFinite(endsAt) ? Math.max(now, endsAt) + 2000 : now + 24 * HOUR)
    } catch (e) {
      if (signal?.aborted) return
      const msg = errorText(e)
      if (ALREADY.test(msg)) {
        nextCheck.set(key, now + 24 * HOUR)
        return
      }
      if (e?.status === 401) {
        // 登录过期：交给宿主续期，下次用新 token 再查
        nextCheck.delete(key)
        return
      }
      if (e?.status === 404) {
        nextCheck.set(key, now + 6 * HOUR)
        return
      }
      log?.(`[floatboat] 新手积分检查失败：${msg}`)
      nextCheck.set(key, now + HOUR)
    } finally {
      inflight.delete(key)
    }
  })()

  inflight.set(key, task)
  return task
}