/**
 * The whole product through its real doors: a spawned debugger process, the
 * official MCP client over Streamable HTTP and over stdio, and a real browser
 * on the served UI. Nothing here is mocked.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { type Browser, chromium, type Page } from "@playwright/test"
import { type ChildProcess, spawn } from "node:child_process"
import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const bin = fileURLToPath(new URL("../bin/smithers-debugger.mjs", import.meta.url))
const example = (name: string) => fs.readFileSync(new URL(`../examples/${name}.vibe`, import.meta.url), "utf8")

const slow = `import { Action, Flow } from "@smthrs/flow"

const Wait = Action.make("slow/wait", { payload: { label: Schema.String }, success: Schema.String })

export default Flow.make("slow", {
  description: "One slow step.",
  payload: { label: Schema.String },
  success: Schema.String,
  body: ({ label }) => Wait.call({ label })
})

export const layer = Wait.toLayer(effect ({ label }) => {
  try sleep("3 seconds")
  return \`\${label} done\`
})
`

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo
      probe.close(() => resolve(port))
    })
  })

let dataDir: string
let port: number
let url: string
let server: ChildProcess
let client: Client
let browser: Browser

const startServer = async (...flags: Array<string>): Promise<void> => {
  server = spawn(process.execPath, [bin, "serve", "--port", String(port), "--data", dataDir, ...flags], { stdio: ["ignore", "ignore", "pipe"] })
  for (let attempt = 0; attempt < 600; attempt++) {
    try {
      if ((await fetch(`${url}/health`)).ok) return
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error("The debugger did not start")
}

const stopServer = async (signal: NodeJS.Signals): Promise<void> => {
  const exited = new Promise((resolve) => server.once("exit", resolve))
  server.kill(signal)
  await exited
}

const connect = async (): Promise<Client> => {
  const connected = new Client({ name: "debugger-e2e", version: "0.0.0" })
  // The SDK's transport types predate `exactOptionalPropertyTypes`.
  await connected.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)) as Parameters<Client["connect"]>[0])
  return connected
}

/** Calls one command through MCP's `tools/call`, as an agent does. */
const call = async <A = any>(name: string, args: Record<string, unknown> = {}, from: Client = client): Promise<A> => {
  const result = await from.callTool({ name: "call_write_tool", arguments: { name, arguments: args } })
  const text = (result.content as Array<{ text: string }>)[0]!.text
  if (result.isError === true) throw new Error(text)
  return JSON.parse(text) as A
}

const settled = async (runId: string): Promise<any> => {
  for (let attempt = 0; attempt < 300; attempt++) {
    const view = await call("run_show", { run: runId })
    if (view.status !== "running" && view.status !== "pending") return view
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Run ${runId} did not settle`)
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "smithers-debugger-"))
  port = await freePort()
  url = `http://127.0.0.1:${port}`
  await startServer()
  client = await connect()
  browser = await chromium.launch()
})

afterAll(async () => {
  await browser?.close()
  await client?.close()
  if (server?.exitCode === null) await stopServer("SIGTERM")
  fs.rmSync(dataDir, { recursive: true, force: true })
})

describe("MCP over Streamable HTTP", () => {
  it("completes the client handshake and lists Incur's discovery tools", async () => {
    expect(client.getServerVersion()?.name).toBe("smithers-debugger")
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name).sort()).toEqual(["call_read_tool", "call_write_tool", "get_tool_details", "search_tools"])
    const found = await client.callTool({ name: "search_tools", arguments: { query: "script", limit: 20 } })
    const names = JSON.parse((found.content as Array<{ text: string }>)[0]!.text).tools.map((tool: { name: string }) => tool.name)
    expect(names).toEqual(expect.arrayContaining(["script_guide", "script_save", "script_open", "script_list", "script_run"]))
    const details = await client.callTool({ name: "get_tool_details", arguments: { name: "script_save" } })
    expect(Object.keys(JSON.parse((details.content as Array<{ text: string }>)[0]!.text).inputSchema.properties).sort()).toEqual(["id", "note", "source"])
  })

  it("teaches a script the compiler and the engine accept", async () => {
    const { guide } = await call<{ guide: string }>("script_guide")
    const saved = await call("script_save", { id: "digest", source: guide.slice(guide.indexOf("import { Action")) })
    expect(saved).toMatchObject({ saved: true, revision: 1, diagnostics: [] })
    const run = await call("script_run", { id: "digest", input: JSON.stringify({ topic: "flows" }), wait: true })
    expect(run).toMatchObject({ status: "completed", result: JSON.stringify("NOTES ON FLOWS") })
  })

  it("refuses a script that reaches outside its scope, and saves nothing", async () => {
    const refused = await call("script_save", {
      id: "escape",
      source: `import * as fs from "node:fs"\nexport default Flow.make("script/save", { payload: {}, success: Schema.String, body: () => process.exit(1) })\n`
    })
    expect(refused.saved).toBe(false)
    expect(refused.diagnostics.map((entry: { code: string }) => entry.code)).toEqual(["tag_refused", "import_refused", "tag_refused", "forbidden"])
    await expect(call("script_open", { id: "escape" })).rejects.toThrow("script_not_found")
    await expect(call("script_save", { id: "script", source: "x" })).resolves.toMatchObject({ saved: false, diagnostics: [{ code: "reserved_id" }] })
  })

  it("returns the compiler's diagnostics with line numbers and keeps no broken revision", async () => {
    const broken = example("release").replace("success: Schema.String,\n  error: Flaky,\n  body: ({ target }) =>\n    Node.bindPlanned(\n      Compile", "success: Schema.Number,\n  error: Flaky,\n  body: ({ target }) =>\n    Node.bindPlanned(\n      Compile")
    const result = await call("script_save", { id: "release", source: broken })
    expect(result.saved).toBe(false)
    expect(result.diagnostics[0]).toMatchObject({ line: 28, code: expect.stringMatching(/^TS/) })
    expect(JSON.stringify(result)).not.toContain(dataDir)
    await expect(call("script_open", { id: "release" })).rejects.toThrow("script_not_found")
  })

  it("saves, reopens and runs a nested script, with frames a client can step through", async () => {
    const source = example("release")
    const saved = await call("script_save", { id: "release", source, note: "first" })
    expect(saved).toMatchObject({ id: "release", saved: true, revision: 1, diagnostics: [] })
    expect(await call("script_save", { id: "release", source })).toMatchObject({ revision: 1 })

    const opened = await call("script_open", { id: "release" })
    expect(opened.source).toBe(source)
    expect(opened.revisions).toEqual([{ revision: 1, digest: saved.digest, savedAt: expect.any(String), note: "first" }])

    const started = await call("script_run", { id: "release", input: JSON.stringify({ target: "server" }) })
    expect(started.status).toMatch(/running|pending/)
    const root = await settled(started.runId)
    expect(root).toMatchObject({ status: "completed", result: JSON.stringify("published server.tgz"), flow: "release", revision: 1 })
    expect(root.stack).toEqual([{ runId: started.runId, flow: "release", status: "completed", line: 41, callLine: null }])
    expect(root.steps.map((step: any) => [step.kind, step.tag, step.status, step.line])).toEqual([
      ["child", "release/build", "completed", 48],
      ["child", "release/publish", "completed", 49]
    ])

    // Step into the first child: its own frame, called from line 48 of the caller.
    const build = await call("run_show", { run: root.steps[0].childRunId })
    expect(build.stack.map((frame: any) => [frame.flow, frame.line, frame.callLine])).toEqual([["release", 41, null], ["release/build", 24, 48]])
    expect(build.rootRunId).toBe(started.runId)
    expect(build.source.text).toBe(source)
    expect(build.steps.map((step: any) => [step.tag, step.line, step.handlerLine])).toEqual([
      ["release/compile", 30, 54],
      ["release/test", 31, 58]
    ])
    // The retry is the engine's record: one failed attempt, then a succeeded one.
    expect(build.steps[1].attempts.map((attempt: any) => [attempt.attempt, attempt.state, attempt.error])).toEqual([
      [1, "failed", "Flaky"],
      [2, "succeeded", null]
    ])
    expect(build.events.some((event: any) => event.type === "telemetry.log" && event.text.includes("tests passed for server.tgz"))).toBe(true)
  })

  it("keeps each revision's source, and a run keeps the revision it ran", async () => {
    const first = await call("run_list", { script: "release" })
    const revised = example("release").replace("published ${bundle}", "shipped ${bundle}")
    expect(await call("script_save", { id: "release", source: revised, note: "say shipped" })).toMatchObject({ saved: true, revision: 2 })
    expect((await call("script_open", { id: "release", revision: 1 })).source).toBe(example("release"))
    expect((await call("script_open", { id: "release" })).source).toBe(revised)
    const rerun = await call("script_run", { id: "release", input: JSON.stringify({ target: "cli" }), wait: true })
    expect(rerun).toMatchObject({ revision: 2, status: "completed", result: JSON.stringify("shipped cli.tgz") })
    const old = await call("run_show", { run: first.runs[0].runId })
    expect(old.revision).toBe(1)
    expect(old.source.text).toBe(example("release"))
    await expect(call("script_open", { id: "release", revision: 9 })).rejects.toThrow("revision_not_found")
  })

  it("records a failing run: the failed step, its attempts and the message", async () => {
    await call("script_save", { id: "audit", source: example("audit") })
    const run = await call("script_run", { id: "audit", input: JSON.stringify({ project: "smithers" }), wait: true })
    expect(run).toMatchObject({ status: "failed", failure: { code: "Refused", message: "left-pad has no license", step: "audit/check", attempts: 2 } })
    const root = await call("run_show", { run: run.runId })
    expect(root.steps).toMatchObject([{ kind: "child", tag: "audit/scan", status: "failed", line: 35 }])
    const scan = await call("run_show", { run: root.steps[0].childRunId })
    expect(scan.steps.map((step: any) => [step.tag, step.status, step.line, step.attempts.map((attempt: any) => attempt.state)])).toEqual([
      ["audit/list", "completed", 25, ["succeeded"]],
      ["audit/check", "failed", 26, ["failed", "failed"]]
    ])
  })

  it("never runs one revision's run on another revision's code, even when both start together", async () => {
    const one = slow.replaceAll("slow", "twin").replace("3 seconds", "600 millis")
    const two = one.replace("done", "DONE")
    expect(await call("script_save", { id: "twin", source: one })).toMatchObject({ revision: 1 })
    expect(await call("script_save", { id: "twin", source: two })).toMatchObject({ revision: 2 })
    const outcomes = await Promise.allSettled([
      call("script_run", { id: "twin", revision: 1, input: JSON.stringify({ label: "a" }), wait: true }),
      call("script_run", { id: "twin", revision: 2, input: JSON.stringify({ label: "b" }), wait: true })
    ])
    // Either request can acquire the tag first. Only the winner may run,
    // and retrying the refused revision must use its own code.
    const winner = outcomes[0].status === "fulfilled" ? 0 : 1
    const other = winner === 0 ? 1 : 0
    const expected = [
      { revision: 1, result: JSON.stringify("a done") },
      { revision: 2, result: JSON.stringify("b DONE") }
    ] as const
    expect(outcomes[winner]).toMatchObject({ status: "fulfilled", value: expected[winner] })
    const refused = outcomes[other]
    expect(refused.status === "rejected" ? String(refused.reason) : "").toContain("revision_busy")
    expect(await call("script_run", {
      id: "twin", revision: expected[other].revision, input: JSON.stringify({ label: other === 0 ? "a" : "b" }), wait: true
    })).toMatchObject(expected[other])
  })

  it("retries a settled run from one of its steps as a new run", async () => {
    const failed = (await call("run_list", { script: "audit" })).runs[0]
    const retried = await call("run_retry", { run: failed.runId, step: "audit/scan" })
    expect(retried).toMatchObject({ retryOf: failed.runId, step: "audit/scan" })
    expect((await settled(retried.runId)).status).toBe("failed")
    await expect(call("run_retry", { run: failed.runId, step: "nope" })).rejects.toThrow("step_not_found")
  })

  it("lets an agent save a skill backed by a script, revise it and run it", async () => {
    const saved = await call("script_skill_save", { name: "ship", description: "Build and publish a target.", instructions: "Pass the target name.", script: "release" })
    expect(saved).toEqual({ name: "ship", revision: 1, script: "release", scriptRevision: null })
    const revised = await call("script_skill_save", { name: "ship", description: "Build, test and publish a target.", instructions: "Pass { target }.", script: "release", revision: 1 })
    expect(revised).toEqual({ name: "ship", revision: 2, script: "release", scriptRevision: 1 })
    const opened = await call("script_skill_open", { name: "ship" })
    expect(opened.document).toContain("name: ship\ndescription: \"Build, test and publish a target.\"\nscript: release@1\n")
    expect(opened.revisions.map((entry: any) => [entry.revision, entry.scriptRevision])).toEqual([[1, null], [2, 1]])
    expect((await call("script_skill_open", { name: "ship", revision: 1 })).document).toContain("Pass the target name.")
    expect((await call("script_skill_list")).skills).toEqual([{ name: "ship", description: "Build, test and publish a target.", revision: 2, script: "release", scriptRevision: 1 }])
    const run = await call("script_skill_run", { name: "ship", input: JSON.stringify({ target: "web" }), wait: true })
    expect(run).toMatchObject({ revision: 1, status: "completed", result: JSON.stringify("published web.tgz") })
    expect((await call("run_list", { limit: 1 })).runs[0]).toMatchObject({ runId: run.runId, skill: "ship" })
    await expect(call("script_skill_save", { name: "ghost", description: "x", instructions: "x", script: "missing" })).rejects.toThrow("script_not_found")
    // The command line reaches the same commands; Incur's own `skills` command keeps its name.
    const listed = await new Promise<string>((resolve) => {
      const one = spawn(process.execPath, [bin, "script", "skill", "list", "--format", "json", "--port", String(port), "--data", dataDir])
      let text = ""
      one.stdout.on("data", (chunk) => text += String(chunk))
      one.once("exit", () => resolve(text))
    })
    expect(JSON.parse(listed).skills.map((skill: any) => skill.name)).toEqual(["ship"])
    expect(await call("script_skill_remove", { name: "ship" })).toEqual({ name: "ship", removed: true })
    expect((await call("script_skill_list")).skills).toEqual([])
  })

  it("refuses a name that would leave its directory", async () => {
    // `x/../release` resolves to a real script, so only the name check can refuse it.
    for (const id of ["x/../release", "../release", "..", "a/b", ""]) {
      await expect(call("script_open", { id })).rejects.toThrow("invalid_name")
      await expect(call("run_show", { run: id })).rejects.toThrow(/invalid_name|run_not_found/)
      await expect(call("script_skill_open", { name: id })).rejects.toThrow("invalid_name")
      await expect(call("script_skill_remove", { name: id })).rejects.toThrow("invalid_name")
    }
    expect((await call("script_open", { id: "release" })).revision).toBe(2)
  })

  it("says why a run did not start", async () => {
    await expect(call("script_run", { id: "release", input: JSON.stringify({ target: 5 }) })).rejects.toThrow(/start_failed: .*Expected string.*target/s)
    await expect(call("script_run", { id: "release", input: "{" })).rejects.toThrow("invalid_input")
    const before = (await call("run_list")).runs.length
    await expect(call("script_run", { id: "release", input: "{}" })).rejects.toThrow("start_failed")
    expect((await call("run_list")).runs.length).toBe(before)
  })

  it("cancels a run in flight", async () => {
    await call("script_save", { id: "slow", source: slow })
    const started = await call("script_run", { id: "slow", input: JSON.stringify({ label: "stop" }) })
    await new Promise((resolve) => setTimeout(resolve, 400))
    const inFlight = await call("run_show", { run: started.runId })
    expect(inFlight.steps.map((step: any) => [step.tag, step.status, step.line])).toEqual([["slow/wait", "running", 9]])
    expect(await call("run_cancel", { run: started.runId })).toEqual({ runId: started.runId, cancelRequested: true })
    const stopped = await settled(started.runId)
    expect(stopped.status).toBe("cancelled")
    expect(stopped.steps.map((step: any) => step.status)).toEqual(["cancelled"])
    await expect(call("run_cancel", { run: started.runId })).rejects.toThrow("not_running")
  })

  it("reports diagnostics that hold counts and settings, and no environment", async () => {
    const doctor = await call("doctor")
    expect(doctor).toMatchObject({ url, ui: false, scripts: 5, capabilityRules: 0, scriptImports: ["@smthrs/flow", "@smthrs/plan", "effect"] })
    expect(doctor.runs.failed).toBe(2)
    expect(Object.keys(doctor).sort()).toEqual(
      ["capabilityRules", "dataDir", "engine", "hostId", "isolation", "node", "runs", "scriptImports", "scripts", "skills", "ui", "url"]
    )
  })

  it("runs a command only for a JSON POST, never for a link, an image or a form", async () => {
    const before = await call("doctor")
    for (const attempt of [
      fetch(`${url}/ui/set?enabled=true`),
      fetch(`${url}/script/run?id=release&input=%7B%22target%22%3A%22x%22%7D`),
      fetch(`${url}/ui/set`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "enabled=true" }),
      fetch(`${url}/ui/set`, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ enabled: true }) }),
      fetch(`${url}/ui/set`, { method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" }, body: JSON.stringify({ enabled: true }) })
    ]) expect((await attempt).status).toBe(405)
    const after = await call("doctor")
    expect(after.ui).toBe(false)
    expect(after.runs.total).toBe(before.runs.total)
    expect((await fetch(`${url}/openapi.json`)).status).toBe(200)
  })

  it("answers only its own loopback origin", async () => {
    const foreign = await fetch(`${url}/script/list`, { method: "POST", headers: { origin: "https://evil.example", "content-type": "application/json" }, body: "{}" })
    expect(foreign.status).toBe(403)
    const rebound = await new Promise<number>((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => socket.write("GET /health HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n"))
      socket.once("data", (chunk) => resolve(Number(String(chunk).split(" ")[1])))
    })
    expect(rebound).toBe(403)
  })
})

describe("the UI switch", () => {
  let page: Page

  it("serves no UI while it is off, and the same commands either way", async () => {
    expect((await fetch(`${url}/`)).status).toBe(404)
    const before = await call("script_list")
    expect(await call("ui_set", { enabled: true })).toEqual({ enabled: true, url })
    const page = await fetch(`${url}/`)
    expect(page.status).toBe(200)
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'")
    expect((await fetch(`${url}/assets/..%2f..%2fpackage.json`)).status).toBe(404)
    expect(await call("script_list")).toEqual(before)
    expect((await client.listTools()).tools).toHaveLength(4)
  })

  it("shows a run started over MCP, steps into its child and back out", async () => {
    page = await browser.newPage({ viewport: { width: 1440, height: 860 } })
    const errors: Array<string> = []
    page.on("pageerror", (error) => errors.push(String(error)))
    await page.goto(url)
    await page.locator(".side .run").first().waitFor()

    // An agent starts a run over MCP while the page is open; it appears without a reload.
    const started = await call("script_run", { id: "release", revision: 1, input: JSON.stringify({ target: "ui" }) })
    const row = page.locator(".side .run", { hasText: "release" }).first()
    const listed = (await call("run_list")).runs.length
    await expect.poll(() => page.locator(".side .run").count()).toBe(listed)
    await row.click()
    await page.locator(".bar .pill", { hasText: "completed" }).waitFor({ timeout: 20_000 })
    expect(await page.locator(".bar").innerText()).toContain(started.runId)

    // The selected step is the first child call, highlighted on its source line.
    expect(await page.locator(".line.is-current .number").innerText()).toBe("48")
    expect(await page.locator(".line.is-current .text").innerText()).toContain("Build.child({ target })")
    expect(await page.locator(".stack .frame").allInnerTexts()).toHaveLength(1)

    // Keep all three panes accessible without squeezing the source out of the viewport.
    for (const width of [375, 768]) {
      await page.setViewportSize({ width, height: 812 })
      const layout = await page.evaluate(() => ({
        width: document.documentElement.scrollWidth,
        code: document.querySelector(".code")!.clientWidth,
        height: document.querySelector(".code")!.clientHeight,
        panes: [".side", ".center", ".detail"].map((selector) => document.querySelector(selector)!.clientHeight)
      }))
      expect(layout.width).toBe(width)
      expect(layout.code).toBeGreaterThanOrEqual(width - 24)
      expect(layout.height).toBeGreaterThan(120)
      expect(Math.min(...layout.panes)).toBeGreaterThan(100)
    }
    await page.setViewportSize({ width: 1440, height: 860 })

    // Step lines are native buttons. Both activation keys select a line and Tab leaves it.
    const code = page.locator(".code")
    expect(await code.getByRole("list", { name: /^Source of / }).count()).toBe(1)
    const first = page.getByRole("button", { name: /^Line 48, release\/build/ })
    const second = page.getByRole("button", { name: /^Line 49, release\/publish/ })
    await first.focus()
    await page.keyboard.press("Tab")
    expect(await second.evaluate(el => el === document.activeElement && getComputedStyle(el).outlineStyle === "solid")).toBe(true)
    await page.keyboard.press("Space")
    await expect.poll(() => second.getAttribute("aria-current")).toBe("step")
    await first.press("Enter")
    await expect.poll(() => first.getAttribute("aria-current")).toBe("step")
    await page.emulateMedia({ reducedMotion: "reduce" })
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 860 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
      expect(await code.evaluate(el => getComputedStyle(el).overflowX)).toBe("auto")
      expect(await page.locator(".keys").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      expect(await page.locator(".actions").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    }

    // Enter on a focused button stays that button's own: it selects the run again, and steps nowhere.
    await row.focus()
    await page.keyboard.press("Enter")
    expect(await page.locator(".crumb.is-selected").innerText()).toBe("release")
    await page.keyboard.press("i")
    await page.locator(".crumb.is-selected", { hasText: "release/build" }).waitFor()
    expect((await page.locator(".stack .frame").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim())).toEqual(["release/build called :48", "release :41"])
    await page.keyboard.press("j")
    expect(await page.locator(".line.is-current .number").innerText()).toBe("31")
    expect(await page.locator(".line.is-handler .number").innerText()).toBe("58")
    expect((await page.locator(".attempt").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim().replace(/ \d+(\.\d+)? m?s$/, ""))).toEqual(["1 failed Flaky", "2 succeeded"])

    await page.keyboard.press("Escape")
    await page.locator(".crumb.is-selected", { hasText: /^release$/ }).waitFor()
    // Back in the caller, on the line that made the call.
    expect(await page.locator(".line.is-current .number").innerText()).toBe("48")
    expect(await page.locator(".steps .step.is-selected").innerText()).toContain("release/build")
    expect(errors).toEqual([])
  })

  it("shows a failed run's failing step, and turns off again", async () => {
    await page.locator(".side .run", { hasText: "audit" }).first().click()
    await page.locator(".bar .pill", { hasText: "failed" }).waitFor()
    expect(await page.locator(".center .banner").innerText()).toContain("left-pad has no license")
    await page.keyboard.press("ArrowRight")
    await page.locator(".crumb.is-selected", { hasText: "audit/scan" }).waitFor()
    expect(await page.locator(".line.has-step.is-failed .number").innerText()).toBe("26")
    await page.close()
    expect(await call("ui_set", { enabled: false })).toEqual({ enabled: false, url: null })
    expect((await fetch(`${url}/`)).status).toBe(404)
  })
})

describe("MCP over stdio", () => {
  it("joins the debugger that is already serving, so its runs land in the same place", async () => {
    const stdio = new Client({ name: "debugger-e2e-stdio", version: "0.0.0" })
    await stdio.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "--mcp", "--port", String(port), "--data", dataDir], stderr: "ignore" }))
    expect((await stdio.listTools()).tools).toHaveLength(4)
    const run = await call("script_run", { id: "release", input: JSON.stringify({ target: "stdio" }), wait: true }, stdio)
    expect(run.status).toBe("completed")
    await stdio.close()
    expect((await call("run_list", { limit: 1 })).runs[0].runId).toBe(run.runId)
  })
})

describe("a debugger hosted by a stdio process", () => {
  it("keeps MCP's frames intact while a script writes to the console, and refuses a port that serves other data", async () => {
    const otherData = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "smithers-debugger-stdio-"))
    const otherPort = await freePort()
    const stdio = new Client({ name: "debugger-e2e-host", version: "0.0.0" })
    await stdio.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "--mcp", "--port", String(otherPort), "--data", otherData], stderr: "ignore" }))
    const noisy = slow.replaceAll("slow", "noisy").replace('try sleep("3 seconds")', 'try Console.log("to the console")\n  try log("to the journal")')
    expect(await call("script_save", { id: "noisy", source: noisy }, stdio)).toMatchObject({ saved: true })
    const run = await call("script_run", { id: "noisy", input: JSON.stringify({ label: "quiet" }), wait: true }, stdio)
    expect(run).toMatchObject({ status: "completed", result: JSON.stringify("quiet done") })
    expect((await call("script_list", {}, stdio)).scripts.map((script: any) => script.id)).toEqual(["noisy"])

    // The first debugger's port serves another data directory: a command naming this one is refused.
    const refused = await new Promise<{ code: number | null; text: string }>((resolve) => {
      const one = spawn(process.execPath, [bin, "script", "list", "--port", String(port), "--data", otherData])
      let text = ""
      one.stderr.on("data", (chunk) => text += String(chunk))
      one.once("exit", (code) => resolve({ code, text }))
    })
    expect(refused.code).toBe(1)
    expect(refused.text).toContain("Pass another --port")
    await stdio.close()
    fs.rmSync(otherData, { recursive: true, force: true })
  })
})

describe("restart", () => {
  it("keeps scripts, revisions and runs, and finishes a run the old process was killed in", async () => {
    const before = { scripts: await call("script_list"), runs: await call("run_list") }
    const started = await call("script_run", { id: "slow", input: JSON.stringify({ label: "killed" }) })
    await new Promise((resolve) => setTimeout(resolve, 500))
    await client.close()
    await stopServer("SIGKILL")

    await startServer()
    client = await connect()
    const after = await call("script_list")
    expect(after.scripts.map((script: any) => [script.id, script.revision])).toEqual(before.scripts.scripts.map((script: any) => [script.id, script.revision]))
    expect((await call("run_list")).runs.slice(1)).toEqual(before.runs.runs)
    expect((await call("script_open", { id: "release", revision: 1 })).source).toBe(example("release"))
    const resumed = await settled(started.runId)
    expect(resumed).toMatchObject({ status: "completed", result: JSON.stringify("killed done") })
  })

  it("runs one command with no debugger serving, and waits for its run before leaving", async () => {
    await client.close()
    await stopServer("SIGTERM")
    const output = await new Promise<string>((resolve) => {
      const one = spawn(process.execPath, [bin, "script", "run", "--id", "slow", "--input", JSON.stringify({ label: "alone" }), "--format", "json", "--port", String(port), "--data", dataDir])
      let text = ""
      one.stdout.on("data", (chunk) => text += String(chunk))
      one.once("exit", () => resolve(text))
    })
    const { runId } = JSON.parse(output) as { runId: string }
    // A retry is a run the engine drives by itself; a lone command waits for that too.
    const retried = await new Promise<string>((resolve) => {
      const one = spawn(process.execPath, [bin, "run", "retry", "--run", runId, "--step", "slow/wait", "--format", "json", "--port", String(port), "--data", dataDir])
      let text = ""
      one.stdout.on("data", (chunk) => text += String(chunk))
      one.once("exit", () => resolve(text))
    })
    const retry = JSON.parse(retried) as { runId: string }
    await startServer()
    client = await connect()
    expect(await call("run_show", { run: runId })).toMatchObject({ status: "completed", result: JSON.stringify("alone done") })
    expect(await call("run_show", { run: retry.runId })).toMatchObject({ status: "completed", result: JSON.stringify("alone done") })
  })
})
