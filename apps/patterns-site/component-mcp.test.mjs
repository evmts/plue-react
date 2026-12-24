// An agent uses components through the real MCP handler, offline and in a live studio.
// Run with node --test apps/patterns-site/component-mcp.test.mjs.
import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { callTool, startStudioWithMcp } from "./tour/studio-host.mjs"

let browser, host
before(async () => {
  host = await startStudioWithMcp()
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  await host?.close()
})

const agentFor = token => async (command, args = {}) => {
  const { isError, payload } = await callTool(host.url, command, args, { token })
  return { ...payload, isError }
}
const ok = result => {
  assert.equal(result.isError, false, JSON.stringify(result).slice(0, 400))
  return result
}
const named = (components, name) => components.find(item => item.name === name)

test("an agent without a browser finds, inserts, configures, connects and exports a component", async () => {
  const found = ok(await agentFor()("list_components", { query: "verdict" }))
  const review = named(found.components, "Code Review")
  assert.deepEqual(review.inputs.map(item => item.type), ["PullRequest"])
  assert.ok(review.settings.some(item => item.key === "threshold"))
  assert.equal(ok(await agentFor()("list_components", { query: "no such component" })).components.length, 0)

  const session = ok(await agentFor()("create_studio_session", { template: "blank" }))
  const agent = agentFor(session.mcpToken)
  ok(await agent("get_studio_state"))
  ok(await agent("set_trigger", { kind: "pull", name: "On PR", text: "main", event: "opened" }))
  const inserted = ok(await agent("insert_component", { componentId: review.id, settings: { threshold: "91" } }))
  const nodeIndex = inserted.selectedNodeIndex
  ok(await agent("add_block", { kind: "agent", name: "Report", role: "Writer", text: "Report the outcome of" }))
  const { nodes } = ok(await agent("get_studio_state"))
  const target = nodes.findIndex(node => node.name === "Report")
  const wired = ok(await agent("connect_component", { sourceNodeIndex: nodeIndex, output: "verdict", targetNodeIndex: target }))
  assert.match(wired.token, /^\{\{[\w-]+\}\}$/)

  const before = ok(await agent("get_studio_state")).flow
  const rejected = await agent("configure_component", { nodeIndex, settings: { threshold: "900" } })
  assert.equal(rejected.isError, true)
  assert.match(JSON.stringify(rejected), /100/)
  assert.deepEqual(ok(await agent("get_studio_state")).flow, before)

  // The export runs the resolved body, never a reference the host can't load.
  const exported = JSON.stringify(ok(await agent("export_skill", { format: "typescript" })))
  assert.match(exported, /91/)
  assert.doesNotMatch(exported, new RegExp(review.id))

  const refused = await agent("fork_component", { nodeIndex })
  assert.equal(refused.isError, true)
  assert.match(JSON.stringify(refused), /Open the studio/)
})

test("an agent creates and forks components in a live studio, and waits while the person edits one", async t => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 880 } })
  const errors = []
  page.setDefaultTimeout(8000)
  page.on("pageerror", error => errors.push(error.message))
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()) })
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.addInitScript(() => localStorage.setItem("smithers.flows.welcome.v1", "seen"))
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await page.goto(host.url)
  await page.waitForSelector("#world .node")
  await page.locator('[data-action="connect"]').first().click()
  await page.locator("[data-action=pair-claude]").click()
  await page.locator("#popup.connect .mcp-status.live").waitFor()
  const [, token] = (await page.evaluate(() => navigator.clipboard.readText())).match(/Bearer (pms_[\w.-]+)/)
  await page.locator('#popup.connect [data-action="close"]').click()
  const agent = agentFor(token)

  const { components } = ok(await agent("list_components"))
  ok(await agent("get_studio_state"))
  const review = ok(await agent("insert_component", { componentId: named(components, "Code Review").id, position: 0 }))
  await page.locator(".node.component").waitFor()
  assert.equal(await page.locator(".node.component").count(), 1)

  const forked = ok(await agent("fork_component", { nodeIndex: review.selectedNodeIndex, name: "Team review" }))
  assert.equal(forked.component.source, "mine")
  await page.locator(`#palette [data-component="${forked.component.id}"]`).waitFor()

  const created = ok(await agent("create_component", {
    name: "Summarize",
    definition: {
      inputs: [{ key: "source", label: "Source", type: "Text" }],
      steps: [{ kind: "agent", name: "Summary", role: "Writer", text: "Summarize {{source}}", key: "summary" }],
      outputs: [{ key: "summary", label: "Summary", type: "Text", from: "summary" }]
    }
  }))
  assert.deepEqual(created.component.outputs.map(item => item.type), ["Text"])
  assert.deepEqual(ok(await agent("list_components", { query: "mine" })).components.map(item => item.name).sort(), ["Summarize", "Team review"])

  // Undo restores the reference the fork replaced and keeps the saved copy.
  await page.locator('[data-action="undo"]').first().click()
  ok(await agent("get_studio_state"))
  assert.ok(named(ok(await agent("list_components")).components, "Team review"))

  await page.locator('#library [data-action="new-component"]').click()
  await page.locator("#component-bar").waitFor()
  const state = ok(await agent("get_studio_state"))
  assert.equal(state.name, await page.evaluate(() => JSON.parse(localStorage.getItem("smithers.patterns.draft.v1")).name))
  const held = await agent("rename_workflow", { name: "Changed underneath" })
  assert.equal(held.isError, true)
  assert.match(JSON.stringify(held), /editing a component/)
  assert.ok(await page.locator(".setup-live").isHidden())
})
