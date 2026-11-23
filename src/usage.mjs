// src/usage.mjs —— 积分余额
//
// 上游 user/me 只给 credits.remainingCredits（余额），没有总额或已用量。
// 用钱包窗口上报真实余额：宿主按同 provider、同单位的余额多少选账号，
// 余额 <= 0 时把账号视为耗尽。不能把新手奖励 500 当作总额来编造已用百分比。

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
    windows = [{ name: "积分", used: 0, balance: credits, unit: "积分" }]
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
