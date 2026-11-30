// 模型目录；事实边界与倍率说明见 docs/live-findings.md 与 docs/contract-alignment.md。

import { GATEWAY_BASE, SDK } from "./config.mjs"

const K = 1024

/** access: "pro" 是实测标注，不是契约字段，只留在源码里。 */
export const CATALOG = [
  { id: "lite", name: "Lite 模式", ratio: 0.1, context: 128 * K, output: 16 * K },

  // 2026-11-23 路由组实测：1,048,563 token 通过、1,048,576 被 400 拒。
  { id: "deepseek-v4.1-flash", name: "DeepSeek-v4.1-flash", ratio: 0.1, context: 1024 * K - 13, output: 32 * K },
  { id: "deepseek-v4-pro", name: "DeepSeek-v4-pro", ratio: 0.3, context: 128 * K, output: 32 * K, reasoning: true },

  { id: "gemini-3.8-flash", name: "Gemini-3.8-flash", ratio: 0.25, context: 1_000 * K, output: 64 * K, vision: true },
  { id: "gemini-4-hydrogen", name: "Gemini-4-hydrogen", ratio: 0.6, context: 1_000 * K, output: 64 * K, vision: true, access: "pro" },
  { id: "gemini-4-argon", name: "Gemini-4-argon", ratio: 0.8, context: 1_000 * K, output: 64 * K, vision: true, access: "pro" },
  { id: "gemini-4-neon", name: "Gemini-4-neon", ratio: 1, context: 1_000 * K, output: 64 * K, vision: true },
  { id: "gemini-4-carbon", name: "Gemini-4-carbon", ratio: 1.5, context: 1_000 * K, output: 64 * K, vision: true },

  { id: "gpt-6.2-sol", name: "GPT-6.2-sol", ratio: 0.8, context: 400 * K, output: 32 * K, vision: true, reasoning: true },
  { id: "gpt-6.1-sol", name: "GPT-6.1-sol", ratio: 0.8, context: 400 * K, output: 32 * K, vision: true, reasoning: true },
  { id: "gpt-6.2-astra", name: "GPT-6.2-astra", ratio: 3.2, context: 400 * K, output: 32 * K, vision: true, reasoning: true },
  { id: "gpt-6-astra", name: "GPT-6-astra", ratio: 4, context: 400 * K, output: 32 * K, vision: true, reasoning: true, access: "pro" },

  { id: "claude-sonnet-5.5", name: "Claude-sonnet-5.5", ratio: 0.8, context: 200 * K, output: 64 * K, vision: true, access: "pro" },
]

const ALIASES = new Map([
  ["deepseek-v4-flash", "deepseek-v4.1-flash"],
  ["deepseek-flash", "deepseek-v4.1-flash"],
  ["auto", "lite"],
  ["default", "lite"],
])

export function resolveModelId(raw) {
  const key = String(raw ?? "").trim()
  if (!key) return "lite"
  return ALIASES.get(key.toLowerCase()) ?? key
}

/** 两套字段并集：config 读顶层，provider.models 读 capabilities。 */
function toModelEntry(m) {
  const vision = m.vision === true
  const reasoning = m.reasoning === true
  // 五个模态键必须显式布尔：省掉 image 不等于不支持。
  const capsIn = { text: true, image: vision, audio: false, video: false, pdf: false }
  const capsOut = { text: true, image: false, audio: false, video: false, pdf: false }
  return {
    id: m.id,
    name: m.name,
    status: "active",
    rate: m.ratio,
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    // 插件估计值，不是上游下发的限制。
    limit: { context: m.context, output: m.output },

    reasoning,
    attachment: vision,
    tool_call: true,
    modalities: {
      input: vision ? ["text", "image"] : ["text"],
      output: ["text"],
    },

    api: { id: m.id, url: GATEWAY_BASE, npm: SDK },
    capabilities: {
      temperature: true,
      reasoning,
      attachment: vision,
      toolcall: true,
      input: capsIn,
      output: capsOut,
      interleaved: false,
    },
  }
}

const TEMPLATE = Object.fromEntries(
  CATALOG.map((m) => {
    const entry = toModelEntry(m)
    for (const value of Object.values(entry)) {
      if (value && typeof value === "object") {
        for (const nested of Object.values(value)) {
          if (nested && typeof nested === "object") Object.freeze(nested)
        }
        Object.freeze(value)
      }
    }
    return [m.id, Object.freeze(entry)]
  }),
)

/** config 钩子用的静态表；外层每次新建，模板不可变。 */
export function staticModelTable() {
  return { ...TEMPLATE }
}
