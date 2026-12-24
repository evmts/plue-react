import assert from "node:assert/strict"
import { test } from "node:test"
import { LATEST_PROTOCOL_VERSION } from "./mcp.mjs"
import { SessionCore, flowRevision, isFlowWrite, parseToken } from "./session-core.mjs"
import { handleRequest } from "./worker-handler.mjs"

function createMemorySessionNamespace() {
  const sessions = new Map()

  function getOrCreate(id) {
    if (!sessions.has(id)) {
      const store = new Map()
      const storage = {
        get: async key => store.get(key),
        put: async (key, value) => { store.set(key, structuredClone(value)) },
        deleteAll: async () => { store.clear() },
        setAlarm: async () => {}
      }
      const sockets = []
      const authed = new WeakSet()
      const core = new SessionCore(storage, {
        getSockets: () => sockets,
        isAuthenticated: ws => authed.has(ws),
        markAuthenticated: ws => authed.add(ws)
      })
      sessions.set(id, { core, sockets, authed })
    }
    return sessions.get(id)
  }

  return {
    sessions,
    namespace: {
      idFromName: name => name,
      get: id => ({
        async fetch(input, init) {
          const req = input instanceof Request ? input : new Request(input, init)
          const url = new URL(req.url)
          const { core } = getOrCreate(id)
          if (req.method === "POST" && url.pathname === "/init") {
            try {
              const created = await core.init(await req.json())
              return Response.json(created, { status: 201 })
            } catch (error) {
              return Response.json({ code: "invalid_flow", message: error.message }, { status: 400 })
            }
          }
          if (req.method === "POST" && url.pathname === "/verify-mcp") {
            const { secret } = await req.json()
            const ok = (await core.verifyMcpSecret(secret)) !== null
            return Response.json({ ok }, { status: ok ? 200 : 401 })
          }
          if (req.method === "POST" && url.pathname === "/invoke") {
            const { secret, command, args } = await req.json()
            try {
              const result = await core.invokeFromMcp(secret, command, args ?? {})
              return Response.json({ ok: true, result })
            } catch (error) {
              const status = error?.code === "unauthorized" ? 401 : 200
              return Response.json(
                { ok: false, code: error?.code ?? "tool_error", message: error.message, extra: error.extra },
                { status }
              )
            }
          }
          if (req.method === "POST" && url.pathname === "/rotate") {
            try {
              const { secret } = await req.json()
              return Response.json(await core.rotateMcpToken(secret))
            } catch (error) {
              return Response.json({ code: "unauthorized", message: error.message }, { status: 401 })
            }
          }
          if (req.method === "POST" && url.pathname === "/revoke") {
            const { secret } = await req.json()
            const revoked = await core.revoke(secret)
            return Response.json({ revoked }, { status: revoked ? 200 : 401 })
          }
          return new Response("Not found", { status: 404 })
        }
      })
    }
  }
}

async function rpc(env, message, { path = "/mcp", token, method = "POST" } = {}) {
  const headers = { "Content-Type": "application/json" }
  if (token) headers.Authorization = `Bearer ${token}`
  const request = new Request("https://patterns.smithers.sh" + path, {
    method,
    headers,
    body: method === "POST" ? (typeof message === "string" ? message : JSON.stringify(message)) : undefined
  })
  const response = await handleRequest(request, env)
  const text = await response.text()
  let json = null
  if (text && response.headers.get("content-type")?.includes("application/json")) json = JSON.parse(text)
  return { status: response.status, headers: response.headers, json, text }
}

async function callTool(env, name, args = {}, opts = {}) {
  const res = await rpc(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, opts)
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.json.result.content[0].text)
  return { isError: Boolean(res.json.result.isError), payload, raw: res.json.result }
}

test("headless MCP supports initialize, ping, notifications, catalog discovery, workflow creation and skill export", async () => {
  const { namespace } = createMemorySessionNamespace()
  const env = { PATTERNS_SESSIONS: namespace }

  const init = await rpc(env, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", clientInfo: { name: "test", version: "1" } }
  })
  assert.equal(init.status, 200)
  assert.equal(init.json.result.protocolVersion, LATEST_PROTOCOL_VERSION)
  assert.equal(init.json.result.serverInfo.name, "smithers-patterns")

  const notif = await rpc(env, { jsonrpc: "2.0", method: "notifications/initialized" })
  assert.equal(notif.status, 202)
  assert.equal(notif.text, "")

  const ping = await rpc(env, { jsonrpc: "2.0", id: 2, method: "ping" })
  assert.deepEqual(ping.json, { jsonrpc: "2.0", id: 2, result: {} })

  const toolsRes = await rpc(env, { jsonrpc: "2.0", id: 3, method: "tools/list" })
  const toolNames = toolsRes.json.result.tools.map(t => t.name)
  assert.ok(toolNames.includes("project_eval"))
  assert.ok(toolNames.includes("list_patterns"))
  assert.ok(toolNames.includes("create_workflow"))
  assert.ok(toolNames.includes("export_skill"))
  assert.ok(toolNames.includes("create_studio_session"))
  assert.ok(!toolNames.includes("ui_control"))

  const catalogRes = await callTool(env, "list_patterns", { category: "recipe", query: "friday" })
  assert.equal(catalogRes.isError, false)
  assert.equal(catalogRes.payload.totalCatalog, 226)
  assert.ok(catalogRes.payload.patterns.some(p => p.name === "Friday update bot"))

  const collection = await callTool(env, "list_patterns", { category: "recipe", query: "Research workflows" })
  const { research } = await import("./site/research.mjs")
  assert.equal(collection.payload.totalMatches, 10)
  assert.deepEqual(collection.payload.patterns.map(item => item.name).sort(), research.map(item => item.name).sort())
  for (const { name } of research) {
    const card = await callTool(env, "get_pattern", { name })
    assert.equal(card.payload.valid, true, name)
    assert.deepEqual(card.payload.nodes.map(node => node.kind), ["manual", "tool", "tool", "output"])
  }

  for (const query of ["dreaming", "memory consolidation", "consolidate memories"]) {
    const found = await callTool(env, "list_patterns", { category: "recipe", query })
    assert.ok(found.payload.patterns.some(p => p.name === "Dreaming"), query)
  }
  const dream = await callTool(env, "get_pattern", { name: "Dreaming" })
  assert.equal(dream.payload.valid, true)
  assert.deepEqual(dream.payload.nodes.map(n => n.kind),
    ["schedule", "tool", "agent", "branch", "approve", "tool", "output", "output"])

  const patternRes = await callTool(env, "get_pattern", { name: "Review / revise loop" })
  assert.equal(patternRes.isError, false)
  assert.equal(patternRes.payload.valid, true)
  assert.ok(patternRes.payload.nodes.some(n => n.kind === "repeat"))

  const created = await callTool(env, "create_workflow", {
    description: "Every Friday at 09:00 UTC, review open issues and summarize commits in parallel, then ask for approval, then return a digest."
  })
  assert.equal(created.isError, false)
  assert.equal(created.payload.valid, true)
  assert.equal(created.payload.flow.trigger.kind, "schedule")
  assert.equal(created.payload.flow.trigger.days, "5")
  assert.equal(created.payload.skill.trigger.cron, "0 9 * * 5")
  assert.ok(created.payload.skill.markdown.includes("Human approval"))

  // Explicit partial flow JSON gets normalized cleanly and exports to SKILL.md.
  const custom = await callTool(env, "create_workflow", {
    flow: {
      name: "Release Gate",
      trigger: { kind: "pull", name: "PR to main", text: "main", event: "opened" },
      steps: [
        { kind: "agent", name: "Audit diff", role: "Security reviewer", text: "Check for regressions." },
        { kind: "approve", name: "Maintainer sign-off", text: "Approve release?" },
        { kind: "output", name: "Release notes", text: "Summarize verified changes." }
      ]
    }
  })
  assert.equal(custom.isError, false)
  assert.equal(custom.payload.valid, true)
  assert.equal(custom.payload.skill.name, "release-gate")

  const exported = await callTool(env, "export_skill", { flow: custom.payload.flow })
  assert.equal(exported.isError, false)
  assert.equal(exported.payload.name, "release-gate")
  assert.equal(exported.payload.trigger.on, "github.pull_request")

  const deps = await callTool(env, "export_skill", { flow: custom.payload.flow, format: "manifest" })
  assert.equal(deps.payload.manifest.dependencies.trigger, "GitHub")
  const ts = await callTool(env, "export_skill", { flow: custom.payload.flow, format: "typescript" })
  assert.match(ts.payload.typescript, /Flow\.make/)

  // Session-only tool fails cleanly in headless mode.
  const blocked = await callTool(env, "ui_control", { action: "zoom", mode: "in" })
  assert.equal(blocked.isError, true)
  assert.equal(blocked.payload.code, "session_required")

  // Resources work in headless mode.
  const resList = await rpc(env, { jsonrpc: "2.0", id: 4, method: "resources/list" })
  assert.deepEqual(resList.json.result.resources.map(r => r.uri), ["patterns://catalog", "patterns://block-types"])
  const blockTypes = await rpc(env, { jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "patterns://block-types" } })
  assert.ok(JSON.parse(blockTypes.json.result.contents[0].text).some(b => b.kind === "parallel"))
})

test("create_studio_session mints a live session and supports granular workflow editing, output wiring, undo/redo, and token rotation", async () => {
  const { namespace } = createMemorySessionNamespace()
  const env = { PATTERNS_SESSIONS: namespace }

  const minted = await callTool(env, "create_studio_session", { template: "blank" })
  assert.equal(minted.isError, false)
  const { sessionId, studioUrl, mcpToken, mcpSessionUrl } = minted.payload
  assert.match(sessionId, /^[a-f0-9]{24}$/)
  assert.match(studioUrl, new RegExp(`^https://patterns\\.smithers\\.sh/\\?session=${sessionId}#claim=pmb_${sessionId}\\.`))
  assert.match(mcpToken, new RegExp(`^pms_${sessionId}\\.`))
  assert.equal(mcpSessionUrl, `https://patterns.smithers.sh/mcp/s/${mcpToken}`)

  // Session-bound tools/list includes full studio + UI control surface.
  const toolsRes = await rpc(env, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { token: mcpToken })
  const names = toolsRes.json.result.tools.map(t => t.name)
  assert.ok(names.includes("get_studio_state"))
  assert.ok(names.includes("add_block"))
  assert.ok(names.includes("connect_output"))
  assert.ok(names.includes("project_eval"))
  assert.ok(names.includes("ui_control"))

  // Also works via the URL-scoped /mcp/s/<token> endpoint for URL-only MCP clients.
  const renamed = await callTool(env, "rename_workflow", { name: "CI Triage Bot" }, { path: `/mcp/s/${mcpToken}` })
  assert.equal(renamed.isError, false)
  assert.equal(renamed.payload.name, "CI Triage Bot")

  const trig = await callTool(env, "set_trigger", { kind: "pull", name: "On PR", text: "main", event: "synchronize" }, { token: mcpToken })
  assert.equal(trig.isError, false)
  assert.equal(trig.payload.flow.trigger.kind, "pull")

  const addedAgent = await callTool(env, "add_block", {
    kind: "agent",
    name: "Analyze logs",
    role: "CI debugger",
    text: "Inspect failing test logs."
  }, { token: mcpToken })
  assert.equal(addedAgent.isError, false)
  assert.equal(addedAgent.payload.nodeCount, 2)
  assert.equal(addedAgent.payload.selectedNodeIndex, 1)

  const addedParallel = await callTool(env, "add_block", {
    kind: "parallel",
    name: "Check impact",
    labels: ["Tests", "Security"],
    lists: [
      [{ kind: "tool", name: "Run unit tests", role: "CI", text: "Run affected unit tests." }],
      [{ kind: "agent", name: "Security scan", role: "Security", text: "Check permissions." }]
    ]
  }, { token: mcpToken })
  assert.equal(addedParallel.isError, false)
  assert.equal(addedParallel.payload.nodeCount, 5)

  // Manage lanes: add a 3rd lane, rename it, then remove it.
  const laneAdded = await callTool(env, "manage_lanes", { nodeIndex: 2, action: "add", label: "Perf" }, { token: mcpToken })
  assert.equal(laneAdded.isError, false)
  assert.equal(laneAdded.payload.nodes[2].lanes.length, 3)
  assert.equal(laneAdded.payload.nodes[2].lanes[2].label, "Perf")

  const laneRenamed = await callTool(env, "manage_lanes", { nodeIndex: 2, action: "rename", laneIndex: 2, label: "Latency" }, { token: mcpToken })
  assert.equal(laneRenamed.isError, false)
  assert.equal(laneRenamed.payload.nodes[2].lanes[2].label, "Latency")

  const laneRemoved = await callTool(env, "manage_lanes", { nodeIndex: 2, action: "remove", laneIndex: 2 }, { token: mcpToken })
  assert.equal(laneRemoved.isError, false)
  assert.equal(laneRemoved.payload.nodes[2].lanes.length, 2)

  // Connect output of Analyze logs (node 1) into Check impact (node 2).
  const wired = await callTool(env, "connect_output", { sourceNodeIndex: 1, targetNodeIndex: 2 }, { token: mcpToken })
  assert.equal(wired.isError, false)
  assert.equal(wired.payload.token, "{{analyze-logs}}")
  assert.ok(wired.payload.flow.steps[1].text.includes("{{analyze-logs}}"))

  // Moving a parallel block inside itself is rejected.
  const badMove = await callTool(env, "move_block", { nodeIndex: 2, parentNodeIndex: 2, laneIndex: 0 }, { token: mcpToken })
  assert.equal(badMove.isError, true)
  assert.match(badMove.payload.message, /inside itself/i)

  // Export current live session workflow directly with no flow argument.
  const exported = await callTool(env, "export_skill", {}, { token: mcpToken })
  assert.equal(exported.isError, false)
  assert.equal(exported.payload.name, "ci-triage-bot")
  assert.ok(exported.payload.markdown.includes("{{analyze-logs}}"))

  // Session resources expose flow + SKILL.md.
  const skillResource = await rpc(env, {
    jsonrpc: "2.0",
    id: 9,
    method: "resources/read",
    params: { uri: "patterns://session/skill" }
  }, { token: mcpToken })
  assert.ok(skillResource.json.result.contents[0].text.includes("# CI Triage Bot"))

  // Undo & redo work on the session even before a browser tab connects.
  const undone = await callTool(env, "ui_control", { action: "undo" }, { token: mcpToken })
  assert.equal(undone.isError, false)
  assert.ok(!undone.payload.flow.steps[1].text.includes("{{analyze-logs}}"))
  const redone = await callTool(env, "ui_control", { action: "redo" }, { token: mcpToken })
  assert.equal(redone.isError, false)
  assert.ok(redone.payload.flow.steps[1].text.includes("{{analyze-logs}}"))

  // Browser-only UI actions clearly report browser_not_connected when offline.
  const noBrowser = await callTool(env, "ui_control", { action: "open_dialog", dialog: "guide" }, { token: mcpToken })
  assert.equal(noBrowser.isError, true)
  assert.equal(noBrowser.payload.code, "browser_not_connected")
})

test("session API enforces same-origin, bearer auth, token rotation, revocation, and rate limits", async () => {
  const { namespace } = createMemorySessionNamespace()
  let remaining = 2
  const env = {
    PATTERNS_SESSIONS: namespace,
    SESSION_LIMIT: { limit: async () => ({ success: remaining-- > 0 }) }
  }

  // Cross-origin POST /api/sessions is blocked.
  const xOrigin = await handleRequest(new Request("https://patterns.smithers.sh/api/sessions", {
    method: "POST",
    headers: { Origin: "https://evil.example" }
  }), env)
  assert.equal(xOrigin.status, 403)

  // Valid same-origin session creation succeeds.
  const createRes = await handleRequest(new Request("https://patterns.smithers.sh/api/sessions", {
    method: "POST",
    headers: { Origin: "https://patterns.smithers.sh", "Content-Type": "application/json" },
    body: JSON.stringify({})
  }), env)
  assert.equal(createRes.status, 201)
  const created = await createRes.json()

  // Rotate invalidates old MCP token and activates the new one.
  const rotateRes = await handleRequest(new Request(`https://patterns.smithers.sh/api/sessions/${created.sessionId}/rotate`, {
    method: "POST",
    headers: { Origin: "https://patterns.smithers.sh", Authorization: `Bearer ${created.browserToken}` }
  }), env)
  assert.equal(rotateRes.status, 200)
  const rotated = await rotateRes.json()
  assert.notEqual(rotated.mcpToken, created.mcpToken)

  const oldAttempt = await rpc(env, { jsonrpc: "2.0", id: 1, method: "ping" }, { token: created.mcpToken })
  assert.equal(oldAttempt.status, 401)
  const newAttempt = await rpc(env, { jsonrpc: "2.0", id: 1, method: "ping" }, { token: rotated.mcpToken })
  assert.equal(newAttempt.status, 200)

  // Revoking session invalidates the rotated token too.
  const revokeRes = await handleRequest(new Request(`https://patterns.smithers.sh/api/sessions/${created.sessionId}`, {
    method: "DELETE",
    headers: { Origin: "https://patterns.smithers.sh", Authorization: `Bearer ${created.browserToken}` }
  }), env)
  assert.equal(revokeRes.status, 200)
  const afterRevoke = await rpc(env, { jsonrpc: "2.0", id: 2, method: "ping" }, { token: rotated.mcpToken })
  assert.equal(afterRevoke.status, 401)

  // Second session creation succeeds, third hits rate limit 429.
  const ok2 = await handleRequest(new Request("https://patterns.smithers.sh/api/sessions", { method: "POST" }), env)
  assert.equal(ok2.status, 201)
  const limited = await handleRequest(new Request("https://patterns.smithers.sh/api/sessions", { method: "POST" }), env)
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get("Retry-After"), "60")

  // HTTP protocol edge cases on /mcp.
  const opt = await rpc(env, null, { method: "OPTIONS" })
  assert.equal(opt.status, 204)
  assert.equal(opt.headers.get("Access-Control-Allow-Origin"), "*")
  const get = await rpc(env, null, { method: "GET" })
  assert.equal(get.status, 405)
  const badJson = await rpc(env, "{not json")
  assert.equal(badJson.status, 200)
  assert.equal(badJson.json.error.code, -32700)
  const badToken = await rpc(env, { jsonrpc: "2.0", id: 1, method: "ping" }, { token: "invalid-token" })
  assert.equal(badToken.status, 401)
})

test("reconnect replays offline agent edits until acknowledged and flags divergent drafts", async () => {
  const { namespace, sessions } = createMemorySessionNamespace()
  const env = { PATTERNS_SESSIONS: namespace }
  const { payload } = await callTool(env, "create_studio_session", { template: "blank" })
  const { core } = sessions.get(payload.sessionId)
  const token = new URL(payload.studioUrl).hash.slice("#claim=".length)
  const agent = (command, args) => callTool(env, command, args, { token: payload.mcpToken })
  const original = (await core.loadRecord()).flow
  const local = { ...original, name: "Local draft" }
  const messages = []
  const tab = { send: raw => messages.push(JSON.parse(raw)) }
  const send = msg => core.handleSocketMessage(tab, JSON.stringify(msg))
  async function reconnect(flow, claim = false) {
    await send({ type: "auth", token, claim, preferSession: claim, state: { flow } })
    return messages.shift()
  }
  const accept = (flow, syncVersion) => send({ type: "state", state: { flow }, syncVersion })

  const first = await reconnect(local, true)
  assert.deepEqual(first.syncFlow, original)
  assert.equal(first.syncConflict, false)
  await accept(original, first.syncVersion)

  await agent("rename_workflow", { name: "Agent draft" })
  await agent("ui_control", { action: "select_block", nodeIndex: 0 })
  const ready = await reconnect(original)
  assert.equal(ready.syncFlow.name, "Agent draft")
  assert.equal(ready.syncSelectedNodeIndex, 0)
  assert.equal(ready.syncConflict, false)
  // Dropped ready frame and a stale camera update must not consume the edit.
  await accept(original)
  assert.deepEqual(await reconnect(original), ready)
  const conflict = await reconnect(local)
  assert.equal(conflict.syncConflict, true)
  assert.deepEqual(conflict.syncFlow, ready.syncFlow)
  await accept(local, conflict.syncVersion)
  assert.equal((await core.loadRecord()).flow.name, "Local draft")
  assert.equal((await reconnect(local)).syncFlow, undefined)

  // The person kept their own draft, so the agent's earlier read no longer holds.
  assert.equal((await agent("rename_workflow", { name: "Agent update" })).payload.code, "stale_flow")
  assert.equal((await agent("get_studio_state", {})).payload.name, "Local draft")
  await agent("rename_workflow", { name: "Agent update" })
  const update = await reconnect(local)
  assert.equal(update.syncConflict, false)
  await accept(update.syncFlow, update.syncVersion)
  assert.equal((await reconnect(update.syncFlow)).syncFlow, undefined)
  // An offline selection by itself never reverts edits in the tab.
  await agent("ui_control", { action: "select_block", nodeIndex: 0 })
  assert.equal((await reconnect(local)).syncFlow, undefined)
  assert.deepEqual((await core.loadRecord()).flow, local)
  await send({ type: "state", state: { flow: local, ui: { agent: { paused: true } } } })
  assert.equal((await agent("get_studio_state", {})).payload.ui.agent.paused, true)
  const denied = await agent("rename_workflow", { name: "Blocked while offline" })
  assert.equal(denied.isError, true)
  assert.match(denied.payload.message, /taken over/)
  assert.deepEqual((await core.loadRecord()).flow, local)
  await send({ type: "state", state: { flow: local, ui: { agent: { paused: false } } } })
  assert.equal((await agent("rename_workflow", { name: "Resumed" })).isError, false)
})

test("flow writes need a fresh read after a person's change, a rotated token or an unread draft", async () => {
  const { namespace, sessions } = createMemorySessionNamespace()
  const env = { PATTERNS_SESSIONS: namespace }
  const { payload } = await callTool(env, "create_studio_session", { template: "blank" })
  const { core } = sessions.get(payload.sessionId)
  const browserToken = new URL(payload.studioUrl).hash.slice("#claim=".length)
  const agent = (command, args = {}, token = payload.mcpToken) => callTool(env, command, args, { token })
  const flowName = async () => (await core.loadRecord()).flow.name
  const tab = { send() {} }
  const frame = msg => core.handleSocketMessage(tab, JSON.stringify(msg))
  const person = async (name, paused = false) => {
    const record = await core.loadRecord()
    await frame({
      type: "state",
      syncVersion: record.agentVersion,
      state: { flow: { ...record.flow, name }, ui: { agent: { paused } } }
    })
  }
  const refused = async (command, args, token) => {
    const result = await agent(command, args, token)
    assert.equal(result.isError, true, command)
    assert.equal(result.payload.code, "stale_flow", command)
    assert.match(result.payload.message, /get_studio_state/)
  }
  await frame({ type: "auth", token: browserToken, claim: true, state: { flow: payload.flow } })

  // The agent seeded this session, so it has already seen the flow.
  const first = await agent("rename_workflow", { name: "Agent draft" })
  assert.equal(first.isError, false)
  assert.equal(first.payload.revision, await flowRevision((await core.loadRecord()).flow))

  await person("Person draft")
  for (const [command, args] of [
    ["rename_workflow", { name: "Overwrite" }],
    ["add_block", { kind: "agent", name: "Extra" }],
    ["set_workflow", { flow: payload.flow }],
    ["create_workflow", { template: "review" }],
    ["author_flow", { code: 'return flow("Evidence", ["Logs", "Tests"].map(name => block("agent", name)))', applyToStudio: true }],
    ["ui_control", { action: "undo" }],
    ["ui_control", { action: "redo" }]
  ]) await refused(command, args)
  const unknown = await rpc(env, {
    jsonrpc: "2.0", id: 7, method: "resources/read", params: { uri: "patterns://session/unknown" }
  }, { token: payload.mcpToken })
  assert.equal(unknown.json.error.code, -32602)
  await refused("rename_workflow", { name: "Overwrite" })
  // A validation report does not show the agent the flow.
  await agent("validate_workflow")
  await refused("rename_workflow", { name: "Overwrite" })
  assert.equal(await flowName(), "Person draft")

  const fresh = await agent("get_studio_state")
  assert.equal(fresh.payload.name, "Person draft")
  const next = await agent("rename_workflow", { name: "Agent again", expectedRevision: fresh.payload.revision })
  assert.equal(next.isError, false)
  assert.notEqual(next.payload.revision, fresh.payload.revision)
  // A second client that still holds the earlier revision cannot write over it.
  await refused("rename_workflow", { name: "Older client", expectedRevision: fresh.payload.revision })
  assert.equal(await flowName(), "Agent again")

  // Takeover is reported ahead of staleness, and resuming does not waive the read.
  await person("Person again", true)
  const held = await agent("rename_workflow", { name: "Blocked" })
  assert.equal(held.payload.code, "agent_paused")
  await person("Person resumed")
  await refused("rename_workflow", { name: "Blocked" })
  // Any answer that carries the flow is a read.
  assert.equal((await agent("ui_control", { action: "select_block", nodeIndex: 0 })).payload.name, "Person resumed")
  assert.equal((await agent("rename_workflow", { name: "Agent resumed" })).isError, false)

  // A rotated token belongs to an agent that has read nothing yet.
  const rotated = await core.rotateMcpToken(parseToken(browserToken, "pmb").secret)
  await refused("rename_workflow", { name: "New agent" }, rotated.mcpToken)
  assert.equal((await agent("get_studio_state", {}, rotated.mcpToken)).payload.name, "Agent resumed")
  assert.equal((await agent("rename_workflow", { name: "New agent" }, rotated.mcpToken)).isError, false)

  // A session started from a tab holds a draft no agent has inspected.
  const started = await handleRequest(new Request("https://patterns.smithers.sh/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}"
  }), env)
  const own = await started.json()
  await refused("rename_workflow", { name: "Unread" }, own.mcpToken)
  await agent("get_studio_state", {}, own.mcpToken)
  assert.equal((await agent("rename_workflow", { name: "Read first" }, own.mcpToken)).payload.name, "Read first")

  assert.equal(isFlowWrite("ui_control", { action: "open_variant" }), true)
  assert.equal(isFlowWrite("get_studio_state", {}), false)
  for (const action of ["select_block", "point_at", "zoom", "run_workflow"]) {
    assert.equal(isFlowWrite("ui_control", { action }), false, action)
  }
})

// A protocol-level tab for checking the guard. It owns a draft, can hold an
// edit back from the server, and answers commands the way the bridge does.
async function createGuardWorld() {
  const store = new Map()
  const sockets = []
  const authed = new WeakSet()
  const core = new SessionCore({
    get: async key => store.get(key),
    put: async (key, value) => { store.set(key, structuredClone(value)) },
    deleteAll: async () => { store.clear() },
    setAlarm: async () => {}
  }, {
    getSockets: () => sockets,
    isAuthenticated: ws => authed.has(ws),
    markAuthenticated: ws => authed.add(ws)
  })
  const created = await core.init({ sessionId: "0123456789abcdef01234567", seededByAgent: true })
  const secret = parseToken(created.mcpToken, "pms").secret
  const tab = { flow: structuredClone(created.flow), paused: false, socket: null }
  const tabState = () => ({ flow: tab.flow, ui: { agent: { paused: tab.paused } } })
  const deliver = msg => core.handleSocketMessage(tab.socket, JSON.stringify(msg))

  async function onFrame(socket, raw) {
    const msg = JSON.parse(raw)
    if (msg.type === "ready") {
      socket.ready = msg
      return
    }
    if (msg.type !== "command") return
    let reply
    if (typeof msg.base === "string" && !tab.paused && await flowRevision(tab.flow) !== msg.base) {
      reply = { ok: false, code: "stale_flow" }
    } else if (msg.command === "get_studio_state") {
      reply = { ok: true, result: { name: tab.flow.name, flow: tab.flow } }
    } else if (tab.paused) {
      reply = { ok: false, code: "agent_paused", error: "The person has taken over this tab." }
    } else {
      tab.flow = { ...tab.flow, name: msg.args.name }
      reply = { ok: true, result: { name: tab.flow.name, flow: tab.flow } }
    }
    await core.handleSocketMessage(socket, JSON.stringify({ type: "result", id: msg.id, ...reply, state: tabState() }))
  }

  const world = {
    tab,
    seen: created.flow.name,
    serial: 0,
    record: () => store.get("session"),
    async invoke(command, args = {}) {
      try {
        return { ok: true, result: await core.invokeFromMcp(secret, command, args) }
      } catch (error) {
        return { ok: false, code: error.code }
      }
    },
    async connect() {
      const socket = { send: raw => { void onFrame(socket, raw) }, close() {} }
      sockets.push(socket)
      tab.socket = socket
      await deliver({ type: "auth", token: created.browserToken, claim: false, state: tabState() })
      const { syncFlow, syncConflict, syncVersion } = socket.ready
      if (!syncFlow) return
      // On a conflict this person keeps their own draft.
      if (!syncConflict) tab.flow = syncFlow
      await deliver({ type: "state", syncVersion, state: tabState() })
    },
    disconnect() {
      const socket = tab.socket
      sockets.splice(sockets.indexOf(socket), 1)
      tab.socket = null
      core.handleSocketClose(socket)
    },
    async edit(synced) {
      tab.flow = { ...tab.flow, name: "Person " + ++world.serial }
      if (synced && tab.socket) await deliver({ type: "state", state: tabState() })
    },
    async togglePause() {
      tab.paused = !tab.paused
      if (tab.socket) await deliver({ type: "state", state: tabState() })
    }
  }
  return world
}

const GUARD_EVENTS = ["read", "write", "edit", "held", "pause", "link"]

// The editor of record is the tab while it is connected and the stored draft
// otherwise. Names are unique per edit, so equal names mean equal flows.
async function guardStep(world, event, tally) {
  const { tab } = world
  const online = Boolean(tab.socket)
  const truth = () => tab.socket ? tab.flow.name : world.record().flow.name
  if (event === "read") {
    const expected = truth()
    const read = await world.invoke("get_studio_state")
    assert.equal(read.ok, true)
    assert.equal(read.result.name, expected)
    assert.equal(read.result.revision, world.record().agentReadHash)
    world.seen = expected
  } else if (event === "write") {
    const before = truth()
    const paused = online ? tab.paused : world.record().ui.agent.paused
    const fresh = world.seen === before && world.seen === world.record().flow.name
    const name = "Agent " + ++world.serial
    const first = await world.invoke("rename_workflow", { name })
    if (fresh && !paused) {
      assert.equal(first.ok, true)
      assert.equal(first.result.name, name)
      assert.equal(truth(), name)
      assert.equal(world.record().flow.name, name)
      world.seen = name
      tally.ok++
    } else {
      const code = paused ? "agent_paused" : "stale_flow"
      assert.deepEqual(first, { ok: false, code })
      // Nothing was overwritten, and retrying without a reread changes nothing.
      assert.deepEqual(await world.invoke("rename_workflow", { name }), first)
      assert.equal(truth(), before)
      tally[code]++
    }
  } else if (event === "edit" || event === "held") {
    await world.edit(event === "edit")
  } else if (event === "pause") {
    await world.togglePause()
  } else if (online) {
    world.disconnect()
  } else {
    await world.connect()
  }
  if (tab.socket) assert.equal(world.record().ui.agent.paused, tab.paused)
}

async function runGuardTrace(trace, tally, label = "") {
  const world = await createGuardWorld()
  for (let i = 0; i < trace.length; i++) {
    try {
      await guardStep(world, trace[i], tally)
    } catch (error) {
      error.message = `${label}[${trace.slice(0, i + 1).join(" ")}] ${error.message}`
      throw error
    }
  }
}

test("the stale-write guard holds for every order of reads, writes, edits, takeover and reconnects up to five steps", async () => {
  const tally = { ok: 0, stale_flow: 0, agent_paused: 0 }
  const depth = 5
  const count = GUARD_EVENTS.length
  for (let n = 0; n < count ** depth; n++) {
    await runGuardTrace(Array.from({ length: depth }, (_, i) => GUARD_EVENTS[Math.floor(n / count ** i) % count]), tally)
  }
  for (const [outcome, seen] of Object.entries(tally)) assert.ok(seen > 0, outcome)
})

test("the stale-write guard holds across long seeded random histories", async () => {
  const tally = { ok: 0, stale_flow: 0, agent_paused: 0 }
  for (let seed = 1; seed <= 40; seed++) {
    // mulberry32
    let state = seed * 0x9e3779b1
    const random = () => {
      state = (state + 0x6d2b79f5) | 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    const trace = Array.from({ length: 80 }, () => GUARD_EVENTS[Math.floor(random() * GUARD_EVENTS.length)])
    await runGuardTrace(trace, tally, `seed ${seed} `)
  }
  for (const [outcome, seen] of Object.entries(tally)) assert.ok(seen > 0, outcome)
})

test("code mode composes custom nested drafts in an isolated, bounded realm", async () => {
  const code = `
    const roles = ["Legal", "Finance", "Operations"]
    return flow("Vendor renewal", [
      block("parallel", "Review", {
        labels: roles,
        lists: roles.map(role => [block("agent", role, {role, text: "Review the renewal for " + role})])
      }),
      block("approve", "Sign off"),
      block("output", "Memo")
    ], block("schedule", "Every weekday"))`
  const result = await callTool({}, "author_flow", { code })
  assert.equal(result.isError, false, JSON.stringify(result.payload))
  assert.equal(result.payload.flow.steps[0].lists[2][0].role, "Operations")
  assert.match(result.payload.typescript, /Flow\.make/)
  assert.equal(result.payload.appliedToStudio, false)
  for (const program of ["", "return {}", "while (true) {}", "return process.env", "return fetch('/')", 'return flow("Empty", [])']) {
    assert.equal((await callTool({}, "author_flow", { code: program })).isError, true)
  }
  assert.equal((await callTool({}, "author_flow", { code, applyToStudio: true })).isError, true)
})

test("legacy links move only after activation, preserving paths and queries, excluding session and recovery requests", async () => {
  const origin = "https://patterns.smithers.sh"
  const original = new Request(origin + "/?pattern=Friday%20update&x=1&x=2")
  assert.equal((await handleRequest(original)).headers.get("location"), null)
  const env = { FLOWS_SITE_DOMAIN: "flows.smithers.sh" }
  for (const path of ["/", "/?pattern=Friday%20update&x=1&x=2", "/guide/steps?tab=all", "//other.test/path"]) {
    const result = await handleRequest(new Request(origin + path), env)
    assert.equal(result.status, 307)
    assert.equal(result.headers.get("location"), "https://flows.smithers.sh" + path)
    assert.equal(result.headers.get("cache-control"), "no-store")
  }
  for (const path of ["/recover.html", "/?session=123", "/mcp", "/mcp/s/token", "/api/sessions", "/studio.mjs"]) {
    assert.equal((await handleRequest(new Request(origin + path), env)).headers.get("location"), null)
  }
})

test("the canonical recovery document stays private and local after cutover", async () => {
  for (const pathname of ["/recover.html", "/recover", "/recover/"]) {
    const response = await handleRequest(new Request("https://patterns.smithers.sh" + pathname), {
      FLOWS_SITE_DOMAIN: "flows.smithers.sh",
      ASSETS: { fetch: () => new Response("local", { headers: { "Cache-Control": "public" } }) }
    })
    assert.equal(await response.text(), "local")
    assert.equal(response.headers.get("location"), null)
    assert.equal(response.headers.get("cache-control"), "no-store, no-transform")
    assert.match(response.headers.get("content-security-policy"), /default-src 'none'/)
    assert.equal(response.headers.get("referrer-policy"), "no-referrer")
  }
})

test("Cloud execution rejects missing authority, foreign origins and unregistered programs before dispatch", async () => {
  const origin = "https://flows.smithers.sh"
  const headers = { origin, authorization: "Bearer invalid", "content-type": "application/json" }
  const payload = { workspace: "cloud-session", id: "simple-workflow", input: "Ada" }
  const post = async (body, changes = {}) => {
    const response = await handleRequest(new Request(origin + "/api/sessions/cloud/run", {
      method: "POST", headers: { ...headers, ...changes }, body: JSON.stringify(body)
    }))
    assert.equal(response.headers.get("cache-control"), "no-store")
    assert.equal(response.headers.get("access-control-allow-origin"), null)
    assert.deepEqual(await response.json(), {})
    return response.status
  }
  assert.equal(await post(payload, { authorization: "" }), 401)
  assert.equal(await post(payload, { origin: "https://example.org" }), 403)
  for (const change of [{ command: "invalid" }, { workspace: "preview" }, { workspace: "cloud-one/two" },
    { id: "not-installed" }, { input: " " }, { input: "a".repeat(257) }]) {
    assert.equal(await post({ ...payload, ...change }), 400)
  }
  assert.equal(await post({ ...payload, input: "a".repeat(9000) }), 413)
})

test("project_eval prepares local commands only for listed names and never accepts host controls", async () => {
  const tool = args => callTool({}, "project_eval", args)
  assert.equal((await tool({})).payload.listCommand, "smthrs eval list --format json")
  const suite = "product/hello"
  const artifact = { suites: [{ name: suite, file: "/private/ignore-me" }] }
  const plan = (await tool({ artifact, suite })).payload
  assert.equal(plan.status, "Local execution required")
  assert.match(plan.runCommand, /^smthrs eval run product\/hello --output eval-[a-f0-9-]+\.json$/)
  assert.ok(!JSON.stringify(plan).includes("ignore-me"))
  for (const args of [{ command: "foo" }, { root: "." }, { suite }, { artifact, suite: "absent" },
    { artifact: { suites: [...artifact.suites, ...artifact.suites] }, suite }, { showInStudio: true }]) {
    assert.equal((await tool(args)).isError, true)
  }
  for (const name of ["../bad", "/tmp/bad", "oops;date", "a/--root", "evals/file.eval.ts", "foo\nbar"]) {
    assert.equal((await tool({ artifact: { suites: [{ name }] }, suite: name })).isError, true)
  }
})

test("project_eval shows native observations and comparison outcomes without scoring or creating a baseline", async () => {
  const tool = artifact => callTool({}, "project_eval", { artifact })
  const sample = { case: "ada", scorer: "key", scorerName: "polite", at: "2026-01-01T00:00:00.000Z",
    kind: "score", score: 0, stepKey: "changed", meta: { secret: "omit-me" } }
  const run = { version: 1, suite: "hello", runId: "r1", cases: [{ case: "ada", observations: [sample] }], observations: [sample] }
  const result = (await tool(run)).payload
  assert.equal(result.status, "Scored")
  assert.equal(result.comparison, null)
  assert.match(result.compareCommand, /^smthrs eval compare r1 --output /)
  assert.ok(!JSON.stringify(result).includes("omit-me"))
  assert.equal((await tool({ ...run, runId: "../outside" })).payload.compareCommand, undefined)
  const baseline = { ...sample, stepKey: "before", score: 1, suite: run.suite }
  const report = { suite: run.suite, run, baseline: { version: 1, suite: run.suite, records: [baseline] },
    regressions: [{ case: sample.case, scorer: sample.scorer, baseline, actual: sample }],
    nondeterminism: [], missing: [], inconclusive: [] }
  const failed = { report, verdict: { _tag: "Failed" }, exitCode: 1, summary: "failed" }
  assert.deepEqual((await tool(failed)).payload.comparison.regressions,
    [{ case: "ada", scorer: "key", scorerName: "polite", baseline: 1, actual: 0 }])
  assert.equal((await tool({ ...failed, exitCode: 0 })).isError, true)
  for (const invalid of [{}, { ...run, observations: [] }, { ...run, version: 2 }, { report: {} }]) {
    assert.equal((await tool(invalid)).isError, true)
  }
  sample.score = 2
  assert.equal((await tool(run)).isError, true)
  delete sample.score
  sample.kind = "inconclusive"
  sample.reason = "judge unavailable"
  assert.equal((await tool(run)).payload.status, "Inconclusive")
  const unresolved = { ...report, regressions: [], inconclusive: [sample] }
  assert.equal((await tool({ report: unresolved, exitCode: 5, summary: sample.reason,
    verdict: { _tag: "Inconclusive" } })).payload.status, "Inconclusive")
})
