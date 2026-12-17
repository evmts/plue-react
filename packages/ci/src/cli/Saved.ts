/**
 * The detached Node entry for local benchmarks. The command opens only its
 * own private state, never writes into the checkout, and passes no shell
 * fragments, saved arguments or credentials to a worker. Only the worker
 * handles cancellation. A stale PID can never receive a signal from stop.
 *
 * @since 1.0.0
 */

import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  writeFileSync
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, normalize, sep } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { gitArguments } from "../replay/GitArguments.ts"
import { checkoutOf } from "./Install.ts"
import type { Environment } from "./Restart.ts"
import type * as SavedFlow from "./SavedFlow.vibe"
import type * as SavedProgram from "./SavedProgram.vibe"
import { type Listen, listenTo } from "./Signals.ts"

const errorLine = (text: string) => process.stderr.write(text + "\n")

/**
 * Resolve the same runtime modules for loading, fingerprinting and launching
 * the worker, both from a checkout and from the installed JavaScript.
 *
 * @since 1.0.0
 * @private
 */
export const workerLayout = (url: string) => {
  const here = fileURLToPath(url)
  const source = here.endsWith(".ts")
  return {
    here,
    file: (name: string) => new URL(name + (source ? name === "Saved" ? ".ts" : ".vibe" : ".js"), url),
    // Resolve here because the child starts in the benchmarked checkout.
    preload: () => source ? ["--import", import.meta.resolve("vibelang/register")] : []
  }
}
const layout = workerLayout(import.meta.url)
const api = async (): Promise<typeof SavedFlow> => import(layout.file("SavedFlow").href)
const digest = (text: string) => createHash("sha256").update(text).digest("hex")
class Refusal extends Error {}
const refuse = (message: string): never => {
  throw new Refusal(message)
}

const privateDir = (path: string) => {
  const entry = lstatSync(path)
  if (!entry.isDirectory() || (entry.mode & 0o077) !== 0 || entry.uid !== process.getuid?.()) {
    refuse("Expected a private directory owned by the current user.")
  }
  return path
}
const read = (file: string, tail = false) => {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      return refuse("Saved file is not private.")
    }
    if (!tail) return readFileSync(fd, "utf8")
    const bytes = Buffer.alloc(Math.min(4096, stat.size))
    readSync(fd, bytes, 0, bytes.length, stat.size - bytes.length)
    return bytes.toString()
  } finally {
    closeSync(fd)
  }
}
const save = (file: string, value: unknown) => {
  const part = file + "." + randomUUID()
  writeFileSync(part, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true })
  renameSync(part, file)
}

const store = (root: string, env: Environment, create: boolean) => {
  const base = normalize(env["XDG_STATE_HOME"] || join(env["HOME"] || homedir(), ".local", "state"))
  if (!isAbsolute(base)) return refuse("Use an absolute state directory.")
  let above = base
  while (!existsSync(above)) above = dirname(above)
  const resolved = realpathSync(above)
  if (resolved === root || resolved.startsWith(root + sep)) return refuse("Keep saved runs outside the repository.")
  if (create) mkdirSync(base, { mode: 0o700, recursive: true })
  let at = base
  for (const name of ["smithers-ci", "runs", digest(root)]) {
    at = join(at, name)
    if (create && !existsSync(at)) mkdirSync(at, { mode: 0o700, recursive: true })
    if (existsSync(at)) {
      privateDir(at)
      if (realpathSync(at) === root) return refuse("Keep saved runs outside the repository.")
    }
  }
  return at
}

const live = (pid: number) => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}
// The kernel releases this per-run write lock on process death. An old PID
// or delayed worker cannot claim the next generation. The file is separate
// from the journal so status and cancellation remain available throughout.
const lease = (dir: string) => {
  const path = join(dir, "lease.sqlite")
  // Exclusive creation is the existence check even if another worker just arrived.
  try {
    closeSync(openSync(path, "wx", 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    return refuse("Saved lease is not private.")
  }
  const db = new DatabaseSync(path)
  try {
    db.exec("PRAGMA busy_timeout=250; BEGIN IMMEDIATE")
    return db
  } catch (error) {
    db.close()
    if ((error as { errcode?: number }).errcode === 5) return refuse("Benchmark is already running.")
    throw error
  }
}

/**
 * Platform operations that require Node file descriptor flags, a kernel
 * transaction, signal hooks, or a detached child with redirected descriptors.
 *
 * @since 1.0.0
 * @private
 */
export const nodeHost = {
  api,
  store,
  privateDir,
  read,
  save,
  live,
  digest,
  exists: existsSync,
  list: (dir: string) => readdirSync(dir),
  mkdir: (dir: string) => mkdirSync(dir, { mode: 0o700 }),
  started: (dir: string) => lstatSync(dir).birthtimeMs,
  modified: (file: string) => lstatSync(file).mtimeMs,
  checkout: (cwd: string) => realpathSync(checkoutOf(cwd)),
  id: () => randomUUID().replaceAll("-", ""),
  platform: process.platform,
  pid: process.pid,
  root: () => process.cwd(),
  revision: (cwd: string, env: Environment) =>
    execFileSync("git", gitArguments(["rev-parse", "--verify", "HEAD^{commit}"]), {
      cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000
    }).trim(),
  runtime: () => [
    process.version,
    process.platform,
    process.arch,
    ...["Saved", "SavedProgram", "SavedFlow", "Cli", "../replay/Replay", "../native/Replay"].map((name) =>
      digest(readFileSync(layout.file(name), "utf8"))
    )
  ],
  refusal: (cause: unknown) => cause instanceof Refusal ? cause.message : undefined,
  acquire: (dir: string) => {
    const lock = lease(dir)
    return () => lock.close()
  },
  output: (path: string) => openSync(path, "wx", 0o600),
  close: closeSync,
  detach: async (cwd: string, env: Environment, args: ReadonlyArray<string>, out: number, err: number) => {
    const child = spawn(process.execPath, [...layout.preload(), layout.here, ...args], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", out, err]
    })
    await once(child, "spawn")
    child.unref()
  },
  listen: (stop: string): Listen => (event, listener) => {
    const remove = listenTo(process)(event, listener)
    if (event !== "SIGTERM") return remove
    const poll = setInterval(() => {
      if (existsSync(stop)) listener()
    }, 150).unref()
    return () => {
      clearInterval(poll)
      remove()
    }
  }
}

/**
 * Node primitives required by the saved-run controller.
 * @category models
 * @since 1.0.0
 */
export type SavedHost = typeof nodeHost

const load = async (): Promise<typeof SavedProgram> => import(layout.file("SavedProgram").href)

/**
 * Start, inspect, stop or resume a local replay from its pinned plan.
 *
 * @throws {never}
 * @category running
 * @since 1.0.0
 */
export async function runSaved(argv: ReadonlyArray<string>, cwd: string, env: Environment): Promise<number> {
  return (await load()).command(nodeHost, argv, cwd, env)
}

/**
 * Start a detached benchmark only when Node executes this file directly.
 *
 * @since 1.0.0
 * @private
 */
export async function startWorker(argv: ReadonlyArray<string>, env: Environment): Promise<void> {
  if (argv[1] !== layout.here || argv[2] !== "--worker") return
  process.umask(0o077)
  try {
    process.exitCode = await (await load()).worker(nodeHost, argv.slice(3), env)
  } catch {
    errorLine("smithers-ci: saved benchmark failed.")
    process.exitCode = 4
  }
}

void startWorker(process.argv, process.env)
