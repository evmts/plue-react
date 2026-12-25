/** Plays one scripted trial through one arm with real processes and records what happened. */
import { fork } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expectedOutput, sleep } from "./common.mjs"
import { durationMs } from "./plan.mjs"

const branchPath = fileURLToPath(new URL("./branch.mjs", import.meta.url))
export const strandedAfterMs = 12_000

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    // A killed child nobody has reaped yet is not running.
    return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"))
  } catch {
    return false
  }
}
const kill = (pid) => {
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // Already gone.
  }
}
const executionsIn = (root) =>
  existsSync(join(root, "executions.jsonl"))
    ? readFileSync(join(root, "executions.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
    : []
const keepersIn = (root) =>
  existsSync(join(root, "keepers"))
    ? readdirSync(join(root, "keepers")).filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(root, "keepers", name), "utf8")).pid)
    : []

export const runTrial = async (arm, trial, scratch) => {
  mkdirSync(scratch, { recursive: true })
  const root = mkdtempSync(join(scratch, `${trial.id}-${arm}-`))
  const planned = arm === "solo" ? trial.branches.slice(0, 1) : trial.branches
  const faults = trial.faults
    .filter((fault) => arm !== "solo" || fault.type === "kill-builder")
    .map((fault) => ({ ...fault }))
  const branches = planned.map(({ key, atMs }) => {
    const child = fork(branchPath, [arm], { stdio: ["ignore", "ignore", "inherit", "ipc"] })
    const branch = { key, atMs, child, outcome: undefined, events: [] }
    branch.ready = new Promise((resolve) => child.on("message", (message) => message.type === "ready" && resolve()))
    branch.settled = new Promise((resolve) => {
      child.on("message", (message) => {
        if (message.type === "event") branch.events.push(message.event)
        if (message.type === "settled") resolve((branch.outcome = message))
      })
      child.once("exit", () => resolve((branch.outcome ??= { status: "killed" })))
    })
    return branch
  })
  await Promise.all(branches.map((branch) => branch.ready))

  const began = performance.now()
  const until = (ms) => sleep(began + ms - performance.now())
  const removed = new Set()
  const actions = [
    ...branches.map(async (branch) => {
      await until(branch.atMs)
      branch.child.send({
        type: "go",
        arm,
        request: { root, context: "pilot", key: branch.key, durationMs, fails: trial.fails }
      })
    }),
    ...faults.map(async (fault) => {
      await until(fault.atMs)
      const { child } = branches[fault.branch]
      if (fault.type === "cancel") {
        removed.add(fault.branch)
        if (child.connected) child.send({ type: "cancel" })
      } else if (arm === "current" || fault.type === "kill-starter") {
        // Today the starter is the builder, so either crash takes both.
        removed.add(fault.branch)
        child.kill("SIGKILL")
      } else {
        const builders = () => arm === "shared" ? keepersIn(root) : executionsIn(root).map(({ pid }) => pid)
        // On a busy machine the builder can start after its scripted crash; the crash then waits for it.
        let pids = builders()
        while (pids.length === 0 && performance.now() < began + strandedAfterMs) {
          await sleep(5)
          pids = builders()
        }
        fault.landed = pids.length > 0
        pids.forEach(kill)
      }
    })
  ]
  await Promise.all(actions)
  const deadline = until(strandedAfterMs)
  await Promise.all(branches.map((branch) => Promise.race([branch.settled, deadline])))
  // A build or keeper nobody wants must be gone promptly.
  await sleep(400)
  const executions = executionsIn(root)
  const leaked = [...executions.map(({ pid }) => pid), ...keepersIn(root)].filter(alive)
  leaked.forEach(kill)
  branches.forEach((branch) => branch.child.kill("SIGKILL"))

  const live = branches.filter((_, index) => !removed.has(index))
  const wanted = trial.fails ? "failed" : "green"
  const counts = new Map()
  for (const { key } of executions) counts.set(key, (counts.get(key) ?? 0) + 1)
  return {
    trial: trial.id,
    kind: trial.kind,
    variant: trial.variant,
    arm,
    faultsMissed: faults.filter((fault) => fault.landed === false).length,
    executions: executions.length,
    duplicates: [...counts.values()].reduce((sum, count) => sum + count - 1, 0),
    wrongKey: branches.filter(({ key, outcome }) =>
      outcome?.status === "green" && outcome.output !== expectedOutput(key)).length,
    stranded: live.filter(({ outcome }) => outcome === undefined).length,
    wrongOutcome: live.filter(({ outcome }) => outcome !== undefined && outcome.status !== wanted).length,
    failOpens: branches.flatMap(({ events }) => events).filter((event) => event === "fail-open").length,
    leaked: leaked.length,
    completionsMs: live.flatMap(({ outcome }) => (outcome?.elapsedMs === undefined ? [] : [Math.round(outcome.elapsedMs * 10) / 10])),
    statuses: branches.map(({ outcome }) => outcome?.status ?? "stranded")
  }
}
