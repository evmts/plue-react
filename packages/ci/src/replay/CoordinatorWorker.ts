/**
 * Self-contained Node ESM coordinator worker program launched via `node -e`
 * so bundled and installed `smithers-ci` distributions need no sidecar script.
 *
 * The worker loads `@smthrs/build-cli` and its Effect resolution hooks once,
 * then executes sequential `run` requests with per-request `AbortController`,
 * isolated `environment`, out-of-band in-memory `cacheUrl`/`cacheToken`, and
 * clean idle `chdir` reset so checkout renames and cleanup never encounter
 * busy directory handles.
 *
 * @since 1.0.0
 */

import type { CoordinatorEntry } from "./CoordinatorTrust.ts"

/**
 * Inline ESM script executed by `node --input-type=module -e`.
 *
 * The replay owns the worker and its private pipes until its scope ends.
 *
 * @category constants
 * @since 1.0.0
 */
export const coordinatorWorkerProgram: string = String.raw`
import { existsSync, readFileSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"

delete process.env["SMITHERS_CACHE_TOKEN"]
delete process.env["SMITHERS_CACHE_URL"]

const cliEntry = realpathSync(process.argv[1])
const rawStdoutWrite = process.stdout.write.bind(process.stdout)
const idleCwd = existsSync("/") ? "/" : tmpdir()

let activeWriter = null
let activeController = null
let activeId = null

const stripCommentsAndStrings = (source) => {
  let out = ""
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === "/" && source[i + 1] === "/") {
      i += 2
      while (i < source.length && source[i] !== "\n") i += 1
      out += " "
      continue
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2)
      if (end < 0) return undefined
      i = end + 2
      out += " "
      continue
    }
    if (ch === "\"" || ch === "'") {
      const q = ch
      i += 1
      let closed = false
      while (i < source.length) {
        const c = source[i]
        if (c === "\\") {
          i += 2
          continue
        }
        if (c === q) {
          closed = true
          i += 1
          break
        }
        if (c === "\n" || c === "\r") return undefined
        i += 1
      }
      if (!closed) return undefined
      out += " \"\" "
      continue
    }
    if (ch === String.fromCharCode(96)) return undefined
    out += ch
    i += 1
  }
  return out
}

const hasUnsafeWorkspaceFile = (args) => {
  const idx = args.indexOf("--workspace-file")
  if (idx < 0 || idx + 1 >= args.length) return "missing --workspace-file"
  const file = args[idx + 1]
  try {
    const content = readFileSync(file, "utf8")
    if (content.length === 0 || Buffer.byteLength(content, "utf8") > 1024 * 1024) return "declaration size out of bounds"
    const code = stripCommentsAndStrings(content)
    if (code === undefined) return "declaration syntax invalid"
    if (/\b(?:require|eval|Function|process|globalThis|constructor|__proto__|prototype)\b/.test(code)) {
      return "declaration contains disallowed tokens"
    }
    if (/=>|\bimport\s*\(/.test(code)) return "declaration contains disallowed syntax"
    return undefined
  } catch (cause) {
    return "unreadable declaration: " + (cause instanceof Error ? cause.message : String(cause))
  }
}

const loadRuntime = async () => {
  const cliRoot = dirname(dirname(cliEntry))
  const cliPkg = join(cliRoot, "package.json")
  const fromSource =
    existsSync(join(cliRoot, "src", "bin.ts")) && existsSync(join(cliRoot, "..", "..", "pnpm-workspace.yaml"))
  const bundle = join(cliRoot, "dist", "bundle-build", "bin.js")
  const origin = join(cliRoot, "bin", "bundle-origin.mjs")
  if (!fromSource && process.env.SMITHERS_DISABLE_BUNDLE !== "1" && existsSync(bundle) && existsSync(origin)) {
    const { registerHooks } = await import("node:module")
    const url = pathToFileURL(bundle).href
    const { resolveHooks } = await import(pathToFileURL(origin).href)
    const hooks = registerHooks(resolveHooks(url))
    // The one-shot CLI fingerprints the installed bundle. Falling through to
    // separate modules would put warm results under a different cache key.
    const mod = await import(url)
    if (typeof mod.openBuildSession === "function") return mod.openBuildSession()
    hooks.deregister()
    throw new Error("installed build bundle does not support sessions")
  }
  const baseDir = fromSource ? join(cliRoot, "src") : join(cliRoot, "dist", "esm")
  const ext = fromSource ? ".ts" : ".js"
  const req = createRequire(cliPkg)
  const importCli = (rel) => import(pathToFileURL(join(baseDir, rel + ext)).href)
  const importPkg = (spec) => import(pathToFileURL(req.resolve(spec)).href)
  const binUrl = pathToFileURL(join(baseDir, "bin" + ext)).href
  const { installEffectResolution } = await importPkg("@smthrs/build-cli/effect-resolution")
  installEffectResolution({
    "@smthrs/agent": binUrl,
    "@smthrs/integrations": binUrl,
    "@smthrs/patterns": binUrl,
    "@smthrs/registry/Prompt/jsx-runtime": binUrl
  }, { deferTypeScript: fromSource })
  // Match the checkout build launcher. A fresh replay cache needs only the
  // build project. Restore project discovery and enable declaration transforms
  // before the first request, including when the worker stays warm.
  const setProject = fromSource && process.env.VIBELANG_PROJECT === undefined
  if (setProject) process.env.VIBELANG_PROJECT = join(cliRoot, "build", "build-cli", "tsconfig.json")
  let session
  try {
    session = await importCli("BuildSession")
  } finally {
    if (setProject) delete process.env.VIBELANG_PROJECT
  }
  if (fromSource) installEffectResolution()
  session.prepare()
  return session
}

const makeTerminal = (emit) => ({
  write: (text) => {
    if (text) emit(String(text))
  },
  isTTY: false,
  columns: undefined
})

const executeRequest = async (runtime, req, emitFrame) => {
  const receivedAt = performance.now()
  if (req.strictGenerated === true) {
    const refused = hasUnsafeWorkspaceFile(req.args)
    if (refused !== undefined) {
      emitFrame({ type: "error", id: req.id, message: refused })
      return
    }
  }
  const runEnv = {}
  for (const [k, v] of Object.entries(req.env || {})) {
    if (
      k !== "SMITHERS_CACHE_TOKEN" &&
      k !== "SMITHERS_CACHE_URL" &&
      k !== "__proto__" &&
      k !== "constructor" &&
      k !== "prototype" &&
      typeof v === "string"
    ) {
      runEnv[k] = v
    }
  }
  const cacheUrl = typeof req.cacheUrl === "string" ? req.cacheUrl : undefined
  const cacheToken = typeof req.cacheToken === "string" ? req.cacheToken : undefined
  const controller = new AbortController()
  activeController = controller
  activeId = req.id
  let status = 0
  const emitStdout = (data) => emitFrame({ type: "chunk", id: req.id, stream: "stdout", data })
  const emitStderr = (data) => {
    if (req.outputMode === "all") emitFrame({ type: "chunk", id: req.id, stream: "stderr", data })
  }
  activeWriter = emitStderr
  const stdoutTerminal = makeTerminal(emitStdout)
  const stderrTerminal = makeTerminal(emitStderr)
  let dispatchMs = 0
  try {
    process.chdir(req.cwd)
    status = await runtime.execute({
      args: req.args, cacheUrl, cacheToken, signal: controller.signal, environment: runEnv,
      stdout: stdoutTerminal, stderr: stderrTerminal,
      onDispatch: () => { dispatchMs = performance.now() - receivedAt }
    })
  } catch {
    // The adapter already reports command errors. A worker-level failure
    // cannot be assumed to be safe to print or retry.
    emitStderr("Build worker could not dispatch the command.\n")
    status = controller.signal.aborted ? 143 : 1
  } finally {
    activeController = null
    activeId = null
    activeWriter = null
    try {
      process.chdir(idleCwd)
    } catch {
      // Ignore if idle directory cannot be entered.
    }
  }
  const durationMs = performance.now() - receivedAt
  emitFrame({ type: "done", id: req.id, exitCode: status, dispatchMs, durationMs })
}

const runPipeMode = async () => {
  // Redirect stray stdout writes so third-party logs can never corrupt NDJSON protocol frames.
  process.stdout.write = (chunk, encoding, cb) => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    if (activeWriter !== null) activeWriter(text)
    else process.stderr.write(text)
    const done = typeof encoding === "function" ? encoding : cb
    if (typeof done === "function") done()
    return true
  }
  let sessionTag = null
  const writeFrame = (payload) => {
    if (sessionTag !== null) rawStdoutWrite(JSON.stringify({ tag: sessionTag, ...payload }) + "\n")
  }
  let runtime = null
  let queue = Promise.resolve()
  let draining = false
  const drain = (code, reason) => {
    // Shutdown drains admitted jobs in FIFO order per the lifecycle spec.
    // A termination signal cancels outstanding work and awaits its cleanup.
    if (code !== 0) for (const job of pending) job.cancelled = true
    if (draining) {
      // A signal can interrupt a graceful flush blocked by a stopped reader.
      if (code !== 0) queue.finally(() => process.exit(code))
      return
    }
    draining = true
    if (activeController !== null) activeController.abort(new Error(reason))
    // A plan can exceed the pipe buffer. On normal shutdown, wait for all
    // admitted frames (including done) to reach stdout before exiting.
    queue.finally(() => {
      if (code !== 0) process.exit(code)
      else rawStdoutWrite("", () => process.exit(code))
    })
  }
  // A run and its cancellation can arrive in the same read, before the first
  // queued continuation starts. Keep cancellation on that job, never on a future ID.
  const pending = new Set()
  const handleLine = (line) => {
    if (!line) return
    let msg
    try {
      msg = JSON.parse(line)
      if (msg === null || typeof msg !== "object") throw new Error("invalid request frame")
    } catch {
      writeFrame({ type: "error", message: "invalid request frame" })
      process.exit(2)
      return
    }
    if (msg.type === "hello") {
      if (sessionTag !== null || typeof msg.tag !== "string" || msg.tag.length < 16) {
        process.exit(2)
        return
      }
      sessionTag = msg.tag
      queue = queue.then(async () => {
        try {
          runtime = await loadRuntime()
          writeFrame({ type: "ready", pid: process.pid })
        } catch (cause) {
          writeFrame({ type: "error", message: cause instanceof Error ? cause.message : String(cause) })
          process.exit(1)
        }
      })
      return
    }
    if (sessionTag === null) {
      process.exit(2)
      return
    }
    if (msg.type === "cancel") {
      for (const job of pending) if (job.id === msg.id) job.cancelled = true
      if (activeController !== null && activeId === msg.id) {
        activeController.abort(new Error("cancelled by coordinator client"))
      }
      return
    }
    if (msg.type === "shutdown") {
      drain(0, "coordinator shutting down")
      return
    }
    if (msg.type === "run") {
      const job = { id: msg.id, cancelled: false }
      pending.add(job)
      queue = queue.then(async () => {
        pending.delete(job)
        if (runtime === null) return
        if (job.cancelled) {
          writeFrame({ type: "done", id: msg.id, exitCode: 143, dispatchMs: 0, durationMs: 0 })
          return
        }
        await executeRequest(runtime, msg, writeFrame)
      })
    }
  }
  let buffered = ""
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk) => {
    if (draining) return
    buffered += chunk
    while (!draining) {
      const nl = buffered.indexOf("\n")
      if (nl < 0) break
      const line = buffered.slice(0, nl).replace(/\r$/, "")
      buffered = buffered.slice(nl + 1)
      handleLine(line)
    }
  })
  process.stdin.on("end", () => drain(0, "coordinator stdin closed"))
  process.on("SIGTERM", () => drain(143, "SIGTERM"))
  process.on("SIGINT", () => drain(130, "SIGINT"))
}

void runPipeMode().catch(() => process.exit(1))
`

/**
 * Builds the `argv` tuple that launches the coordinator worker under `entry.node`.
 * Preserves `entry.rawCliEntry` at index 5 so `Confine.held` and `plannerRuntime`
 * recognize and remap the trusted `@smthrs/cli/bin/smithers.mjs` runtime.
 *
 * @throws {never}
 * @category constructors
 * @since 1.0.0
 */
export const coordinatorArgv = (
  entry: CoordinatorEntry
): readonly [string, ...Array<string>] => [
  entry.node,
  "--input-type=module",
  "-e",
  coordinatorWorkerProgram,
  "--",
  entry.rawCliEntry,
  "pipe"
]
