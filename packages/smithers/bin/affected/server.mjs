// One queue per checkout. Only the subprocess loads project dependencies,
// so a generation change also replaces Node's module cache and Vite's graph.
import { fork } from "node:child_process"
import { createServer, connect } from "node:net"
import { unlinkSync } from "node:fs"
import { once } from "node:events"
import { fingerprint } from "./inputs.mjs"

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
  const next = fingerprint()
  if (generation !== next || !child?.connected) {
    await reset()
    generation = next
    child = fork(new URL("./check.mjs", import.meta.url), [], { stdio: ["ignore", "ignore", "ignore", "ipc"] })
  }
  return new Promise((accept, reject) => {
    const done = (result) => {
      child.off("exit", failed)
      child.off("error", failed)
      child.off("message", done)
      accept(result)
    }
    const failed = (why) => done({ error: "Affected worker stopped: " + why })
    child.once("exit", failed).once("error", failed).once("message", done)
    child.send("validate", (error) => { if (error) reject(error) })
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
