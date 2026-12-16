/**
 * The report of a replay that completed no commit still says why each commit was left out, and two failures of one
 * step are one entry only when they agree in exit code and in reason.
 */

import * as Schema from "effect/Schema"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { comparisonOf, type ReplayCommit, ReplayReport } from "../../src/contract/ReplayReport.vibe"
import { failedSteps } from "../../src/report/Format.vibe"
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

  it("shows a zero duration in the commit row without drawing a bar for it", () => {
    const page = html({ ...report, commits: [pair(40000, 0), pair(40000, 40000)] })
    expect(page).toContain(
      "<span class=\"pair\"><span class=\"fill baseline\" style=\"width:100.00%\"></span></span>"
    )
    expect(page).toContain("<td class=\"num\">40.0s</td><td class=\"num\">0ms</td>")
  })

  it("averages both middle values, excludes failed baselines and includes five seconds", () => {
    const failed = { ...green.baseline, ok: false }
    expect(comparisonOf({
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
      expect(text(result)).not.toContain("Median CI time")
      expect(html(result)).not.toContain("Median CI time")
    }
  })
})
