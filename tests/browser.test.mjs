import test from "node:test"
import assert from "node:assert/strict"
import { isAbsolute, win32 } from "node:path"
import { findBrowser, ensureStateInUrl, registryKeyPaths, HOOK_SOURCE } from "../src/browser-login.mjs"

const WIN_ENV = {
  PROGRAMFILES: "C:\\Program Files",
  "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
  LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
  APPDATA: "C:\\Users\\u\\AppData\\Roaming",
}

test("findBrowser：固定路径命中时完全不查注册表", () => {
  const chrome = win32.join(WIN_ENV.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe")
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

test("注册表键保留 Windows 反斜杠，注入脚本保留转义", () => {
  assert.deepEqual(registryKeyPaths("chrome.exe", "HKCU"), [
    "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe",
    "HKCU\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe",
  ])
  assert.ok(HOOK_SOURCE.includes("DEEP = /^(aoe|dsagent):\\/\\//i"))
})

test("Windows 环境变量缺失时不会用相对路径去 spawn", () => {
  const seen = []
  const hit = findBrowser({
    platform: "win32",
    env: {},
    exists: (p) => {
      seen.push(p)
      return true
    },
    lookup: () => "",
  })
  assert.equal(hit, null)
  assert.deepEqual(seen, [])
  for (const candidate of seen) assert.ok(isAbsolute(candidate))
})

test("ensureStateInUrl：缺 state 时补回，已有/非登录页不动", () => {
  assert.equal(
    ensureStateInUrl("https://floatboat.ai/desktop-sign-in", "abc"),
    "https://floatboat.ai/desktop-sign-in?state=abc",
  )
  const kept = "https://floatboat.ai/desktop-sign-in?state=keep"
  assert.equal(ensureStateInUrl(kept, "abc"), kept)
  const locale = ensureStateInUrl("https://floatboat.ai/en/desktop-sign-in?lang=en", "s1")
  const u = new URL(locale)
  assert.equal(u.pathname, "/en/desktop-sign-in")
  assert.equal(u.searchParams.get("lang"), "en")
  assert.equal(u.searchParams.get("state"), "s1")
  assert.equal(ensureStateInUrl("https://floatboat.ai/terms", "s1"), "https://floatboat.ai/terms")
  assert.equal(ensureStateInUrl("not a url", "s1"), "not a url")
  assert.equal(ensureStateInUrl("https://floatboat.ai/desktop-sign-in", ""), "https://floatboat.ai/desktop-sign-in")
  assert.equal(
    ensureStateInUrl("https://evil.example/desktop-sign-in", "s1", "https://floatboat.ai"),
    "https://evil.example/desktop-sign-in",
  )
})
