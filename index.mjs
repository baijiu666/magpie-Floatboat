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
//   2. 拿 token 换网关的 sk- key，然后把宿主的 /chat/completions 原样转过去。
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

import { PROVIDER, PROVIDER_NAME, ICON, SDK, GATEWAY_BASE } from "./src/config.mjs"
import { staticModelTable, resolveModelId } from "./src/models.mjs"
import { forwardChat, modelsResponse, ensureNewApiKey } from "./src/gateway.mjs"
import { fetchUser, refreshTokens } from "./src/desktop-api.mjs"
import { buildUsage, usageError } from "./src/usage.mjs"
import { claimSignupCredits } from "./src/signup-credits.mjs"
import { importAllFromClient, importFromClient } from "./src/client-import.mjs"
import { mapLimit, parseCredentialBlob } from "./src/bulk-import.mjs"
import { accountLabelOf, buildSignInUrl, completeLogin, expiresAt, jwtExpiresIn, loginWithCode, newState, tokenOf, uidOf } from "./src/auth.mjs"
import { chromiumDeepLinkLogin, findBrowser } from "./src/browser-login.mjs"
import { errorResponse, errorText } from "./src/http.mjs"

/** 本机导入的凭据 → magpie 登录结果（登录方法与 auth.import 共用） */
async function loginFromImported(cred) {
  const result = await completeLogin(
    { accessToken: cred.access, refreshToken: cred.refresh, expiresIn: jwtExpiresIn(cred.access) },
    {},
  )
  if (result?.type === "success") {
    if (cred.apiKey && !result.metadata.newapiKey) {
      result.metadata.newapiKey = cred.apiKey
    }
    // 契约要字符串：只有 sk- key 的账号没有 access，别把 undefined 塞回去
    result.access = String(result.access ?? cred.access ?? "")
    result.refresh = String(result.refresh ?? cred.refresh ?? "")
    if (cred.label) result.accountId = cred.label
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
  const maxConcurrency = Number.isFinite(options?.maxConcurrency) ? Number(options.maxConcurrency) : 4
  // 额外扫描的客户端数据目录（多台机器 / 多份数据拷贝），配合 FLOATBOAT_IMPORT_DIRS 使用
  const importDirs = Array.isArray(options?.importDirs) ? options.importDirs : []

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
          async authorize() {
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
              close: () => controller.abort(),
              async callback(_value, { signal } = {}) {
                const onAbort = () => controller.abort()
                signal?.addEventListener?.("abort", onAbort, { once: true })
                try {
                  const hit = await pending
                  if (hit.state && hit.state !== state) {
                    return {
                      type: "failed",
                      error: "回调里的 state 对不上（可能贴了别的窗口的链接），请重试一次",
                    }
                  }
                  return await loginWithCode({ code: hit.code, state: hit.state || state })
                } catch (e) {
                  return { type: "failed", error: errorText(e) }
                } finally {
                  signal?.removeEventListener?.("abort", onAbort)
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
          async authorize() {
            try {
              return await loginFromImported(await importFromClient({ dirs: importDirs }))
            } catch (e) {
              return { type: "failed", error: errorText(e) }
            }
          },
        },
      ],

      // ── 多账号：magpie 的「导入账号」──────────────
      // 宿主把选中文件的文本一次性交进来（texts），这里两路都吃：
      //   · 文件里有可解析的凭据 → 批量并发换 token（真正的「一键批量导入」）；
      //   · 文件解析不出东西（或没给文件）→ 退回读本机 Floatboat 客户端。
      import: async (texts, { signal } = {}) => {
        const { entries, errors } = parseCredentialBlob(texts ?? [])
        const failures = errors.slice(0, 20).map((e) => ({
          type: "failed",
          error: `第 ${e.line} 行无法识别：${String(e.raw).slice(0, 80)}`,
        }))

        // 文件里没有凭据：沿用旧行为，读本机客户端（多账号一次读全）
        if (entries.length === 0) {
          try {
            const accounts = await importAllFromClient({ dirs: importDirs })
            const results = []
            for (const cred of accounts) {
              if (signal?.aborted) break
              try {
                results.push(await loginFromImported(cred))
              } catch (e) {
                results.push({ type: "failed", error: errorText(e) })
              }
            }
            if (results.length) return results
            return failures.length ? failures : [{ type: "failed", error: "没有读到 Floatboat 账号" }]
          } catch (e) {
            return failures.length ? failures : [{ type: "failed", error: errorText(e) }]
          }
        }

        // 有凭据：并发处理（上限 4，别把上游打爆）
        const results = await mapLimit(entries, 4, async (e) => {
          if (signal?.aborted) return { type: "failed", error: "已取消" }
          try {
            if (e.code) return await loginWithCode({ code: e.code, state: e.state })
            return await loginFromImported(e)
          } catch (err) {
            return { type: "failed", error: errorText(err) }
          }
        })

        // 同一账号只留第一条（uid 去重），其余算重复跳过
        const seen = new Set()
        const unique = []
        for (const r of results) {
          if (r?.type === "success") {
            const key = String(r.uid || r.accountId || "")
            if (key && seen.has(key)) continue
            if (key) seen.add(key)
          }
          unique.push(r)
        }
        return [...unique, ...failures]
      },
      importFrom: "账号文件：JSON / 每行回调链接 / 每行 sk- key；或任意文件以读取本机 Floatboat 客户端",
      importFroms: {
        en: "Accounts file: JSON / callback links (one per line) / sk- keys (one per line); or any file to read the local client",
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
          headers: { "user-agent": "Floatboat/0.6.7" },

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
              const model = resolveModelId(parsed.model)
              // 只有真的改了 model 才重新序列化；没改就保留宿主原始 body
              if (parsed.model !== model) {
                parsed.model = model
                body = JSON.stringify(parsed)
              }
            }

            const auth = await getAuth()
            const headers = new Headers(init?.headers ?? req?.headers ?? {})

            try {
              return await forwardChat({
                path: "/chat/completions",
                method: "POST",
                body,
                headers,
                auth,
                getAuth,
                signal: init?.signal ?? req?.signal,
              })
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
        const auth = await getAuth()
        const token = tokenOf(auth)
        if (!token) return usageError("Floatboat 未登录")

        try {
          const user = await fetchUser(token, { signal: opts?.signal })
          return buildUsage(user, { accountId: auth?.accountId })
        } catch (e) {
          if (e?.status === 401) {
            return usageError("Floatboat 登录已过期，请重新登录一次", { signIn: "expired" })
          }
          return usageError(errorText(e))
        }
      },
    },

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
