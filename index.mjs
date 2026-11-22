// index.mjs —— magpie 插件入口：只做装配，实现全在 src/
//
// ═══════════════════════════════════════════════════════════════════════
// Floatboat 是什么
// ═══════════════════════════════════════════════════════════════════════
// 一个 Electron 桌面 Agent 客户端（aoe 出品）。它自己不做模型，背后是
// **New API 网关** `https://newapi.aoe.chat`：
//   · 业务后端 floatboat.ai 管账号、积分、发 sk- key；
//   · 网关按 OpenAI / Anthropic 双协议转发模型；
//   · 用户看到的是「积分 × 倍率」，不是美元。
//
// 所以插件只干两件事：
//   1. 用和桌面端一模一样的登录换到 floatboat 的 access/refresh token；
//   2. 拿 token 换网关的 sk- key，再包成官方 FBK1 加密 token，
//      把宿主的 /chat/completions 原样转过去。
// 不注入任何官方系统提示词 —— 网关只做模型转发，system 是宿主自己写的那一份。
//
// ═══════════════════════════════════════════════════════════════════════
// 钩子清单（6 个实现 + 1 个故意不实现）
// ═══════════════════════════════════════════════════════════════════════
//   ① config         声明 provider 与静态模型表
//   ② auth.methods   浏览器登录
//   ③ auth.refresh   refresh_token 续期
//   ④ auth.loader    请求接管（转发到网关）
//   ⑤ auth.usage     积分余额
//   ⑥ provider.models 每账号的模型目录
//   （⑦ chat.headers 不实现：没有头要加，声明了只会让宿主每请求多跑一遍 infoOf）
//
//   auth.checkin 也**故意不实现**：新手积分是注册后的两笔一次性奖励，不是每日签到。
//   实现了宿主就会在每个账号旁画「立即签到」，而它根本不可能反复触发。改为在登录和
//   token 续期时静默领取（src/signup-credits.mjs）。

import { createHash } from "node:crypto"
import { PROVIDER, PROVIDER_NAME, ICON, SDK, GATEWAY_BASE, PROMPT_CACHE } from "./src/config.mjs"
import { staticModelTable, resolveModelId } from "./src/models.mjs"
import { promptCacheKey } from "./src/cache-key.mjs"
import { forwardChat, modelsResponse, ensureNewApiKey } from "./src/gateway.mjs"
import { fetchUser, refreshTokens } from "./src/desktop-api.mjs"
import { buildUsage, usageError, usagePending, withStaleNote } from "./src/usage.mjs"
import { createUsageGate } from "./src/usage-gate.mjs"
import { homedir } from "node:os"
import { join } from "node:path"
import { claimSignupCredits } from "./src/signup-credits.mjs"
import { importAllFromClient, importFromClient } from "./src/client-import.mjs"
import { parseCredentialBlob, mapLimit } from "./src/bulk-import.mjs"
import { accountLabelOf, buildSignInUrl, completeLogin, expiresAt, jwtExpiresIn, loginWithCode, newState, tokenOf, uidOf } from "./src/auth.mjs"
import { chromiumDeepLinkLogin, findBrowser } from "./src/browser-login.mjs"
import { errorResponse, errorText, redact } from "./src/http.mjs"

/** 本机导入的凭据 → magpie 登录结果（登录方法与 auth.import 共用） */
async function loginFromImported(cred, { signal } = {}) {
  // 只有 sk- key：没有 access/refresh，直接入账（能聊天，不能续期/查积分）
  if (!cred.access && !cred.refresh && cred.apiKey) {
    const fingerprint = createHash("sha1").update(cred.apiKey).digest("hex").slice(0, 8)
    return {
      type: "success",
      access: "",
      refresh: "",
      expires: 0,
      accountId: `Floatboat key ${fingerprint}`,
      uid: `key_${fingerprint}`,
      metadata: { newapiKey: cred.apiKey },
    }
  }

  const result = await completeLogin(
    { accessToken: cred.access, refreshToken: cred.refresh, expiresIn: jwtExpiresIn(cred.access) },
    { signal },
  )
  if (result.type === "success" && cred.apiKey && !result.metadata.newapiKey) {
    result.metadata.newapiKey = cred.apiKey
  }
  return result
}

/**
 * @param {object} _ctx magpie 的插件上下文（本插件用不到）
 * @param {object} [options] `magpie plugin options` 传进来的插件开关
 */
export const FloatboatPlugin = async (_ctx = {}, options = {}) => {
  const signInTimeoutMs = Number.isFinite(options?.signInTimeoutMs)
    ? Math.max(30_000, Number(options.signInTimeoutMs))
    : 5 * 60_000
  const maxConcurrency = Number.isFinite(options?.maxConcurrency)
    ? Math.max(1, Math.min(1000, Math.trunc(Number(options.maxConcurrency))))
    : 4
  // 额外扫描的客户端目录（多台机器 / 多份数据拷贝）；FLOATBOAT_IMPORT_DIRS 也支持
  const importDirs = options?.importDirs ?? []
  const failedResult = (e) => ({ type: "failed", error: errorText(e) })
  const importConcurrency = Math.max(1, Math.min(4, maxConcurrency))

  // 账号额度读取闸门（见 src/usage-gate.mjs）：宿主把每个账号的 usage 同时调起，
  // 整页只等 12 秒，账号一多队尾必然被截断成「读取失败」。缓存 + 有界并发 +
  // 过期先回旧值 + 每分钟刷新预算 + 磁盘缓存，把慢表现为旧读数而不是错误。
  const quotaGate = createUsageGate({
    ttlMs: 360_000,
    jitterMs: 240_000,
    refreshPerMinute: 80,
    persistPath: join(homedir(), ".cache", "magpie", "floatboat-quota-cache.json"),
  })

  return {
    // ═══ ① 声明 provider 与静态模型表 ══════════════════════════════
    //
    // ⚠ 不能「cfg.provider[PROVIDER] 已有就 return」。
    // 宿主在跑 config 钩子前会先用**用户自己的** config.provider[<id>] 覆盖这个槽位
    // （或整个删掉）—— 也就是说这里看到的「已有」几乎总是用户手里的那一份，
    // 它可能只有 {models:{}} 甚至只有 name。早期写法一 return，provider 就永远
    // 少 npm / api / 模型表，界面上是一条空白卡片，而且不报错。
    // 正确做法：逐字段 ??= 补齐，models 取并集（用户写的优先，可以 disabled:true 关掉某条）。
    config: async (cfg) => {
      cfg.provider ??= {}
      const own = cfg.provider[PROVIDER] ?? {}
      cfg.provider[PROVIDER] = {
        ...own,
        name: own.name ?? PROVIDER_NAME,
        npm: own.npm ?? SDK,
        api: own.api ?? GATEWAY_BASE,
        // 未登录时也必须有内容，否则界面显示 0 models
        models: { ...staticModelTable(), ...(own.models ?? {}) },
        // 联网检索是客户端自己的工具，不是网关的 OpenAI tools 通道
        searches: own.searches ?? false,
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency,
      // access token 实测 15 分钟，提前 5 分钟续
      refreshLead: 5 * 60_000,

      // ═══ ② 登录方式 ══════════════════════════════════════════════
      methods: [
        // ── 浏览器登录 ────────────────────────────────────────────
        // 和桌面端完全同一条路：打开 /desktop-sign-in?state=…，
        // 登录后网页回跳 aoe://…?code=&state=，插件从受控浏览器里把 code 截下来。
        {
          type: "oauth",
          label: "浏览器登录",
          // 宿主支持 labels 多语言（一次最多 16 种，每种 ≤ 300 字）；label 本身仍是兜底
          labels: { en: "Sign in with a browser" },
          async authorize(_inputs, { signal } = {}) {
            const browser = findBrowser()
            if (!browser) {
              // 契约：start 不了可以返回 {type:"failed", error} 而不是抛（宿主原话：
              // "a plugin that can't start the sign-in may say why … rather than throw"），
              // 这样界面上是干净的失败原因，不是一段堆栈。
              return {
                type: "failed",
                error:
                  "没有找到 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 等）。" +
                  "装一个再试，或改用「从本机导入」。",
              }
            }

            const state = newState()
            const url = buildSignInUrl(state)
            const controller = new AbortController()
            const onAuthorizeAbort = () => controller.abort()
            if (signal?.aborted) controller.abort()
            else signal?.addEventListener?.("abort", onAuthorizeAbort, { once: true })
            const cleanupAuthorize = () => signal?.removeEventListener?.("abort", onAuthorizeAbort)

            const pending = chromiumDeepLinkLogin({
              browser,
              url,
              timeoutMs: signInTimeoutMs,
              signal: controller.signal,
            })
            pending.catch(() => {})

            return {
              url,
              method: "auto",
              // 插件自己已经把浏览器开起来了，宿主不要再开一个
              opened: true,
              instructions:
                `已用 ${browser.name} 打开 Floatboat 登录页：` +
                "用你的 Floatboat 账号登录（手机号/邮箱/第三方都行），成功后会自动回到这里，不需要复制任何内容。",
              close: () => {
                cleanupAuthorize()
                controller.abort()
              },
              async callback(_value, { signal: callbackSignal } = {}) {
                const onAbort = () => controller.abort()
                callbackSignal?.addEventListener?.("abort", onAbort, { once: true })
                try {
                  const hit = await pending
                  if (hit.state !== state) {
                    return {
                      type: "failed",
                      error: "回调里的 state 对不上（可能贴了别的窗口的链接），请重试一次",
                    }
                  }
                  // 交换 code / 拉 user/me / 取 key 都跟着取消一起停
                  return await loginWithCode({ code: hit.code, state: hit.state, signal: callbackSignal ?? signal })
                } catch (e) {
                  return { type: "failed", error: errorText(e) }
                } finally {
                  callbackSignal?.removeEventListener?.("abort", onAbort)
                  cleanupAuthorize()
                  controller.abort()
                }
              },
            }
          },
        },

        // ── 从本机导入 ───────────────────────────────────────────
        // 读取已登录 Floatboat 客户端的 app.db（SQLCipher），不需要浏览器。
        {
          type: "api",
          keyless: true,
          label: "从本机导入",
          labels: { en: "Import from this computer" },
          async authorize(_inputs, { signal } = {}) {
            try {
              return await loginFromImported(await importFromClient({ dirs: importDirs }), { signal })
            } catch (e) {
              return failedResult(e)
            }
          },
        },
      ],

      // ── 多账号：magpie 的「导入账号」──────────────
      // 文件里有凭据就按行/JSON 批量导入；解析不出凭据（或没给文件）时退回读本机客户端。
      import: async (texts, { signal } = {}) => {
        const { entries, errors } = parseCredentialBlob(texts ?? [])
        const failures = errors.slice(0, 20).map((e) => ({
          type: "failed",
          error: `第 ${e.line} 行：${e.reason}`,
        }))

        if (!entries.length) {
          try {
            const accounts = await importAllFromClient({ dirs: importDirs, signal })
            const results = await mapLimit(accounts, importConcurrency, async (cred) => {
              if (signal?.aborted) return { type: "failed", error: "已取消" }
              try {
                return await loginFromImported(cred, { signal })
              } catch (e) {
                return failedResult(e)
              }
            })
            if (results.length) return results
            return failures.length ? failures : [{ type: "failed", error: "没有读到 Floatboat 账号" }]
          } catch (e) {
            return failures.length ? failures : [failedResult(e)]
          }
        }

        const results = await mapLimit(entries, importConcurrency, async (entry) => {
          if (signal?.aborted) return { type: "failed", error: "已取消" }
          try {
            return entry.code
              ? await loginWithCode({ code: entry.code, state: entry.state, signal })
              : await loginFromImported(entry, { signal })
          } catch (e) {
            return failedResult(e)
          }
        })

        const seen = new Set()
        const unique = []
        for (const result of results) {
          if (result?.type === "success") {
            const key = String(result.uid || result.accountId || "")
            if (key && seen.has(key)) continue
            if (key) seen.add(key)
          }
          unique.push(result)
        }
        return [...unique, ...failures]
      },
      importFrom: "Floatboat 账号文件：JSON / 每行回调链接 / 每行 sk- key / access|refresh；或任意文件读本机客户端",
      importFroms: {
        en: "Accounts file: JSON / callback links / sk- keys / access|refresh; or any file to read the local client",
      },

      // ═══ ③ 续期 ══════════════════════════════════════════════════
      // 契约：refresh(auth, provider)，返回要覆盖到旧账号上的字段
      async refresh(auth, _provider) {
        const refreshToken = String(auth?.refresh || "").trim()
        if (!refreshToken) return undefined // api 类型登录没有续期凭据

        try {
          const tokens = await refreshTokens({ refreshToken })
          const [user, newapiKey] = await Promise.all([
            fetchUser(tokens.accessToken).catch(() => null),
            ensureNewApiKey(
              { access: tokens.accessToken, uid: uidOf(auth), metadata: auth?.metadata },
              {},
            ).catch(() => ""),
          ])
          const uid = user?.id || uidOf(auth)

          // 新手积分：续期时顺带查一次，可领就领（不暴露签到入口）
          void claimSignupCredits({ accessToken: tokens.accessToken, uid, log: (m) => console.log(m) })

          return {
            access: tokens.accessToken,
            refresh: tokens.refreshToken,
            expires: expiresAt(tokens.expiresIn),
            accountId: user ? accountLabelOf(user) : auth?.accountId,
            uid,
            metadata: {
              ...(auth?.metadata || {}),
              ...(newapiKey ? { newapiKey } : {}),
              ...(user?.email ? { email: user.email } : {}),
            },
          }
        } catch (e) {
          // 凭据被上游拒绝：抛 signIn=expired，让宿主标记账号要重新登录；
          // 网络/5xx 才保持现状，交给下一次 401。
          if (e?.status === 400 || e?.status === 401 || e?.status === 403) {
            const err = new Error(errorText(e))
            err.signIn = "expired"
            throw err
          }
          return undefined
        }
      },

      // ═══ ④ 请求接管 ══════════════════════════════════════════════
      // 契约：loader(getAuth, provider) —— 每个账号只跑一次，结果被缓存到下次登录
      async loader(getAuth, _provider) {
        return {
          baseURL: GATEWAY_BASE,
          // 不走 Bearer 的静态 key：sk- key 每次现取（可能被轮换）
          apiKey: "",
          // UA 由 forwardChat 统一设置；这里不再重复声明
          headers: {},

          async fetch(input, init) {
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.toString() : input?.url ?? ""
            const req = input instanceof Request ? input : null
            const method = String(init?.method ?? req?.method ?? "GET").toUpperCase()

            let path = url
            try {
              path = new URL(url).pathname
            } catch {
              /* 不是完整 URL：按原样匹配 */
            }
            // baseURL 已经带 /v1，宿主可能再拼一次；统一收敛到 /chat/completions
            const tail = path.replace(/^.*?\/v1(?=\/)/, "")

            if (method === "GET" && /\/models\/?$/.test(tail)) {
              return modelsResponse(staticModelTable())
            }

            if (!(method === "POST" && /\/chat\/completions\/?$/.test(tail))) {
              return errorResponse(
                501,
                `该端点没有实现：${method} ${url}。本插件只提供 /chat/completions 与 /models。`,
                "invalid_request_error",
                "not_implemented",
              )
            }

            let body = init?.body ?? (req ? await req.text() : undefined)
            if (body instanceof Uint8Array) body = new TextDecoder().decode(body)
            if (body && typeof body === "object" && !(body instanceof String)) {
              body = JSON.stringify(body)
            }

            let parsed = null
            if (typeof body === "string" && body.trim()) {
              try {
                parsed = JSON.parse(body)
              } catch {
                return errorResponse(400, "请求体不是合法 JSON", "invalid_request_error", "invalid_json")
              }
            }

            if (parsed) {
              let changed = false
              const model = resolveModelId(parsed.model)
              if (parsed.model !== model) {
                parsed.model = model
                changed = true
              }
              if (PROMPT_CACHE) {
                const key = promptCacheKey(parsed)
                if (key) {
                  parsed.prompt_cache_key = key
                  changed = true
                }
              }
              if (changed) body = JSON.stringify(parsed)
            }

            let auth
            try {
              auth = await getAuth()
            } catch (e) {
              // loader.fetch 契约：必须返回 Response，不能把宿主存储错误抛出去
              return errorResponse(
                401,
                `Floatboat 登录状态不可用：${redact(errorText(e))}`,
                "authentication_error",
                "sign_in_required",
                { "x-magpie-sign-in": "expired" },
              )
            }
            const headers = new Headers(init?.headers ?? req?.headers ?? {})

            try {
              const response = await forwardChat({
                path: "/chat/completions",
                method: "POST",
                body,
                headers,
                auth,
                getAuth,
                signal: init?.signal ?? req?.signal,
              })

              if (response.status === 402) {
                const upstream = redact(await response.text().catch(() => "")).trim()
                const chars = typeof body === "string" ? body.length : 0
                const approxTokens = Math.ceil(chars / 1.15)
                return errorResponse(
                  402,
                  `Floatboat 账号余额不足（402 credits_exhausted）。这次请求 ${chars} 字符 ≈ ${approxTokens} token；` +
                    "上游按 prompt + max_tokens 预扣积分，当前账号不够。可以先 /compact 压缩会话、" +
                    "换一个余额更多的账号，或重新登录/等下次续期自动领取。" +
                    (upstream ? ` 上游原文：${upstream.slice(0, 200)}` : ""),
                  "insufficient_quota_error",
                  "insufficient_quota",
                )
              }
              return response
            } catch (e) {
              const status = e?.status || 502
              return errorResponse(
                status,
                errorText(e),
                status === 401 ? "authentication_error" : "upstream_error",
                e?.code || "upstream_error",
                status === 401 ? { "x-magpie-sign-in": "expired" } : {},
              )
            }
          },
        }
      },

      // ═══ ⑤ 额度 ══════════════════════════════════════════════════
      // 契约：usage(getAuth, provider, {signal})；第三个参数只在宿主给了 signal 时才传
      async usage(getAuth, _provider, opts = {}) {
        let auth
        try {
          auth = await getAuth()
        } catch {
          return usageError("Floatboat 登录状态不可用，请重新登录一次", { signIn: "expired" })
        }
        const token = tokenOf(auth)
        if (!token && auth?.metadata?.newapiKey) return usageError("该账号只有 sk- key，无法查询积分")
        if (!token) return usageError("Floatboat 未登录")

        // 单账号读取压到 5 秒、不重试：宿主整页只等 12 秒，默认的 20 秒 × 3 次
        // 会把一次慢读放大成一次「读取失败」（见 src/usage-gate.mjs）。
        const key = String(auth?.uid || auth?.accountId || token)
        const read = await quotaGate.read(
          key,
          opts ?? {},
          () => fetchUser(token, { timeoutMs: 5_000, retries: 0 }),
          (e) => e?.status === 401 || e?.status === 403,
        )

        if (read.fatal) {
          return read.error?.status === 401
            ? usageError("Floatboat 登录已过期，请重新登录一次", { signIn: "expired" })
            : usageError(errorText(read.error))
        }
        if (read.aborted) return usagePending("刷新已取消，稍后自动重试")
        if (read.cooling) return usagePending("上次读取失败，稍后自动重试")
        if (read.pending) return usagePending()
        if (read.value !== undefined) {
          const card = buildUsage(read.value, { accountId: auth?.accountId })
          return read.stale ? withStaleNote(card, read.at) : card
        }
        return usageError(errorText(read.error))
      },    },

    // ═══ ⑥ 每账号的模型目录 ═══════════════════════════════════════
    provider: {
      id: PROVIDER,

      // 契约：models(providerInfo, { auth, signal })
      // 返回的是 **OpenCode 的 Model 形状**（宿主原样用，只补 id / providerID），
      // 所以 src/models.mjs 的条目同时带 capabilities 那一套。
      async models(_given, _ctx = {}) {
        // 网关关掉了 /v1/models（实测 404 feature_not_supported），
        // 目录只在插件里；永远不要返回空表。
        return staticModelTable()
      },
    },

    // ⑦ chat.headers —— **故意不实现**。
    // 只要 hooks 里有这个函数，宿主每个请求都会先 infoOf(provider) 再调一遍；
    // 而网关不认 magpie 的会话头，我们没有任何头要加，实现了就是纯白跑。
  }
}
