import { PROVIDER_META } from "./manifest.mjs"

const PLAN_LEVEL_INDEX = { free: 0, lite: 1, plus: 2, pro: 3, max: 4 }

const CREDIT_WINDOW_NAME = "积分"
const CREDIT_UNIT = "积分"

function plansOf() {
  const plans = PROVIDER_META.subscription?.plans
  return Array.isArray(plans) && plans.length > 0 ? plans : ["Free"]
}

function planNameOf(user, plans = plansOf()) {
  const level = String(user?.membershipLevel ?? "").trim().toLowerCase()
  const index = PLAN_LEVEL_INDEX[level]
  if (index !== undefined && plans[index]) return plans[index]
  if (user?.hasActiveSubscription === true) return plans[plans.length - 1] ?? plans[0]
  return plans[0]
}

export function buildUsage(user, { accountId } = {}) {
  const credits = typeof user?.credits === "number" && Number.isFinite(user.credits) ? user.credits : null

  const windows =
    credits === null
      ? [{ name: CREDIT_WINDOW_NAME, aside: true, display: "上游没有返回余额" }]
      : [{ name: CREDIT_WINDOW_NAME, balance: credits, unit: CREDIT_UNIT, balanceText: credits.toLocaleString("en-US") }]

  const until = typeof user?.expiresAt === "string" && user.expiresAt ? new Date(user.expiresAt) : null
  const untilIso = until && Number.isFinite(until.getTime()) ? until.toISOString() : ""

  return {
    plan: planNameOf(user),
    user: accountId || user?.email || user?.name || undefined,
    windows,
    ...(untilIso ? { until: untilIso } : {}),
  }
}

export function usageError(message, { signIn } = {}) {
  return {
    error: String(message ?? "读取额度失败"),
    windows: [],
    ...(signIn === "expired" || signIn === "kept" || signIn === "renewed" ? { signIn } : {}),
  }
}
