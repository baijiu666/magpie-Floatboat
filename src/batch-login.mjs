// src/batch-login.mjs —— 批量浏览器登录的编排（不直接开窗口，便于单测）
//
// 场景：手上有 N 个 Floatboat 账号，只能一个个在浏览器里登（因为要收验证码 / 走 Google）。
// 这里把「开窗 → 等回调 → 换 token → 记一条 → 问是否继续」的循环抽出来，
// 由 scripts/login-accounts.mjs 注入真实的浏览器与换取逻辑；测试里注入假的。

/** magpie 登录结果 → 账号文件里的一行（不打印、不记录任何多余字段） */
export function buildAccountRecord(result) {
  return {
    access: String(result?.access ?? ""),
    refresh: String(result?.refresh ?? ""),
    apiKey: String(result?.metadata?.newapiKey ?? result?.apiKey ?? ""),
    label: String(result?.accountId ?? result?.label ?? ""),
  }
}

/**
 * @param {object} o
 * @param {number} [o.total] 最多登录几个（默认 Infinity，由 shouldContinue 决定）
 * @param {(index:number)=>Promise<{code:string,state:string}>} o.openLogin 打开一个登录窗口并等回调
 * @param {(hit:{code:string,state:string})=>Promise<object>} o.exchange 用 code 换 magpie 登录结果
 * @param {(record:object,index:number)=>Promise<void>|void} [o.onResult]
 * @param {(error:Error,index:number)=>Promise<void>|void} [o.onError]
 * @param {(nextIndex:number)=>Promise<boolean>|boolean} [o.shouldContinue]
 * @param {AbortSignal} [o.signal]
 * @returns {Promise<{results:object[], errors:{index:number,error:string}[]}>}
 */
export async function runBatchLogin({
  total = Infinity,
  openLogin,
  exchange,
  onResult,
  onError,
  shouldContinue,
  signal,
} = {}) {
  if (typeof openLogin !== "function" || typeof exchange !== "function") {
    throw new Error("runBatchLogin 需要 openLogin 与 exchange")
  }

  const results = []
  const errors = []

  for (let i = 0; i < total; i++) {
    if (signal?.aborted) break
    try {
      const hit = await openLogin(i)
      const result = await exchange(hit)
      const record = buildAccountRecord(result)
      results.push(record)
      await onResult?.(record, i)
    } catch (e) {
      errors.push({ index: i, error: e?.message || String(e) })
      await onError?.(e, i)
    }

    if (i + 1 >= total) break
    if (shouldContinue && !(await shouldContinue(i + 1))) break
  }

  return { results, errors }
}
