import assert from "node:assert/strict"
import { test } from "node:test"
import { examples, operations } from "../../packages/smithers/agent/integrations/src/connectors/Catalog.ts"
import { connectors } from "./site/connector-catalog.mjs"
import { block } from "./site/flow.mjs"
import { needs } from "./site/providers.mjs"

test("connector actions and incoming events match the integration examples", () => {
  assert.equal(operations.length, examples.length)
  assert.equal(new Set(connectors.map(item => item.service + "." + item.name)).size, 50)
  assert.equal(connectors.filter(item => item.kind === "event").length, 2)
  assert.deepEqual(connectors, operations.map(({ service, name, kind }, index) => ({
    service, name, kind, fields: Object.keys(examples[index].input)
  })))
})

test("GitHub connector tools require repository setup for manual runs", () => {
  const flow = { trigger: block("manual"), steps: [block("tool", "Read", { role: "connectors.github.getPullRequest" })] }
  assert.deepEqual(needs(flow).github, { manual: true, webhooks: false })
  flow.steps[0].role = "connectors.gmail.getThread"
  assert.equal(needs(flow).github.manual, false)
})
