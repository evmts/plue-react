import assert from "node:assert/strict"
import { test } from "node:test"
import { block } from "./site/flow.mjs"
import { assignments } from "./site/setup.mjs"
import { triggerTarget } from "./site/trigger-test.mjs"

test("activation requires a complete host and current repository webhook access", () => {
  const flow = { name: "Check", trigger: block("pull"), steps: [block("approve")] }
  const installation = {
    account: "account", id: "app", revision: 1, available: true,
    repositories: [{ id: "repo", available: true }],
    webhooks: { active: true, events: ["push"] }
  }
  const source = {
    registry: { account: "account", github: { installations: [installation] } },
    triggers: { publish() {}, disable() {} }
  }
  const state = assignments(flow, "account")
  state.confirmed = "account"
  state.github = { installation: "app", revision: 1, repository: "repo" }
  assert.match(triggerTarget(flow, source).issue, /webhook/)
  installation.webhooks.events.push("pull_request")
  assert.equal(triggerTarget(flow, source).service, source.triggers)
  installation.revision++
  assert.ok(triggerTarget(flow, source).issue)
  installation.revision--
  installation.repositories[0].available = false
  assert.ok(triggerTarget(flow, source).issue)
  flow.trigger = block("schedule")
  assert.equal(triggerTarget(flow, source).service, source.triggers)
  delete source.triggers.disable
  assert.ok(triggerTarget(flow, source).issue)
  flow.trigger = block("manual")
  assert.match(triggerTarget(flow, source).issue, /Play/)
})
