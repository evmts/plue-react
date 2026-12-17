/**
 * The report of a replay that completed no commit still says why each commit was left out, and two failures of one
 * step are one entry only when they agree in exit code and in reason.
 */

import * as Schema from "effect/Schema"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { comparisonOf, observedTimings, type ReplayCommit, ReplayReport } from "../../src/contract/ReplayReport.vibe"
import { coverage, failedSteps } from "../../src/report/Format.vibe"
import { html, text } from "../../src/report/index.vibe"

const example: ReplayReport = Schema.decodeUnknownSync(ReplayReport)(
  JSON.parse(readFileSync(new URL("../fixtures/replay-report.example.json", import.meta.url), "utf8"))
)

const [green] = example.commits as [ReplayCommit, ReplayCommit]

const none: ReplayReport = {
  version: 1,
  repository: "example/repo",
  commits: [],
  baselineWallMs: 0,
  normalWallMs: 0,
  speedup: 0,
  mismatches: 0
}

describe("a report with no replayed commit", () => {
  const skipped: ReplayReport = {
    ...none,
    notReplayedCommits: [
      {
        commit: "0123456789abcdef",
        reason: "0 of 1 CI job can be reproduced on this machine\n  ci.yml:deploy  secret"
      },
      { commit: "fedcba9876543210", reason: "te\u001bst <b>" }
    ]
  }

  it("lists in the text each commit that was left out, with the first line of why", () => {
    expect(text(skipped).split("\n")).toEqual([
      "0 commits",
      "",
      "commits not replayed",
      "0123456  0 of 1 CI job can be reproduced on this machine",
      "fedcba9  te�st <b>"
    ])
  })

  it("lists them on the page, after the count", () => {
    const page = html(skipped)
    expect(page).toContain("<p class=\"summary\">0 commits</p>\n<h2>Commits not replayed</h2>")
    expect(page).toContain(
      "<tr><th scope=\"row\"><code title=\"0123456789abcdef\">0123456</code></th><td class=\"sub\">0 of 1 CI job can be reproduced on this machine</td></tr>"
    )
    expect(page).toContain("te\u001bst &lt;b&gt;")
  })

  it("says nothing of left-out commits when there is none", () => {
    for (const report of [none, { ...none, notReplayedCommits: [] }]) {
      expect(text(report)).toBe("0 commits")
      expect(html(report)).not.toContain("Commits not replayed")
    }
  })
})

describe("the failed steps of a commit", () => {
  const { fast: _fast, model: _model, skipped: _skipped, ...plain } = green
  const failed = (failures: ReadonlyArray<{ step: string; reason: string; exitCode?: number }>) => ({
    ...green.baseline,
    ok: false,
    failures
  })

  it("keeps two failures of one step with one exit code and different reasons apart", () => {
    const commit: ReplayCommit = {
      ...plain,
      baseline: failed([{ step: "build", exitCode: 1, reason: "error TS2322: not assignable" }]),
      normal: failed([{ step: "build", exitCode: 1, reason: "src/a.ts: no such file" }])
    }
    expect(failedSteps(commit).map((entry) => [entry.ways, entry.failure.reason])).toEqual([
      [["baseline"], "error TS2322: not assignable"],
      [["normal"], "src/a.ts: no such file"]
    ])
  })

  it("is one entry for the ways that failed alike, with or without an exit code", () => {
    const coded = { step: "build", exitCode: 1, reason: "error TS2322: not assignable" }
    const bare = { step: "wait", reason: "it made no progress for 10 minutes" }
    const commit: ReplayCommit = {
      ...plain,
      baseline: failed([coded, bare]),
      normal: failed([coded, bare, { ...bare, exitCode: 1 }, { ...coded, exitCode: 2 }]),
      fast: failed([coded])
    }
    expect(failedSteps(commit).map((entry) => [entry.ways, entry.failure.step, entry.failure.exitCode])).toEqual([
      [["baseline", "normal", "fast"], "build", 1],
      [["baseline", "normal"], "wait", undefined],
      [["normal"], "wait", 1],
      [["normal"], "build", 2]
    ])
  })
})

describe("paired timing summaries", () => {
  const jobs = { replayed: 1, total: 1 }
  const pair = (baseline: number, normal: number): ReplayCommit => ({
    ...green,
    jobs,
    baseline: { ...green.baseline, wallMs: baseline },
    normal: { ...green.normal, wallMs: normal }
  })
  const report = {
    ...none,
    jobs,
    commits: [pair(32000, 33000), pair(24000, 4000), pair(24000, 3000)],
    baselineWallMs: 80000,
    normalWallMs: 40000,
    speedup: 2
  }

  it("puts the median before the total and shows the slow change on the same scale", () => {
    const sample = comparisonOf(report)
    expect(coverage(report)).toBe("")
    expect(sample).toMatchObject({
      commits: 3,
      baselineMedianMs: 24000,
      normalMedianMs: 4000,
      normalSlowestMs: 33000,
      withinFiveSeconds: 2,
      slower: 1
    })
    expect(sample?.normalMeanMs).toBeCloseTo(40000 / 3)
    expect(sample?.baselineMeanMs).toBeCloseTo(80000 / 3)
    const written = text(report)
    expect(written.startsWith("Median CI time · 3 passing commits")).toBe(true)
    expect(written).toContain("Mean 26.7s → 13.3s · slowest normal 33.0s")
    expect(written).toContain("2 of 3 within 5s · 1 slower")
    expect(written).toMatch(/pass 32\.0s +pass 33\.0s .*█+.*██████████/)
    const page = html(report)
    expect(page).toContain("Median CI time · 3 passing commits")
    expect(page.match(/class="pair"/g)).toHaveLength(3)
    expect(page).toContain("class=\"fill normal\" style=\"width:12.12%\"")
    expect(page.indexOf("Median CI time")).toBeLessThan(page.indexOf("Total CI time"))
  })

  it("keeps raw times without ratios when ten measured commits lack the requested warmup", () => {
    const measured = {
      ...report,
      commits: Array.from({ length: 10 }, (_, index) => ({
        ...pair(2000, 1000),
        commit: (index + 1).toString(16).padStart(40, "0")
      })),
      baselineWallMs: 20000,
      normalWallMs: 10000,
      baselineCpuMs: 15000,
      normalCpuMs: 5000
    }
    const firstRun = { commit: "a".repeat(40), baselineMs: 500 }
    const comparison = comparisonOf(measured)
    expect(comparison?.commits).toBe(10)
    expect(comparisonOf({ ...measured, firstRun: { ...firstRun, normalMs: 0 } })).toEqual(comparison)
    for (const render of [text, html]) expect(render(measured)).toContain("2.0× faster")
    for (const missing of [{ cold: "no commit before the oldest" }, { firstRun }]) {
      const incomplete = { ...measured, ...missing, comparison }
      expect(comparisonOf(incomplete)).toBeNull()
      for (const render of [text, html]) {
        const shown = render(incomplete)
        expect(shown).toContain("Median for 10 passing commits · baseline 2.0s · normal 1.0s")
        expect(shown).toContain("15.0s of CPU time")
        expect(shown).not.toMatch(/×|faster|Median CI time/)
      }
    }
  })

  it("uses passing pairs for the totals and ratios even if saved aggregates claim a speedup", () => {
    const saved = {
      ...report,
      commits: [pair(100, 200)],
      baselineWallMs: 100,
      normalWallMs: 200,
      speedup: 10,
      speedupCommits: 1,
      comparison: comparisonOf(report)
    }
    for (const stale of [saved, { ...saved, baselineWallMs: 30000, normalWallMs: 3000 }]) {
      for (const rendered of [text(stale), html(stale)]) {
        expect(rendered).toContain("2.0× slower")
        expect(rendered).toContain("0.5×")
        expect(rendered).not.toMatch(/faster|10\.0×|30\.0s|3\.0s/)
      }
    }
  })

  it("rebuilds partial totals from the same passing pairs as the raw medians", () => {
    const saved = {
      ...report,
      commits: [pair(100, 200), pair(200, 400)],
      baselineWallMs: 30000,
      normalWallMs: 3000,
      speedup: 10,
      comparison: comparisonOf(report)
    }
    const failed = { ...green.baseline, ok: false }
    const mixed = { ...saved, commits: [...saved.commits, { ...green, jobs, baseline: failed, normal: failed }] }
    for (
      const partial of [
        { ...saved, jobs: { replayed: 1, total: 2 } },
        { ...saved, toolVersions: [{ job: "test", tool: "node", asked: "22", found: "26" }] },
        mixed,
        { ...mixed, speedupCommits: 2 }
      ]
    ) {
      expect(comparisonOf(partial)).toBeNull()
      for (const rendered of [text(partial), html(partial)]) {
        expect(rendered).toContain("Median for 2 passing commits · baseline 150ms · normal 300ms")
        expect(rendered).toContain("600ms")
        expect(rendered).not.toMatch(/×|faster|30\.0s|3\.0s|class="hero"/)
        if (partial.commits.length === 3) expect(rendered).toContain("2 of 3 commits")
      }
    }
  })

  it("omits the fast total if any passing commit lacks a fast run", () => {
    const { fast, ...first } = pair(200, 100)
    const measured = { ...first, fast: { ...fast!, wallMs: 50 } }
    const saved = { ...report, commits: [measured], fastWallMs: 9876 }
    const missing = { ...saved, commits: [measured, first] }
    for (const render of [text, html]) {
      expect(render(saved)).toContain("4.0×")
      expect(render(missing)).not.toMatch(/4\.0×|9\.9s/)
      expect(render({ ...missing, jobs: { replayed: 1, total: 2 } })).not.toMatch(/×|9\.9s/)
    }
  })

  it("suppresses all medians after a stop even when passing pairs and saved summaries exist", () => {
    const stopped = { ...report, stopped: "low disk", comparison: comparisonOf(report) }
    expect(comparisonOf(stopped)).toBeNull()
    for (const rendered of [text(stopped), html(stopped)]) {
      expect(rendered).toContain("Low disk.")
      expect(rendered).not.toMatch(/Median|×|faster/)
    }
  })

  it("shows a zero duration in the commit row without drawing a bar for it", () => {
    const page = html({ ...report, commits: [pair(40000, 0), pair(40000, 40000)] })
    expect(page).toContain(
      "<span class=\"pair\"><span class=\"fill baseline\" style=\"width:100.00%\"></span></span>"
    )
    expect(page).toContain("<td class=\"num\">40.0s</td><td class=\"num\">0ms</td>")
  })

  it("averages both middle values, excludes failed baselines and includes five seconds", () => {
    const failed = { ...green.baseline, ok: false }
    expect(observedTimings({
      ...none,
      jobs,
      commits: [pair(5000, 5000), { ...green, jobs, baseline: failed, normal: failed }, pair(10000, 5001)]
    })).toMatchObject({
      commits: 2,
      normalMedianMs: 5000.5,
      baselineMedianMs: 7500,
      withinFiveSeconds: 1,
      slower: 0
    })
  })

  it("reads older reports but cannot infer historical workflow coverage from the newest commit", () => {
    const legacy = { ...none, commits: [green, green], comparison: comparisonOf(report) }
    for (
      const saved of [
        legacy,
        { ...legacy, jobs },
        { ...legacy, jobs, commits: [green, pair(2000, 1000)] },
        { ...legacy, jobs, commits: [{ ...green, jobs: { replayed: 2, total: 2 } }] },
        { ...legacy, targets: [] }
      ]
    ) {
      const decoded = Schema.decodeUnknownSync(ReplayReport)(saved)
      expect(decoded.comparison).toEqual(legacy.comparison)
      expect(comparisonOf(decoded)).toBeNull()
      for (const rendered of [text(decoded), html(decoded)]) {
        expect(rendered).not.toContain("Median CI time")
        expect(rendered).toContain("replayed work only")
      }
    }
  })

  it("compares native targets with or without a trial and still checks reported omissions", () => {
    const native = { ...none, targets: ["//:test"], commits: [green] }
    expect(comparisonOf(native)?.commits).toBe(1)
    expect(comparisonOf({ ...native, jobs })?.commits).toBe(1)
    expect(comparisonOf({ ...native, jobs: { replayed: 1, total: 2 } })).toBeNull()
    expect(comparisonOf({ ...native, commits: [{ ...green, notReplayed: [{ job: "other", reasons: [] }] }] }))
      .toBeNull()
  })

  it("does not promote a partial, empty, or inconsistent result", () => {
    for (
      const result of [
        none,
        { ...report, stopped: "low disk" },
        { ...report, mismatches: 1 },
        { ...report, speedupCommits: 0 },
        { ...report, speedupCommits: 2 },
        { ...report, flaky: 1 },
        { ...report, asked: { jobs: ["one"], needed: [], notAsked: 2 } },
        { ...report, notReplayedCommits: [{ commit: "older", reason: "no CI" }] },
        { ...report, jobs: { replayed: 0, total: 0 } },
        { ...report, jobs: { replayed: 1, total: 2 } },
        { ...report, notRead: [{ feature: "malformed-file", detail: "test.yml" }] },
        { ...report, runnerSteps: [{ job: "one", action: "upload", why: "on runner" }] },
        { ...report, stepsLeftOut: [{ job: "one", action: "upload", why: "omitted" }] },
        { ...report, commits: [{ ...green, jobs: { replayed: 1, total: 2 } }, green] },
        {
          ...report,
          jobs: { replayed: 1, total: 1 },
          commits: [{ ...green, jobs, notReplayed: [{ job: "some-variants", reasons: [] }] }, pair(5000, 5000)]
        },
        { ...report, commits: [{ ...green, jobs, normal: { ...green.normal, ok: false } }] },
        { ...example, mismatches: 0 }
      ]
    ) {
      expect(comparisonOf(result)).toBeNull()
      expect(text(result)).not.toMatch(/Median CI time|×/)
      expect(html(result)).not.toMatch(/Median CI time|×/)
    }
  })

  it("shows raw medians before totals without a ratio when jobs, platforms and versions differ", () => {
    const partial = {
      ...report,
      jobs: { replayed: 1, total: 2 },
      commits: [pair(79000, 33000), pair(78000, 32800), pair(77000, 58500)],
      baselineWallMs: 234000,
      normalWallMs: 124300,
      speedup: 234000 / 124300,
      notReplayed: [
        { job: "codeql-analysis.yml:analyze", reasons: [] },
        { job: "tests.yml:test", reasons: [{ feature: "other-system", detail: "windows, macos" }] }
      ],
      toolVersions: [{ job: "tests.yml:test", tool: "node", asked: "22.x", found: "26.5.0" }],
      baselineCpuMs: 449000,
      normalCpuMs: 240000,
      fastCpuMs: 150000,
      fastWallMs: 93000,
      startCost: { commitMs: 78000, startMs: 4000 },
      comparison: comparisonOf(report)
    } satisfies ReplayReport
    expect(comparisonOf(partial)).toBeNull()
    for (const rendered of [text(partial), html(partial)]) {
      expect(rendered).toContain("replayed work only · 1 of 2 jobs · tool versions differ")
      expect(rendered).toContain("Median for 3 passing commits · baseline 1m 18s · normal 33.0s")
      expect(rendered).toContain("3m 54s")
      expect(rendered).toContain("2m 04s")
      expect(rendered).toContain("7m 29s of CPU time")
      expect(rendered).toContain("asks for node 22.x")
      expect(rendered).not.toMatch(/×|faster|class="hero"|Median CI time/)
    }
  })

  it("withholds ratios for differing versions, missing remote cache and skipped steps even on complete jobs", () => {
    const slower = {
      ...report,
      commits: [pair(56000, 72000), pair(60000, 75000), pair(48900, 62000)],
      baselineWallMs: 164900,
      normalWallMs: 209000,
      speedup: 164900 / 209000
    }
    const version = { ...slower, toolVersions: [{ job: "test", tool: "node", asked: "22", found: "26.5.0" }] }
    const missing = { ...slower, withheld: ["CACHE_TOKEN"] }
    for (const partial of [version, missing]) {
      expect(comparisonOf(partial)).toBeNull()
      for (const rendered of [text(partial), html(partial)]) {
        expect(rendered).toContain("Median for 3 passing commits · baseline 56.0s · normal 1m 12s")
        expect(rendered).not.toMatch(/×|class="hero"|Median CI time/)
      }
    }
    expect(text(version)).toContain("tool versions differ")
    expect(text(missing)).toContain("remote cache unavailable")
    for (const side of ["baseline", "normal"] as const) {
      const first = pair(32000, 33000)
      const skipped = { ...first, [side]: { ...first[side], counts: { ...first[side].counts, skipped: 1 } } }
      const partial = { ...report, commits: [skipped, ...report.commits.slice(1)] }
      expect(comparisonOf(partial)).toBeNull()
      for (const rendered of [text(partial), html(partial)]) {
        expect(rendered).toContain("steps skipped")
        expect(rendered).not.toContain("×")
      }
    }
    for (const rendered of [text({ ...slower, toolVersions: [], withheld: [] }), html(slower)]) {
      expect(rendered).toContain("1.3× slower")
      expect(rendered).toContain("3 slower")
    }
  })
})
