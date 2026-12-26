import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { create, fixtures } from "./fixtures.mjs"
import { causeOf, outcome, score } from "./pilot.mjs"
import { assess, covered, launcherSupported, probeRepo } from "./readiness.mjs"

const host = { platform: "linux", node: "26.15.1", root: false, jail: true, has: (name) => ["node", "npm", "python3"].includes(name) }
const repo = { commits: 11, commitsWithCi: 11, files: new Set(["package-lock.json"]), scripts: new Set(["test"]) }
const step = (command, extra = {}) => ({ id: "s", command, cwd: "", env: {}, secrets: [], ...extra })
const job = (id, extra = {}) => ({ id, source: "github-actions", needs: [], triggers: ["pull_request"], matrix: [],
  steps: [step("npm test")], unsupported: [], runsOn: "ubuntu-latest", ...extra })
const decide = (jobs, extra = {}) =>
  assess({ inventory: { jobs, toolchains: extra.toolchains ?? [] }, repo: { ...repo, ...extra.repo }, host: { ...host, ...extra.host } })
const codes = (result) => result.blockers.map((each) => each.code)

test("a plain pull request job is ready", () => {
  const result = decide([job("a")])
  assert.equal(result.verdict, "ready")
  assert.deepEqual(result.gates, ["a"])
})

test("harmless features do not block and every other one does", () => {
  for (const feature of ["host-action", "trigger-filter", "condition-false", "unkept-result"]) {
    assert.equal(decide([job("a", { unsupported: [{ feature, detail: "x" }] })]).verdict, "ready", feature)
  }
  for (const feature of ["services", "docker", "container", "write-permission", "a-feature-added-later"]) {
    assert.deepEqual(codes(decide([job("a", { unsupported: [{ feature, detail: "x" }] })])), ["unsupported-job"], feature)
  }
})

test("a secret on a step blocks, though the inventory does not mark the job unsupported", () => {
  const result = decide([job("a", { steps: [step("npm test", { secrets: ["KEY"] })] })])
  assert.deepEqual(codes(result), ["unsupported-job"])
  assert.match(result.blockers[0].detail, /receives KEY/)
})

test("a job that no pull request starts is ignored, unless a gate needs it", () => {
  const release = job("release", { triggers: ["push"], steps: [step("npm publish", { secrets: ["KEY"] })] })
  assert.equal(decide([job("a"), release]).verdict, "ready")
  assert.deepEqual(codes(decide([job("a", { needs: ["release"] }), release])).sort(), ["needs-blocked-job", "unsupported-job"])
  assert.deepEqual(codes(decide([release])), ["no-gate-job"])
})

test("a blocked job blocks the whole chain behind it", () => {
  const result = decide([job("c", { needs: ["b"] }), job("b", { needs: ["a"] }), job("a", { runsOn: "macos-latest" })])
  assert.deepEqual(result.blockers.map((each) => [each.job, each.code]).sort(), [
    ["a", "other-system"], ["b", "needs-blocked-job"], ["c", "needs-blocked-job"]])
})

test("the runner is read for each matrix variant", () => {
  const matrix = [{ os: "ubuntu-latest" }, { os: "windows-latest" }]
  assert.deepEqual(codes(decide([job("a", { matrix, runsOn: "${{ matrix.os }}" })])), ["other-system"])
  assert.equal(decide([job("a", { matrix: [matrix[0]], runsOn: "${{ matrix.os }}" })]).verdict, "ready")
  assert.deepEqual(codes(decide([job("a", { matrix, runsOn: "x", runners: ["ubuntu-latest", "macos-15"] })])), ["other-system"])
})

test("a tool a gate sets up must be on PATH, under any of its program names", () => {
  const toolchains = [{ name: "deno", version: "2.x", source: "ci.yml", job: "a" }]
  assert.deepEqual(codes(decide([job("a")], { toolchains })), ["missing-tool"])
  assert.equal(decide([job("a")], { toolchains: [{ name: "python", source: "ci.yml", job: "a" }] }).verdict, "ready")
  assert.equal(decide([job("a")], { toolchains: [{ name: "deno", source: ".tool-versions" }] }).verdict, "ready")
})

test("a frozen install needs its lockfile and a script must exist", () => {
  const files = new Set()
  for (const command of ["npm ci", "pnpm install --frozen-lockfile", "bun install --frozen-lockfile", "yarn install --immutable"]) {
    assert.deepEqual(codes(decide([job("a", { steps: [step(command)] })], { repo: { files }, host: { has: () => true } })), ["missing-lockfile"], command)
  }
  assert.equal(decide([job("a", { steps: [step("npm ci")] })]).verdict, "ready")
  assert.deepEqual(codes(decide([job("a", { steps: [step("npm run nope")] })])), ["missing-script"])
  // Another directory has its own manifest and lockfile, which this check does not read.
  assert.equal(decide([job("a", { steps: [step("npm ci && npm run nope", { cwd: "web" })] })]).verdict, "ready")
})

test("history, isolation and the launcher are checked on their own", () => {
  assert.deepEqual(codes(decide([job("a")], { repo: { commits: 10, commitsWithCi: 10 } })), ["short-history"])
  assert.deepEqual(codes(decide([job("a")], { repo: { commitsWithCi: 3 } })), ["ci-absent-in-history"])
  assert.deepEqual(codes(decide([], { repo: { commits: 0, commitsWithCi: 0 } })), ["no-git"])
  assert.deepEqual(codes(decide([job("a")], { host: { jail: false } })), ["no-jail"])
  assert.deepEqual(codes(decide([job("a")], { host: { node: "26.10.0" } })), ["launcher-node"])
  assert.deepEqual(["22.18.0", "22.19.0", "24.0.0", "26.15.0", "26.15.1", "27.0.0"].map(launcherSupported),
    [false, true, true, false, true, true])
})

test("every blocker says what to do", () => {
  const result = decide([job("a", { steps: [step("npm run nope")], unsupported: [{ feature: "services", detail: "x" }] })])
  for (const each of result.blockers) assert.equal(each.fix, covered[each.code])
})

test("repository facts come from the commit, not the working tree", () => {
  const root = join(mkdtempSync(join(tmpdir(), "readiness-")), "r")
  create(root, fixtures.find((each) => each.name === "r08-missing-lockfile"))
  writeFileSync(join(root, "package-lock.json"), "{}")
  const facts = probeRepo(root)
  assert.equal(facts.files.has("package-lock.json"), false)
  assert.deepEqual([facts.commits, facts.commitsWithCi, [...facts.scripts]], [11, 11, ["build", "test"]])
})

test("the check runs nothing the repository's git configuration names", () => {
  const directory = mkdtempSync(join(tmpdir(), "readiness-"))
  const root = join(directory, "r")
  create(root, fixtures[0])
  const marker = join(directory, "ran")
  spawnSync("git", ["config", "core.fsmonitor", `touch ${marker}`], { cwd: root })
  probeRepo(root)
  assert.equal(spawnSync("test", ["-e", marker]).status, 1)
})

test("the command line reads a saved inventory and exits 0, 1 or 2", () => {
  const directory = mkdtempSync(join(tmpdir(), "readiness-"))
  const root = join(directory, "r")
  create(root, fixtures[5])
  const inventory = join(directory, "inventory.json")
  writeFileSync(inventory, JSON.stringify({ jobs: [job("a")], toolchains: [] }))
  const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("readiness.mjs", import.meta.url)), ...args], { encoding: "utf8" })
  const blocked = cli(root, "--inventory", inventory, "--json")
  assert.equal(blocked.status, 1)
  assert.ok(codes(JSON.parse(blocked.stdout)).includes("short-history"))
  assert.equal(cli(root).status, 2)
  assert.equal(cli(root, "--inventory", inventory, "--commits", "0").status, 2)
})

test("a replay is ready only when every gate ran green at all ten commits", () => {
  const commit = { baseline: { ok: true }, normal: { ok: true } }
  const report = { commits: Array(10).fill(commit), firstRun: { commit: "x" }, mismatches: 0 }
  const of = (change, exit = 0) => outcome({ exit, gates: ["a"], stderr: "", report: change === undefined ? undefined : { ...report, ...change } }).verdict
  assert.equal(of({}), "ready")
  assert.equal(of({ notReplayed: [{ job: "release", reasons: [{ feature: "secret", detail: "x" }] }] }), "ready")
  assert.equal(of({ notReplayed: [{ job: "a", reasons: [{ feature: "secret", detail: "x" }] }] }), "blocked")
  assert.equal(of({ commits: Array(9).fill(commit) }), "blocked")
  assert.equal(of({ commits: [...Array(9).fill(commit), { baseline: { ok: false }, normal: { ok: false } }] }), "blocked")
  assert.equal(of({ mismatches: 1 }), "blocked")
  assert.equal(of({ firstRun: undefined }), "blocked")
  assert.equal(of(undefined), "blocked")
  assert.equal(of({}, 3), "blocked")
})

test("the thresholds are the ones the assignment gave", () => {
  const row = (predicted, actual, cause = "uncovered") => ({ predicted, actual, cause })
  const ready = Array(6).fill(row("ready", "ready"))
  const blocked = Array(3).fill(row("blocked", "blocked"))
  assert.deepEqual((({ go, kill }) => ({ go, kill }))(score([...ready, ...blocked, row("ready", "blocked")])), { go: true, kill: false })
  assert.equal(score([...ready, ...blocked]).go, false)
  assert.equal(score([...ready.slice(1), ...blocked, row("ready", "blocked", "covered"), row("ready", "blocked", "covered")]).kill, true)
  assert.equal(score([...ready, ...blocked.slice(1), row("ready", "ready"), row("ready", "ready")]).kill, true)
})

test("a missed blocker counts against the check unless a command failed by itself", () => {
  const died = (command, exit) => `exit 3: this repository's CI does not pass on this machine | command  ${command} | exit     ${exit} | error x`
  assert.equal(causeOf([died("npm test", 1)]), "uncovered")
  assert.equal(causeOf(["a left out: fails-here"]), "uncovered")
  assert.equal(causeOf([died("npm ci", 1)]), "covered")
  assert.equal(causeOf([died("just test", 127)]), "covered")
  assert.equal(causeOf(["a left out: services"]), "covered")
  assert.equal(causeOf(["6 of 10 commits measured"]), "covered")
  assert.equal(causeOf([]), "covered")
})
