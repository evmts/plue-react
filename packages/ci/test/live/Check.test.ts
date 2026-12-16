import { execFile } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { priority, verified } from "../../src/live/Selection.vibe"
import { bin, spawn } from "../cli/repo.ts"
import { makeOwnWith } from "../native/own.ts"
import { commit, git, temporary } from "../native/repo.ts"
import { readHistory, selected } from "./Boundary.vibe"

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
    for (const label of ["--help", "//...", "//pkg/...:x", "//:*", "//:x\ny", null, 1]) {
      expect(() => selected({ targets: [{ label }] })).toThrow()
    }
    expect(() => readHistory([[{ label: "x", status: "unknown" }]])).toThrow()
    expect(priority([[{ label: "x", status: "hit" }, { label: "y", status: "skipped" }]])).toEqual([])
    const failed = { label: "x", status: "failed" } as const
    expect(priority([[failed, { ...failed, label: "y" }], [failed]])).toEqual(["x", "y"])
    expect(priority([[failed], ...Array.from({ length: 20 }, () => [])])).toEqual([])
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
