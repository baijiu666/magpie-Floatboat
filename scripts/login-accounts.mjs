#!/usr/bin/env node
// scripts/login-accounts.mjs —— 批量浏览器登录：一个个开窗，登完自动记一条，最后给你一个账号文件
//
// 适合「每个号都要收验证码 / 走 Google，没法完全无人值守」的情况：
// 每次只弹一个受控窗口，你登完它自己关、自己记、自动弹下一个。
//
// 用法：
//   node scripts/login-accounts.mjs --out accounts.jsonl            # 一直问到你说停
//   node scripts/login-accounts.mjs --out accounts.jsonl --count 5  # 登 5 个就停
//   node scripts/login-accounts.mjs --out accounts.jsonl --count 5 --yes  # 不问，连开 5 个
//
// 完成后：magpie 里「导入账号」选这个文件即可（配合 0.1.9 的批量导入）。

import { appendFileSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline/promises"
import { chromiumDeepLinkLogin, findBrowser } from "../src/browser-login.mjs"
import { buildSignInUrl, loginWithCode, newState } from "../src/auth.mjs"
import { runBatchLogin } from "../src/batch-login.mjs"

function parseArgs(argv) {
  const out = { out: "accounts.jsonl", count: 0, yes: false, timeout: 300 }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--out" || arg === "-o") out.out = argv[++i]
    else if (arg === "--count" || arg === "-n") out.count = Number(argv[++i]) || 0
    else if (arg === "--timeout") out.timeout = Number(argv[++i]) || 300
    else if (arg === "--yes" || arg === "-y") out.yes = true
    else if (arg === "--help" || arg === "-h") out.help = true
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  console.log(`用法: node scripts/login-accounts.mjs [--out accounts.jsonl] [--count N] [--timeout 秒] [--yes]

  --out, -o    输出文件（默认 accounts.jsonl，逐条追加，中断也不丢已登录的）
  --count, -n  最多登录几个（默认不限，每登完一个问你一次）
  --timeout    每个账号等回调的秒数（默认 300）
  --yes, -y    不询问，连续开窗（建议配合 --count）
  -h, --help   帮助`)
  process.exit(0)
}

const browser = findBrowser()
if (!browser) {
  console.error("没有找到 Chromium 内核浏览器（Chrome / Edge / 360 / QQ 等）。装一个再试。")
  process.exit(1)
}

writeFileSync(args.out, "", { mode: 0o600 })
console.log(`浏览器：${browser.name}`)
console.log(`输出：${args.out}`)
console.log(args.count ? `计划登录 ${args.count} 个账号` : "每登录完一个会询问是否继续（Ctrl+C 随时停止，已登录的不会丢）")

const rl = args.yes ? null : createInterface({ input: process.stdin, output: process.stdout })
const controller = new AbortController()
process.on("SIGINT", () => {
  controller.abort()
  console.log("\n已中断：已登录的账号都写在文件里了。")
  process.exit(130)
})

const { results, errors } = await runBatchLogin({
  total: args.count || Infinity,
  signal: controller.signal,
  openLogin: async (index) => {
    const state = newState()
    const url = buildSignInUrl(state)
    console.log(`\n[${index + 1}] 已打开登录窗口，请用第 ${index + 1} 个账号完成登录（${args.timeout}s 超时）…`)
    return chromiumDeepLinkLogin({ browser, url, timeoutMs: args.timeout * 1000, signal: controller.signal })
  },
  exchange: async ({ code, state }) => loginWithCode({ code, state }),
  onResult: (record, index) => {
    appendFileSync(args.out, JSON.stringify(record) + "\n")
    console.log(`[ok] 第 ${index + 1} 个账号已保存${record.label ? `：${record.label}` : ""}`)
  },
  onError: (e, index) => {
    console.error(`[!] 第 ${index + 1} 个失败：${e?.message || e}`)
  },
  shouldContinue: async () => {
    if (!rl) return true
    const answer = (await rl.question("继续下一个账号？[Y/n] ")).trim().toLowerCase()
    return answer === "" || answer === "y" || answer === "yes"
  },
})

rl?.close()
console.log(`\n完成：成功 ${results.length}，失败 ${errors.length}`)
console.log(`下一步：magpie 里打开 Floatboat →「导入账号」→ 选 ${args.out}`)
