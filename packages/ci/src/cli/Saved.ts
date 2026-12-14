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
import { setTimeout as wait } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { checkoutOf } from "./Install.ts"
import { type Environment, split } from "./Restart.ts"
import type * as SavedFlow from "./SavedFlow.vibe"
import { type Listen, listenTo } from "./Signals.ts"

const print = (text: string) => process.stdout.write(text + "\n")
const errorLine = (text: string) => process.stderr.write(text + "\n")
const here = fileURLToPath(import.meta.url)
const source = here.endsWith(".ts")
const api = async (): Promise<typeof SavedFlow> => {
  if (source) await import("vibelang/register")
  return import(new URL(source ? "SavedFlow.vibe" : "SavedFlow.js", import.meta.url).href)
}
const idPattern = /^[a-f0-9]{32}$/
const countPattern = /^(?:[1-9]\d?|100)$/
const digest = (text: string) => createHash("sha256").update(text).digest("hex")
const conflict = "The revision or execution plan changed. Start a new benchmark."
const interrupted = "interrupted"
const active = new Set(["starting", "running", "stopping", "unknown"])
const usage = "Use bench --background [--commits 1..100], report list, or status|report|stop|resume ID [--json]."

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

const pin = (root: string, env: Environment, commits: number, revision?: string) => {
  const head = revision ??
    execFileSync("git", ["-c", "core.fsmonitor=false", "rev-parse", "--verify", "HEAD^{commit}"], {
      cwd: root,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000
    }).trim()
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) return refuse(conflict)
  const plan = digest(JSON.stringify([
    "replay/v1",
    root,
    head,
    commits,
    process.version,
    process.platform,
    process.arch,
    env["PATH"],
    env["SMITHERS_CI_ALLOW_UNCONFINED"] === "1",
    env["SMITHERS_CI_REQUIRE_JAIL"] === "1",
    ...["Saved", "SavedFlow", "Cli", "../replay/Replay", "../native/Replay"].map((name) =>
      digest(
        readFileSync(new URL(name + (source ? name === "Saved" ? ".ts" : ".vibe" : ".js"), import.meta.url), "utf8")
      )
    )
  ]))
  return { head, commits, plan }
}

const planOf = (dir: string) => {
  const data = JSON.parse(read(join(dir, "plan.json")))
  if (
    !Number.isInteger(data.commits) || !countPattern.test(String(data.commits)) ||
    !/^[a-f0-9]{64}$/.test(data.plan) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(data.head)
  ) {
    return refuse("Invalid saved plan.")
  }
  return data as ReturnType<typeof pin>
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
const latest = (dir: string) =>
  readdirSync(dir).reduce(
    (max, item) => /^[1-9]\d{0,7}$/.test(item) ? Math.max(max, Number(item)) : max,
    0
  )

const inspect = (base: string, id: string) => {
  const dir = privateDir(join(base, id))
  const plan = planOf(dir)
  const attempt = latest(dir)
  if (!attempt) {
    // A controller may have exited after publishing the plan but before
    // reserving attempt 1. The immutable plan is enough to recover it.
    return {
      id,
      attempt,
      state: interrupted,
      completedPairs: 0,
      head: plan.head,
      commits: plan.commits,
      elapsedMs: 0,
      code: null,
      progress: null,
      reason: "Launch interrupted. Run smithers-ci resume " + id
    }
  }
  const folder = privateDir(join(dir, String(attempt)))
  const started = lstatSync(folder).birthtimeMs
  const done = join(folder, "done.json")
  const owner = join(folder, "owner")
  const pulse = join(folder, "pulse")
  const now = Date.now()
  const last = existsSync(pulse) ? lstatSync(pulse).mtimeMs : started
  const end = existsSync(done) ? JSON.parse(read(done)) : undefined
  const missing = !existsSync(owner)
  const running = missing ? now - started < 30000 : live(Number(read(owner)))
  const state: string = end !== undefined ?
    end.state
    : !running ?
    interrupted
    : existsSync(join(folder, "stop")) ?
    "stopping"
    : now - last > 30000 ?
    "unknown"
    : missing
    ? "starting"
    : "running"
  if (
    end !== undefined && (!["complete", "mismatch", "stopped", "failed", "stale"].includes(state) ||
      !Number.isInteger(end.code) || !Number.isFinite(end.at))
  ) return refuse("Invalid saved outcome.")
  const log = join(folder, "progress")
  const lines = existsSync(log) ? read(log, true).split("\n") : []
  const progress = lines.reverse().find((line) =>
    /^smithers-ci: (?:\d+s elapsed · [\w /.·-]+|\d+\/\d+ [0-9a-f]+ (?:normal|baseline|fast))$/.test(line)
  )
  return {
    id,
    attempt,
    state,
    completedPairs: readdirSync(folder).filter((name) => /^pair-\d+\.json$/.test(name)).length,
    head: plan.head,
    commits: plan.commits,
    elapsedMs: Math.max(0, Math.round((end?.at ?? (running ? now : last)) - started)),
    code: end?.code ?? null,
    progress: progress ?? null,
    reason: lines.includes("Strict replay requires Linux namespaces. Run on a supported Linux host.")
      ? "Strict replay requires Linux namespaces. Run on a supported Linux host."
      : lines.some((line) => line.includes("SMITHERS_CI_ALLOW_UNCONFINED"))
      ? "Local confinement unavailable. Use a supported Linux host, or explicitly opt in only for a trusted repository."
      : state === "stale"
      ? conflict
      : state === "failed"
      ? "Replay failed. Inspect the private progress log."
      : null
  }
}

// The kernel releases this per-run write lock on process death. An old PID
// or delayed worker cannot claim the next generation. The file is separate
// from the journal so status and cancellation remain available throughout.
const lease = (dir: string) => {
  const path = join(dir, "lease.sqlite")
  if (!existsSync(path)) {
    try {
      closeSync(openSync(path, "wx", 0o600))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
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

const launch = async (dir: string, id: string, attempt: number, plan: string, root: string, env: Environment) => {
  const folder = join(dir, String(attempt))
  const reservation = lease(dir)
  try {
    if (latest(dir) !== attempt - 1) return refuse("Another controller started this benchmark.")
    // The previous worker may have finished after a stale liveness read.
    // Recheck the terminal outcome while holding the reservation.
    const previous = join(dir, String(attempt - 1), "done.json")
    if (attempt > 1 && existsSync(previous) && JSON.parse(read(previous)).state !== "stopped") {
      return refuse("This benchmark has already finished.")
    }
    mkdirSync(folder, { mode: 0o700 })
  } finally {
    reservation.close()
  }
  const out = openSync(join(folder, "report.json"), "wx", 0o600)
  try {
    const err = openSync(join(folder, "progress"), "wx", 0o600)
    try {
      const child = spawn(process.execPath, [here, "--worker", id, String(attempt), plan], {
        cwd: root,
        env,
        detached: true,
        stdio: ["ignore", out, err]
      })
      await once(child, "spawn")
      child.unref()
    } finally {
      closeSync(err)
    }
  } finally {
    closeSync(out)
  }
}

const environment = (env: Environment) => ({
  ...split(env, process.platform).short,
  ...(env["XDG_STATE_HOME"] ? { XDG_STATE_HOME: env["XDG_STATE_HOME"] } : {}),
  ...(env["SMITHERS_CI_REQUIRE_JAIL"] === "1"
    ? { SMITHERS_CI_REQUIRE_JAIL: "1" }
    : env["SMITHERS_CI_ALLOW_UNCONFINED"] === "1"
    ? { SMITHERS_CI_ALLOW_UNCONFINED: "1" }
    : {})
})

const worker = async (id: string, attempt: string, plan: string) => {
  if (!idPattern.test(id) || !/^[1-9]\d{0,7}$/.test(attempt)) return 2
  const root = process.cwd()
  const dir = privateDir(join(store(root, process.env, false), id))
  const lock = lease(dir)
  try {
    if (latest(dir) !== Number(attempt)) return 2
    const folder = privateDir(join(dir, attempt))
    if (existsSync(join(folder, "done.json")) || existsSync(join(folder, "owner"))) return 2
    return await replay(dir, folder, plan, root)
  } finally {
    lock.close()
  }
}

const replay = async (dir: string, folder: string, plan: string, root: string) => {
  const { commits, plan: expected, head } = planOf(dir)
  if (expected !== plan) return 2
  save(join(folder, "owner"), process.pid)
  const stop = join(folder, "stop")
  const valid = () => pin(root, process.env, commits).plan === plan
  const pulse = () => save(join(folder, "pulse"), Date.now())
  const beat = setInterval(pulse, 5000).unref()
  const listen: Listen = (event, listener) => {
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
  let checksum: string | undefined
  let state = "failed"
  let code = 4
  try {
    process.umask(0o077)
    pulse()
    // Linux namespace isolation is mandatory in strict mode. On macOS
    // reject before importing the flow or evaluating any repository inputs.
    if (process.platform === "darwin" && process.env["SMITHERS_CI_REQUIRE_JAIL"] === "1") {
      errorLine("Strict replay requires Linux namespaces. Run on a supported Linux host.")
    } else if (!existsSync(stop) && valid()) {
      const flow = await api()
      let pairs = 0
      code = await flow.execute(
        folder,
        plan,
        commits,
        root,
        process.env,
        listen,
        () => valid() && !existsSync(stop),
        (pair) => save(join(folder, "pair-" + (++pairs) + ".json"), pair)
      )
      if (code === 0 || code === 1) {
        const bytes = read(join(folder, "report.json"))
        const report = JSON.parse(bytes)
        if (flow.render(report) === undefined || report.commits.length !== pairs) {
          code = 4
        } else if (report.commits.at(-1)?.commit === head && pin(root, process.env, commits, head).plan === plan) {
          // A subsequent commit cannot invalidate completed work against the
          // planned SHA. A different replay tip must never be relabeled.
          checksum = digest(bytes)
        } else {
          code = 4
        }
      }
    }
    state = !checksum && !valid() ? "stale" : code === 0 ? "complete" : code === 1 ?
      "mismatch"
      : existsSync(stop) || code === 143 || code === 130
      ? "stopped"
      : "failed"
    if (state === "stale") code = 4
    if (state === "stopped") code = 143
  } finally {
    clearInterval(beat)
    save(join(folder, "done.json"), { state, code, at: Date.now(), checksum })
  }
  return code
}

const show = (record: ReturnType<typeof inspect>, json: boolean) => {
  if (json) print(JSON.stringify(record))
  else {
    print(
      [
        record.id,
        record.state,
        record.head.slice(0, 8),
        record.completedPairs + "/" + record.commits + " compared",
        Math.round(record.elapsedMs / 1000) + "s",
        "attempt " + record.attempt
      ].join(" · ")
    )
    if (record.progress && active.has(record.state)) print(record.progress)
    if (record.reason) print(record.reason)
    if (active.has(record.state)) print("Check back with smithers-ci status " + record.id)
    if (record.state === "complete" || record.state === "mismatch") print("smithers-ci report " + record.id)
  }
}

/**
 * Start, inspect, stop or resume a local replay from its pinned plan.
 *
 * @throws {never}
 * @category running
 * @since 1.0.0
 */
export async function runSaved(argv: ReadonlyArray<string>, cwd: string, env: Environment): Promise<number> {
  const json = argv.includes("--json")
  try {
    const args = argv.filter((item) => item !== "--json")
    const [verb, key] = args
    const start = verb === "bench" && args.includes("--background")
    const list = verb === "report" && key === "list"
    const options = args.slice(1).filter((value) => value !== "--background")
    if (start) {
      if (
        options.length + 2 !== args.length || (options.length !== 0 &&
          (options.length !== 2 || options[0] !== "--commits" || !countPattern.test(options[1]!)))
      ) return refuse(usage)
    } else if (
      args.length !== 2 || !["status", "report", "stop", "resume"].includes(verb!) ||
      (!list && !idPattern.test(key!))
    ) return refuse(usage)
    const root = realpathSync(checkoutOf(cwd))
    if (!existsSync(join(root, ".git"))) return refuse("Run this in a Git checkout.")
    const clean = environment(env)
    const base = store(root, clean, start)
    if (list) {
      const rows: Array<ReturnType<typeof inspect>> = []
      for (const id of existsSync(base) ? readdirSync(base) : []) {
        if (!idPattern.test(id)) continue
        try {
          rows.push(inspect(base, id))
        } catch {
          const warning = "Could not read saved benchmark " + id + ". Check its private state."
          errorLine(json ? JSON.stringify({ warning, id }) : warning)
        }
      }
      if (json) print(JSON.stringify(rows))
      else if (rows.length === 0) print("No saved benchmarks.")
      else for (const row of rows) show(row, false)
      return 0
    }
    const id = start ? randomUUID().replaceAll("-", "") : key!
    const dir = join(base, id)
    if (start) {
      const plan = pin(root, clean, Number(options[1] ?? 3))
      mkdirSync(dir, { mode: 0o700 })
      save(join(dir, "plan.json"), plan)
      await launch(dir, id, 1, plan.plan, root, clean)
    }
    if (!existsSync(dir)) return refuse("No such benchmark in this checkout.")
    let record = inspect(base, id)
    const folder = join(dir, String(record.attempt))
    if (verb === "resume") {
      if (record.state !== "stopped" && record.state !== interrupted && record.state !== "unknown") {
        return refuse("Only stopped or interrupted runs can resume.")
      }
      const saved = planOf(dir)
      if (pin(root, clean, saved.commits).plan !== saved.plan) return refuse(conflict)
      await launch(dir, id, record.attempt + 1, saved.plan, root, clean)
      if (!json) print("Rechecking all pairs from the pinned plan with a fresh cache.")
      record = inspect(base, id)
    } else if (verb === "stop" && active.has(record.state)) {
      save(join(folder, "stop"), true)
      for (let n = 0; n < 400 && active.has(record.state); n++) {
        await wait(150)
        record = inspect(base, id)
      }
    } else if (verb === "report") {
      if (record.state !== "complete" && record.state !== "mismatch") {
        return refuse("No complete report. Run status " + id)
      }
      const bytes = read(join(folder, "report.json"))
      if (digest(bytes) !== JSON.parse(read(join(folder, "done.json"))).checksum) return refuse("Saved report changed.")
      const report: unknown = JSON.parse(bytes)
      const rendered = (await api()).render(report)
      if (rendered === undefined) return refuse("Invalid saved report.")
      if (!json) print("Saved revision " + record.head.slice(0, 12) + " · attempt " + record.attempt + "\n")
      print(json ? JSON.stringify(report) : rendered)
      return record.code
    }
    show(record, json)
    return verb === "stop" && active.has(record.state) ? 4 : 0
  } catch (error) {
    const reason = error instanceof Refusal
      ? error.message
      : "Could not access the private benchmark. Check the checkout and state directory."
    errorLine(json ? JSON.stringify({ error: reason }) : "smithers-ci: " + reason)
    return error instanceof Refusal ? 2 : 4
  }
}

if (process.argv[1] === here && process.argv[2] === "--worker") {
  worker(process.argv[3]!, process.argv[4]!, process.argv[5]!).then(
    (code) => {
      process.exitCode = code
    },
    () => {
      errorLine("smithers-ci: saved benchmark failed.")
      process.exitCode = 4
    }
  )
}
