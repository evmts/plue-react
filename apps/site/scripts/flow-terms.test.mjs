import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
test("flows defines protected actions and the supported personal edit action at first use", () => {
  const text = readFileSync(new URL("../docs/app/pages/flows.md", import.meta.url), "utf8")
  assert.match(text, /System flows are protected actions/)
  const edit = text.split(/^## /m).find(section => section.startsWith("Edit, inspect, and delete\n"))
  assert.ok(edit, "missing personal flow editing instructions")
  assert.match(edit, /^- \*\*Edit:\*\* .*draft from the saved flow.*\*\*Save\*\*/m)
  assert.doesNotMatch(text, /\/flow\.edit|\/flow\.source/)
  assert.match(text, /personal revisions do not replace them/)
})
