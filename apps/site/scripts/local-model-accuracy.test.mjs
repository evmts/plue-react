import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
test("the Codex tutorial checks the generated seat and model before starting a flow", () => {
  const guide = readFileSync(new URL("../docs/app/pages/local-quickstart.md", import.meta.url), "utf8")
  const steps = [
    "smthrs generate flow coding", 'set both `seat` and `model` to `"openai:gpt-6-sol"`',
    "export SMITHERS_OPENAI_AUTH=chatgpt", "smthrs flow plan coding", "smthrs flow start coding"
  ]
  let previous = -1
  for (const step of steps) {
    const index = guide.indexOf(step)
    assert.ok(index > previous, step)
    previous = index
  }
  assert.doesNotMatch(guide, /already sets both|keep those defaults/i)
})
