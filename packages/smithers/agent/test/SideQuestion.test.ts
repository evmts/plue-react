import { expect, it } from "vitest"
import { ask, prepare, type PrepareInput } from "../src/SideQuestion.ts"

const pin = { provider: "fixture", modelId: "model" }
const context = { ...pin, system: [], history: [], prompt: "task", contextWindowTokens: 128 }
const input: PrepareInput = {
  context,
  maxOutputTokens: 16,
  question: "duration",
  systemMessage: "estimate",
  adapter: { ...pin, countTokens: () => 10, ask: async () => ({ ...pin, answer: "5" }) }
}

it("refuses invalid budgets, unmeasurable inputs and an excerpt that cannot fit", () => {
  const count = (countTokens: PrepareInput["adapter"]["countTokens"]) =>
    prepare({ ...input, adapter: { ...input.adapter, countTokens } })
  expect(() => prepare({ ...input, context: { ...context, contextWindowTokens: 0 } })).toThrow("contextWindowTokens")
  expect(() => prepare({ ...input, maxOutputTokens: Infinity })).toThrow("maxOutputTokens")
  expect(() => count(() => NaN)).toThrow("not finite")
  expect(() => count(() => 120)).toThrow("too small")
  expect(() => count((messages) => String(messages[1]?.["content"]).includes("excerpt") ? NaN : 120)).toThrow(
    "not finite"
  )
})

it("holds provider and model pins across preparation, dispatch and the returned answer", async () => {
  const request = prepare(input)
  const signal = new AbortController().signal
  const { adapter } = input
  expect(() => prepare({ ...input, context: { ...context, provider: "other" } })).toThrow("Provider mismatch")
  expect(() => prepare({ ...input, context: { ...context, modelId: "other" } })).toThrow("Model mismatch")
  expect(() => ask({ ...adapter, provider: "other" }, request, signal)).toThrow("Provider pin")
  expect(() => ask({ ...adapter, modelId: "other" }, request, signal)).toThrow("Model pin")
  expect(() => ask(adapter, { ...request, tools: JSON.parse("[\"tool\"]") }, signal)).toThrow("Tools must be empty")
  expect(() => ask(adapter, { ...request, representation: "native" }, signal)).toThrow("requires fork")
  const mismatch = { ...adapter, ask: async () => ({ ...pin, provider: "other", answer: "5" }) }
  await expect(ask(mismatch, request, signal)).rejects.toThrow("Response provider")
})
