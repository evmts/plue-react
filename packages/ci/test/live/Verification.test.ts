import * as Effect from "effect/Effect"
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, onTestFinished } from "vitest"
import { check, checkWith } from "../../src/live/Check.vibe"
import { attemptOutcomes, fingerprint, packPriorityEnv } from "../../src/live/Platform.ts"
import * as processes from "../../src/live/Progress.vibe"
import { gitArguments, noUpkeep } from "../../src/replay/Git.vibe"
import { feedback, reduceSummary } from "../../src/live/Feedback.vibe"
import { groupChronologically, toPendingChange } from "../../src/predictive/Chronology.ts"
import { defaultPredictiveConfig } from "../../src/predictive/Rules.ts"
import { bin, compilerCaches, spawn } from "../cli/repo.ts"
import { makeOwnWith, packageOf } from "../native/own.ts"
import { commit, git, repository, temporary } from "../native/repo.ts"

it("preserves retry order and falls back to the receipt when attempts are absent", () => {
  expect(attemptOutcomes([{ passed: false }, { passed: true }], true)).toEqual([false, true])
  expect(attemptOutcomes([], false)).toEqual([false])
  expect(attemptOutcomes(undefined, true)).toEqual([true])
})

describe("live verification", () => {
  // Keep each scenario independent. In particular, an observation from a
  // previous run must never satisfy a check of the current revision.
  const workspace = () => {
    const root = makeOwnWith("true")
    const home = temporary("verification-home")
    onTestFinished(() => {
      rmSync(root, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    })
    mkdirSync(join(root, "node_modules/@smthrs"), { recursive: true })
    symlinkSync(
      fileURLToPath(new URL("../../node_modules/@smthrs/targets", import.meta.url)),
      join(root, "node_modules/@smthrs/targets")
    )
    const dir = join(root, ".git/smithers-ci/predictive")
    const run = (args: string[], extra = {}) =>
      check(args, root, { ...compilerCaches, PATH: process.env.PATH, HOME: home, ...extra })
    const obs = join(dir, "observations.jsonl")
    const rows = () => readFileSync(obs, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    return { root, home, run, rows, dir }
  }

  it("rejects malformed arguments before planning and runs ordinary checks without predictive state", async () => {
    const { run, dir } = workspace()
    expect(await run(["--help"])).toBe(0)
    for (const args of [["--stage", "invalid"], ["--jobs", "0"], ["--bad"], ["--remote", "!"]]) {
      expect(await run(args)).toBe(2)
    }
    expect(await run(["--fast", "--jobs", "2"])).toBe(0)
    expect(existsSync(dir)).toBe(false)
    expect(await run(["--base", "HEAD"])).toBe(0)
    expect(await run(["--base", "missing"])).toBe(4)
  })

  it("distinguishes an untouched graph from an empty graph in every affected mode", async () => {
    const { root, home } = workspace()
    for (const targets of [["a"], []]) {
      commit(root, "declare targets", { "PACKAGE.ts": packageOf(targets) })
      writeFileSync(join(root, "docs.sh"), "# unrelated\n")
      for (const mode of [[], ["--predict"], ["--shadow"], ["--remote", "unused"]]) {
        const summary = join(home, "summary.md")
        writeFileSync(summary, "")
        const result = await spawn(bin, ["check", "--base", "HEAD", "--json", ...mode], root, {
          ...compilerCaches,
          HOME: home,
          PATH: process.env.PATH,
          GITHUB_STEP_SUMMARY: summary
        })
        const ok = targets.length > 0
        expect(result.code, result.stderr).toBe(ok ? 0 : 1)
        const check = JSON.parse(result.stdout)
        expect(check).toMatchObject({ ok, stale: false, results: [] })
        const update = feedback(check.revision, { phase: "finished", receipt: reduceSummary(check) })
        expect(update.conclusion).toBe(ok ? "neutral" : "failure")
        expect(readFileSync(summary, "utf8")).toContain(update.markdown)
      }
      writeFileSync(join(root, "docs.sh"), "exit 0\n")
    }
  })

  it("refuses a submodule with changing contents even when status is unchanged", async () => {
    const { root, run } = workspace()
    const source = repository({ input: "zero" })
    onTestFinished(() => rmSync(source, { recursive: true, force: true }))
    git(root, "-c", "protocol.file.allow=always", "submodule", "add", source, "dep")
    git(root, "commit", "-m", "track dependency")
    git(root, "config", "submodule.dep.ignore", "all")
    const states = new Set<string>()
    for (const text of ["one", "two"]) {
      writeFileSync(join(root, "dep", "input"), text)
      states.add(git(root, "status", "--porcelain=v1", "--ignore-submodules=none", "-z"))
      expect(await run(["--shadow"])).toBe(4)
    }
    expect([...states]).toEqual([" M dep\0"])
  })

  it("preserves both rename paths and exact dirty filenames", async () => {
    const { root, home, dir, run, rows } = workspace()
    const from = "café.ts"
    const to = "leading\tand\ntrailing "
    commit(root, "add", { [from]: "first" })
    git(root, "mv", from, to)
    git(root, "commit", "-m", "rename")
    writeFileSync(join(root, " dirty "), "new")
    writeFileSync(join(root, "a.sh"), "true\n")
    expect(await run(["--base", "HEAD^", "--shadow", "--no-cache"])).toBe(0)
    expect(rows()[0].files.sort()).toEqual([from, to, " dirty ", "a.sh"].sort())
    for (const file of [from, " dirty ", "dirty"]) {
      writeFileSync(join(dir, "config.json"), JSON.stringify({
        ...defaultPredictiveConfig,
        mandatory: { ...defaultPredictiveConfig.mandatory, criticalFilePatterns: [file] }
      }))
      const score = await spawn(bin, ["predict", "score", "--base", "HEAD^", "--json"], root, {
        ...compilerCaches, HOME: home, PATH: process.env.PATH
      })
      expect(score.code, score.stderr).toBe(0)
      expect(JSON.parse(score.stdout).criticalFileEscalation).toBe(file !== "dirty")
    }
  })

  it("records one full run without PR history and respects the predictive kill switch", async () => {
    const { root, home, run, rows } = workspace()
    const env = {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_SHA: git(root, "rev-parse", "HEAD").trim(),
      GITHUB_REF: "refs/pull/7/merge"
    }
    expect(await run(["--shadow", "--no-cache", "--json"], env)).toBe(0)
    expect(rows()).toHaveLength(3)
    for (const row of rows()) {
      expect(row.completedAt).toBeGreaterThan(row.at)
      expect(row.diffUnknown).toBe(true)
    }
    expect(new Set(rows().map((x) => x.runId)).size).toBe(1)
    expect(toPendingChange(groupChronologically(rows())[0]!).diffUnknown).toBe(true)
    const monitor: typeof processes.monitor = (...args) => {
      expect(args[3].SMITHERS_CI_PRIORITY).toBeUndefined()
      return processes.monitor(...args)
    }
    expect(
      await checkWith({ capture: processes.capture, monitor }, ["--predict", "--no-cache"], root, {
        ...compilerCaches,
        PATH: process.env.PATH,
        HOME: home,
        SMITHERS_PREDICTIVE_CI: "off"
      })
    ).toBe(0)
    expect(rows()).toHaveLength(3)
  })

  it("records indexed test impact for the current revision", async () => {
    const { root, run, rows } = workspace()
    commit(root, "index a tracked test", {
      ".smithers/target-index.json": JSON.stringify([{
        label: "//:a",
        package: ".",
        rule: "Shell.Test",
        mandatory: true,
        tags: ["critical"],
        inputs: [{ kind: "file", path: "tests/a.test.ts" }]
      }]),
      "tests/a.test.ts": "export const value = 1"
    })
    expect(await run(["--shadow", "--no-cache", "--json"])).toBe(0)
    expect(
      rows().some((x) =>
        x.target === "//:a" && x.mandatory && x.tags?.includes("critical") && x.impact?.affectedTestFiles === 1
      )
    ).toBe(true)
  })

  it("verifies affected failures and their uncommitted fix", async () => {
    const { root, run, rows } = workspace()
    commit(root, "fail a", { "a.sh": "exit 1\n" })
    expect(await run(["--base", "HEAD^", "--predict", "--json"])).toBe(1)
    expect(rows().some((x) => x.target === "//:a" && x.failed)).toBe(true)
    expect(await run(["--fast"])).toBe(1)
    writeFileSync(join(root, "a.sh"), "exit 0\n")
    expect(await run(["--shadow", "--no-cache"])).toBe(0)
    expect(rows().at(-1).files).toContain("a.sh")
  })

  it("refuses a missing receipt even with an unavailable advisory plan", async () => {
    const { root, home } = workspace()
    const env = { ...compilerCaches, PATH: process.env.PATH, HOME: home }
    const labels = Array.from({ length: 8 }, (_, i) => ({ label: "//:docs" + i }))
    // A failed planner may exit, truncate JSON, omit targets or return no work.
    // The process must still be asked for a receipt. With none it must fail.
    const badPlans = [
      "{",
      "{}",
      "{\"targets\":[]}",
      JSON.stringify({ targets: labels }),
      JSON.stringify({ targets: [{ label: "//:" + "a".repeat(16001) }] })
    ]
    for (const data of badPlans) {
      const interrupted: typeof processes.monitor = (_exe, args) => {
        expect(args).toContain("//...")
        return Effect.succeed(0)
      }
      const capture: typeof processes.capture = (exe, args, cwd, environment) =>
        args.includes("--plan") ? Effect.succeed(data) : processes.capture(exe, args, cwd, environment)
      expect(await checkWith({ capture, monitor: interrupted }, ["--shadow"], root, env)).toBe(4)
    }
    const broken: typeof processes.capture = (exe, args, cwd, environment) =>
      args.includes("--plan") || (exe === "git" && args[noUpkeep.length] === "diff")
        ? processes.capture("git", gitArguments(["rev-parse", "--verify", "not-a-ref"]), cwd, environment)
        : processes.capture(exe, args, cwd, environment)
    const interrupted: typeof processes.monitor = () => Effect.succeed(0)
    expect(await checkWith({ capture: broken, monitor: interrupted }, ["--shadow"], root, env)).toBe(4)
    const sha = git(root, "rev-parse", "HEAD").trim()
    git(root, "checkout", "-qb", "topic")
    commit(root, "topic", { "a.sh": "true\n" })
    git(root, "checkout", "-q", "main")
    commit(root, "base", { "notes.md": "base\n" })
    git(root, "merge", "--quiet", "--no-ff", "-m", "merge", "topic")
    const pr = {
      ...env,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REF: "refs/pull/1/merge",
      GITHUB_SHA: git(root, "rev-parse", "HEAD").trim()
    }
    expect(await checkWith({ capture: broken, monitor: interrupted }, ["--remote", "missing", "--shadow"], root, pr))
      .toBe(4)
    expect(await checkWith({ capture: broken, monitor: interrupted }, ["--shadow"], root, { ...pr, GITHUB_SHA: sha }))
      .toBe(4)
  })

  it("checks the full receipt even when an advisory plan recommends fewer or more targets", async () => {
    const { root, home } = workspace()
    const env = { ...compilerCaches, PATH: process.env.PATH, HOME: home }
    // A real worker can complete dependencies absent from a partial plan.
    const partial: typeof processes.capture = (exe, args, cwd, environment) =>
      args.includes("--plan") ?
        Effect.succeed(JSON.stringify({ targets: [{ label: "//:a" }] })) :
        processes.capture(exe, args, cwd, environment)
    const state = join(root, ".git/smithers-ci")
    mkdirSync(join(state, "history.json"), { recursive: true })
    mkdirSync(join(state, "predictive/verifications.jsonl"), { recursive: true })
    expect(await checkWith({ capture: partial, monitor: processes.monitor }, ["--shadow", "--no-cache"], root, env))
      .toBe(0)
    expect(await check(["--shadow"], root, env)).toBe(0)
    // A recommendation to skip a missing target must not satisfy the receipt.
    const docsHead = commit(root, "docs", { "notes.md": "revision" })
    const labels = Array.from({ length: 8 }, (_, i) => ({ label: "//:docs" + i }))
    const oversized: typeof processes.capture = (exe, args, cwd, environment) =>
      args.includes("--plan")
        ? Effect.succeed(JSON.stringify({ targets: labels.map((_, i) => ({ label: "//core:unit" + i })) }))
        : processes.capture(exe, args, cwd, environment)
    expect(
      await checkWith({ capture: oversized, monitor: processes.monitor }, ["--shadow", "--json"], root, {
        ...env,
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_SHA: docsHead
      })
    ).toBe(1)
  })

  it("refuses inconsistent or stale receipts", async () => {
    const { root, home } = workspace()
    const env = { ...compilerCaches, PATH: process.env.PATH, HOME: home }
    const corrupt: typeof processes.monitor = (...args) =>
      Effect.map(processes.monitor(...args), (code) => {
        const file = args[1][args[1].indexOf("--results-file") + 1]!
        const receipt = JSON.parse(readFileSync(file, "utf8"))
        receipt.counts.ran++
        writeFileSync(file, JSON.stringify(receipt))
        return code
      })
    expect(await checkWith({ capture: processes.capture, monitor: corrupt }, [], root, env)).toBe(4)
    const stale: typeof processes.monitor = (...args) =>
      Effect.map(processes.monitor(...args), (code) => {
        writeFileSync(join(root, "a.sh"), "exit 1\n")
        return code
      })
    expect(await checkWith({ capture: processes.capture, monitor: stale }, [], root, env)).toBe(2)
    symlinkSync("a.sh", join(root, "link"))
    const status = "?? link\0 D removed\0"
    const first = await fingerprint(root, status)
    rmSync(join(root, "link"))
    symlinkSync("b.sh", join(root, "link"))
    expect(await fingerprint(root, status)).not.toBe(first)
    expect(await check([], join(home, "absent"), env)).toBe(4)
  })
})

it("packs only complete priority labels that the runner can consume", () => {
  const labels = Array.from({ length: 120 }, (_, i) => "//work:" + i)
  expect(packPriorityEnv(labels).split("\n")).toEqual(labels.slice(0, 100))
  expect(packPriorityEnv(["é", "é", "é"], 6)).toBe("é\né")
  expect(packPriorityEnv(["é", "a"], 2)).toBe("")
})

it("keeps machine count independent of per-machine parallelism for affected CI", async () => {
  const root = makeOwnWith("true")
  const home = temporary("pool-home")
  const env = { ...compilerCaches, PATH: process.env.PATH, HOME: home }
  try {
    const calls: string[][] = []
    const capture: typeof processes.capture = (exe, args, cwd, environment) =>
      args.includes("--list")
        ? Effect.succeed(JSON.stringify({ targets: [{ label: "//:a" }, { label: "//:b" }] }))
        : processes.capture(exe, args, cwd, environment)
    const monitor: typeof processes.monitor = (_exe, args) => {
      calls.push([...args])
      return Effect.succeed(0)
    }
    const run = (args: string[]) => checkWith({ capture, monitor }, args, root, env)
    for (
      const args of [["--workers", "2"], ["--remote", "boxes", "--workers", "0"], [
        "--remote",
        "boxes",
        "--workers",
        "1.5"
      ]]
    ) {
      expect(await run(args)).toBe(2)
    }
    expect(calls).toEqual([])
    const flags = ["--remote", "boxes", "--workers", "8", "--jobs", "2"]
    // The fake coordinator never writes a receipt. The command must fail closed.
    expect(await run(["--base", "HEAD", ...flags])).toBe(4)
    expect(calls).toHaveLength(1)
    const args = calls[0]!
    const i = args.indexOf("ci")
    expect(args.slice(i, i + 3 + flags.length)).toEqual(["ci", "//:a", "//:b", ...flags])
  } finally {
    for (const path of [home, root]) rmSync(path, { recursive: true, force: true })
  }
})
