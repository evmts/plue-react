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
// The release pin can advance independently of the bundled CLI features.
// Skip a known unsupported command on published previews. For other builds,
// fall back only when apply specifically rejects the JSON flag.
const preview = () => {
  if (/^1\.0\.0-rc\.(28|29)$/.test(pin)) return undefined
  const result = spawnSync(process.execPath, [cli, "apply", "--check", "--json"], {
    cwd: "repo", encoding: "utf8", maxBuffer: 64 * 1024 * 1024
  })
  if (result.error) throw result.error
  if (result.status !== null && result.status !== 0 &&
      /^smithers-ci: Unrecognized flag: --json in command smithers-ci apply\./m.test(result.stderr)) return undefined
  if (result.status !== 0 && result.status !== 1) throw Error("Graph preview failed after " + elapsed() + "ms")
  return JSON.parse(result.stdout)
}
const plan = preview()
let targets
let inventory = plan?.inventory
if (plan === undefined) {
  inventory = JSON.parse(invoke("inventory", "--json"))
  if (inventory.notRead?.length || inventory.notReplayed?.length) throw Error("Incomplete inventory")
  run("repo", "git", ["worktree", "add", "--quiet", "--detach", "../scratch", "HEAD"])
  run("scratch", process.execPath, [cli, "apply"])
  const graph = readFileSync("scratch/.smithers/WORKSPACE.smithers", "utf8")
  targets = graph.match(/S\.Shell\.(?:Test|Run|Build)\(/g) ?? []
} else {
  if (plan.notReplayed.length || plan.inventory.notRead?.length) throw Error("Incomplete plan")
  targets = [...new Set(plan.targetMap.targets.map((t) => t.label))]
}
if (!targets.length) throw Error("No generated checks")
const planReadyMs = elapsed()
phase("generated graph")
// Keep the CLI on its verified launcher. Only provision explicit numeric
// workflow requirements in a sibling directory, outside the subject repo.
const toolchains = inventory.toolchains ?? []
const requests = []
for (const name of ["node", "pnpm"]) {
  const jobs = toolchains.filter((t) => t.job && t.name === name)
  if (!jobs.length) continue
  const declared = jobs.map((t) => t.version).filter(Boolean)
  if (name === "pnpm" && !declared.length) {
    const manager = toolchains.find((t) => t.name === name && t.source === "package.json")
    if (manager?.version) declared.push(manager.version)
  }
  const versions = [...new Set(declared.map((v) => v.replace(/^v/, "")))]
  if (versions.length > 1) throw Error("Multiple " + name + " versions require separate environments")
  const version = versions[0]
  if (!version || !/^\d+(?:\.\d+){0,2}$/.test(version)) continue
  const matches = (v) => (v.trim().replace(/^v/, "") + ".").startsWith(version + ".")
  const current = spawnSync(name, ["--version"], { encoding: "utf8" })
  if (current.status !== 0 || !matches(current.stdout)) requests.push({ name, version, matches })
}
if (requests.length) {
  await prepare("npm", ["install", "--no-audit", "--no-fund", "--prefix", "runtime",
    ...requests.map(({ name, version }) => name + "@" + version)])
  process.env.PATH = process.cwd() + "/runtime/node_modules/.bin:" + process.env.PATH
  for (const { name, matches } of requests) {
    const actual = run(".", name, ["--version"]).trim()
    if (!matches(actual)) throw Error("Provisioned " + name + " did not match the workflow")
    console.error("Workflow runtime", name, actual)
  }
  phase("workflow tools ready")
}

const complete = (x) => x.jobs?.total > 0 && x.jobs.total === x.jobs.replayed &&
  ![x.notRead, x.notReplayed, x.stepsLeftOut, x.runnerSteps].some((items) => items?.length)
const replay = (n) => {
  const report = JSON.parse(invoke("--commits", String(n), "--json"))
  if (report.toolVersions?.length) {
    throw Error("Workflow tool versions differ in " + report.toolVersions.length + " requests after " + elapsed() + "ms")
  }
  if (report.commits.length !== n || !report.firstRun?.normalMs || report.mismatches !== 0 ||
      report.flaky || report.withheld?.length || report.stopped ||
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
