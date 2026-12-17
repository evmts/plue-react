// On Linux with a candidate smithers-ci on PATH, bwrap, git, strace and Node 26,
// run node --test evals/installed-replay.ts. No network access or checkout needed.
import { deepStrictEqual, equal, ok } from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

test("a TypeScript user gets a complete, correct ten-commit comparison in under three minutes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "smithers-ci-first-run-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, "work")
  const home = join(root, "home")
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true })
  mkdirSync(home)
  const env = {
    HOME: home,
    USER: "runner",
    LANG: "C.UTF-8",
    PATH: process.env["PATH"],
    CI: "true",
    SMITHERS_CI_REQUIRE_JAIL: "1",
    SMTHRS_OBSERVE_WITH: "strace",
    GIT_CONFIG_NOSYSTEM: "1"
  }
  const run = (command: string, ...args: Array<string>) =>
    execFileSync(command, args, { cwd, env, encoding: "utf8", timeout: 190_000 })
  const git = (...args: Array<string>) => run("git", ...args).trim()
  const write = (name: string, contents: string) => writeFileSync(join(cwd, name), contents + "\n")

  git("init", "--quiet", "--initial-branch=main")
  git("config", "user.name", "Smithers CI eval")
  git("config", "user.email", "ci@example.invalid")
  write("package.json", JSON.stringify({ name: "onboarding-eval", private: true, type: "module" }))
  write(
    ".github/workflows/checks.yml",
    `on: [pull_request, push]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: node --test currency.test.ts
      - run: node --test profile.test.ts`
  )
  write("currency.ts", "export const currency = (n: number) => n * 100")
  write("profile.ts", "export const title = (text: string) => text.trim()")
  write(
    "profile.test.ts",
    `import { equal } from "node:assert/strict"
import { title } from "./profile.ts"
equal(title(" profile  "), "profile")`
  )
  const commits = []
  for (let n = 1; n <= 11; n++) {
    write(
      "currency.test.ts",
      `import { equal } from "node:assert/strict"
import { currency } from "./currency.ts"
equal(currency(${n}), ${n * 100})`
    )
    git("add", "--all")
    git("commit", "--quiet", "-m", "Test currency conversion " + n)
    commits.push(git("rev-parse", "HEAD"))
  }

  const start = performance.now()
  const report = JSON.parse(run("smithers-ci", "--commits", "10", "--json"))
  const elapsedMs = Math.round(performance.now() - start)
  t.diagnostic(JSON.stringify({ elapsedMs, baselineMs: report.baselineWallMs, normalMs: report.normalWallMs }))
  equal(report.firstRun.commit, commits[0])
  equal(report.commits.length, 10)
  equal(report.mismatches, 0)
  deepStrictEqual(report.jobs, { replayed: 1, total: 1 })
  for (const [index, row] of report.commits.entries()) {
    equal(row.commit, commits[index + 1])
    equal(row.baseline.ok, true)
    equal(row.normal.ok, true)
    deepStrictEqual(row.baseline.counts, { ran: 2, hit: 0, skipped: 0, failed: 0 })
    deepStrictEqual(row.normal.counts, { ran: 1, hit: 1, skipped: 0, failed: 0 })
    equal(row.normal.notReused[0].command, "node --test currency.test.ts")
  }
  equal(git("rev-parse", "HEAD"), commits.at(-1))
  equal(git("status", "--porcelain", "--ignored"), "")
  ok(elapsedMs < 180_000, "Three-minute budget includes the warm-up and apply check")
})
