/**
 * What the docs promise of every replay, held for a repository's own targets:
 * real repositories with their own `WORKSPACE.ts` and `PACKAGE.ts`, the real
 * `smthrs`, and a faulty service only where a failure is needed.
 */
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import type { ReplayRequest } from "../../src/contract/Parts.vibe"
import { ReplayReport } from "../../src/contract/ReplayReport.vibe"
import { unavailable } from "../../src/select/Failure.vibe"
import { score } from "../../src/select/index.vibe"
import { modelFailingAfter, rowsOfEachCommit } from "../replay/TestParts.vibe"
import { installScript, ownFiles, smthrs } from "./own.ts"
import { linkedOwn, parityFixture, type Parts, partsFor, refused } from "./parityFixture.ts"
import { commit, git, repository } from "./repo.ts"

const { keep, replay, said } = parityFixture()
const fastSettings = { scoreCutoff: 0.5, countCutoff: 0 }

/** Three commits, each changing what one target reads. */
const threeCommits = (): { readonly root: string; readonly commits: ReadonlyArray<string> } => {
  const root = keep(repository(ownFiles()))
  const first = git(root, "rev-parse", "HEAD").trim()
  return {
    root,
    commits: [
      first,
      commit(root, "change b", { "b.sh": "# two\nexit 0\n" }),
      commit(root, "change c", { "c.sh": "# three\nexit 0\n" })
    ]
  }
}

describe("a model that stops answering at the second of three commits", { timeout: 900_000 }, () => {
  const asking: Parts = { ...partsFor("none"), rows: rowsOfEachCommit as never, score: score as never }
  const request = (root: string): ReplayRequest => ({
    root,
    commits: 3,
    modes: ["normal", "fast"],
    settings: fastSettings
  })

  it("keeps the baseline and normal mode of every commit, and the report says why fast mode has no number", async () => {
    const { commits, root } = threeCommits()
    const report = await replay(linkedOwn(request(root), asking), {}, modelFailingAfter(1) as never)

    expect(Schema.decodeUnknownSync(ReplayReport)(report)).toEqual(report)
    expect(report.commits.map((entry) => entry.commit)).toEqual(commits)
    expect(report.commits.every((entry) => entry.baseline.ok && entry.normal.ok)).toBe(true)
    expect(report.commits.every((entry) => !("fast" in entry))).toBe(true)
    expect(report.fastNotMeasured).toBe(
      unavailable({ _tag: "flows/model/ClassifierError", code: "unreachable" } as never)
    )
    expect(report).not.toHaveProperty("fastWallMs")
    expect(report).not.toHaveProperty("selection")
    expect(report.targets).toEqual(["//:a", "//:b", "//:c"])

    const at = (index: number) => `${index + 1}/3 ${commits[index]!.slice(0, 7)}`
    expect(said).toContain(`${at(0)} fast`)
    expect(said).toContain(`${at(1)} fast not measured`)
    expect(said).not.toContain(`${at(1)} fast`)
    expect(said).toContain(`${at(2)} normal`)
    expect(said).not.toContain(`${at(2)} fast`)
    expect(said).not.toContain(`${at(2)} fast not measured`)
  })

  it("keeps fast mode's numbers when the model answers every commit", async () => {
    const { root } = threeCommits()
    const report = await replay(linkedOwn(request(root), asking), {}, modelFailingAfter(10) as never)
    expect(report.fastNotMeasured).toBeUndefined()
    expect(report.commits.every((entry) => entry.fast !== undefined)).toBe(true)
    expect(report.selection).toBeDefined()
  })

  it("stays a failure when scoring fails for any other reason", async () => {
    const { root } = threeCommits()
    const failing: Parts = {
      ...partsFor("none"),
      score: () => Effect.fail({ code: "command-failed", message: "the ledger is full", part: "select" })
    }
    const failure = await refused(replay(linkedOwn(request(root), failing)))
    expect(failure).toMatchObject({ code: "command-failed", message: "the ledger is full" })
  })
})

describe("a commit fast mode cannot plan", { timeout: 900_000 }, () => {
  it("is one failed result in fast mode too, and the replay goes on", async () => {
    const { "WORKSPACE.ts": workspaceText, "PACKAGE.ts": packageText, ...before } = ownFiles()
    const root = keep(repository(before))
    commit(root, "add the workspace", { "WORKSPACE.ts": workspaceText ?? "", "PACKAGE.ts": packageText ?? "" })
    const report = await replay(
      linkedOwn({ root, commits: 2, modes: ["normal", "fast"], settings: fastSettings }, partsFor("none"))
    )
    expect(report.commits[0]?.fast).toMatchObject({ ok: false, counts: { hit: 0, ran: 0, failed: 1, skipped: 0 } })
    expect(report.commits[1]?.fast?.counts).toEqual({ hit: 0, ran: 1, failed: 0, skipped: 2 })
    expect(report.mismatches).toBe(0)
  })

  it("is one failed result in fast mode when it cannot be installed", async () => {
    const root = keep(repository({ ...ownFiles(), "tools/install.mjs": "process.exit(1)\n" }))
    commit(root, "fix the install", { "tools/install.mjs": installScript(smthrs) })
    const report = await replay(
      linkedOwn({ root, commits: 2, modes: ["fast"], settings: fastSettings }, partsFor("none"))
    )
    expect(report.commits[0]?.fast).toMatchObject({ ok: false, counts: { hit: 0, ran: 0, failed: 1, skipped: 0 } })
    expect(report.mismatches).toBe(0)
  })
})
