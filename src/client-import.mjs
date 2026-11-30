// src/client-import.mjs —— 从本机 Floatboat 桌面端导入登录态
//
// 依据 docs/live-findings.md 的逆向记录：
//   Chromium Local State.os_crypt.encrypted_key → 主密钥
//     → AES-GCM 解 .floatboat/db-encryption-key.enc → SQLCipher key
//     → app.db 的 user_auth / db_metadata → v2 密文 → access/refresh/api_key
//
// Windows 用 DPAPI；macOS / Linux 用 Electron safeStorage 的 Keychain / libsecret 密码
// 派生候选密钥。SQLCipher 用 WASM 版（@7mind.io/sqlcipher-wasm），不引入原生依赖。
// 任何失败都抛一句可读的错误，不打印 secret / 堆栈。

import { execFile, spawn } from "node:child_process"
import { createDecipheriv, pbkdf2Sync } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

const APP_NAMES = ["Floatboat", "floatboat"]
const FIXED_IV = Buffer.alloc(16, 0x20)
const PBKDF2_SALT = "saltysalt"
const KEY_RE = /^[0-9a-f]{64}$/i

function clientImportError(message, cause) {
  const error = new Error(message)
  error.name = "ClientImportError"
  if (cause) error.cause = cause
  return error
}

/** 各平台 Electron userData 候选目录 */
export function userDataDirs({ platform = process.platform, home = homedir(), env = process.env } = {}) {
  let root
  if (platform === "win32") {
    root = String(env.APPDATA || "").trim() || join(home, "AppData", "Roaming")
  } else if (platform === "darwin") {
    root = join(home, "Library", "Application Support")
  } else {
    root = String(env.XDG_CONFIG_HOME || "").trim() || join(home, ".config")
  }
  return APP_NAMES.map((name) => join(root, name))
}

/** 额外目录：显式 dirs + FLOATBOAT_IMPORT_DIRS（Windows 用 ;，其它平台用 :） */
export function extraClientDirs({ platform = process.platform, env = process.env, dirs = [] } = {}) {
  const out = []
  const add = (value) => {
    const text = String(value ?? "").trim().replace(/^["']|["']$/g, "")
    if (!text) return
    for (const part of text.split(platform === "win32" ? ";" : ":")) {
      const clean = part.trim().replace(/^["']|["']$/g, "")
      if (clean) out.push(clean)
    }
  }
  for (const dir of Array.isArray(dirs) ? dirs : [dirs]) {
    if (typeof dir === "string") add(dir)
  }
  add(env.FLOATBOAT_IMPORT_DIRS)
  return out
}

/** 多目录合并后按 access / apiKey / refresh 去重，并补齐缺失字段 */
export function dedupeAccounts(accounts) {
  const map = new Map()
  const order = []
  for (const account of accounts ?? []) {
    const key = String(account?.access || account?.apiKey || account?.refresh || "")
    if (!key) continue
    const prev = map.get(key)
    if (prev) {
      if (!prev.access && account.access) prev.access = account.access
      if (!prev.refresh && account.refresh) prev.refresh = account.refresh
      if (!prev.apiKey && account.apiKey) prev.apiKey = account.apiKey
      continue
    }
    const copy = { ...account }
    map.set(key, copy)
    order.push(copy)
  }
  return order
}

/** 待扫描的客户端数据目录：显式/环境变量 + 平台默认，只保留有 app.db 的目录 */
export function candidateDataDirs({ platform = process.platform, home, env, dirs = [], exists = existsSync } = {}) {
  const list = []
  const seen = new Set()
  const push = (dir) => {
    const text = String(dir ?? "").trim().replace(/[\\/]+$/, "")
    if (!text) return
    let key = text
    if (platform === "win32" || platform === "darwin") key = key.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    list.push(text)
  }

  for (const dir of extraClientDirs({ platform, env, dirs })) push(dir)
  for (const dir of userDataDirs({ platform, home, env })) push(dir)

  return list.filter((dir) => exists(join(dir, ".floatboat", "app.db")))
}

function localStateBlob(dataDir) {
  try {
    const state = JSON.parse(readFileSync(join(dataDir, "Local State"), "utf8"))
    return Buffer.from(String(state?.os_crypt?.encrypted_key ?? ""), "base64")
  } catch {
    return Buffer.alloc(0)
  }
}

// ── 密钥链 / DPAPI ───────────────────────────────────────────────────

const DPAPI_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  "$b64 = [Console]::In.ReadToEnd().Trim()",
  "$blob = [Convert]::FromBase64String($b64)",
  "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($blob, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Convert]::ToBase64String($plain))",
].join("\n")

let dpapiEncoded = null

/** 跑一个需要 stdin 的命令（DPAPI 脚本），异步、超时后等子进程退出 */
function runWithInput(command, args, input, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] })
    let out = ""
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {}
    }, timeoutMs)
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => {
      out += chunk
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    // 子进程先退出时写 stdin 会 emit error；不接住会让宿主进程崩掉
    child.stdin.on("error", () => {})
    child.on("close", (code) => {
      clearTimeout(timer)
      if (timedOut) reject(new Error("timeout"))
      else if (code === 0) resolve(out)
      else reject(new Error(`exit ${code}`))
    })
    child.stdin.end(input)
  })
}

async function dpapiUnprotect(cipher) {
  dpapiEncoded ??= Buffer.from(DPAPI_SCRIPT, "utf16le").toString("base64")
  const input = Buffer.from(cipher).toString("base64")
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", dpapiEncoded]
  for (const exe of ["pwsh", "powershell"]) {
    try {
      const out = (await runWithInput(exe, args, input, 5000)).trim()
      if (out) return Buffer.from(out, "base64")
    } catch {}
  }
  throw clientImportError("解不开 Floatboat 的 DPAPI 凭据。请用当前 Windows 用户打开客户端重新登录一次。")
}

async function macSecret(app) {
  const accounts = [`${app} Key`, app, ""]
  for (const service of [`${app} Safe Storage`, app]) {
    for (const account of accounts) {
      const args = ["find-generic-password", "-s", service]
      if (account) args.push("-a", account)
      args.push("-w")
      try {
        const { stdout } = await execFileAsync("security", args, {
          encoding: "utf8",
          timeout: 5000,
          windowsHide: true,
        })
        const out = String(stdout).trim()
        if (out) return out
      } catch {}
    }
  }
  return ""
}

async function linuxSecret(app) {
  try {
    const { stdout } = await execFileAsync("secret-tool", ["lookup", "application", app], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    })
    return String(stdout).trim()
  } catch {
    return ""
  }
}

const keychainCache = new Map()

/** 平台级的 Keychain/libsecret 候选（与 dataDir 无关，缓存一次） */
async function keychainCandidates(platform) {
  if (!keychainCache.has(platform)) {
    const promise = (async () => {
      const candidates = []
      const seen = new Set()
      const add = (password) => {
        if (!password || seen.has(password)) return
        seen.add(password)
        const iterations = platform === "darwin" ? 1003 : 1
        candidates.push(
          { key: pbkdf2Sync(password, PBKDF2_SALT, iterations, 16, "sha1") },
          { key: pbkdf2Sync(password, PBKDF2_SALT, iterations, 32, "sha1") },
        )
        // 有些版本直接把 keychain 密码当密钥（base64 或原文）
        for (const raw of [Buffer.from(password, "base64"), Buffer.from(password, "utf8")]) {
          if (raw.length === 16 || raw.length === 32) candidates.push({ key: raw })
        }
      }

      for (const app of APP_NAMES) {
        add(platform === "darwin" ? await macSecret(app) : await linuxSecret(app))
      }
      if (platform === "linux") {
        // Chromium basic_text 兜底：没有可用 keyring 时用硬编码 password
        add("peanuts")
      }
      if (!candidates.length) {
        throw clientImportError(
          platform === "darwin"
            ? "读不到 Floatboat 的钥匙串。请解锁登录钥匙串，并允许读取 Floatboat Safe Storage。"
            : "读不到 Floatboat 的 keyring。请安装并解锁 Secret Service（libsecret / gnome-keyring）。",
        )
      }
      return candidates
    })()
    keychainCache.set(platform, promise)
    promise.catch(() => {
      if (keychainCache.get(platform) === promise) keychainCache.delete(platform)
    })
  }
  return keychainCache.get(platform)
}

async function masterKeyCandidates(dataDir, platform) {
  if (platform === "win32") {
    try {
      const wrapped = localStateBlob(dataDir)
      if (wrapped.subarray(0, 5).toString() === "DPAPI") {
        const key = await dpapiUnprotect(wrapped.subarray(5))
        if (key.length === 32) return [{ key }]
      }
    } catch {}
    throw clientImportError("没有读到 Floatboat 的 Windows 登录凭据。请先打开客户端登录一次。")
  }

  const candidates = (await keychainCandidates(platform)).map((candidate) => ({ key: candidate.key }))

  // Local State 里的 os_crypt.encrypted_key 通常还要再解一层，得到真正的主密钥
  const wrapped = localStateBlob(dataDir)
  if (wrapped.length) {
    for (const candidate of candidates.slice()) {
      const out = decryptBytes(wrapped, candidate.key)
      if (out.length === 16 || out.length === 32) candidates.push({ key: out })
    }
  }

  return candidates
}

// ── 解密助手 ─────────────────────────────────────────────────────────

function versionOf(blob) {
  return Buffer.from(blob).subarray(0, 3).toString("ascii")
}

function decryptGcm(key, nonce, tag, ciphertext) {
  const decipher = createDecipheriv("aes-256-gcm", key, nonce)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/** 解 v10/v11 密文，返回 Buffer；GCM 用 32 字节 key，CBC 用 16 字节 key */
function decryptBytes(blob, key) {
  const buf = Buffer.from(blob)
  const version = versionOf(buf)
  const body = version === "v10" || version === "v11" || version === "v20" ? buf.subarray(3) : buf
  const attempts = []

  if (key.length === 32 && body.length >= 28) {
    attempts.push(() => {
      const nonce = body.subarray(0, 12)
      const tag = body.subarray(body.length - 16)
      const ciphertext = body.subarray(12, body.length - 16)
      return decryptGcm(key, nonce, tag, ciphertext)
    })
  }
  if (key.length === 16 && body.length > 0 && body.length % 16 === 0) {
    attempts.push(() => {
      const decipher = createDecipheriv("aes-128-cbc", key, FIXED_IV)
      return Buffer.concat([decipher.update(body), decipher.final()])
    })
    if (body.length > 16 && (body.length - 16) % 16 === 0) {
      attempts.push(() => {
        const decipher = createDecipheriv("aes-128-cbc", key, body.subarray(0, 16))
        return Buffer.concat([decipher.update(body.subarray(16)), decipher.final()])
      })
    }
  }

  for (const attempt of attempts) {
    try {
      return attempt()
    } catch {}
  }
  return Buffer.alloc(0)
}

function decryptText(blob, key) {
  return decryptBytes(blob, key).toString("utf8")
}

/** 解 db-encryption-key.enc → 64 位 hex 的 SQLCipher key */
export function decryptDbKey(blob, candidates) {
  for (const candidate of candidates) {
    const text = decryptText(blob, candidate.key).trim()
    if (KEY_RE.test(text)) return text
  }
  throw clientImportError("解不开 Floatboat 的数据库密钥。请确认客户端已登录，或改用浏览器登录。")
}

function dualDecode(value) {
  const text = String(value ?? "")
  const normalized = text.replace(/-/g, "+").replace(/_/g, "/")
  const base64 = Buffer.from(normalized, "base64")
  const hex = /^[0-9a-f]+$/i.test(text) ? Buffer.from(text, "hex") : Buffer.alloc(0)
  return [base64, hex].filter((buffer) => buffer.length)
}

/** 解析 `v2:nonce:tag:ciphertext`，返回候选字节组合 */
function parseV2(value) {
  const text = String(value ?? "")
  if (!text.startsWith("v2:")) return []
  const parts = text.split(":")
  if (parts.length < 4) return []
  const nonces = dualDecode(parts[1])
  const tags = dualDecode(parts[2])
  const ciphertexts = dualDecode(parts.slice(3).join(":"))
  const out = []
  for (const nonce of nonces) {
    if (nonce.length !== 12) continue
    for (const tag of tags) {
      if (tag.length !== 16) continue
      for (const ciphertext of ciphertexts) out.push({ nonce, tag, ciphertext })
    }
  }
  return out
}

/** 解 user_auth 里的 v2 密文；不是 v2 就原样返回 */
export function decryptV2(value, credentialKey) {
  const text = String(value ?? "")
  if (!text.startsWith("v2:")) return text
  for (const { nonce, tag, ciphertext } of parseV2(text)) {
    try {
      return decryptGcm(credentialKey, nonce, tag, ciphertext).toString("utf8")
    } catch {}
  }
  return ""
}

/** db_metadata 里取 credential_master_key_v1 → 32 字节凭据密钥 */
export function findCredentialKey(rows, masterKeys) {
  for (const row of rows) {
    for (const [name, value] of Object.entries(row ?? {})) {
      if (typeof value !== "string") continue
      const decoded = Buffer.from(value, "base64")
      const looksLikeKey =
        /credential_master_key/i.test(name) ||
        /^v1[01]/.test(value) ||
        versionOf(decoded) === "v10" ||
        versionOf(decoded) === "v11"
      if (!looksLikeKey) continue
      if (decoded.length === 32) return decoded

      for (const input of [Buffer.from(value), ...dualDecode(value)]) {
        for (const candidate of masterKeys) {
          const text = decryptText(input, candidate.key).trim()
          const key = Buffer.from(text, "base64")
          if (key.length === 32) return key
          if (Buffer.from(text, "hex").length === 32) return Buffer.from(text, "hex")
        }
      }
    }
  }
  return null
}

function tokenKind(text) {
  if (/^eyJ[\w-]+\.[\w-]+\./.test(text)) return "jwt"
  if (text.startsWith("sk-")) return "api"
  return ""
}

function decodeCell(value, credentialKey) {
  const decrypted = credentialKey ? decryptV2(value, credentialKey) : String(value ?? "")
  return { plain: decrypted, kind: tokenKind(decrypted) }
}

/** 从 user_auth 行里取所有账号（每行一个账号） */
export function extractAccounts(rows, credentialKey) {
  const accounts = []
  const seen = new Set()

  for (const row of rows) {
    const cells = new Map()
    const cellOf = (value) => {
      if (!cells.has(value)) cells.set(value, decodeCell(value, credentialKey))
      return cells.get(value)
    }
    const pick = (names) => {
      for (const name of names) {
        const value = row?.[name]
        if (typeof value !== "string") continue
        const cell = cellOf(value)
        if (cell.kind) return cell
      }
      return null
    }

    const access = pick(["access_token", "accessToken"])
    const refresh = pick(["refresh_token", "refreshToken"])
    const namedApiKey = pick(["api_key", "apiKey", "key"])
    const jwts = []
    let apiKey = namedApiKey?.kind === "api" ? namedApiKey.plain : ""

    for (const value of Object.values(row ?? {})) {
      if (typeof value !== "string") continue
      const cell = cellOf(value)
      if (cell.kind === "jwt") jwts.push(cell.plain)
      if (cell.kind === "api" && !apiKey) apiKey = cell.plain
    }

    // 没有明确的 refresh_token 列就不猜：其它 JWT 可能是 id_token
    const refreshPlain = refresh?.kind === "jwt" ? refresh.plain : ""
    const accessPlain =
      access?.kind === "jwt" ? access.plain : jwts.find((value) => value !== refreshPlain) || ""
    if (!accessPlain && !apiKey && !refreshPlain) continue

    const key = accessPlain || apiKey || refreshPlain
    if (seen.has(key)) continue

    seen.add(key)
    accounts.push({ access: accessPlain || "", refresh: refreshPlain, apiKey })
  }

  if (!accounts.length) throw clientImportError("客户端数据库里没有可用的登录凭据。请打开 Floatboat 重新登录一次。")
  return accounts
}

// ── 打开 SQLCipher 数据库 ────────────────────────────────────────────

let sqlitePromise = null

async function loadSqlite() {
  if (!sqlitePromise) {
    sqlitePromise = import("@7mind.io/sqlcipher-wasm")
      .then((mod) => mod.init())
      .catch((e) => {
        sqlitePromise = null
        throw clientImportError(
          "本机导入需要 SQLCipher 运行库（@7mind.io/sqlcipher-wasm）。请重新安装插件后再试，或使用浏览器登录。",
          e,
        )
      })
  }
  return sqlitePromise
}

function copyDb(module, path, dbBytes, walBytes) {
  for (const name of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      module.FS.unlink(name)
    } catch {}
  }
  module.FS.writeFile(path, dbBytes)
  if (walBytes) module.FS.writeFile(`${path}-wal`, walBytes)
}

let dbSeq = 0

function openDatabase(sqlite, module, dbBytes, walBytes, dbKey) {
  // 客户端用的是 raw key（SQLCipher 的 x'…' 语法），不是 passphrase
  const path = `/floatboat-${++dbSeq}.db`
  copyDb(module, path, dbBytes, walBytes)
  let db
  try {
    db = sqlite.open(path)
    db.exec(`PRAGMA key = "x'${dbKey}'"`)
    const rows = db.query("SELECT count(*) AS n FROM sqlite_master")
    if (Number(rows?.[0]?.n) > 0) return { db, path }
  } catch {}
  try {
    db?.close()
  } catch {}
  for (const name of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      module.FS.unlink(name)
    } catch {}
  }
  throw clientImportError("数据库打不开：SQLCipher key 不对，或客户端数据库已损坏。请改用浏览器登录。")
}

/**
 * 从一个客户端数据目录读取全部账号。
 * @param {string} dataDir Electron userData 目录（其下有 .floatboat/app.db）
 */
async function readAccountsFromDir(dataDir, options = {}) {
  const platform = String(options.platform ?? process.platform)
  const appDir = join(dataDir, ".floatboat")
  const dbFile = join(appDir, "app.db")
  const keyFile = join(appDir, "db-encryption-key.enc")
  if (!existsSync(dbFile) || !existsSync(keyFile)) {
    throw clientImportError("没有找到 Floatboat 的登录数据库。请先打开客户端登录一次，或使用浏览器登录。")
  }

  const masterKeys = await masterKeyCandidates(dataDir, platform)
  const [keyBytes, dbBytes] = await Promise.all([readFile(keyFile), readFile(dbFile)])
  const walBytes = existsSync(`${dbFile}-wal`) ? await readFile(`${dbFile}-wal`) : null
  const dbKey = decryptDbKey(keyBytes, masterKeys)

  const sqlite = await loadSqlite()
  const module = sqlite.module
  if (!module?.FS) throw clientImportError("SQLCipher 运行库初始化失败，请重新安装插件。")

  let db
  let path
  try {
    const opened = openDatabase(sqlite, module, dbBytes, walBytes, dbKey)
    db = opened.db
    path = opened.path
    let authRows
    let metaRows
    try {
      authRows = db.query("SELECT * FROM user_auth ORDER BY rowid")
      metaRows = db.query("SELECT * FROM db_metadata")
    } catch (e) {
      throw clientImportError(
        "客户端数据库结构不对（读不到 user_auth / db_metadata）。请确认 Floatboat 版本，或改用浏览器登录。",
        e,
      )
    }
    const credentialKey = findCredentialKey(metaRows, masterKeys)
    if (!credentialKey) {
      // 老版本 / 特殊构建可能直接存明文；先按明文解一遍，再报密钥缺失
      try {
        return extractAccounts(authRows, null)
      } catch (error) {
        throw clientImportError(
          "读不到 Floatboat 的凭据密钥（db_metadata.credential_master_key_v1）："
            + `${error?.message ?? error}。请打开客户端重新登录一次，或改用浏览器登录。`,
          error,
        )
      }
    }
    return extractAccounts(authRows, credentialKey)
  } finally {
    try {
      db?.close()
    } catch {}
    if (path) {
      for (const name of [path, `${path}-wal`, `${path}-shm`]) {
        try {
          module.FS.unlink(name)
        } catch {}
      }
    }
  }
}

/** 扫描所有候选目录，合并去重；某个目录失败不影响其它目录 */
async function readClientAccounts(options = {}) {
  const platform = String(options.platform ?? process.platform)
  const dirs = candidateDataDirs({ ...options, platform })
  if (!dirs.length) {
    throw clientImportError("没有找到 Floatboat 桌面端的数据目录。请先安装并登录一次客户端，或使用浏览器登录。")
  }

  const accounts = []
  const errors = []
  for (const dir of dirs) {
    if (options.signal?.aborted) throw clientImportError("导入已取消")
    try {
      accounts.push(...(await readAccountsFromDir(dir, { ...options, platform })))
    } catch (e) {
      if (options.signal?.aborted) throw e
      errors.push(e)
    }
  }

  const merged = dedupeAccounts(accounts)
  if (merged.length) return merged

  const first = errors.find((e) => e?.name === "ClientImportError") ?? errors[0]
  throw first ?? clientImportError("没有读到 Floatboat 账号。请打开客户端登录一次，或使用浏览器登录。")
}

/** 从本机导入第一个账号（登录方法用） */
export async function importFromClient(options = {}) {
  const [first] = await readClientAccounts(options)
  return first
}

/** 从本机导入全部账号（magpie 的 auth.import 用） */
export async function importAllFromClient(options = {}) {
  return readClientAccounts(options)
}