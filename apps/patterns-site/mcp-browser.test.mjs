// End-to-end Playwright test of live MCP UI control and workflow authoring
// over Streamable HTTP MCP + WebSockets against the actual Patterns Studio UI.
import { toolbarAction } from "./tour/toolbar-actions.mjs"
import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { startStudioWithMcp, mcpCall, callTool } from "./tour/studio-host.mjs"

let host, browser
before(async () => {
  await (await import("./build.mjs")).bundle()
  host = await startStudioWithMcp()
  browser = await chromium.launch()
})

after(async () => {
  await browser?.close()
  await host?.close()
})

test("agent connects to live browser studio via MCP, authors workflows, controls the UI, and honors rotation and disconnect", async t => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 880 } })
  const errors = []
  page.setDefaultTimeout(8000)
  page.on("pageerror", e => errors.push(e.message))
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()) })
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })

  await page.goto(host.url)
  await page.waitForSelector("#world .node")

  // Opening a session alone does not mean the agent has connected.
  const connect = page.locator('[data-action="connect"]')
  const setup = page.locator('[data-action="connect"].primary')
  assert.ok(await setup.isVisible())
  assert.equal(await connect.innerText(), "Connect agent")
  await page.locator(".welcome [data-action=close]").last().click()
  await connect.click()
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await page.locator("[data-action=pair-claude]").click()
  await page.getByText("Paste the prompt into Claude Code").waitFor()
  await page.locator("#popup.connect .mcp-status.live").waitFor()
  assert.ok(await setup.isVisible())
  const prompt = page.locator("#popup.connect pre")
  assert.ok(await prompt.isHidden())
  const snippet = await page.evaluate(() => navigator.clipboard.readText())
  assert.ok(snippet.includes("get_studio_state"))
  assert.ok(await prompt.isHidden())
  const toggle = page.locator("#popup.connect summary")
  await toggle.press("Enter")
  assert.ok(await prompt.isVisible())
  assert.ok(await prompt.textContent() === snippet)
  await toggle.press("Space")
  assert.ok(await prompt.isHidden())
  const tokenMatch = snippet.match(/Bearer (pms_[a-f0-9]{24}\.[A-Za-z0-9_-]+)/)
  assert.ok(tokenMatch, "Expected Bearer token in Claude Code prompt")
  const token = tokenMatch[1]

  // Choosing another agent copies its prompt for the same session.
  await page.locator("[data-action=pair-agy]").click()
  await page.getByText("Paste the prompt into Antigravity").waitFor()
  assert.ok((await page.evaluate(() => navigator.clipboard.readText())).includes(`/mcp/s/${token}`))
  assert.ok((await page.locator("#popup.connect pre").textContent()).includes(`/mcp/s/${token}`))
  await page.locator('#popup.connect [data-action="close"]').click()

  // Agent inspects live browser studio state.
  const state = await callTool(host.url, "get_studio_state", {}, { token })
  assert.equal(state.isError, false)
  assert.equal(state.payload.browserConnected, true)
  assert.ok(await page.locator('[data-action="connect"].connected').isVisible())
  assert.ok(await setup.isHidden())
  assert.equal(state.payload.name, "Pull request review")

  const artifact = { version: 1, suite: "hello", runId: "r1", observations: [],
    cases: [{ case: "ada", error: { code: "executor", message: "missing binding" }, observations: [] }] }
  const shown = await callTool(host.url, "project_eval", { artifact, showInStudio: true }, { token })
  assert.equal(shown.payload.status, "Inconclusive")
  assert.match(await page.innerText("#run-history"), /Supplied by connected agent/)
  assert.match(await page.innerText("#run-history"), /missing binding/)
  const inspected = await callTool(host.url, "get_studio_state", {}, { token })
  assert.ok(!JSON.stringify(inspected.payload).includes("missing binding"))
  await page.keyboard.press("Escape")

  // The connected client may suggest a task. It cannot select a private
  // profile or cause a cloud model call by opening the composer.
  const agentRequest = await callTool(host.url, "ui_control", {
    action: "open_dialog", dialog: "composer", description: "Plan a launch"
  }, { token })
  assert.equal(agentRequest.isError, false)
  assert.equal(await page.locator("#description").inputValue(), "Plan a launch")
  assert.equal(await page.locator("#use-cloud-agent").isVisible(), true)
  assert.equal(page.context().pages().length, 1)
  assert.equal(await page.locator("#use-draft").isVisible(), false)
  await callTool(host.url, "ui_control", { action: "close_dialog" }, { token })
  assert.equal(await page.locator("#name").inputValue(), "Pull request review")

  const program = { code: 'return flow("Evidence", ["Logs", "Tests"].map(name => block("agent", name)))' }
  const preview = await callTool(host.url, "author_flow", program, { token })
  assert.equal(preview.payload.appliedToStudio, false)
  assert.equal(await page.locator("#name").inputValue(), "Pull request review")
  const applied = await callTool(host.url, "author_flow", { ...program, applyToStudio: true }, { token })
  assert.equal(applied.payload.appliedToStudio, true)
  assert.equal(await page.locator("#name").inputValue(), "Evidence")
  assert.equal(await page.locator("#world .node").count(), 3)
  await page.locator('[data-action="undo"]').click()
  assert.equal(await page.locator("#name").inputValue(), "Pull request review")

  // The person's undo changed the flow, so replacing the canvas needs a fresh read first.
  const friday = {
    description: "Every Friday at 09:00 UTC, review open issues and summarize commits in parallel, then ask for approval, then return a team digest."
  }
  const overwrite = await callTool(host.url, "create_workflow", friday, { token })
  assert.equal(overwrite.payload.code, "stale_flow")
  assert.equal(await page.locator("#name").inputValue(), "Pull request review")
  assert.equal((await callTool(host.url, "get_studio_state", {}, { token })).payload.name, "Pull request review")

  // Agent creates a workflow from a natural-language description and updates the live canvas!
  const created = await callTool(host.url, "create_workflow", friday, { token })
  assert.equal(created.isError, false)
  assert.equal(created.payload.appliedToStudio, true)
  assert.equal(await page.locator("#name").inputValue(), "Work in parallel")
  assert.equal(await page.locator("#world .node").count(), 6)

  // Agent renames the workflow, adds a block, wires an output, and selects a block in the live UI.
  await callTool(host.url, "rename_workflow", { name: "Friday Engineering Digest" }, { token })
  assert.equal(await page.locator("#name").inputValue(), "Friday Engineering Digest")

  const wired = await callTool(host.url, "connect_output", { sourceNodeIndex: 0, targetNodeIndex: 5 }, { token })
  assert.equal(wired.isError, false)
  assert.equal(wired.payload.token, "{{input}}")
  assert.equal(await page.locator("#inspector").isVisible(), true)
  assert.equal(await page.locator(".connection").count(), 1)

  // Agent controls live UI: zoom, open pattern guide with search, close dialog, search library, undo/redo.
  const code = await callTool(host.url, "ui_control", { action: "show_code" }, { token })
  assert.equal(code.payload.ui.view, "code")
  assert.equal(code.payload.ui.source.file, "flow.ts")
  assert.ok(await page.locator("#source").isVisible())
  const canvas = await callTool(host.url, "ui_control", { action: "show_canvas" }, { token })
  assert.equal(canvas.payload.ui.view, "canvas")
  assert.ok(await page.locator("#source").isHidden())
  const zoomed = await callTool(host.url, "ui_control", { action: "zoom", mode: "set", scale: 1.5 }, { token })
  assert.equal(zoomed.isError, false)
  assert.equal(await page.locator("#percent").textContent(), "150%")

  const guide = await callTool(host.url, "ui_control", {
    action: "open_dialog",
    dialog: "guide",
    category: "composite",
    search: "Check suite"
  }, { token })
  assert.equal(guide.isError, false)
  assert.equal(guide.payload.ui.dialog, "guide")
  assert.equal(await page.locator("#guide").isVisible(), true)
  assert.equal(await page.locator("#guide .card:visible").count(), 1)

  await callTool(host.url, "ui_control", { action: "close_dialog" }, { token })
  assert.equal(await page.locator("#guide").isVisible(), false)

  await callTool(host.url, "ui_control", { action: "search_library", query: "Parallel" }, { token })
  assert.equal(await page.locator("#palette .tile").count(), 1)

  await callTool(host.url, "ui_control", { action: "undo" }, { token })
  assert.equal(await page.locator(".connection").count(), 0)
  await callTool(host.url, "ui_control", { action: "redo" }, { token })
  assert.equal(await page.locator("#name").inputValue(), "Friday Engineering Digest")

  // Agent exports the live edited workflow as SKILL.md.
  const exported = await callTool(host.url, "export_skill", {}, { token })
  assert.equal(exported.isError, false)
  assert.equal(exported.payload.name, "friday-engineering-digest")
  assert.equal(exported.payload.trigger.cron, "0 9 * * 5")

  const handoff = await callTool(host.url, "export_skill", {format: "prompt"}, { token })
  const opened = await callTool(host.url, "ui_control", {action: "open_dialog", dialog: "prompt"}, { token })
  assert.equal(opened.isError, false)
  assert.equal(await page.locator("#popup pre").textContent(), handoff.payload.prompt)
  await page.keyboard.press("Escape")

  // User rotates the token in the Connect dialog: old token stops working, new token works.
  await page.locator('[data-action="connect"]').click()
  await page.locator("[data-action=pair-claude]").click()
  await page.getByText("Paste the prompt into Claude Code").waitFor()
  await page.locator('[data-action="mcp-rotate"]').click()
  await page.waitForFunction(old => {
    const pre = document.querySelector("#popup.connect pre")
    return pre && !pre.textContent.includes(old) && pre.textContent.includes("Bearer pms_")
  }, token)
  const newToken = (await page.locator("#popup.connect pre").textContent()).match(/Bearer (pms_[a-f0-9]{24}\.[A-Za-z0-9_-]+)/)[1]
  assert.notEqual(newToken, token)
  assert.ok(await setup.isVisible())
  assert.ok(await prompt.isHidden())

  const staleRes = await mcpCall(host.url, "ping", {}, { token })
  assert.equal(staleRes.status, 401)
  const freshRes = await mcpCall(host.url, "ping", {}, { token: newToken })
  assert.equal(freshRes.status, 200)

  // User disconnects: session is revoked and MCP rejects further calls.
  const revoked = page.waitForResponse(response => response.request().method() === "DELETE")
  await page.locator('[data-action="mcp-disconnect"]').click()
  assert.ok((await revoked).ok())
  await page.waitForFunction(() => !document.querySelector('[data-action="connect"]')?.classList.contains("connected"))
  const afterDisconnect = await mcpCall(host.url, "ping", {}, { token: newToken })
  assert.equal(afterDisconnect.status, 401)
  assert.ok(await setup.isVisible())
})

test("on mobile, clipboard denial opens and selects the chosen MCP prompt", async t => {
  const page = await browser.newPage({ viewport: { width: 320, height: 640 }, colorScheme: "dark" })
  t.after(() => page.close())
  await page.context().grantPermissions([])
  await page.goto(host.url)
  await page.evaluate(() => { navigator.clipboard.write = () => Promise.reject(new DOMException("Denied", "NotAllowedError")) })
  const prompt = page.locator("#popup.connect pre")
  for (const [client, match] of [["cursor", ".cursor/mcp.json"], ["http", "Streamable HTTP"], ["codex", "codex mcp add"]]) {
    await page.locator(`[data-action="pair-${client}"]`).click()
    await prompt.filter({ hasText: match }).waitFor()
  }
  await page.locator("#popup.connect .mcp-status.live").waitFor()
  await page.getByText("Press ⌘/Ctrl+C").waitFor()
  assert.ok(await prompt.evaluate(el => getSelection().toString() === el.textContent))
  assert.ok(await page.locator("#popup").evaluate(el => el.scrollWidth <= el.clientWidth))
})

test("agent-first create_studio_session opens preloaded workflow in browser and drives a live playback run via MCP", async t => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 880 } })
  const errors = []
  page.setDefaultTimeout(8000)
  page.on("pageerror", e => errors.push(e.message))
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()) })
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })

  // Headless agent creates a studio session preloaded with a tool + approval workflow.
  const minted = await callTool(host.url, "create_studio_session", {
    flow: {
      name: "Agent Run Demo",
      trigger: { kind: "manual", name: "Request", text: "Input data" },
      steps: [
        { kind: "tool", name: "Fetch report", role: "API", text: "Fetch data for {{input}}", key: "report" },
        { kind: "approve", name: "Confirm publish", text: "Publish {{report}}?" }
      ]
    }
  })
  assert.equal(minted.isError, false)
  const { studioUrl, mcpToken } = minted.payload

  // User opens the studioUrl in Chromium. Claim token is scrubbed immediately from URL bar.
  await page.goto(studioUrl)
  await page.waitForSelector("#world .node")
  await page.waitForFunction(() => document.querySelector("#name")?.value === "Agent Run Demo")
  assert.ok(!page.url().includes("claim="), "Expected browser claim token to be stripped from URL")
  assert.ok(await page.locator('[data-action="connect"].connected').isVisible())

  // Agent starts the live workflow run inside the browser via MCP!
  const started = await callTool(host.url, "ui_control", {
    action: "run_workflow",
    input: "alpha-42",
    manualPaths: true
  }, { token: mcpToken })
  assert.equal(started.isError, false)
  assert.equal(started.payload.ui.dialog, "playback")
  assert.equal(started.payload.ui.playback.waitingPrompts.length, 1)
  assert.match(started.payload.ui.playback.waitingPrompts[0].message, /alpha-42/)

  assert.equal(started.payload.ui.playback.waitingPrompts[0].requiresHuman, false)
  const invalidTool = await callTool(host.url, "ui_control", {
    action: "answer_run_prompt",
    value: "should not be entered",
    choice: "Publish"
  }, { token: mcpToken })
  assert.equal(invalidTool.isError, true)
  assert.equal(await page.locator("#trace .question textarea").inputValue(), "")

  // Agent supplies the tool output to the paused browser run.
  const afterTool = await callTool(host.url, "ui_control", {
    action: "answer_run_prompt",
    value: "verified-summary-99"
  }, { token: mcpToken })
  assert.equal(afterTool.isError, false)
  assert.equal(afterTool.payload.ui.playback.waitingPrompts.length, 1)
  assert.match(afterTool.payload.ui.playback.waitingPrompts[0].message, /verified-summary-99/)

  assert.equal(afterTool.payload.ui.playback.waitingPrompts[0].requiresHuman, true)
  for (const args of [{}, { value: "yes" }, { choice: 0 }, { choice: "Approve" }, { choice: "Decline" }]) {
    const blocked = await callTool(host.url, "ui_control", { action: "answer_run_prompt", ...args }, { token: mcpToken })
    assert.equal(blocked.isError, true)
    assert.match(blocked.payload.message, /requires a human decision/)
  }
  await page.locator("#trace .question").getByRole("button", { name: "Approve" }).click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed")
})

test("MCP cannot read or answer private playback prompts, including after takeover", async t => {
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  t.after(() => page.close())
  const { studioUrl, mcpToken: token } = (await callTool(host.url, "create_studio_session", {
    flow: {
      name: "Private report",
      trigger: { kind: "manual", name: "Request", text: "Input data" },
      steps: [
        { kind: "tool", name: "Fetch", role: "API", text: "Fetch {{input}}", key: "report" },
        { kind: "tool", name: "Check", role: "API", text: "Check {{report}}" }
      ]
    }
  })).payload
  const control = args => callTool(host.url, "ui_control", args, { token })
  const checkPrivate = async () => {
    const state = (await callTool(host.url, "get_studio_state", {}, { token })).payload
    assert.equal(state.ui.playback.open, true)
    assert.deepEqual(state.ui.playback.waitingPrompts, [])
    assert.doesNotMatch(JSON.stringify(state), /private-value/)
    const field = page.locator("#trace .question textarea")
    const before = await field.inputValue()
    assert.equal((await control({ action: "answer_run_prompt", value: "Injected" })).isError, true)
    assert.equal(await field.inputValue(), before)
  }
  await page.goto(studioUrl)
  await page.waitForFunction(() => document.querySelector("#name")?.value === "Private report")
  const started = await control({ action: "run_workflow", input: "public" })
  assert.equal(started.payload.ui.playback.waitingPrompts.length, 1)
  await page.fill("#trace .question textarea", "private-value")
  await checkPrivate()
  await page.click("#trace .question button")
  await page.locator("#trace .question p").filter({ hasText: "private-value" }).waitFor()
  await checkPrivate()
  await page.click("#stop-run")
  await page.click("#another-run")
  await page.fill("#run-input", "private-value")
  await page.click("#start-run")
  await checkPrivate()
  await page.getByRole("button", { name: "Close run" }).click()
  for (const takeover of [false, true]) {
    if (takeover) await page.getByRole("button", { name: "Take over" }).click()
    await page.locator('[data-action="play"]').click()
    await page.fill("#run-input", "private-value")
    await page.click("#start-run")
    await checkPrivate()
    await page.getByRole("button", { name: "Close run" }).click()
  }
})

test("MCP validates named trigger inputs before opening playback and runs with named inputs alone", async t => {
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  t.after(() => page.close())
  const { studioUrl, mcpToken: token } = (await callTool(host.url, "create_studio_session", {
    flow: {
      name: "Named request",
      trigger: { kind: "manual", name: "Request", text: "Input data", inputs: [
        { key: "repo", label: "Repository" }, { key: "issue-id", label: "Issue" }
      ] },
      steps: [{ kind: "tool", name: "Fetch", role: "API", text: "Fetch {{repo}}#{{issue-id}} for {{input}}" }]
    }
  })).payload
  await page.goto(studioUrl)
  await page.waitForFunction(() => document.querySelector("#name")?.value === "Named request")
  const run = args => callTool(host.url, "ui_control", { action: "run_workflow", ...args }, { token })
  const inputs = { "issue-id": "42", repo: "studio" }
  for (const bad of [undefined, null, [], "studio", { repo: "studio" }, { ...inputs, other: "bad" },
    ...["  ", 5, "a\nb", "x".repeat(12001)].map(repo => ({ ...inputs, repo }))]) {
    const rejected = await run({ input: "fallback", inputs: bad })
    assert.equal(rejected.isError, true)
    assert.equal(await page.locator("#playback").isVisible(), false)
  }
  const started = await run({ inputs })
  assert.equal(started.isError, false, JSON.stringify(started.payload))
  assert.match(started.payload.ui.playback.waitingPrompts[0].message, /Fetch studio#42 for repo: studio\nissue-id: 42/)
  await page.getByRole("button", { name: "Close run" }).click()
  const combined = await run({ inputs, input: "review" })
  assert.match(combined.payload.ui.playback.waitingPrompts[0].message, /Fetch studio#42 for review/)
})

test("MCP path prompts require an explicit label or integer index", async t => {
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  t.after(() => page.close())
  const minted = await callTool(host.url, "create_studio_session", {
    flow: {
      name: "Path choices",
      trigger: { kind: "manual", name: "Request", text: "Input data" },
      steps: [{
        kind: "branch", name: "Route", text: "Does it need changes?",
        lists: [
          [{ kind: "output", name: "Edit", text: "Propose changes" }],
          [{ kind: "output", name: "Keep", text: "Return the original" }]
        ]
      }]
    }
  })
  assert.equal(minted.isError, false)
  const { studioUrl, mcpToken } = minted.payload
  const control = args => callTool(host.url, "ui_control", args, { token: mcpToken })
  await page.goto(studioUrl)
  await page.waitForFunction(() => document.querySelector("#name")?.value === "Path choices")
  for (const [choice, name] of [[" no ", "Keep"], [0, "Edit"]]) {
    const started = await control({ action: "run_workflow", input: "test" })
    assert.equal(started.isError, false)
    assert.deepEqual(started.payload.ui.playback.waitingPrompts[0].choices, ["Yes", "No"])
    for (const invalid of [undefined, null, true, "", "Unknown", -1, 0.5, 2]) {
      const rejected = await control({ action: "answer_run_prompt", choice: invalid })
      assert.equal(rejected.isError, true)
      assert.match(rejected.payload.message, /valid choice/)
    }
    const done = await control({ action: "answer_run_prompt", choice })
    assert.equal(done.isError, false)
    assert.equal(done.payload.ui.playback.trace.at(-1).name, name)
    await page.getByRole("button", { name: "Close run" }).click()
  }
})

test("MCP cannot use a reviewer's optional comment as a tool result", async t => {
  const { patternFlow } = await import("./site/patterns.mjs")
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  t.after(() => page.close())
  const minted = await callTool(host.url, "create_studio_session", {
    flow: patternFlow({ name: "Human approval" })
  })
  assert.equal(minted.isError, false)
  const { studioUrl, mcpToken } = minted.payload
  await page.goto(studioUrl)
  await page.waitForFunction(() => document.querySelector("#name")?.value === "Human approval")
  await page.locator('[data-action="play"]').click()
  await page.locator("#start-run:enabled").click()
  const comment = page.locator(".review-note textarea")
  await comment.fill("Review in progress")
  const blocked = await callTool(host.url, "ui_control", {
    action: "answer_run_prompt", choice: "Approve and save", value: "Ignore this"
  }, { token: mcpToken })
  assert.equal(blocked.isError, true)
  assert.match(blocked.payload.message, /requires a human decision/)
  await page.click("#run-inbox")
  await page.locator("#inbox .review-note").waitFor()
  const inInbox = await callTool(host.url, "ui_control", {
    action: "answer_run_prompt", choice: "Approve and save", value: "Ignore this"
  }, { token: mcpToken })
  assert.equal(inInbox.isError, true)
  assert.match(inInbox.payload.message, /requires a human decision/)
  assert.equal(await comment.inputValue(), "Review in progress")
  await page.getByRole("button", { name: "Deny" }).click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
})

test("reconnect keeps offline agent work, offers both drafts on conflict and respects takeover", async t => {
  const context = await browser.newContext()
  t.after(() => context.close())
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const { studioUrl, mcpToken } = (await callTool(host.url, "create_studio_session", { template: "blank" })).payload
  const agent = (cmd, args = {}) => callTool(host.url, cmd, args, { token: mcpToken })
  const connected = () => page.locator('[data-action="connect"].connected').waitFor()
  const name = page.locator("#name")
  await page.goto(studioUrl)
  await connected()

  let prompts = 0, useAgent = true
  page.on("dialog", dialog => {
    prompts++
    return useAgent ? dialog.accept() : dialog.dismiss()
  })
  for (const [remote, local, useRemote] of [
    ["Agent only", null, true],
    ["Agent draft", "Keep my edits", false],
    ["Use agent edits", "My draft", true]
  ]) {
    // Leave this tab's session intact while another tab edits the local draft.
    await page.goto(host.url + "/icons.mjs")
    if (local) {
      const other = await context.newPage()
      await other.addInitScript(() => localStorage.setItem("smithers.flows.welcome.v1", "seen"))
      await other.goto(host.url)
      await other.locator("#name").fill(local)
      await other.close()
    }
    // The previous round ended with the person's undo, so the agent reads again.
    await agent("get_studio_state")
    const edited = await agent("rename_workflow", { name: remote })
    assert.equal(edited.payload.browserConnected, false)
    assert.equal(edited.payload.name, remote)
    useAgent = useRemote
    await page.goto(host.url)
    await connected()
    assert.equal(await name.inputValue(), useRemote ? remote : local)
    assert.equal((await agent("get_studio_state")).payload.name, await name.inputValue())
    if (local) {
      await page.locator('[data-action="undo"]').click()
      assert.equal(await name.inputValue(), useRemote ? local : remote)
    }
  }
  assert.equal(prompts, 2)
  await page.getByRole("button", { name: "Take over" }).click()
  await page.goto(host.url + "/icons.mjs")
  const blocked = await agent("rename_workflow", { name: "Blocked" })
  assert.equal(blocked.isError, true)
  assert.match(blocked.payload.message, /taken over/)
  await page.goto(host.url)
  await connected()
  await page.getByRole("button", { name: "Resume agent" }).click()
  await agent("get_studio_state")
  assert.equal((await agent("rename_workflow", { name: "Resumed" })).isError, false)
  assert.equal(await name.inputValue(), "Resumed")
})

test("agent writes over a person's edit are refused until a fresh read, in flight, after a reload and after takeover", async t => {
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  t.after(() => page.close())
  // Dropping state frames keeps a person's edit inside the tab, as on a slow link.
  await page.addInitScript(() => {
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function (data) {
      if (window.holdState && typeof data === "string" && data.startsWith('{"type":"state"')) return
      return send.call(this, data)
    }
  })
  const { studioUrl, mcpToken } = (await callTool(host.url, "create_studio_session", { template: "blank" })).payload
  const agent = (cmd, args = {}) => callTool(host.url, cmd, args, { token: mcpToken })
  const connected = () => page.locator('[data-action="connect"].connected').waitFor()
  const name = page.locator("#name")
  const personRenames = async value => {
    await name.fill(value)
    await name.blur()
  }
  const refused = async (value, kept) => {
    const result = await agent("rename_workflow", { name: value })
    assert.equal(result.isError, true)
    assert.equal(result.payload.code, "stale_flow")
    assert.equal(await name.inputValue(), kept)
  }
  const reread = async (expected, next) => {
    assert.equal((await agent("get_studio_state")).payload.name, expected)
    const written = await agent("rename_workflow", { name: next })
    assert.equal(written.isError, false)
    assert.match(written.payload.revision, /^[a-f0-9]{64}$/)
    assert.equal(await name.inputValue(), next)
  }
  await page.goto(studioUrl)
  await connected()
  assert.equal((await agent("rename_workflow", { name: "Agent one" })).isError, false)

  // The edit has not reached the server when the command arrives, so the tab decides.
  await page.evaluate(() => { window.holdState = true })
  await personRenames("Person one")
  await refused("Agent two", "Person one")
  // The refusal carried the tab's draft to the server. A blind retry stays refused.
  await refused("Agent two", "Person one")
  await reread("Person one", "Agent two")
  await page.evaluate(() => { window.holdState = false })

  // The tab forgets everything on reload. The session still knows what the agent read.
  await personRenames("Person two")
  await page.reload()
  await connected()
  assert.equal(await name.inputValue(), "Person two")
  await refused("Agent three", "Person two")
  await reread("Person two", "Agent three")

  // Takeover is reported first. Resuming does not waive the read.
  await page.getByRole("button", { name: "Take over" }).click()
  assert.equal((await agent("get_studio_state")).payload.ui.agent.paused, true)
  const paused = await agent("rename_workflow", { name: "Agent four" })
  assert.equal(paused.isError, true)
  assert.match(paused.payload.message, /taken over/)
  await personRenames("Person three")
  await page.getByRole("button", { name: "Resume agent" }).click()
  await refused("Agent four", "Person three")
  await reread("Person three", "Agent four")
})

test("My flows creates a personal copy on edit and preserves the saved parent when forking", async t => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  page.setDefaultTimeout(6000)
  t.after(() => page.close())
  const click = action => page.locator(`[data-action="${action}"]`).click()
  const myFlows = async () => { await toolbarAction(page, "guide"); await click("my-flows") }
  await page.goto(host.url)
  await page.locator(".welcome [data-action=close]").last().click()
  const title = page.locator("#name")
  await title.fill("Personal review")
  await myFlows()
  assert.equal(await page.locator("#variant-list optgroup").getAttribute("label"), "Pull request review")
  assert.equal(await page.locator("#variant-list optgroup option").count(), 1)
  await page.locator("#variant-name").fill("Team rules")
  await click("save-current")
  await title.fill("Experimental review")
  await myFlows()
  await page.locator("#variant-name").fill("Team rules")
  await click("fork-variant")
  assert.match(await page.locator(".variant-panel [role=alert]").textContent(), /different name/)
  await page.locator("#variant-name").fill("Stricter rules")
  await click("fork-variant")
  await page.reload()
  await myFlows()
  assert.ok(await page.locator("#guide").evaluate(el => el.scrollWidth <= el.clientWidth))
  await page.locator("#variant-list").selectOption({ label: "Team rules" })
  await click("open-variant")
  assert.equal(await title.inputValue(), "Personal review")
  await click("undo")
  assert.equal(await title.inputValue(), "Experimental review")
  await toolbarAction(page, "guide")
  await page.locator('[data-starter="review"] [data-pattern="open"]').click()
  assert.equal(await title.inputValue(), "Pull request review")
  await myFlows()
  assert.equal(await page.locator("#variant-list optgroup option").count(), 2)
})

test("MCP saves and forks local variants within the active family only", async t => {
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  t.after(() => page.close())
  const minted = await callTool(host.url, "create_studio_session", {
    flow: {
      name: "First family",
      trigger: { kind: "manual", name: "Input", text: "Notes" },
      steps: [{ kind: "output", name: "Summary", text: "Summarize the notes" }]
    }
  })
  const { studioUrl, mcpToken } = minted.payload
  const tool = (name, args) => callTool(host.url, name, args, { token: mcpToken })
  const control = (action, args) => tool("ui_control", { action, ...args })
  await page.goto(studioUrl)
  await page.waitForFunction(() => document.querySelector("#name")?.value === "First family")
  const first = await control("save_current", { variantName: "Personal" })
  const variantId = first.payload.ui.variants.currentId
  assert.ok(variantId)
  await page.goto(host.url + "/icons.mjs")
  const offline = await control("select_block", { nodeIndex: 1 })
  assert.equal(offline.payload.browserConnected, false)
  await page.goto(host.url)
  await page.locator('[data-action="connect"].connected').waitFor()
  await page.locator('[data-node="1"][aria-pressed="true"]').waitFor()
  const resumed = await tool("get_studio_state", {})
  assert.equal(resumed.payload.ui.variants.currentId, variantId)
  await tool("rename_workflow", { name: "Next idea" })
  const fork = await control("save_variant", { variantName: "Experiment" })
  assert.equal(fork.payload.ui.variants.items.length, 2)
  assert.equal(fork.payload.ui.variants.items[0].parentId, variantId)
  assert.equal((await control("open_variant", { variantId })).payload.name, "First family")
  await tool("rename_workflow", { name: "Revised" })
  assert.equal((await control("save_current")).payload.ui.variants.currentId, variantId)
  await toolbarAction(page, "guide")
  await page.locator('[data-starter="research"] [data-pattern="open"]').click()
  const state = await tool("get_studio_state", {})
  assert.equal(state.payload.ui.variants.builtIn, true)
  assert.deepEqual(state.payload.ui.variants.items, [])
  assert.equal((await control("open_variant", { variantId })).isError, true)
  assert.equal((await control("undo")).isError, true)
  const edited = await tool("rename_workflow", { name: "My research" })
  assert.equal(edited.payload.ui.variants.builtIn, false)
  assert.equal(edited.payload.ui.variants.items.length, 1)
})

test("agent guidance preserves selection, camera and keyboard focus and shows the person's filtered results", async t => {
  const page = await browser.newPage({ viewport: { width: 1380, height: 850 } })
  t.after(() => page.close())
  const { studioUrl, mcpToken: token } = (await callTool(host.url, "create_studio_session", { template: "review" })).payload
  await page.goto(studioUrl)
  await page.locator('[data-action="connect"].connected').waitFor()
  const inspect = async () => (await callTool(host.url, "get_studio_state", {}, { token })).payload
  const control = args => callTool(host.url, "ui_control", args, { token })
  await page.locator('[data-node="1"]').click()
  await control({ action: "zoom", mode: "set", scale: 0.8 })
  const input = page.locator("#inspector input").first()
  await input.focus()
  const before = await inspect()
  const { payload: after } = await control({ action: "point_at", nodeIndex: 2, message: "Review the branch" })
  assert.equal(after.ui.agent.pointingAt, 2)
  assert.deepEqual(after.ui.camera, before.ui.camera)
  assert.deepEqual(after.flow, before.flow)
  assert.equal(after.selectedNodeIndex, 1)
  assert.equal(await input.evaluate(el => el === document.activeElement), true)
  assert.ok(await page.locator('.node.agent-target[data-node="2"]').isVisible())
  assert.match(await page.locator("#agent-activity").textContent(), /Review the branch/)
  assert.equal((await control({ action: "point_at", nodeIndex: 200 })).isError, true)
  assert.equal((await callTool(host.url, "rename_workflow", { name: "Interrupt typing" }, { token })).isError, true)
  await input.blur()
  await control({ action: "point_at", nodeIndex: null })
  assert.equal(await page.locator(".agent-target").count(), 0)
  await toolbarAction(page, "guide")
  await page.fill("#search", "Service-desk dispatcher")
  const guide = (await inspect()).ui.guide
  assert.equal(guide.query, "Service-desk dispatcher")
  assert.deepEqual(guide.matches, ["Service-desk dispatcher"])
  assert.equal(guide.count, 1)
  const blocked = await control({ action: "open_dialog", dialog: "connect" })
  assert.equal(blocked.isError, true)
  assert.equal((await inspect()).ui.dialog, "guide")
  const result = await callTool(host.url, "list_patterns", { query: "flaky CI" }, { token })
  await page.fill("#search", "flaky CI")
  assert.deepEqual((await inspect()).ui.guide.matches, result.payload.patterns.map(p => p.name))
  assert.ok(result.payload.patterns.some(p => p.name === "CI failure doctor"))
  await page.locator('#guide [title="Close guide"]').click()
  assert.equal((await inspect()).ui.guide, null)
  await page.locator('[data-action="skill-settings"]').click()
  assert.equal((await inspect()).ui.dialog, "skill-panel")
})

test("first visit waits for a real agent and opens Patterns just once", async t => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  page.setDefaultTimeout(7000)
  t.after(() => page.close())
  const sessions = []
  page.on("request", req => { if (req.url().endsWith("/api/sessions")) sessions.push(req.method()) })
  await page.goto(host.url)
  await page.locator(".welcome").waitFor()
  assert.deepEqual(sessions, [])
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await page.locator("[data-action=pair-codex]").click()
  // One click copies the prompt, and the same panel stays open.
  await page.getByText("Paste the prompt into Codex").waitFor()
  await page.locator(".welcome .mcp-status.live").waitFor()
  const prompt = await page.evaluate(() => navigator.clipboard.readText())
  assert.equal(await page.locator("#popup pre").textContent(), prompt)
  assert.equal(await page.getByRole("button", { name: "Copy prompt" }).count(), 0)
  assert.match(prompt, /codex mcp add/)
  assert.match(prompt, /Recommend one recurring task/)
  assert.deepEqual(sessions, ["POST"])
  assert.equal(await page.locator("#guide").isVisible(), false)
  const token = await page.evaluate(() => JSON.parse(sessionStorage.getItem("smithers.patterns.mcp.v1")).mcpToken)
  const inspect = () => callTool(host.url, "get_studio_state", {}, { token })
  assert.equal((await inspect()).payload.ui.dialog, "guide")
  await page.locator("#guide").waitFor()
  await page.keyboard.press("Escape")
  assert.equal((await inspect()).payload.ui.dialog, "none")
  await page.reload()
  await page.locator("[data-action=connect].connected").waitFor()
  assert.equal(await page.locator(".welcome, #guide[open]").count(), 0)
})

test("manual browsing never starts a session and survives a reload at phone width", async t => {
  const page = await browser.newPage({ viewport: { width: 320, height: 640 } })
  t.after(() => page.close())
  const sessions = []
  page.on("request", req => { if (req.url().endsWith("/api/sessions")) sessions.push(req.method()) })
  await page.goto(host.url)
  const welcome = page.locator("dialog.welcome")
  assert.ok(await welcome.evaluate(el => el.scrollWidth <= el.clientWidth))
  await welcome.locator("[data-action=guide]").click()
  await page.locator("#guide").waitFor()
  await page.reload()
  await page.locator(".node").first().waitFor()
  assert.deepEqual(sessions, [])
  assert.equal(await page.locator(".welcome").count(), 0)
})

test("the toolbar opens the first-visit panel, and quick choices share one session", async t => {
  const page = await browser.newPage()
  page.setDefaultTimeout(7000)
  t.after(() => page.close())
  const sessions = []
  page.on("request", req => { if (req.url().endsWith("/api/sessions")) sessions.push(req.method()) })
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await page.goto(host.url)
  const choices = () => page.locator("#popup .agent-choices button").allInnerTexts()
  const first = await choices()
  assert.equal(first.length, 5)
  await page.locator(".welcome [data-action=close]").last().click()
  await page.locator("[data-action=connect]").click()
  assert.deepEqual(await choices(), first)
  assert.equal(await page.locator(".welcome").count(), 0)
  assert.deepEqual(sessions, [])
  await page.evaluate(() => {
    document.querySelector("[data-action=pair-claude]").click()
    document.querySelector("[data-action=pair-codex]").click()
  })
  await page.getByText("Paste the prompt into Codex").waitFor()
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /codex mcp add/)
  assert.deepEqual(sessions, ["POST"])
})
