/** Candidate: a branch subscribes to a detached build instead of owning it. */
import { fork } from "node:child_process"
import { readFileSync, rmSync } from "node:fs"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { onMessages, readResult, say, sleep, startStep, timing } from "./common.mjs"

const keeperPath = fileURLToPath(new URL("./keeper.mjs", import.meta.url))
const aborted = { status: "cancelled" }

/** Joins one keeper and waits for its answer, its death, or this branch's own cancellation. */
export const subscribe = (path, key, signal) =>
  new Promise((resolve) => {
    let joined
    let settled = false
    const socket = connect(path)
    const settle = (answer) => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", cancel)
      socket.destroy()
      resolve(answer)
    }
    const cancel = () => settle({ type: "cancelled" })
    signal.addEventListener("abort", cancel, { once: true })
    if (signal.aborted) return cancel()
    socket.on("connect", () => say(socket, { type: "join", key }))
    socket.on("error", (cause) => settle({ type: cause.code === "ECONNREFUSED" ? "dead" : "lost" }))
    socket.on("close", () => settle({ type: "lost", joined }))
    onMessages(socket, (message) => {
      if (message.type === "joined") joined = message.owner
      else settle(message)
    })
  })

/** Starts a keeper with no work yet, so a later build does not wait for a process to start. */
export const idleKeeper = () => fork(keeperPath, [], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] })

const giveWork = (child, request, signal) =>
  new Promise((resolve) => {
    if (!child.connected) return resolve(false)
    const settle = (listening) => {
      signal.removeEventListener("abort", stopWaiting)
      if (child.connected) child.disconnect()
      child.unref()
      resolve(listening)
    }
    const stopWaiting = () => settle(true)
    signal.addEventListener("abort", stopWaiting, { once: true })
    child.on("message", (message) => message.type === "listening" && settle(true))
    child.once("error", () => settle(false))
    child.once("exit", () => settle(false))
    child.send(request, (cause) => cause && settle(false))
  })

export const runShared = async ({ cobuild, root, context, key, durationMs, fails, signal, onEvent, keeper }) => {
  let idle = keeper
  const store = await cobuild.openLocalStore({ workspaceRoot: root, cacheDirectory: ".cache", ...timing })
  const cobuildId = cobuild.cobuildKeyFor("attempt", context, key)
  const pointer = join(root, "keepers", `${cobuildId}.json`)
  const deadline = performance.now() + timing.waitBudgetMs

  const independently = async () => {
    onEvent("fail-open")
    const step = startStep({ root, key, durationMs, fails })
    const stop = () => step.stop()
    signal.addEventListener("abort", stop, { once: true })
    const result = await step.done
    return signal.aborted ? aborted : result
  }

  while (performance.now() < deadline) {
    if (signal.aborted) return aborted
    const hit = readResult(root, key)
    if (hit !== undefined) return { status: "green", output: hit }

    const owner = cobuild.newOwnerNonce()
    const acquiredAtWall = Date.now()
    const reply = await store.send(cobuildId, "acquire", owner, signal)
    if (!reply.ok) return reply.kind === "aborted" ? aborted : independently()
    if (reply.state === "failed") return { status: "failed" }
    if (reply.state === "finished") {
      await sleep(timing.finishedMissDelayMs)
      if (readResult(root, key) === undefined) return independently()
      continue
    }

    let path
    let keeperOwner
    if (reply.state === "owned") {
      if (signal.aborted || readResult(root, key) !== undefined) {
        await store.release(cobuildId, owner)
        continue
      }
      onEvent("started")
      // Unix socket paths are limited to about 100 bytes, so they live in the system's temporary directory.
      path = process.platform === "win32" ? `\\\\.\\pipe\\cobuild-${owner}` : join(tmpdir(), `cb-${owner.slice(0, 16)}.s`)
      keeperOwner = owner
      const child = idle ?? idleKeeper()
      idle = undefined
      const listening = await giveWork(
        child,
        { root, key, cobuildId, owner, acquiredAtWall, durationMs, fails, socket: path },
        signal
      )
      if (!listening) {
        await store.release(cobuildId, owner)
        return independently()
      }
    } else {
      try {
        const found = JSON.parse(readFileSync(pointer, "utf8"))
        path = found.socket
        keeperOwner = found.owner
      } catch {
        await sleep(10)
        continue
      }
    }

    let answer = await subscribe(path, key, signal)
    if (answer.type === "cancelled") return aborted
    if (answer.type === "mismatch") return independently()
    if (answer.type === "result") {
      if (answer.status === "failed") return { status: "failed" }
      const output = readResult(root, key)
      return output === undefined ? independently() : { status: "green", output }
    }
    // The connection ended with no answer. Only a refused reconnect proves the keeper is gone.
    if (answer.type === "lost") {
      answer = await subscribe(path, key, signal)
      if (answer.type === "cancelled") return aborted
      if (answer.type === "result") continue
    }
    // Fenced by the dead keeper's own nonce, so a successor's lease is never released.
    if (answer.type === "dead") {
      await store.release(cobuildId, keeperOwner)
      rmSync(path, { force: true })
    }
    await sleep(10)
  }
  return independently()
}
