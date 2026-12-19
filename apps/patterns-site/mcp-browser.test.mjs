// End-to-end Playwright test of live MCP UI control and workflow authoring
// over Streamable HTTP MCP + WebSockets against the actual Patterns Studio UI.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { WebSocketServer } from "ws"
import { SessionCore } from "./session-core.mjs"
import { handleRequest } from "./worker-handler.mjs"

const mimeTypes = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  svg: "image/svg+xml",
  woff2: "font/woff2"
}

function startStudioWithMcp() {
  const sessions = new Map()
  function getSession(id) {
    if (!sessions.has(id)) {
      const store = new Map()
      const sockets = new Set()
      const authed = new WeakSet()
      const core = new SessionCore({
        get: async key => store.get(key),
        put: async (key, value) => { store.set(key, structuredClone(value)) },
        deleteAll: async () => { store.clear() },
        setAlarm: async () => {}
      }, {
        getSockets: () => [...sockets],
        isAuthenticated: ws => authed.has(ws),
        markAuthenticated: ws => authed.add(ws)
      })
      sessions.set(id, { core, sockets })
    }
    return sessions.get(id)
  }

  const env = {
    PATTERNS_SESSIONS: {
      idFromName: name => name,
      get: id => ({
        async fetch(input, init) {
          const req = input instanceof Request ? input : new Request(input, init)
          const url = new URL(req.url)
          const { core } = getSession(id)
          if (req.method === "POST" && url.pathname === "/init") {
            return Response.json(await core.init(await req.json()), { status: 201 })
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
              return Response.json(
                { ok: false, code: error?.code ?? "tool_error", message: error.message, extra: error.extra },
                { status: error?.code === "unauthorized" ? 401 : 200 }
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

  const wss = new WebSocketServer({ noServer: true })
  const server = createServer(async (req, res) => {
    const origin = `http://${req.headers.host}`
    const fullUrl = new URL(req.url, origin)
    if (fullUrl.pathname === "/mcp" || fullUrl.pathname.startsWith("/mcp/s/") || fullUrl.pathname.startsWith("/api/sessions")) {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = chunks.length ? Buffer.concat(chunks) : undefined
      const webReq = new Request(fullUrl.href, {
        method: req.method,
        headers: req.headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body
      })
      const webRes = await handleRequest(webReq, env)
      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()))
      const buf = Buffer.from(await webRes.arrayBuffer())
      res.end(buf)
      return
    }
    const path = fullUrl.pathname === "/" ? "/index.html" : fullUrl.pathname
    if (!/^\/[a-zA-Z0-9/._-]+\.\w+$/.test(path) || path.includes("..")) {
      res.writeHead(404).end()
      return
    }
    try {
      const data = readFileSync(new URL("./site" + path, import.meta.url))
      res.writeHead(200, { "Content-Type": mimeTypes[path.split(".").at(-1)] ?? "application/octet-stream" }).end(data)
    } catch {
      res.writeHead(404).end()
    }
  })

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, `http://${req.headers.host}`)
    const match = url.pathname.match(/^\/api\/sessions\/([a-f0-9]{24})\/ws$/)
    if (!match) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, ws => {
      const { core, sockets } = getSession(match[1])
      sockets.add(ws)
      ws.on("message", data => {
        void core.handleSocketMessage(ws, String(data))
      })
      ws.on("close", () => {
        sockets.delete(ws)
        core.handleSocketClose(ws)
      })
    })
  })

  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise(done => {
          wss.close()
          server.close(done)
        })
      })
    })
  })
}

async function mcpCall(baseUrl, method, params, { token, path = "/mcp" } = {}) {
  const headers = { "Content-Type": "application/json" }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(baseUrl + path, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  })
  const json = await res.json()
  return { status: res.status, json }
}

async function callTool(baseUrl, name, args, opts) {
  const { status, json } = await mcpCall(baseUrl, "tools/call", { name, arguments: args }, opts)
  assert.equal(status, 200)
  const payload = JSON.parse(json.result.content[0].text)
  return { isError: Boolean(json.result.isError), payload }
}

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
  assert.equal(await connect.innerText(), "Connect MCP")
  await connect.click()
  await page.locator("#popup.connect .mcp-status.live").waitFor()
  assert.ok(await setup.isVisible())
  const prompt = page.locator("#popup.connect pre")
  assert.ok(await prompt.isHidden())
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await page.getByRole("button", { name: "Copy prompt" }).click()
  await page.getByRole("button", { name: "Copied" }).waitFor()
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

  // Switch client tabs in the Connect dialog and verify Antigravity snippet shows /mcp/s/<token>.
  await page.locator('[data-action="mcp-client-agy"]').click()
  assert.ok((await page.locator("#popup.connect pre").textContent()).includes(`/mcp/s/${token}`))
  await page.locator('#popup.connect [data-action="close"]').click()

  // Agent inspects live browser studio state.
  const state = await callTool(host.url, "get_studio_state", {}, { token })
  assert.equal(state.isError, false)
  assert.equal(state.payload.browserConnected, true)
  assert.ok(await page.locator('[data-action="connect"].connected').isVisible())
  assert.ok(await setup.isHidden())
  assert.equal(state.payload.name, "Pull request review")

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

  // Agent creates a workflow from a natural-language description and updates the live canvas!
  const created = await callTool(host.url, "create_workflow", {
    description: "Every Friday at 09:00 UTC, review open issues and summarize commits in parallel, then ask for approval, then return a team digest."
  }, { token })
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

  // User rotates the token in the Connect dialog: old token stops working, new token works.
  await page.locator('[data-action="connect"]').click()
  await page.locator('[data-action="mcp-client-claude"]').click()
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
  await page.locator('[data-action="connect"]').click()
  await page.locator("#popup.connect .mcp-status.live").waitFor()
  const prompt = page.locator("#popup.connect pre")
  for (const [client, match] of [["cursor", ".cursor/mcp.json"], ["http", "Streamable HTTP"], ["codex", "codex mcp add"]]) {
    await page.locator(`[data-action="mcp-client-${client}"]`).click()
    assert.ok(await prompt.isHidden())
    assert.ok((await prompt.textContent()).includes(match))
  }
  await page.getByRole("button", { name: "Copy prompt" }).click()
  await prompt.waitFor()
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

  // Agent supplies the tool output to the paused browser run.
  const afterTool = await callTool(host.url, "ui_control", {
    action: "answer_run_prompt",
    value: "verified-summary-99"
  }, { token: mcpToken })
  assert.equal(afterTool.isError, false)
  assert.equal(afterTool.payload.ui.playback.waitingPrompts.length, 1)
  assert.match(afterTool.payload.ui.playback.waitingPrompts[0].message, /verified-summary-99/)

  // Agent approves the final gate and verifies the run completes in Chromium!
  const done = await callTool(host.url, "ui_control", {
    action: "answer_run_prompt",
    choice: "Approve"
  }, { token: mcpToken })
  assert.equal(done.isError, false)
  assert.equal(done.payload.ui.playback.status, "Completed")
  assert.equal(await page.locator("#run-status").textContent(), "Completed")
})
