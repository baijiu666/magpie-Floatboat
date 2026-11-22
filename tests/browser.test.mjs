import test from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { findBrowser } from "../src/browser-login.mjs"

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
