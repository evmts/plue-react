import { spawnSync } from "node:child_process"
import { runInNewContext } from "node:vm"
import { expect, it, vi } from "vitest"
import { parse } from "yaml"
import { compare, comparisonWorkflow } from "../../src/live/Compare.vibe"
import { argumentsFor } from "../../src/mcp/Server.vibe"

const jobs = (online: boolean) => parse(comparisonWorkflow(online)).jobs

it("accepts only a bare preview or the reviewed online variant", async () => {
  const output = vi.spyOn(console, "log").mockImplementation(() => undefined)
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
  try {
    expect(await compare([])).toBe(0)
    expect(await compare(["--whatsabi"])).toBe(0)
    expect(await compare(["--unknown"])).toBe(2)
    expect(await compare(["--whatsabi", "--extra"])).toBe(2)
    expect(output.mock.calls).toEqual([[comparisonWorkflow(false)], [comparisonWorkflow(true)]])
    const usage = "Usage: smithers-ci compare [--whatsabi]"
    expect(errors.mock.calls).toEqual([[usage], [usage]])
  } finally {
    output.mockRestore()
    errors.mockRestore()
  }
})

it("previews only the two reviewed workflows through the read-only MCP", () => {
  expect(argumentsFor("compare", {}, false)).toEqual(["compare"])
  expect(argumentsFor("compare", { whatsabi: true }, false)).toEqual(["compare", "--whatsabi"])
  expect(argumentsFor("compare", { path: "/tmp" }, true)).toBeUndefined()
  expect(argumentsFor("compare", { whatsabi: "false" }, true)).toBeUndefined()
})

it("keeps credentials out of replay and guards the online matrix before testing", () => {
  expect(comparisonWorkflow(false)).not.toContain("secrets.")
  const { measure, report } = jobs(true)
  expect(measure.if).toContain("head.repo.full_name == github.repository")
  expect(measure.environment).toBe("smithers-comparison")
  expect(measure.strategy.matrix.provider).toEqual(["ethers", "viem", "web3"])
  expect(measure.strategy.matrix.lane).toEqual(["baseline", "first", "second"])
  expect(measure.steps[0].with["persist-credentials"]).toBe(false)
  expect(report.permissions["pull-requests"]).toBe("write")
  expect(report.steps.some((s: { uses: string }) => s.uses.includes("checkout"))).toBe(false)
  const step = measure.steps.find((s: { env?: unknown }) => s.env)
  expect(step.env.ONLINE).toBe("1")
  for (const missing of ["INFURA_API_KEY", "ETHERSCAN_API_KEY", "BLOCKSCOUT_API_KEY"]) {
    const env = { ...step.env, [missing]: "" }
    const result = spawnSync("bash", ["-c", step.run], { env, encoding: "utf8" })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("Configure " + missing)
  }
  for (const online of [true, false]) {
    const workflow = jobs(online)
    expect(workflow.report.if).toContain("!cancelled()")
    for (const step of [...workflow.measure.steps, ...workflow.report.steps]) {
      if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/)
    }
    for (const s of workflow.measure.steps) {
      if (s.run) expect(spawnSync("bash", ["-n", "-c", s.run]).status).toBe(0)
    }
  }
})

const report = async (online: boolean, read: (path: string) => unknown, complete = true, stale = false) => {
  let body = ""
  let failed = false
  let edits = 0
  const pr = { number: 7, state: "open", head: { sha: "a" }, base: { sha: "b" } }
  const script = jobs(online).report.steps.at(-1).with.script
  await runInNewContext("(async () => {" + script + "})()", {
    require: () => ({ readFileSync: (path: string) => JSON.stringify(read(path)) }),
    process: { env: { COMPLETE: String(complete) } },
    context: { sha: "a".repeat(40), repo: {}, payload: { pull_request: pr } },
    core: {
      warning() {},
      setFailed() {
        failed = true
      },
      summary: {
        addRaw: (s: string) => ({
          write() {
            body = s
          }
        })
      }
    },
    github: {
      paginate: () => [{ id: 5, user: { login: "github-actions[bot]" }, body: "<!-- smithers-ci:comparison:v1 -->" }],
      rest: {
        issues: {
          updateComment: () => {
            edits++
          }
        },
        pulls: { get: () => ({ data: stale ? { ...pr, head: { sha: "new" } } : pr }) }
      }
    }
  })
  return { body, failed, edits }
}

it("compares exact passing test sets, suppresses incomplete results and skips stale comments", async () => {
  const a = "a".repeat(64)
  const b = "b".repeat(64)
  const read = (p: string) =>
    p.includes("baseline") ?
      { skipped: [], ids: [b, a], ms: 5000 }
      : p.includes("first")
      ? { skipped: [], ids: [a], ms: 2000 }
      : { skipped: [], ids: [b], ms: 3000 }
  const ok = await report(true, read)
  expect(ok.body).toContain("| Baseline | Two Vitest shards |")
  expect(ok.body).not.toContain("Smithers uses")
  expect(ok.body).toContain("web3 · 2 passed, 0 skipped | 5.00s | 3.00s | -2.00s")
  const skipped = (p: string) => ({ ...read(p), skipped: p.includes("second") ? [] : [a] })
  expect((await report(true, skipped)).body).toContain("1 passed, 1 skipped")
  expect((await report(true, (p) => p.includes("first") ? skipped(p) : read(p))).failed).toBe(true)
  expect(ok.edits).toBe(1)
  expect((await report(true, read, true, true)).edits).toBe(0)
  expect((await report(true, read, false)).failed).toBe(true)
  expect((await report(true, (p) => p.includes("second") ? { skipped: [], ids: [a], ms: 1 } : read(p))).failed).toBe(
    true
  )
})

it("stops before installation when a runner permits binds but refuses a private proc mount", () => {
  const step = jobs(false).measure.steps.find((item: { name: string }) => item.name === "Verify replay isolation")
  const check = (body: string) => spawnSync("bash", ["-c", `bwrap() { ${body}; }\n${step.run}`], { encoding: "utf8" })
  const failed = check("[[ \"$*\" != *--proc* ]]")
  expect(failed.status).toBe(1)
  expect(failed.stderr).toContain("private process namespace with /proc")
  expect(check("return 0").status).toBe(0)
})

it("installs isolation on hosted runners and verifies it before a strict replay", () => {
  const steps = jobs(false).measure.steps
  expect(steps[0].with["fetch-depth"]).toBe(0)
  expect(steps[2].with["node-version"]).toBe("26")
  expect(jobs(true).measure.steps[2].with["node-version"]).toBe("24")
  expect(steps[1].if).toBe("hashFiles('pnpm-lock.yaml') != ''")
  expect(jobs(true).measure.steps[1].if).toBeUndefined()
  const check = steps.findIndex((s: { run?: string }) => s.run?.includes("bwrap --ro-bind / / true"))
  expect(check).toBeGreaterThan(0)
  expect(steps[check].run).toContain("bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc -- true")
  expect(steps[check - 1].if).toBe("runner.environment == 'github-hosted'")
  expect(steps[check - 1].run).toContain("apt-get install -y -qq --no-install-recommends bubblewrap")
  const install = steps[check + 1]
  expect(install.id).toBe("launcher")
  expect(install.run).toContain("cd \"$tools\" && npm install")
  expect(install.run).toContain("echo \"node=$launcher\" >> \"$GITHUB_OUTPUT\"")
  expect(install.run).toContain(
    "echo \"cli=$tools/node_modules/smithers-ci/bin/smithers-ci.mjs\" >> \"$GITHUB_OUTPUT\""
  )
  const replay = steps[check + 2]
  expect(replay.env.SMITHERS_CI_REQUIRE_JAIL).toBe("1")
  expect(replay.env.LAUNCHER).toBe("${{ steps.launcher.outputs.node }}")
  expect(replay.env.CLI).toBe("${{ steps.launcher.outputs.cli }}")
  expect(replay.run).toContain("\"$LAUNCHER\" \"$CLI\" --commits 10 --json")
  expect(comparisonWorkflow(true)).not.toContain("bwrap")
})

// The two middle values occur on different commits. Both medians have half a millisecond.
const commits = [
  [7000, 4000],
  [1000, 500],
  [5001, 8000],
  [8000, 3001],
  [2000, 1000],
  [6000, 2000],
  [9000, 3500],
  [4000, 2500],
  [3000, 5000],
  [10000, 1500]
].map(([baseline, normal], i) => ({
  commit: String(i).repeat(40),
  jobs: { total: i % 3 + 1, replayed: i % 3 + 1 },
  baseline: { ok: true, wallMs: baseline, counts: { skipped: 0 } },
  normal: { ok: true, wallMs: normal, counts: { skipped: 0 } },
  mismatches: []
}))
const firstRun = { commit: "b".repeat(40), baselineMs: 91000, normalMs: 98000 }
const data = { firstRun, jobs: { total: 3, replayed: 3 }, commits, speedupCommits: 10, mismatches: 0 }
const partial = [
  { ...data, cold: "missing parent" },
  { ...data, firstRun: undefined },
  { ...data, firstRun: { ...firstRun, commit: commits[0]!.commit } },
  { ...data, firstRun: { ...firstRun, normalMs: undefined } },
  { ...data, firstRun: { ...firstRun, baselineMs: -1 } },
  { ...data, notReplayed: ["x"] },
  { ...data, mismatches: 1 },
  { ...data, speedupCommits: 9 },
  ...[3, 9].map((n) => ({ ...data, speedupCommits: n, commits: commits.slice(0, n) })),
  { ...data, commits: commits.slice(0, 9) },
  { ...data, commits: [...commits, { ...commits[0], commit: "a".repeat(40) }] },
  { ...data, commits: [commits[9], ...commits.slice(1)] },
  { ...data, commits: [{ ...commits[0], commit: "short" }, ...commits.slice(1)] },
  { ...data, commits: [{ ...commits[0], baseline: { ...commits[0]!.baseline, wallMs: 1.5 } }, ...commits.slice(1)] },
  { ...data, commits: [{ ...commits[0], normal: { ...commits[0]!.normal, wallMs: -1 } }, ...commits.slice(1)] },
  { ...data, toolVersions: [{ job: "test", tool: "node", asked: "22.x", found: "26.5.0" }] },
  { ...data, withheld: ["CACHE_TOKEN"] },
  { ...data, commits: [{ ...commits[0], jobs: { total: 4, replayed: 4 } }, ...commits.slice(1)] },
  ...["baseline", "normal"].map((mode) => ({
    ...data,
    commits: [
      { ...commits[0], [mode]: { ok: true, wallMs: 500, counts: { skipped: 1 } } },
      ...commits.slice(1)
    ]
  })),
  { ...data, commits: [{ ...commits[0], jobs: undefined }, ...commits.slice(1)] },
  { ...data, commits: [{ ...commits[0], jobs: { total: 2, replayed: 1 } }, ...commits.slice(1)] },
  ...["notRead", "notReplayed", "stepsLeftOut", "runnerSteps"].map((key) => ({
    ...data,
    commits: [{ ...commits[0], [key]: ["omitted"] }, ...commits.slice(1)]
  }))
]

it("reports ten distinct pairs and both even medians and refuses incomplete replay", async () => {
  const ok = await report(false, () => data)
  expect(ok.body).toContain("| Baseline | Smithers |")
  expect(ok.failed).toBe(false)
  expect(ok.body.match(/^\| [a-f0-9]{10} \|/gm)).toHaveLength(10)
  expect(ok.body).toContain("Median | 5.50s | 2.75s | -2.75s")
  expect(ok.body).toContain("4444444444 | 2.00s | 1.00s | -1.00s")
  expect(ok.body).toContain("8888888888 | 3.00s | 5.00s | +2.00s")
  for (const result of partial) expect((await report(false, () => result)).failed).toBe(true)
})

it.runIf(spawnSync("jq", ["--version"]).status === 0)("filters omissions before upload", () => {
  const script = jobs(false).measure.steps.find((s: { run?: string }) => s.run?.includes("jq -e")).run
  const filter = script.split("jq -e '")[1].split("'")[0]
  const run = (input: unknown) => spawnSync("jq", ["-e", filter], { input: JSON.stringify(input), encoding: "utf8" })
  const result = run({ ...data, repository: "private" })
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toEqual(data)
  const tools = run({ ...data, toolVersions: ["sensitive value"] })
  expect(tools.stderr).toContain("Tool versions differ")
  expect(tools.stderr).not.toContain("sensitive value")
  const withheld = run({ ...data, withheld: ["sensitive value"] })
  expect(withheld.stderr).toContain("Remote cache access differs")
  expect(withheld.stderr).not.toContain("sensitive value")
  for (const rejected of partial) {
    expect(run(rejected)).toMatchObject({ status: 4, stdout: "" })
  }
})
