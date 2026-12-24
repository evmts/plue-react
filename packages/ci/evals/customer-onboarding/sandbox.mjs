// Executed only inside a disposable Linux sandbox with no host credentials.
// Emit measured evidence. Subjective customer feedback belongs to the blind agent.
import { spawn, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { performance } from "node:perf_hooks"

const { EVAL_REPO: repo, EVAL_PACKAGE: spec, EVAL_COMMITS } = process.env
const count = Number(EVAL_COMMITS)
if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || /eliza/i.test(repo) ||
    !/^smithers-ci@\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(spec) ||
    !Number.isInteger(count) || count < 1 || count > 100) throw Error("Invalid sandbox request")
const start = performance.now()
const elapsed = () => Math.ceil(performance.now() - start)
const phase = (name) => console.error(name, elapsed(), "ms since checkout started")
const run = (cwd, command, args, accepted = [0]) => {
  const result = spawnSync(command, args, {
    cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"]
  })
  if (result.error || !accepted.includes(result.status)) {
    throw Error(command + " " + args[0] + " failed after " + elapsed() + "ms")
  }
  return result.stdout
}
// Isolated sibling directories. Neither command reads the other's working tree.
const prepare = (command, args) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { stdio: ["ignore", "ignore", "inherit"] })
  child.on("error", reject)
  child.on("close", (code) => {
    if (code !== 0) reject(Error(command + " failed after " + elapsed() + "ms"))
    else resolve(elapsed())
  })
})
const pin = spec.slice("smithers-ci@".length)
const cli = process.cwd() + "/tool/node_modules/smithers-ci/bin/smithers-ci.mjs"
const [checkoutMs, installMs] = await Promise.all([
  prepare("git", ["clone", "--quiet", "--no-recurse-submodules", "--depth", String(count + 1),
    "https://github.com/" + repo + ".git", "repo"]),
  prepare("npm", ["install", "--no-audit", "--no-fund", "--prefix", "tool", spec]).then(() => {
    if (run(".", process.execPath, [cli, "--version"]).trim() !== pin) throw Error("CLI version mismatch")
    return elapsed()
  })
])
phase("checkout and install")
const invoke = (...args) => run("repo", process.execPath, [cli, ...args])
let targets
if (pin === "1.0.0-rc.28") {
  // Published preview lacks JSON apply. Force real generation in a separate worktree.
  const inventory = JSON.parse(invoke("inventory", "--json"))
  if (inventory.notRead?.length || inventory.notReplayed?.length) throw Error("Incomplete inventory")
  run("repo", "git", ["worktree", "add", "--quiet", "--detach", "../scratch", "HEAD"])
  run("scratch", process.execPath, [cli, "apply"])
  const graph = readFileSync("scratch/.smithers/WORKSPACE.smithers", "utf8")
  targets = graph.match(/S\.Shell\.(?:Test|Run|Build)\(/g) ?? []
} else {
  const plan = JSON.parse(run("repo", process.execPath, [cli, "apply", "--check", "--json"], [0, 1]))
  if (plan.notReplayed.length || plan.inventory.notRead?.length) throw Error("Incomplete plan")
  targets = [...new Set(plan.targetMap.targets.map((t) => t.label))]
}
if (!targets.length) throw Error("No generated checks")
const planReadyMs = elapsed()
phase("generated graph")
const complete = (x) => x.jobs?.total > 0 && x.jobs.total === x.jobs.replayed &&
  ![x.notRead, x.notReplayed, x.stepsLeftOut, x.runnerSteps].some((items) => items?.length)
const replay = (n) => {
  const report = JSON.parse(invoke("--commits", String(n), "--json"))
  if (report.commits.length !== n || !report.firstRun?.normalMs || report.mismatches !== 0 ||
      report.flaky || report.toolVersions?.length || report.withheld?.length || report.stopped ||
      report.notReplayedCommits?.length || !complete(report) || report.commits.some((pair) =>
        !complete(pair) || pair.mismatches.length || !pair.baseline.ok || !pair.normal.ok ||
        pair.baseline.counts.skipped || pair.normal.counts.skipped ||
        !(pair.baseline.wallMs > 0 && pair.normal.wallMs > 0))) {
    throw Error("Incomplete or disagreeing pairs after " + elapsed() + "ms")
  }
  return report
}
const pilot = replay(1)
const firstVerifiedMs = elapsed()
phase("verified pilot")
const report = count === 1 ? pilot : replay(count)
const pairs = report.commits.map(({ commit, baseline, normal }) => ({
  commit, baseline: baseline.wallMs, smithers: normal.wallMs, hits: normal.counts.hit,
  ran: normal.counts.ran, misses: (normal.notReused ?? []).map(({ step, reason }) => ({ step, reason }))
}))
console.log(JSON.stringify({
  repo, targets: targets.length, pairs, onboarding: { checkoutMs, installMs, planReadyMs, firstVerifiedMs }
}))
