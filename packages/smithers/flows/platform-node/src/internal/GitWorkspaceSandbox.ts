/**
 * The local, network-free process boundary for an editable trusted Git view.
 *
 * @since 1.0.0
 */

import { spawnSync, type SpawnSyncOptions } from "node:child_process"
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WorkspaceHostError } from "./WorkspaceHostError.ts"

/**
 * Deny-default profile shared by named Git views and macOS replay. Paths enter as parameters.
 *
 * @category constants
 * @since 1.0.0
 */
export const macBaseProfile = `(version 1)
(deny default)
(import "system.sb")
(allow process-exec process-fork sysctl-read)
(allow file-read* file-map-executable
  (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/local/bin")
  (subpath "/opt/homebrew/bin") (subpath "/opt/homebrew/lib")
  (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/opt")
  (subpath "/usr/local/Cellar") (subpath "/usr/local/lib")
  (literal "/opt/homebrew/etc/openssl@4/openssl.cnf") (literal "/opt/homebrew/etc/openssl@3/openssl.cnf")
  (literal "/usr/local/etc/openssl@3/openssl.cnf") (literal "/usr/local/etc/openssl@4/openssl.cnf")
  (literal "/private/var/select/sh"))
(allow file-read* file-write* (literal "/dev/null"))
(allow file-read* (literal "/dev/random") (literal "/dev/urandom"))
(deny network*)`

const profile = `${macBaseProfile}
(allow file-read* file-write* file-map-executable
  (subpath (param "ROOT")) (subpath (param "SCRATCH")))
(deny file-write* (literal (param "GIT")))`

interface Runtime {
  readonly platform: NodeJS.Platform
  readonly exists: (path: string) => boolean
  readonly timeoutMs?: number
  readonly launch?: (engine: string, args: ReadonlyArray<string>, options: SpawnSyncOptions) => {
    readonly status: number | null
    readonly error?: Error | undefined
  }
}

// The caller is synchronous and holds a workspace lease. A separate event loop
// owns the engine's process group so the deadline can stop grandchildren too.
// Start the helper outside the checkout. Only the engine changes into the view,
// and neither the command nor its arguments are interpolated into the program.
const supervise = String.raw`
const { spawn } = require("node:child_process")
const [parent, limit, cwd, engine, ...args] = process.argv.slice(1)
if (process.ppid !== Number(parent)) process.exit(1)
const child = spawn(engine, args, { cwd, detached: true, stdio: ["ignore", "inherit", "inherit"] })
let stopped = false
function stop() {
  if (stopped || !child.pid || child.exitCode !== null || child.signalCode !== null) return
  stopped = true
  try { process.kill(-child.pid, "SIGKILL") }
  catch (error) {
    if (error.code !== "ESRCH") throw error
    child.kill("SIGKILL")
  }
}
const deadline = setTimeout(stop, Number(limit))
const watch = setInterval(() => { if (process.ppid !== Number(parent)) stop() }, 500)
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) process.once(signal, stop)
child.once("error", () => { process.exitCode = 1 })
child.once("close", code => {
  clearTimeout(deadline)
  clearInterval(watch)
  process.exitCode = stopped ? 124 : (code ?? 1)
})
`

const hour = 3_600_000
const run: NonNullable<Runtime["launch"]> = (engine, args, options) =>
  spawnSync(process.execPath, [
    "-e",
    supervise,
    "--",
    String(process.pid),
    String(options.timeout),
    String(options.cwd),
    engine,
    ...args
  ], { ...options, cwd: "/", timeout: Number(options.timeout) + 5000, killSignal: "SIGKILL" })

const linux = (root: string, exists: Runtime["exists"]): Array<string> => {
  const flags = ["--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL"]
  for (const path of ["/usr", "/bin", "/lib", "/lib64"]) {
    if (exists(path)) flags.push("--ro-bind", path, path)
  }
  return [
    ...flags,
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--bind",
    root,
    "/workspace",
    "--ro-bind",
    join(root, ".git"),
    "/workspace/.git",
    "--chdir",
    "/workspace",
    "--"
  ]
}

/**
 * Execute only inside the selected local isolation facility. No fallback to
 * direct execution, even when a runtime is installed but unusable. A command
 * has one hour before the supervisor stops its process group and returns 124.
 *
 * @category commands
 * @since 1.0.0
 */
export const isolated = (
  root: string,
  command: ReadonlyArray<string>,
  workers: number,
  { platform, exists, launch = run, timeoutMs = hour }: Runtime = { platform: process.platform, exists: existsSync }
): number => {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > hour) {
    throw new WorkspaceHostError("GitIsolation", "Invalid local workspace timeout.")
  }
  const darwin = platform === "darwin"
  const engine = darwin ? "/usr/bin/sandbox-exec" : "/usr/bin/bwrap"
  if ((!darwin && platform !== "linux") || !exists(engine)) {
    throw new WorkspaceHostError(
      "GitIsolation",
      "No local isolation runtime. Use macOS sandbox-exec or install bubblewrap on Linux."
    )
  }
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "smithers-sandbox-")))
  try {
    const flags = darwin
      ? ["-D", "ROOT=" + root, "-D", "SCRATCH=" + scratch, "-D", "GIT=" + join(root, ".git"), "-p", profile]
      : linux(root, exists)
    const home = darwin ? scratch : "/tmp"
    const result = launch(engine, [...flags, ...command], {
      cwd: root,
      timeout: timeoutMs,
      env: {
        HOME: home,
        TMPDIR: home,
        PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
        OPENSSL_CONF: "/dev/null",
        SMITHERS_CI_WORKERS: String(workers),
        CI: "true"
      },
      stdio: ["ignore", "inherit", "inherit"]
    })
    if (result.error) throw result.error
    return result.status ?? 1
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
