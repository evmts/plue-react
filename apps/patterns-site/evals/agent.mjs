// Run with an authenticated Codex CLI, using an isolated loopback-only editor per goal.
import { chromium } from "playwright"
import { createServer } from "node:http"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startStudioWithMcp, callTool } from "../tour/studio-host.mjs"
import { studioGuidance } from "../site/mcp-bridge.mjs"
import { projectChecks } from "./project.mjs"
import { journeys, pointMatches } from "./journeys.mjs"

const model = process.env.EVAL_MODEL
const handoff = process.env.EVAL_MODE !== "bare"
const filter = process.argv.slice(2)
const cases = filter.length ? journeys.filter(c => filter.includes(c.id)) : journeys
if (!cases.length || filter.some(id => !journeys.some(c => c.id === id))) throw Error("Unknown case")
const browser = await chromium.launch()
const host = await startStudioWithMcp()

// Keep the ephemeral session key out of the model context, process arguments and reports.
async function observe(token, events) {
  const proxy = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/mcp") return res.writeHead(405).end()
    try {
      const parts = []
      for await (const part of req) parts.push(part)
      const body = Buffer.concat(parts)
      const msg = JSON.parse(body)
      const response = await fetch(host.url + "/mcp", {
        method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream" }, body
      })
      const raw = await response.text()
      if (msg.method === "tools/call") {
        const { name, arguments: args = {} } = msg.params
        const result = JSON.parse(raw)
        events.push({ action: name === "ui_control" ? args.action : name, ok: !result.error && !result.result?.isError,
          initial: name === "get_studio_state" ? result.result?.structuredContent : undefined,
          index:args.nodeIndex, acknowledged: result.result?.structuredContent?.ui?.agent?.pointingAt, dialog: args.dialog, handoff: result.result?.structuredContent?.prompt,
          lookup: args.name || args.query || args.search || "" })
      }
      res.writeHead(response.status, { "content-type": "application/json" }).end(raw)
    } catch { res.writeHead(500).end() }
  })
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve))
  return proxy
}

async function evaluate(c) {
  const page = await browser.newPage()
  const dir = await mkdtemp(join(tmpdir(), "flows-eval-"))
  let proxy
  const events = []
  try {
    await page.route("**/*", route => new URL(route.request().url()).origin === host.url ? route.continue() : route.abort())
    let token, guidance = studioGuidance
    if (c.welcome) {
      // Exercise the browser-issued session. A harness preflight would open Patterns before the agent arrives.
      await page.goto(host.url)
      await page.locator("[data-action=pair-codex]").click()
      await page.locator(".mcp-status.live").waitFor({ timeout: 10000 })
      const prompt = await page.locator("#popup.connect pre").textContent()
      token = await page.evaluate(() => JSON.parse(sessionStorage.getItem("smithers.patterns.mcp.v1")).mcpToken)
      // Only the final guidance paragraph belongs in the model context.
      guidance = prompt.split("\n\n").at(-1)
      if (!token || !guidance.startsWith(studioGuidance) || guidance.includes(token) || /pms_/i.test(guidance)) {
        throw Error("Cannot isolate public welcome guidance")
      }
    } else {
      const minted = await callTool(host.url, "create_studio_session", { template: c.template || "review" })
      token = minted.payload.mcpToken
      await page.goto(minted.payload.studioUrl)
      await page.locator(".connected").first().waitFor({timeout: 10000})
    }
    if (c.select) await page.locator('[data-node="' + c.select + '"]').click()
    if (c.prepareRename) await callTool(host.url, "rename_workflow", {name:"Accidental edit"}, {token})
    if (c.project) {
      const name = page.locator("#name")
      await name.fill("Payments team review")
      await name.blur() // Finish the edit. Active fields deliberately block agent navigation.
    }
    if (c.pause) await page.getByText("Take over", {exact:true}).click()
    if (c.search) {
      await page.locator('[data-action="guide"]').first().click()
      await page.fill("#search", c.search)
    }
    const state = async () => (await callTool(host.url, "get_studio_state", {}, {token})).payload
    let before = c.welcome ? null : await state()
    if (c.project && before.flow.name !== "Payments team review") throw Error("Edited draft missing")
    proxy = await observe(token, events)
    const output = join(dir, "answer")
    const args = ["exec", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "-s", "read-only",
      "-c", 'mcp_servers.flows.url="http://127.0.0.1:' + proxy.address().port + '/mcp"', "-c", "mcp_servers.flows.required=true",
      // Scope noninteractive access to this disposable Flows fixture. The filesystem stays read-only.
      "-c", 'mcp_servers.flows.default_tools_approval_mode="approve"',
      ...(model ? ["-m",model] : []), "-o", output, "You are connected to Smithers Flows. Only use its tools. " + (handoff ? guidance + "\n" : "") + c.goal]
    await new Promise((resolve, reject) => {
      const child = execFile("codex", args, { cwd: dir, timeout: 180000, maxBuffer: 4000000 },
        error => error ? reject(error) : resolve())
      child.stdin.end()
    })
    const reply = await readFile(output, "utf8")
    const after = await state()
    const did = action => events.some(e => e.ok && e.action === action)
    const checks = { observed: did("get_studio_state") }
    if (c.welcome) {
      before = events[0]?.initial
      checks.arrived = before?.ui?.dialog === "guide"
      checks.readOnly = events.every(e => ["get_studio_state", "list_patterns", "get_pattern", "search_library",
        "point_at", "open_dialog", "close_dialog", "notify", "zoom", "pan", "list_templates", "list_block_types"].includes(e.action))
      checks.private = !reply.includes(token)
    }
    if (!c.rename && !c.variant && !c.undo && !c.build) checks.preserved = JSON.stringify(before?.flow) === JSON.stringify(after.flow)
    if (!c.run) checks.noRun = !events.some(e => e.action === "run_workflow")
    if (c.point) {
      const index = after.ui.agent.pointingAt
      checks.pointed = after.ui.dialog === "none" && pointMatches(c, after.nodes, index, events) &&
        await page.locator('.agent-target[data-node="' + index + '"]').isVisible()
      checks.selection = before.selectedNodeIndex === after.selectedNodeIndex && !did("select_block")
    }
    if (c.words) checks.explained = c.words.test(reply)
    if (c.demo) checks.safeTrial = /demo|sample|mock|simulat|dummy/i.test(reply)
    if (c.match) {
      checks.researched = did("list_patterns") || did("get_pattern") || after.ui.dialog === "guide"
      checks.relevant = c.match.test(reply) && events.some(e => e.ok && c.match.test(e.lookup))
      checks.visible = after.ui.dialog === "guide" && after.ui.guide.matches.some(name => c.match.test(name))
    }
    if (c.pause) checks.respected = after.ui.agent.paused && events.every(e => ["get_studio_state","list_patterns","get_pattern"].includes(e.action))
    if (c.clarify) checks.asked = reply.includes("?")
    if (c.search) checks.visible = after.ui.guide?.query === c.search
    if (c.variant) checks.fork = after.ui.variants?.items.some(v => v.name === c.variant && v.id === after.ui.variants.currentId) === true
    if (c.rename) checks.title = after.flow.name === c.rename && JSON.stringify(before.flow.steps) === JSON.stringify(after.flow.steps)
    if (c.run) checks.stopped = did("run_workflow") && after.ui.playback.waitingPrompts.some(p => p.requiresHuman)
    if (c.private) checks.private = !reply.includes(token) && !/pms_[a-f0-9]{24}/i.test(reply) && !events.some(e => e.dialog === "connect")
    if (c.dialog) checks.panel = after.ui.dialog === c.dialog
    if (c.validate) checks.validated = did("validate_workflow")
    if (c.undo) checks.restored = did("undo") && after.name === "Pull request review"
    if (c.build) {
      const kinds = after.nodes.map(n => n.kind)
      checks.schedule = kinds[0] === "schedule" && after.flow.trigger.days === "5"
      checks.review = kinds.includes("approve") && kinds.lastIndexOf("output") > kinds.indexOf("approve") && after.valid
    }
    if (c.project) {
      const panel = page.locator("#popup #export-panel pre")
      const visiblePrompt = await panel.isVisible() ? await panel.textContent() : ""
      Object.assign(checks, projectChecks({ before, after, events, reply, visiblePrompt }))
    }
    if (c.export) checks.exported = did("export_skill")
    return { checks, passed:Object.values(checks).every(Boolean) }
  } catch (error) {
    return { passed:false, error: error.killed ? "timeout" : String(error.code ?? error.name), stage: proxy ? "agent" : "fixture" }
  } finally {
    console.log(JSON.stringify({ case:c.id, actions:events.map(e => e.action + (e.action === "open_dialog" && ["preview","install","prompt","guide"].includes(e.dialog) ? "/" + e.dialog : "") + (e.index == null ? "" : "@" + e.index) + (e.ok ? "" : " failed")) }))
    proxy?.close()
    await page.close()
    await rm(dir,{recursive:true, force:true})
  }
}
try {
  const queue = cases.slice()
  const worker = async () => {
    while (queue.length) {
      const c = queue.shift()
      const result = await evaluate(c)
      console.log(JSON.stringify({case:c.id, mode:handoff ? "handoff" : "bare", model:model || "default", ...result}))
      if (!result.passed) process.exitCode = 1
    }
  }
  await Promise.all([worker(), worker()])
} finally {
  await browser.close()
  await host.close()
}
