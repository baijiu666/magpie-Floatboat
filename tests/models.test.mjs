import test from "node:test"
import assert from "node:assert/strict"
import { CATALOG, resolveModelId, staticModelTable } from "../src/models.mjs"

const MODALITIES = ["text", "image", "audio", "video", "pdf"]

test("目录里的模型都能拿到条目，且五个模态键都是布尔", () => {
  const table = staticModelTable()
  const ids = CATALOG.map((model) => model.id)
  assert.equal(ids.length, 13)
  assert.equal(new Set(ids).size, 13)
  for (const id of ids) {
    const model = table[id]
    assert.ok(model, `缺模型 ${id}`)
    assert.equal(model.status, "active")
    assert.equal(typeof model.capabilities.toolcall, "boolean")
    for (const modality of MODALITIES) {
      assert.equal(typeof model.capabilities.input[modality], "boolean", `${id}.capabilities.input.${modality} 必须是布尔`)
      assert.equal(typeof model.capabilities.output[modality], "boolean", `${id}.capabilities.output.${modality} 必须是布尔`)
    }
    assert.ok(model.limit.context > 0)
  }
})

test("config 钩子那条路径读的顶层平字段都在（写进 capabilities 里宿主不读）", () => {
  for (const [id, model] of Object.entries(staticModelTable())) {
    assert.equal(typeof model.reasoning, "boolean", `${id}.reasoning 要在顶层`)
    assert.equal(typeof model.attachment, "boolean", `${id}.attachment 要在顶层`)
    assert.equal(typeof model.tool_call, "boolean", `${id}.tool_call 是 config 路径的拼写`)
    assert.ok(Array.isArray(model.modalities?.input), `${id}.modalities.input 要在顶层`)
    assert.ok(Array.isArray(model.modalities?.output))
    assert.equal(model.attachment, model.capabilities.attachment)
    assert.equal(model.reasoning, model.capabilities.reasoning)
  }
})

test("provider.models 那条路径要的是 Model 形状：api / capabilities / rate", () => {
  for (const [id, model] of Object.entries(staticModelTable())) {
    assert.equal(model.api?.id, id, `${id}.api.id 应等于上游 id`)
    assert.match(String(model.api?.npm), /^@ai-sdk\//, `${id}.api.npm 要写清`)
    assert.equal(typeof model.capabilities.temperature, "boolean")
    assert.equal(typeof model.capabilities.interleaved, "boolean")
    assert.equal(typeof model.rate, "number", `${id}.rate 是实测倍率`)
    assert.ok(model.cost && typeof model.cost.cache?.read === "number")
  }
  const modelTable = staticModelTable()
  assert.equal(modelTable["lite"].rate, 0.1)
  assert.equal(modelTable["gpt-6-astra"].rate, 4)
  assert.equal(modelTable["deepseek-v4.1-flash"].limit.context, 1024 * 1024 - 13)
})

test("识图模型：modalities 与 capabilities 两边都说 yes", () => {
  const modelTable = staticModelTable()
  assert.deepEqual(modelTable["gemini-4-neon"].modalities.input, ["text", "image"])
  assert.equal(modelTable["gemini-4-neon"].capabilities.input.image, true)
  assert.equal(modelTable["deepseek-v4-pro"].capabilities.input.image, false)
  assert.deepEqual(modelTable["deepseek-v4-pro"].modalities.input, ["text"])
})

test("别名收敛到上游 id", () => {
  assert.equal(resolveModelId("deepseek-flash"), "deepseek-v4.1-flash")
  assert.equal(resolveModelId("auto"), "lite")
  assert.equal(resolveModelId("Gemini-4-Argon"), "Gemini-4-Argon")
  assert.equal(staticModelTable()["gemini-4-argon"].id, "gemini-4-argon")
  assert.equal(resolveModelId(undefined), "lite")
})

test("识图能力按家族给", () => {
  const modelTable = staticModelTable()
  assert.equal(modelTable["gemini-4-neon"].capabilities.input.image, true)
  assert.equal(modelTable["claude-sonnet-5.5"].capabilities.input.image, true)
  assert.equal(modelTable["deepseek-v4-pro"].capabilities.input.image, false)
  assert.equal(modelTable["lite"].capabilities.input.image, false)
})
