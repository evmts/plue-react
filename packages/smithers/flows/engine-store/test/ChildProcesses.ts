/**
 * Real child processes for tests, each in its own process group, reaped in teardown.
 *
 * A test that times out stops awaiting its child, so a `finally` that kills the
 * child has not run, and Vitest stops a fork with SIGTERM, which runs no `exit`
 * handler. The orphan then outlives the run by days. Every child here leads its
 * own process group, is tracked until teardown, and `reap` kills the whole group
 * (grandchildren included) and waits for the leader to exit. A worker that ends
 * without teardown kills every tracked group from its `exit` and signal handlers.
 * A worker that SIGKILL ends runs nothing: `test-process-environment.mjs` reaps
 * those orphans when the run closes.
 */
import {
  type ChildProcess,
  type ChildProcessByStdio,
  type ChildProcessWithoutNullStreams,
  spawn as spawnChild,
  type SpawnOptions,
  type SpawnOptionsWithoutStdio,
  type SpawnOptionsWithStdioTuple,
  spawnSync,
  type StdioPipe
} from "node:child_process"
import { parse, win32 } from "node:path"
import type { Readable, Writable } from "node:stream"

/**
 * A plain Node child that imports workspace sources needs the VibeLang loader: the engine's StepTrace and the
 * registry's Bundled are `.vibe` files, which Node does not load on its own. Prepend it to the child's argv.
 */
export const vibeImport: string = "--import=vibelang/register"

const live = new Set<ChildProcess>()

const exited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null

/**
 * Windows has no process groups, and a negative pid there reports ESRCH and kills nothing. `taskkill /T` walks the
 * tree from the leader instead, as platform-node's `ProcessReaper` does: absolute path, inert cwd, minimal environment.
 *
 * An exited leader is refused. Node holds the leader's process handle until it reports the exit, and Windows does not
 * reuse a pid while a handle is open, so the pid is this child's own until then and may be a stranger's afterwards.
 */
const killWindowsTree = (child: ChildProcess, signal: NodeJS.Signals): boolean => {
  if (child.pid === undefined || exited(child)) return false
  const systemRoot = process.env.SystemRoot
  const root = systemRoot !== undefined && win32.isAbsolute(systemRoot) ? systemRoot : "C:\\Windows"
  const result = spawnSync(win32.join(root, "System32", "taskkill.exe"), ["/pid", String(child.pid), "/T", "/F"], {
    cwd: parse(process.execPath).root,
    env: { SystemRoot: root },
    stdio: "ignore",
    timeout: 10_000
  })
  if (result.status === 0) return true
  // Ends the leader through its handle, so `kill` cannot wait on a live one. False when it was already gone.
  if (!child.kill(signal)) return false
  throw new Error(`taskkill could not end the tree of ${child.pid} (${result.status})`, { cause: result.error })
}

/**
 * Signals the child's whole process group. False when the group is already gone.
 * On Windows, forcibly ends the child's process tree, whatever the signal; false once the child has exited.
 */
export const killGroup = (child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): boolean => {
  if (child.pid === undefined) return false
  if (process.platform === "win32") return killWindowsTree(child, signal)
  try {
    return process.kill(-child.pid, signal)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ESRCH") throw cause
    return false
  }
}

/**
 * Check the exit after a successful killGroup. Windows taskkill /T /F reports
 * a process exit code. Reject normal completion on either platform.
 */
export const matchesForcedExit = (
  exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null },
  platform: NodeJS.Platform = process.platform
): boolean =>
  platform === "win32"
    ? exit.signal === null && exit.code !== null && exit.code !== 0
    : exit.signal === "SIGKILL" && exit.code === null

// Darwin can report EPERM while the last group member is a zombie.
// Never repeat a denied signal. Probe without signalling, and only accept
// ESRCH as proof the group disappeared. A live or inaccessible group fails.
const signalForCleanup = async (child: ChildProcess, signal: NodeJS.Signals): Promise<boolean> => {
  try {
    return killGroup(child, signal)
  } catch (cause) {
    if (process.platform !== "darwin" || child.pid === undefined || (cause as NodeJS.ErrnoException).code !== "EPERM") {
      throw cause
    }
    for (let attempt = 0; attempt < 50; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      try {
        process.kill(-child.pid, 0)
        break
      } catch (probe) {
        const code = (probe as NodeJS.ErrnoException).code
        if (code === "ESRCH") return false
        if (code !== "EPERM") throw probe
      }
    }
    throw cause
  }
}

/** Kills the child's process group and resolves once the leader has exited. */
export const kill = async (child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): Promise<void> => {
  // Listen before signalling: the exit can arrive before the next turn.
  const done = exited(child) || child.pid === undefined
    ? Promise.resolve()
    : new Promise<void>((resolve) => child.once("exit", () => resolve()))
  const sent = await signalForCleanup(child, signal)
  await done
  // The leader is gone; a grandchild it left in the group is not.
  if (sent) await signalForCleanup(child, "SIGKILL")
  live.delete(child)
}

/** Kills every child this module started and has not reaped. For `afterEach` or `afterAll`. */
export const reap = async (): Promise<void> => {
  await Promise.all([...live].map((child) => kill(child)))
}

/** The pids of the children still running. */
export const pids = (): ReadonlyArray<number> =>
  [...live].flatMap((child) => child.pid === undefined || exited(child) ? [] : [child.pid])

const killLive = (): void => {
  for (const child of live) killGroup(child)
}

process.once("exit", killLive)
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    killLive()
    // This listener replaced the signal's default action; `once` removed it, so this ends the process as the signal would.
    process.kill(process.pid, signal)
  })
}

/**
 * `node:child_process.spawn`, with the child leading a new process group that `reap` kills.
 * On Windows the child stays attached, so libuv's job object also ends it if the worker dies without teardown.
 */
export function spawn(
  command: string,
  args: ReadonlyArray<string>,
  options?: SpawnOptionsWithoutStdio
): ChildProcessWithoutNullStreams
export function spawn(
  command: string,
  args: ReadonlyArray<string>,
  options: SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioPipe>
): ChildProcessByStdio<Writable, Readable, Readable>
export function spawn(command: string, args: ReadonlyArray<string>, options: SpawnOptions): ChildProcess
export function spawn(command: string, args: ReadonlyArray<string>, options: SpawnOptions = {}): ChildProcess {
  const child = spawnChild(command, args, { ...options, detached: process.platform !== "win32" })
  live.add(child)
  return child
}

/** Wait for one complete protocol line, retaining bounded diagnostics and removing every listener on settlement. */
export const waitForLine = (
  child: ChildProcessWithoutNullStreams,
  matches: (line: string) => boolean,
  options: { readonly timeoutMs: number; readonly description: string }
): Promise<string> =>
  new Promise((resolve, reject) => {
    let pending = ""
    let stdout = ""
    let stderr = ""
    const tail = (text: string) => text.slice(-4096)
    const diagnostic = () => `\n${stderr}\n${stdout}`
    const cleanup = () => {
      clearTimeout(timer)
      child.stdout.off("data", onData)
      child.stderr.off("data", onStderr)
      child.off("error", onError)
      child.off("exit", onExit)
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      onError(new Error(`child exited before ${options.description} with ${code ?? signal}${diagnostic()}`))
    const onStderr = (chunk: string) => {
      stderr = tail(stderr + chunk)
    }
    const onData = (chunk: string) => {
      stdout = tail(stdout + chunk)
      pending += chunk
      for (let newline = pending.indexOf("\n"); newline !== -1; newline = pending.indexOf("\n")) {
        const line = pending.slice(0, newline)
        pending = pending.slice(newline + 1)
        if (matches(line)) {
          cleanup()
          resolve(line)
          return
        }
      }
    }
    const timer = setTimeout(
      () => onError(new Error(`child did not reach ${options.description}${diagnostic()}`)),
      options.timeoutMs
    )
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", onData)
    child.stderr.on("data", onStderr)
    child.once("error", onError)
    child.once("exit", onExit)
    if (exited(child)) onExit(child.exitCode, child.signalCode)
  })
