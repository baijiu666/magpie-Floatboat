// src/signup-credits.mjs —— 静默领取新手两笔奖励（首日 200 / 次日 300）
//
// 不实现 auth.checkin：宿主只在 auth 上有 checkin 函数时才画「立即签到」。
// 登录和 token 续期时查一次状态，可领就 POST；不可领就等下一次，不需要定时器。

import { WEB_BASE } from "./config.mjs"
import { apiFetch, numberOrNull } from "./http.mjs"
import { unwrap } from "./desktop-api.mjs"

const CLAIM_PATH = "/api/v1/users/me/newapi/signup-credits/claim"

async function request(accessToken, method = "GET") {
  return apiFetch(`${WEB_BASE}${CLAIM_PATH}`, {
    method,
    token: accessToken,
    ...(method === "POST" ? { json: {}, retries: 0 } : {}),
  })
}

/** 静默检查并领取；失败只写日志，不影响登录或对话 */
export async function claimSignupCredits({ accessToken, log } = {}) {
  if (!accessToken) return
  try {
    const status = unwrap(await request(accessToken))
    if (!status?.claimable) return

    const body = unwrap(await request(accessToken, "POST"))
    const credit =
      numberOrNull(body?.creditBalance?.remainingCredits) ??
      numberOrNull(body?.creditsAmount) ??
      numberOrNull(body?.amount)
    log?.(`[floatboat] 新手积分已领取${credit !== null ? `：${credit}` : ""}`)
  } catch (e) {
    const msg = String(e?.message ?? e)
    // 401 = 登录过期（交给宿主续期）；already = 已经领过，都不用重试
    if (e?.status === 401 || /already|claimed|已领取|重复/i.test(msg)) return
    log?.(`[floatboat] 新手积分检查失败：${msg}`)
  }
}