/** Shared pieces: keys, the result store, the build step, and framed socket messages. */
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
export const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex")
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))

/**
 * One timing policy for every arm. The product's 30s/10s/500ms lease, renewal
 * and poll intervals are scaled down because the stand-in build takes seconds.
 */
export const timing = {
  leaseTtlMs: 2_000,
  renewIntervalMs: 666,
  busyRetryMs: 100,
  finishedMissDelayMs: 50,
  waitBudgetMs: 10_000,
  graceMs: 100
}

/** What a correct build of `key` prints. The trial oracle recomputes it. */
export const expectedOutput = (key) => `built:${sha256(`output\0${key}`)}`

const resultPath = (root, key) => join(root, "results", `${sha256(key)}.json`)

/** Writes a verified result atomically under its full key. */
export const publish = (root, key, output) => {
  const path = resultPath(root, key)
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify({ key, output, digest: sha256(output) }))
  renameSync(temporary, path)
}

/** Reads a result only if it names this exact key and its digest matches. */
export const readResult = (root, key) => {
  try {
    const entry = JSON.parse(readFileSync(resultPath(root, key), "utf8"))
    return entry.key === key && entry.digest === sha256(entry.output) ? entry.output : undefined
  } catch {
    return undefined
  }
}

/**
 * Starts the stand-in build. It exits when its stdin closes, so it never
 * outlives the process that owns it, even after SIGKILL.
 */
export const startStep = (request) => {
  const child = spawn(process.execPath, [join(here, "step.mjs"), JSON.stringify(request)], {
    stdio: ["pipe", "pipe", "ignore"]
  })
  child.stdin.on("error", () => undefined)
  let output = ""
  child.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk))
  const done = new Promise((resolve) => {
    child.once("error", () => resolve({ status: "crashed" }))
    child.once("close", (code) =>
      resolve(code === 0 ? { status: "green", output } : { status: code === 1 ? "failed" : "crashed" }))
  })
  return { child, done, stop: () => (child.kill("SIGKILL"), done) }
}

/** Newline-delimited JSON over a socket. */
export const onMessages = (socket, receive) => {
  let buffered = ""
  socket.setEncoding("utf8").on("data", (chunk) => {
    buffered += chunk
    for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
      const line = buffered.slice(0, end)
      buffered = buffered.slice(end + 1)
      let message
      try {
        message = JSON.parse(line)
      } catch {
        socket.destroy()
        return
      }
      receive(message)
    }
  })
}
export const say = (socket, message) => socket.write(`${JSON.stringify(message)}\n`)
