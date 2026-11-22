import test from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { findBrowser, ensureStateInUrl } from "../src/browser-login.mjs"

const WIN_ENV = {
  PROGRAMFILES: "C:\\Program Files",
  "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
  LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
  APPDATA: "C:\\Users\\u\\AppData\\Roaming",
}

test("findBrowser：固定路径命中时完全不查注册表", () => {
  const chrome = join(WIN_ENV.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe")
  let lookups = 0
  const hit = findBrowser({
    platform: "win32",
    env: WIN_ENV,
    exists: (p) => p === chrome,
    lookup: () => {
      lookups++
      return ""
    },
  })
  assert.equal(hit?.name, "Chrome")
  assert.equal(hit.path, chrome)
  assert.equal(lookups, 0, "快路径不应 spawn reg.exe")
})

test("findBrowser：固定路径都没有时才回退注册表", () => {
  const registered = "D:\\Apps\\Chrome\\chrome.exe"
  let lookups = 0
  const hit = findBrowser({
    platform: "win32",
    env: WIN_ENV,
    exists: (p) => p === registered,
    lookup: (exe) => {
      lookups++
      return exe === "chrome.exe" ? registered : ""
    },
  })
  assert.equal(hit?.path, registered)
  assert.ok(lookups > 0, "固定路径落空后应查注册表")
})

// ── ensureStateInUrl：登录页丢了 ?state= 时的归一（对应 "Missing state"）──

test("ensureStateInUrl：登录页缺 state 时补回", () => {
  const out = ensureStateInUrl("https://floatboat.ai/desktop-sign-in", "abc-123")
  assert.equal(out, "https://floatboat.ai/desktop-sign-in?state=abc-123")
})

test("ensureStateInUrl：已有 state 不重复添加", () => {
  const src = "https://floatboat.ai/desktop-sign-in?state=keep"
  assert.equal(ensureStateInUrl(src, "abc-123"), src)
})

test("ensureStateInUrl：带 locale 前缀也补，且保留原有参数", () => {
  const out = ensureStateInUrl("https://floatboat.ai/en/desktop-sign-in?lang=en", "s1")
  const u = new URL(out)
  assert.equal(u.pathname, "/en/desktop-sign-in")
  assert.equal(u.searchParams.get("lang"), "en")
  assert.equal(u.searchParams.get("state"), "s1")
})

test("ensureStateInUrl：非登录页与非 URL 原样返回", () => {
  assert.equal(ensureStateInUrl("https://floatboat.ai/terms", "s1"), "https://floatboat.ai/terms")
  assert.equal(ensureStateInUrl("not a url", "s1"), "not a url")
  assert.equal(ensureStateInUrl("https://floatboat.ai/desktop-sign-in", ""), "https://floatboat.ai/desktop-sign-in")
})
