/**
 * Runs move between hosts, and survive a host that is killed.
 *
 *   PATH=<directory of bwrap>:$PATH bun bench/resume.ts APPS_DIR NODE WORK_DIR > results/resume.json
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { alive, until } from "../test/support.ts"
import { run } from "./environments.ts"

const [apps, node, base] = process.argv.slice(2).map((path) => resolve(path)) as [string, string, string]
mkdirSync(base, { recursive: true })
const demo = join(import.meta.dir, "../demo")
const env = {
  PATH: process.env.PATH!,
  HOME: process.env.HOME!,
  TMPDIR: process.env.TMPDIR ?? "/tmp",
  ...process.env.FLOW_NATIVE_DIR === undefined ? {} : { FLOW_NATIVE_DIR: process.env.FLOW_NATIVE_DIR }
}
const hosts = {
  "published Bun host": { argv: [process.execPath, join(demo, "app.ts")], env: { FLOW_HOST: "today" } },
  "published Node host": { argv: [node, "--no-warnings", join(demo, "node-app.ts")], env: {} },
  "native, from source": { argv: [process.execPath, join(demo, "app.ts")], env: { FLOW_HOST: "native" } },
  "native, one file": { argv: [join(apps, "app-native")], env: {} }
} as const
type Name = keyof typeof hosts

const step = (name: Name, verb: string, directory: string) =>
  run([...hosts[name].argv, verb, directory], { env: { ...env, ...hosts[name].env }, cwd: directory })
const last = (out: string) => {
  try {
    return JSON.parse(out.trim().split("\n").at(-1)!)
  } catch {
    return undefined
  }
}

const moves: Array<Record<string, unknown>> = []
for (const [from, to] of (Object.keys(hosts) as Array<Name>).flatMap((a) => (Object.keys(hosts) as Array<Name>).map((b) => [a, b] as const))) {
  const directory = mkdtempSync(join(base, "move-"))
  const parked = last((await step(from, "start", directory)).out)
  const finished = await step(to, "approve", directory)
  const report = last(finished.out)
  const pass = parked?.status === "suspended" && report?.status === "completed" &&
    report.result === "build done | approved by a person | publish done" &&
    JSON.stringify(report.executions) === `["build","publish"]`
  moves.push({ from, to, pass, ...pass ? {} : { parked, report, error: finished.err.slice(0, 400) } })
  console.error(`${pass ? "PASS" : "FAIL"}  ${from} -> ${to}`)
}

const crashes: Array<Record<string, unknown>> = []
for (const name of ["published Bun host", "native, from source", "native, one file"] as const) {
  const directory = mkdtempSync(join(base, "crash-"))
  const log = join(directory, "executions.log")
  const child = Bun.spawn([...hosts[name].argv, "start", directory], {
    env: { ...env, ...hosts[name].env, FLOW_DEMO_STEP_MS: "30000" },
    cwd: directory,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore"
  })
  await until(() => existsSync(log) && readFileSync(log, "utf8").includes("build"), 30_000)
  const below = (pid: number): Array<number> => {
    const direct = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(" ").filter(Boolean).map(Number)
    return [...direct, ...direct.flatMap(below)]
  }
  const family = below(child.pid)
  const killedAt = performance.now()
  child.kill("SIGKILL")
  await child.exited
  const clean = await until(() => family.every((pid) => !alive(pid)), 8_000).then(() => true, () => false)
  const quietAfterMs = Math.round(performance.now() - killedAt)
  const parked = last((await step(name, "start", directory)).out)
  const report = last((await step(name, "approve", directory)).out)
  crashes.push({
    host: name,
    processesBelowTheHost: family.length,
    allGone: clean,
    quietAfterMs,
    parkedAfterRestart: parked?.status,
    finished: report?.status,
    result: report?.result,
    executions: report?.executions
  })
  console.error(JSON.stringify(crashes.at(-1)))
}
console.log(JSON.stringify({ bun: Bun.version, node: (await run([node, "--version"])).out.trim(), moves, crashes }, null, 2))
