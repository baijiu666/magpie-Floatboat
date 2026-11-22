// tests/helpers.mjs —— 测试共用的网络桩 / JSON 响应

/** 拦掉真实网络：把 globalThis.fetch 换成一个记录器，结束后恢复 */
export function withStubFetch(handler, fn) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(String(url), init)
  }
  // 用 then 包一层：fn 同步抛错时也要恢复 fetch
  return Promise.resolve()
    .then(() => fn(calls))
    .finally(() => {
      globalThis.fetch = original
    })
}

/** 一行 JSON Response */
export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

/** 一条最小的 SSE 聊天响应 */
export function sseResponse() {
  return new Response('data: {"id":"x","choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })
}