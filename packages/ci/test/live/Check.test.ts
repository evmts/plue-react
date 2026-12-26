import * as Effect from "effect/Effect"
import { execFile } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { checkWith } from "../../src/live/Check.vibe"
import { canPassLabels } from "../../src/live/Platform.ts"
import * as Processes from "../../src/live/Progress.vibe"
import { priority, verified } from "../../src/live/Selection.vibe"
import { bin, spawn } from "../cli/repo.ts"
import { makeOwnWith } from "../native/own.ts"
import { commit, git, temporary } from "../native/repo.ts"
import { readHistory, selected, selectedLabels } from "./Boundary.vibe"

describe("live CI", () => {
  it("checks an actual graph, caches, invalidates, prioritizes and reports a failed dependency", async () => {
    const root = makeOwnWith("true")
    const home = temporary("live-home")
    try {
      mkdirSync(join(root, "node_modules/@smthrs"), { recursive: true })
      symlinkSync(
        fileURLToPath(new URL("../../node_modules/@smthrs/targets", import.meta.url)),
        join(root, "node_modules/@smthrs/targets")
      )
      const summary = join(home, "summary.md")
      const run = (...extra: Array<string>) =>
        spawn(bin, ["check", "--json", ...extra], root, {
          HOME: home,
          PATH: process.env.PATH,
          GITHUB_STEP_SUMMARY: summary
        })
      const first = await run("--jobs", "2")
      expect(first.code, first.stderr).toBe(0)
      expect(JSON.parse(first.stdout).results).toHaveLength(3)
      const unchanged = await run("--base", "HEAD")
      expect(unchanged.code, unchanged.stderr).toBe(0)
      expect(JSON.parse(unchanged.stdout).results).toEqual([])
      const cached = await run("--shadow")
      expect(cached.stderr).toContain("of predicted risk checked")
      expect(cached.stderr).toContain("awaiting full verification")
      expect(cached.code, cached.stderr).toBe(0)
      expect(JSON.parse(cached.stdout).results.every((row: { status: string }) => row.status === "hit"), cached.stdout)
        .toBe(true)
      commit(root, "fail", { "a.sh": "exit 1\n" })
      const failed = await run("--base", "HEAD^")
      expect(failed.code, failed.stderr).toBe(1)
      expect(failed.stderr).toContain("Retry with smthrs ci //:a")
      expect(JSON.parse(failed.stdout)).toMatchObject({ firstFailureMs: expect.any(Number), stale: false })
      expect(JSON.parse(failed.stdout).results).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: "//:a", status: "failed" }),
        expect.objectContaining({ label: "//:b", status: "skipped" })
      ]))
      writeFileSync(join(root, "a.sh"), "exit 0\n")
      const fixed = await run("--fast", "--no-cache")
      expect(fixed.code, fixed.stderr).toBe(0)
      expect(fixed.stderr).toContain("prioritizing")
      expect(readFileSync(summary, "utf8")).toContain("Smithers CI · Failed")
      expect(git(root, "status", "--porcelain").trim()).toBe("M a.sh")
      const oldSummary = readFileSync(summary, "utf8")
      expect(oldSummary).toContain("First failure after")
      // A second agent edits an already dirty file after the initial snapshot.
      // Use the fast-mode notice as the handshake, not an arbitrary sleep.
      const stale = await new Promise<{ code: string | number; stdout: string; stderr: string }>((resolve, reject) => {
        const child = execFile(process.execPath, [bin, "check", "--json", "--fast", "--no-cache"], {
          cwd: root,
          env: { HOME: home, PATH: process.env.PATH, GITHUB_STEP_SUMMARY: summary },
          timeout: 90000
        }, (error, stdout, stderr) => {
          if (error && typeof error.code !== "number") reject(error)
          else resolve({ code: error?.code ?? 0, stdout, stderr })
        })
        let feedback = ""
        child.stderr?.on("data", (chunk: Buffer) => {
          feedback += chunk.toString()
          if (feedback.includes("Smithers CI · Fast")) {
            writeFileSync(join(root, "a.sh"), "exit 0 # edited\n")
            feedback = ""
          }
        })
      })
      expect(stale.code, stale.stderr).toBe(2)
      expect(JSON.parse(stale.stdout)).toMatchObject({ ok: false, stale: true })
      expect(readFileSync(summary, "utf8")).toBe(oldSummary)
      for (
        const options of [
          ["--jobs", "0"],
          ["--remote", "-bad"],
          ["--workers", "2"],
          ["--remote", "pool", "--workers", "0"],
          ["--remote", "pool", "--workers", "1.5"],
          ["--remote", "pool", "--workers", "1025"],
          ["--unknown"]
        ]
      ) {
        expect((await run(...options)).code).not.toBe(0)
      }
    } finally {
      for (const path of [home, root]) rmSync(path, { recursive: true, force: true })
    }
  }, 420_000)

  it("rejects unsafe selections and malformed history", () => {
    expect(selected({ targets: [{ label: "//:x" }, { label: "//:x" }] })).toEqual(["//:x"])
    expect(selectedLabels(["//:x", "//:x"])).toEqual(["//:x"])
    expect(selectedLabels([])).toEqual([])
    expect(canPassLabels([])).toBe(false)
    expect(canPassLabels(["//:a", "//:b"])).toBe(true)
    expect(canPassLabels(["//:a", "//:b"], 1)).toBe(false)
    expect(canPassLabels(["//:long-label"], 10, 8)).toBe(false)
    expect(canPassLabels(["//:a"], 1, 5)).toBe(true)
    for (const label of ["--help", "//...", "//pkg/...:x", "//:*", "//:x\ny", null, 1]) {
      expect(() => selected({ targets: [{ label }] })).toThrow()
      expect(() => selectedLabels([label])).toThrow()
    }
    expect(() => selectedLabels("not-an-array")).toThrow()
    expect(() => readHistory([[{ label: "x", status: "unknown" }]])).toThrow()
    expect(priority([[{ label: "x", status: "hit" }, { label: "y", status: "skipped" }]])).toEqual([])
    const failed = { label: "x", status: "failed" } as const
    expect(priority([[failed, { ...failed, label: "y" }], [failed]])).toEqual(["x", "y"])
    expect(priority([[failed], ...Array.from({ length: 20 }, () => [])])).toEqual([])
  })

  it("counts passes before a failure and ignores non-executions when ranking recent failures", () => {
    const pass = { label: "//:rare", status: "ran", durationMs: 500 } as const
    const fail = { ...pass, status: "failed" } as const
    const recent = { ...fail, label: "//:recent" }
    const clean = Array.from({ length: 18 }, () => [pass])
    expect(priority(clean)).toEqual([])
    expect(priority([...clean, [fail, recent], [pass, { ...recent, status: "hit" }]])).toEqual(["//:recent"])
    expect(priority([[fail], [pass, { ...recent, status: "skipped" }]])).toEqual(["//:rare"])
  })

  it("reuses validated affected plans and falls back safely for older smthrs", async () => {
    const root = makeOwnWith("true")
    const head = git(root, "rev-parse", "HEAD").trim()
    const env = { PATH: process.env.PATH ?? "" }
    try {
      const runWith = async (
        args: ReadonlyArray<string>,
        planResponse: unknown,
        receipt: unknown,
        exitCode = 0
      ) => {
        const smthrsCaptures: Array<ReadonlyArray<string>> = []
        const smthrsMonitors: Array<ReadonlyArray<string>> = []
        const smthrsMonitorEnvs: Array<Readonly<Record<string, string | undefined>>> = []
        const runner = {
          capture: (exe: string, cmdArgs: ReadonlyArray<string>, cwd: string, childEnv: Record<string, string>) => {
            if (exe === "git") return Processes.capture(exe, cmdArgs, cwd, childEnv)
            smthrsCaptures.push(cmdArgs)
            return Effect.succeed(JSON.stringify(planResponse))
          },
          monitor: (
            _exe: string,
            cmdArgs: ReadonlyArray<string>,
            _cwd: string,
            childEnv: Readonly<Record<string, string | undefined>>
          ) =>
            Effect.sync(() => {
              smthrsMonitors.push(cmdArgs)
              smthrsMonitorEnvs.push(childEnv)
              const file = cmdArgs[cmdArgs.indexOf("--results-file") + 1]!
              writeFileSync(file, JSON.stringify(receipt))
              return exitCode
            })
        }
        const code = await checkWith(runner, args, root, env)
        return { code, smthrsCaptures, smthrsMonitors, smthrsMonitorEnvs }
      }

      const row = (label: string, status: "hit" | "ran" = "hit") => ({
        label,
        status,
        key: "k",
        durationMs: 1
      })
      const onePassed = {
        ok: true,
        counts: { hit: 1, ran: 0, failed: 0, skipped: 0 },
        results: [row("//:a")]
      }
      const emptyPassed = {
        ok: true,
        counts: { hit: 0, ran: 0, failed: 0, skipped: 0 },
        results: []
      }

      // 1. Local non-predictive affected check runs smthrs once without a separate --list spawn.
      const single = await runWith(["--base", "HEAD", "--json"], { targets: [] }, { ...onePassed, selected: ["//:a"] })
      expect(single.code).toBe(0)
      expect(single.smthrsCaptures).toEqual([])
      expect(single.smthrsMonitors).toHaveLength(1)
      expect(single.smthrsMonitors[0]).toEqual(expect.arrayContaining(["affected", "ci", "//...", "--base", head]))
      expect(single.smthrsMonitorEnvs[0]?.SMITHERS_CI_RECEIPT).toBe("selection")

      // 2. Patched smthrs receipt carrying selected: [] verifies zero affected targets in one process.
      const emptySelected = await runWith(
        ["--base", "HEAD", "--json"],
        { targets: [] },
        { ...emptyPassed, selected: [] }
      )
      expect(emptySelected.code).toBe(0)
      expect(emptySelected.smthrsCaptures).toEqual([])
      expect(emptySelected.smthrsMonitors).toHaveLength(1)

      // 3. Patched receipt missing a selected target fails verification even with exit 0.
      const incompleteSelected = await runWith(
        ["--base", "HEAD", "--json"],
        { targets: [] },
        { ...onePassed, selected: ["//:a", "//:b"] }
      )
      expect(incompleteSelected.code).toBe(1)
      expect(incompleteSelected.smthrsCaptures).toEqual([])

      // 4. Malformed receipt selection is rejected instead of treated as empty.
      const unsafeSelected = await runWith(
        ["--base", "HEAD", "--json"],
        { targets: [] },
        { ...emptyPassed, selected: ["//..."] }
      )
      expect(unsafeSelected.code).toBe(4)

      const cancelled = {
        ok: false,
        counts: { hit: 0, ran: 0, failed: 0, skipped: 0, cancelled: 1 },
        results: [{ ...row("//:a"), status: "cancelled" }],
        selected: ["//:a"]
      }
      expect((await runWith(["--json"], {}, cancelled, 1)).code).toBe(1)
      expect((await runWith(["--json"], {}, { ...cancelled, ok: true })).code).toBe(4)
      expect((await runWith(["--json"], {}, { ...cancelled, counts: emptyPassed.counts })).code).toBe(4)

      // 5. Older smthrs omitting `selected` on an empty receipt falls back conservatively to --list.
      const fallbackEmpty = await runWith(["--base", "HEAD", "--json"], { targets: [] }, emptyPassed)
      expect(fallbackEmpty.code).toBe(0)
      expect(fallbackEmpty.smthrsCaptures).toHaveLength(1)
      expect(fallbackEmpty.smthrsCaptures[0]).toEqual(
        expect.arrayContaining(["affected", "ci", "//...", "--base", head, "--list", "--format", "json"])
      )

      const fallbackPartial = await runWith(
        ["--base", "HEAD", "--json"],
        { targets: [{ label: "//:a" }, { label: "//:b" }] },
        onePassed
      )
      expect(fallbackPartial.code).toBe(1)
      expect(fallbackPartial.smthrsCaptures).toHaveLength(1)

      const fallbackMismatch = await runWith(
        ["--base", "HEAD", "--json"],
        { targets: [{ label: "//:a" }] },
        emptyPassed
      )
      expect(fallbackMismatch.code).toBe(1)
      expect(fallbackMismatch.smthrsCaptures).toHaveLength(1)

      // 6. Predictive affected check reuses validated labels via `ci ...labels` instead of re-running `affected`.
      const predictive = await runWith(
        ["--base", "HEAD", "--predict", "--json"],
        { targets: [{ label: "//:a" }, { label: "//:b" }] },
        { ok: true, counts: { hit: 2, ran: 0, failed: 0, skipped: 0 }, results: [row("//:a"), row("//:b")] }
      )
      expect(predictive.code).toBe(0)
      expect(predictive.smthrsCaptures).toHaveLength(1)
      expect(predictive.smthrsMonitors[0]).toEqual(expect.arrayContaining(["ci", "//:a", "//:b"]))
      expect(predictive.smthrsMonitors[0]).not.toContain("affected")
      expect(predictive.smthrsMonitorEnvs[0]?.SMITHERS_CI_RECEIPT).toBeUndefined()

      // 7. Large validated selections fall back safely to `affected` rather than overflowing argv.
      const manyLabels = Array.from({ length: 260 }, (_, index) => `//:t${index}`)
      const largePredictive = await runWith(
        ["--base", "HEAD", "--predict", "--json"],
        { targets: manyLabels.map((label) => ({ label })) },
        {
          ok: true,
          counts: { hit: manyLabels.length, ran: 0, failed: 0, skipped: 0 },
          results: manyLabels.map((label) => row(label))
        }
      )
      expect(largePredictive.code).toBe(0)
      expect(largePredictive.smthrsCaptures).toHaveLength(1)
      expect(largePredictive.smthrsMonitors[0]).toEqual(
        expect.arrayContaining(["affected", "ci", "//...", "--base", head])
      )

      // 8. Remote affected check without predictive scoring still passes exact labels to `ci --remote`.
      const remote = await runWith(
        ["--base", "HEAD", "--remote", "pool", "--json"],
        { targets: [{ label: "//:a" }] },
        onePassed
      )
      expect(remote.code).toBe(0)
      expect(remote.smthrsCaptures).toHaveLength(1)
      expect(remote.smthrsMonitors[0]).toEqual(expect.arrayContaining(["ci", "//:a", "--remote", "pool"]))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("fuzzes partial records, duplicates and missing prerequisites against an independent oracle", () => {
    let seed = 1729
    const draw = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n
    const statuses = ["ran", "hit", "failed", "skipped", "cancelled", ""]
    for (let i = 0; i < 10000; i++) {
      const code = draw(2)
      const ok = draw(2) === 0
      const results = Array.from({ length: draw(9) }, () => ({
        label: String(draw(6)),
        status: statuses[draw(statuses.length)]!
      }))
      const required = draw(3) ? Array.from({ length: draw(4) }, () => String(draw(6))) : undefined
      const labels = results.map((row) => row.label)
      let passes = !code && ok
      for (const row of results) {
        if (!["hit", "ran"].includes(row.status) || labels.indexOf(row.label) !== labels.lastIndexOf(row.label)) {
          passes = false
        }
      }
      if (required === undefined ? !results.length : required.some((target) => !labels.includes(target))) passes = false
      expect(verified(code, { ok, results }, required)).toBe(passes)
    }
  })
})
