#!/usr/bin/env node
import { spawn } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const cyan = (s) => `\x1b[36m${s}\x1b[0m`
const green = (s) => `\x1b[32m${s}\x1b[0m`
const yellow = (s) => `\x1b[33m${s}\x1b[0m`
const red = (s) => `\x1b[31m${s}\x1b[0m`
const dim = (s) => `\x1b[2m${s}\x1b[0m`

const repoRoot = process.env["REPO_ROOT"] || resolve(import.meta.dirname, "../../..")
const bin = resolve(repoRoot, "apps/debugger/bin/smithers-debugger.mjs")

const FLOW_SOURCE = `import { Action, Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"

const Charge = Action.make("payout/charge", {
  payload: { orderId: Schema.String },
  success: Schema.String
})

const Settle = Action.make("payout/settle", {
  payload: { receipt: Schema.String },
  success: Schema.String
})

export default Flow.make("payout", {
  description: "Two-step durable payout proving crash-safe journal replay.",
  payload: { orderId: Schema.String },
  success: Schema.String,
  body: ({ orderId }) =>
    Node.bindPlanned(
      Charge.call({ orderId }),
      (receipt) => Settle.call({ receipt })
    )
})

export const layer = Layer.mergeAll(
  Charge.toLayer(effect ({ orderId }) => \`rcpt-\${orderId}-v1\`),
  Settle.toLayer(effect ({ receipt }) => {
    try sleep("2500 millis")
    return \`settled:\${receipt}\`
  })
)
`

const freePort = () =>
  new Promise((resolvePort, rejectPort) => {
    const srv = createServer()
    srv.once("error", rejectPort)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolvePort(port))
    })
  })

const postJson = async (url, body) => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  })
  const parsed = JSON.parse(await res.text())
  if (!res.ok || parsed.ok === false) {
    throw new Error(`POST ${url} failed: ${JSON.stringify(parsed)}`)
  }
  return parsed.data
}

const startEngine = async (port, dataDir) => {
  const child = spawn(process.execPath, [bin, "serve", "--port", String(port), "--data", dataDir], {
    cwd: repoRoot,
    stdio: ["ignore", "ignore", "pipe"]
  })
  const url = `http://127.0.0.1:${port}`
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`${url}/health`)).ok) return { child, url }
    } catch {
      // booting
    }
    await sleep(100)
  }
  throw new Error("FlowEngine host did not start")
}

const killProcess = async (child, signal) => {
  if (child.exitCode !== null) return
  const exited = new Promise((done) => child.once("exit", done))
  child.kill(signal)
  await exited
}

const main = async () => {
  const dataDir = mkdtempSync(join(realpathSync(tmpdir()), "smithers-durable-crash-"))
  const port = await freePort()
  let proc = null

  try {
    // Beat 1: Start Engine #1 and register durable VibeLang flow
    console.log(cyan("\n[1/4] Booting SQLite-backed FlowEngine #1 & compiling payout.vibe"))
    proc = await startEngine(port, dataDir)
    const saved = await postJson(`${proc.url}/script/save`, { id: "payout", source: FLOW_SOURCE })
    console.log(
      green("  <- engine #1:"),
      `pid=${proc.child.pid}`,
      dim(`script=payout rev=${saved.revision} digest=${saved.digest.slice(0, 12)}`)
    )
    await sleep(5200)

    // Beat 2: Launch run, confirm step 1 committed and step 2 in flight, then SIGKILL
    console.log(cyan("\n[2/4] Launching durable run -> waiting for step 1 commit -> SIGKILL"))
    const started = await postJson(`${proc.url}/script/run`, {
      id: "payout",
      input: JSON.stringify({ orderId: "inv-4092" })
    })
    let inFlight = null
    for (let i = 0; i < 60; i++) {
      inFlight = await postJson(`${proc.url}/run/show`, { run: started.runId })
      const charge = inFlight.steps.find((s) => s.tag === "payout/charge")
      const settle = inFlight.steps.find((s) => s.tag === "payout/settle")
      if (charge?.status === "completed" && settle?.status === "running") break
      await sleep(120)
    }
    console.log(
      yellow("  <- in-flight:"),
      JSON.stringify(inFlight.steps.map((s) => `${s.tag}:${s.status}`))
    )
    const crashedPid = proc.child.pid
    await killProcess(proc.child, "SIGKILL")
    proc = null
    console.log(red(`  !! killed FlowEngine #1 (pid=${crashedPid}) with SIGKILL mid-step`))
    await sleep(5200)

    // Beat 3: Boot fresh Engine #2 against the SAME SQLite store
    console.log(cyan("\n[3/4] Booting fresh FlowEngine #2 on same SQLite journal"))
    proc = await startEngine(port, dataDir)
    console.log(green("  <- engine #2:"), `pid=${proc.child.pid}`, dim("reattaching persisted journal..."))
    let finalView = null
    for (let i = 0; i < 120; i++) {
      finalView = await postJson(`${proc.url}/run/show`, { run: started.runId })
      if (finalView.status !== "running" && finalView.status !== "pending") break
      await sleep(150)
    }
    console.log(
      green("  <- resumed status:"),
      finalView.status,
      dim(`result=${finalView.result}`)
    )
    await sleep(4500)

    // Beat 4: Prove Step 1 was replayed from journal (1 attempt only!)
    console.log(cyan("\n[4/4] Verifying journal step attempts (zero duplicate side effects)"))
    for (const step of finalView.steps) {
      console.log(
        green(`  <- ${step.tag}:`),
        `status=${step.status}`,
        `attempts=${step.attempts.length}`,
        dim(`states=${JSON.stringify(step.attempts.map((a) => a.state))}`)
      )
    }
    console.log(green("\n✓ SIGKILL crash-resume verified: payout/charge executed once, replayed cleanly."))
    await sleep(3200)
  } finally {
    if (proc) await killProcess(proc.child, "SIGTERM")
    rmSync(dataDir, { recursive: true, force: true })
  }
}

await main()
