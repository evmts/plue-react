// One queue per checkout. Only the subprocess loads project dependencies,
// so a generation change also replaces Node's module cache and Vite's graph.
import { fork } from "node:child_process"
import { createServer, connect } from "node:net"
import { existsSync, readFileSync, unlinkSync } from "node:fs"
import { once } from "node:events"
import { digest, fingerprint, profile } from "./inputs.mjs"

const socket = process.argv[2]
let child, generation, idle
let queue = Promise.resolve()
async function reset() {
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = once(child, "exit")
    child.kill("SIGKILL")
    await stopped
  }
  child = undefined
}
async function check() {
  const { timeoutMs = 120_000 } = JSON.parse(readFileSync(profile, "utf8"))
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw Error("Expected a positive timeoutMs up to 2147483647 in " + profile)
  }
  // A changed lock invalidates the graph but cannot update an existing install.
  const installed = "node_modules/.pnpm/lock.yaml"
  if (existsSync("pnpm-lock.yaml") && (!existsSync(installed) || digest(installed) !== digest("pnpm-lock.yaml"))) {
    throw Error("Stale pnpm dependencies. Re-enter nix develop or run pnpm install --frozen-lockfile.")
  }
  const next = fingerprint()
  if (generation !== next || !child?.connected) {
    await reset()
    generation = next
    child = fork(new URL("./check.mjs", import.meta.url), [], { stdio: ["ignore", "ignore", "ignore", "ipc"] })
  }
  const current = child
  return new Promise((accept) => {
    const done = (result) => {
      clearTimeout(timer)
      current.off("exit", failed)
      current.off("error", failed)
      current.off("message", done)
      accept(result)
    }
    const failed = (why) => done({ error: "Affected worker stopped: " + why })
    // Keep the deadline outside the subprocess. Even a blocked event loop
    // must release the queue and discard its partial state.
    const timer = setTimeout(() => done({ error: "Affected checks timed out after " + timeoutMs + " ms" }), timeoutMs)
    current.once("exit", failed).once("error", failed).once("message", done)
    current.send("validate", (error) => { if (error) failed(error) })
  })
}
function scheduleExit() {
  idle = setTimeout(() => {
    server.close()
    child?.kill()
  }, 120_000)
}
const server = createServer((client) => {
  client.on("error", () => client.destroy())
  client.once("data", () => enqueue(client))
})
function enqueue(client) {
  clearTimeout(idle)
  const pending = queue.then(async () => {
    try {
      const result = await check()
      if (result.error) await reset()
      client.end(JSON.stringify(result))
    } catch (error) {
      await reset()
      client.end(JSON.stringify({ error: error.message }))
    }
  })
  queue = pending
  pending.then(() => { if (pending === queue) scheduleExit() })
}
// Competing starts share the listener. Only reclaim a refused, stale socket.
server.once("error", (error) => {
  if (error.code !== "EADDRINUSE") throw error
  const other = connect(socket)
  other.once("connect", () => other.destroy())
  other.once("error", (cause) => {
    if (cause.code === "ECONNREFUSED") {
      unlinkSync(socket)
      server.listen(socket, scheduleExit)
    }
  })
})
server.listen(socket, scheduleExit)
