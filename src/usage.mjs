// 积分进度条；窗口语义见 docs/contract-alignment.md §⑤。

const LEVEL_LABEL = {
  free: "Free",
  lite: "Lite",
  plus: "Plus",
  pro: "Pro",
  max: "Max",
}

/**
 * 进度条沿用新手奖励 500 的显示分母，余额更高时以余额为分母。
 */
export function buildUsage(user, { accountId } = {}) {
  const credits =
    typeof user?.credits === "number" && Number.isFinite(user.credits) ? user.credits : null

  // 上游没给余额时不要报 0；用一条 aside 窗口说明「上游没说」。
  let windows
  if (credits === null) {
    windows = [{ name: "积分", used: 0, aside: true, display: "上游没有返回余额", unit: "积分" }]
  } else {
    const limit = Math.max(500, credits)
    const amount = limit - credits
    windows = [
      { name: "积分", used: Math.round((amount / limit) * 100), amount, limit, unit: "积分" },
      { name: "积分余额", aside: true, balance: credits, unit: "积分" },
    ]
  }

  const level = LEVEL_LABEL[String(user?.membershipLevel || "").toLowerCase()] ?? null
  const plan = level ?? (user?.hasActiveSubscription ? "会员" : "免费")

  return {
    plan,
    user: accountId || user?.email || user?.name || undefined,
    windows,
  }
}

/** 拿不到账号信息时的兜底卡片（不甩 JWT / 堆栈给用户）。 */
export function usageError(message, { signIn } = {}) {
  return {
    error: String(message ?? "读取额度失败"),
    windows: [],
    // 只认 expired / kept / renewed。
    ...(signIn === "expired" || signIn === "kept" || signIn === "renewed" ? { signIn } : {}),
  }
}
