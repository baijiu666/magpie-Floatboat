// src/usage.mjs —— 积分进度条
//
// 上游 user/me 只给 credits.remainingCredits（余额），没有总额。这里用新手奖励的
// 500（首日 200 + 次日 300）当分母，算出已用和百分比；余额高于 500 时以余额为
// 分母，避免负的已用。这个分母是已知的新手总额，不是厂商下发的总额；账号有其他
// 额度来源时进度条会偏低，但不会报错。
//
// magpie 窗口字段：used 是百分比 0–100，amount 是已用数量，limit 是总量，unit 是单位。

const SIGNUP_TOTAL = 500

const LEVEL_LABEL = {
  free: "Free",
  lite: "Lite",
  plus: "Plus",
  pro: "Pro",
  max: "Max",
}

/**
 * @param {Awaited<ReturnType<import("./desktop-api.mjs").fetchUser>>} user
 * @param {{accountId?: string}} [o]
 */
export function buildUsage(user, { accountId } = {}) {
  const credits =
    typeof user?.credits === "number" && Number.isFinite(user.credits) ? user.credits : null

  // 上游没给余额时**不要报 0**：0 是「钱包空了」，true 的情况是「上游没说」。
  // 用一条 aside 的纯文本窗口说明 —— 宿主不当它是占比，路由按「未读」处理。
  let windows
  if (credits === null) {
    windows = [{ name: "积分", used: 0, aside: true, display: "上游没有返回余额", unit: "积分" }]
  } else {
    const limit = Math.max(SIGNUP_TOTAL, credits)
    const amount = limit - credits
    windows = [{ name: "积分", used: Math.round((amount / limit) * 100), amount, limit, unit: "积分" }]
  }

  const level = LEVEL_LABEL[String(user?.membershipLevel || "").toLowerCase()] ?? null
  const plan = level ?? (user?.hasActiveSubscription ? "会员" : "免费")

  return {
    plan,
    user: accountId || user?.email || user?.name || undefined,
    windows,
  }
}

/** 拿不到账号信息时的兜底卡片（不要甩 JWT / 堆栈给用户看） */
export function usageError(message, { signIn } = {}) {
  return {
    error: String(message ?? "读取额度失败"),
    windows: [],
    // 只认 expired / kept / renewed；expired 会让宿主把这个账号标成要重新登录
    ...(signIn === "expired" || signIn === "kept" || signIn === "renewed" ? { signIn } : {}),
  }
}
