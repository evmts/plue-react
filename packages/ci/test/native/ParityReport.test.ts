import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import type { Failure } from "../../src/contract/Parts.vibe"
import type { ReplayReport } from "../../src/contract/ReplayReport.vibe"
import { hour, jumping } from "../replay/WallClock.vibe"
import { makeOwnWith, ownFiles, smthrs } from "./own.ts"
import { linkedOwn, parityFixture, partsFor } from "./parityFixture.ts"
import { commit, repository } from "./repo.ts"

const { keep, replay } = parityFixture()

describe("what a report of a repository's own targets says", { timeout: 900_000 }, () => {
  it("gives the speedup over the commits whose baseline passed", async () => {
    const root = keep(repository(ownFiles()))
    commit(root, "break a", { "a.sh": "exit 1\n" })
    commit(root, "fix a", { "a.sh": "exit 0\n" })
    const report = await replay(linkedOwn({ root, commits: 3, modes: ["normal"] }, partsFor("none")))
    expect(report.commits.map((entry) => entry.baseline.ok)).toEqual([true, false, true])
    expect(report.speedupCommits).toBe(2)
    const passed = report.commits.filter((entry) => entry.baseline.ok)
    expect(report.baselineWallMs).toBe(passed.reduce((total, entry) => total + entry.baseline.wallMs, 0))
    expect(report.normalWallMs).toBe(passed.reduce((total, entry) => total + entry.normal.wallMs, 0))
    expect(report.commits[1]?.baseline.failures?.[0]).toMatchObject({ step: "//:a", exitCode: 1 })
  })

  it("holds the checkout in the wall time of the baseline and of each mode", async () => {
    const root = keep(makeOwnWith(smthrs))
    const report = await Effect.runPromise(
      Effect.provide(
        jumping("checkout", linkedOwn({ root, commits: 1, modes: ["normal", "fast"] }, partsFor("none"))),
        NodeServices.layer
      ) as Effect.Effect<ReplayReport, Failure>
    )
    const entry = report.commits[0]
    for (const wallMs of [entry?.baseline.wallMs, entry?.normal.wallMs, entry?.fast?.wallMs]) {
      expect(wallMs).toBeGreaterThanOrEqual(hour)
      expect(wallMs).toBeLessThan(2 * hour)
    }
  })
})
