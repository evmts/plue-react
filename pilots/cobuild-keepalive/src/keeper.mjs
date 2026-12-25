/**
 * Detached owner of one shared build.
 *
 * The starter acquires the product's cobuild lease and hands its owner nonce
 * here, so the lease and the build no longer die with the starter. Every
 * branch that wants the result, the starter included, holds one socket. A
 * closed socket is a dropped reference, whether the branch cancelled or
 * crashed. The build stops only when no reference is left.
 *
 * A branch starts one idle keeper with itself. It takes at most one build, and
 * exits if the branch goes away without giving it one.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { onMessages, publish, say, startStep, timing } from "./common.mjs"

// Loaded while this process waits for work, not while a branch waits for this process.
const cobuildModule = import("../generated/cobuild.mjs")
const abandonedIdle = () => process.exit(0)
process.once("disconnect", abandonedIdle)
const assigned = new Promise((resolve) =>
  process.once("message", (work) => {
    // Work accepted now outlives the branch, even one that disconnects in the same tick.
    process.off("disconnect", abandonedIdle)
    resolve(work)
  }))
await cobuildModule
if (process.connected) process.send({ type: "idle" })
const request = await assigned
const { root, key, cobuildId, owner, acquiredAtWall } = request
const directory = join(root, "keepers")
const pointer = join(directory, `${cobuildId}.json`)
mkdirSync(directory, { recursive: true })

const step = startStep(request)
const subscribers = new Set()
let outcome
let closing = false
let grace

const lease = cobuildModule.then(async (cobuild) => {
  const store = await cobuild.openLocalStore({ workspaceRoot: root, cacheDirectory: ".cache", ...timing })
  return cobuild.startLease({
    store,
    cobuildId,
    owner,
    settings: { ...cobuild.defaultSettings, ...timing },
    acquiredAtMono: performance.now() - (Date.now() - acquiredAtWall),
    acquiredAtWall,
    scope: "attempt",
    onLost: () => undefined
  })
})

const exit = () => {
  try {
    if (JSON.parse(readFileSync(pointer, "utf8")).owner === owner) unlinkSync(pointer)
  } catch {
    // Another keeper took over the pointer, or it was never written.
  }
  server.close(() => process.exit(0))
  for (const socket of subscribers) socket.end()
  setTimeout(() => process.exit(0), 500).unref()
}

const stopIfUnwanted = () => {
  if (subscribers.size > 0 || outcome !== undefined || closing) return
  clearTimeout(grace)
  grace = setTimeout(async () => {
    if (subscribers.size > 0 || outcome !== undefined) return
    closing = true
    await step.stop()
    await (await lease).abandon()
    exit()
  }, timing.graceMs)
}

const server = createServer((socket) => {
  socket.on("error", () => undefined)
  socket.on("close", () => {
    if (subscribers.delete(socket)) stopIfUnwanted()
  })
  onMessages(socket, (message) => {
    // The full key decides, never the digest that located this socket.
    if (message.type !== "join" || message.key !== key) return say(socket, { type: "mismatch" })
    if (closing) return say(socket, { type: "closing" })
    subscribers.add(socket)
    clearTimeout(grace)
    say(socket, outcome ?? { type: "joined", owner })
  })
})

// A name of its own per owner: a late keeper can never remove its successor's socket.
server.listen(request.socket, () => {
  const temporary = `${pointer}.${owner}.tmp`
  writeFileSync(temporary, JSON.stringify({ owner, socket: request.socket, pid: process.pid }))
  renameSync(temporary, pointer)
  if (process.connected) process.send({ type: "listening" }, () => process.connected && process.disconnect())
  // A starter that dies before it joins still leaves peers this long to arrive.
  stopIfUnwanted()
})
server.on("error", async () => {
  await step.stop()
  await (await lease).abandon()
  process.exit(1)
})

const result = await step.done
if (!closing) {
  const held = await lease
  const owned = held.isOwned()
  if (owned && result.status === "green") publish(root, key, result.output)
  // Without the lease, or without an answer, nobody may be told this build is theirs.
  outcome = owned && result.status !== "crashed" ? { type: "result", status: result.status } : { type: "retry" }
  // The result is already durable, so subscribers need not wait for the lease to settle.
  for (const socket of subscribers) say(socket, outcome)
  if (outcome.type === "retry") await held.abandon()
  else if (outcome.status === "green") await held.finish()
  else await held.fail()
  exit()
}
