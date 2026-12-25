/** What a wall time holds: the checkout and the run, and nothing only a replay does. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import type { Failure, ReplayParts } from "../../src/contract/Parts.vibe"
import type { ReplayReport } from "../../src/contract/ReplayReport.vibe"
import { compiledCaches, compiledCode, compiledSource, Options, run } from "../../src/replay/index.vibe"
import { job, linkTargets, makeEmptyDirectory, makeSmallRepository, smthrs } from "./fixture.ts"
import { unconfined } from "./place.ts"
import { parts } from "./TestParts.vibe"
import { hour, jumping, removalHold } from "./WallClock.vibe"

const created: Array<string> = []
afterAll(() => {
  for (const root of created) rmSync(root, { recursive: true, force: true })
})

const replay = (moment: "prepare" | "checkout" | "removal"): Promise<ReplayReport> => {
  const root = makeSmallRepository([job("a", "sh a.sh")])
  created.push(root)
  const chosen = parts("none") as unknown as ReplayParts<never>
  return Effect.runPromise(
    jumping(moment, run({ root, commits: 1, modes: ["normal", "fast"] }, chosen)).pipe(
      Effect.provide(NodeServices.layer)
    ) as Effect.Effect<ReplayReport, Failure>
  )
}

describe("a start of smthrs in a copy", () => {
  it(
    "keeps Node's compiled code of smthrs in the mode's cache directory, and with no jail lets smthrs keep its own as the person's smthrs does; no step sees where",
    async () => {
      const log = join(makeEmptyDirectory(), "seen")
      created.push(dirname(log))
      // A real smthrs behind a script that writes down where Node, and a smthrs run from source, were told to keep
      // compiled code. With no jail a smthrs run from source is told nothing: it keeps what it compiled of itself
      // where the person's smthrs does, and a replay does not compile it again (before, every replay did: 11 s of a
      // first run's 19 s around its steps, on the build server at load 145).
      // Only the enclosing replay should save a report for the user.
      const command = join(dirname(log), "smthrs")
      writeFileSync(
        command,
        `#!/bin/sh\necho "$NODE_COMPILE_CACHE $VIBELANG_CACHE_DIR $SMITHERS_CI_SUPPRESS_SAVED_REPORT" >> ${log}\nexec ${smthrs} "$@"\n`
      )
      chmodSync(command, 0o755)
      // The step passes only when it is not told: in the baseline, and as a target.
      const root = makeSmallRepository([
        job("a", `test -z "$NODE_COMPILE_CACHE$VIBELANG_CACHE_DIR$SMITHERS_CI_SUPPRESS_SAVED_REPORT"`)
      ])
      created.push(root)
      // The script writes outside every copy, so the runs have no jail.
      const host = Layer.succeed(Options, {
        smthrs: [command],
        reruns: 1,
        prepare: (directory: string) => Effect.sync(() => linkTargets(directory)),
        confine: unconfined
      })
      const report = await Effect.runPromise(
        run({ root, commits: 1, modes: ["normal", "fast"] }, parts("none") as unknown as ReplayParts<never>).pipe(
          Effect.provide(Layer.provideMerge(host, NodeServices.layer))
        ) as Effect.Effect<ReplayReport, Failure>
      )
      const starts = readFileSync(log, "utf8").split("\n").filter((line) => line !== "")
      // Fast mode reads the plan from the normal run record, so each mode starts smthrs exactly once.
      expect(starts.map((line) => line.split(" "))).toEqual([
        [expect.stringMatching(new RegExp(`/state/normal/${compiledCode}$`)), "", "1"],
        [expect.stringMatching(new RegExp(`/state/fast/${compiledCode}$`)), "", "1"]
      ])
      const commit = report.commits[0]
      expect(commit?.baseline).toMatchObject({ ok: true, counts: { ran: 1 } })
      expect(commit?.normal).toMatchObject({ ok: true, counts: { ran: 1 } })
      expect(commit?.fast).toMatchObject({ ok: true, counts: { ran: 1 } })
      expect(commit?.mismatches).toEqual([])
    },
    600_000
  )
})

describe("the compiled code of smthrs", () => {
  it("is kept in the mode's cache directory, and in a jail what smthrs compiled of itself too", () => {
    // In a jail `/tmp` is the mode's own and empty at every commit, and the person's compiled code cannot be written.
    expect(compiledCaches("/replay/state/normal", true)).toEqual({
      NODE_COMPILE_CACHE: `/replay/state/normal/${compiledCode}`,
      VIBELANG_CACHE_DIR: `/replay/state/normal/${compiledSource}`
    })
    expect(compiledCaches("/replay/state/normal", false)).toEqual({
      NODE_COMPILE_CACHE: `/replay/state/normal/${compiledCode}`
    })
  })
})

describe("the wall time of one commit", () => {
  it("leaves out what only a replay does to a copy before the targets run", async () => {
    // The clock jumps an hour while each mode gets its generated workspace file and the package that file imports.
    const commit = (await replay("prepare")).commits[0]
    expect(commit?.normal.wallMs).toBeGreaterThan(0)
    expect(commit?.normal.wallMs).toBeLessThan(hour)
    expect(commit?.fast?.wallMs).toBeLessThan(hour)
    expect(commit?.baseline.wallMs).toBeLessThan(hour)
  }, 600_000)

  it("does not wait for removing what a job left: a CI machine is thrown away", async () => {
    // Making the baseline job's directories ready to remove takes 30 s in total. The baseline removes
    // a job's as it ends, beside the run (the disk holds only the jobs that run at once), and its wall time does not
    // wait for it. Smithers build removes a mode's machines with a command nobody waits for (MachineExecution).
    const commit = (await replay("removal")).commits[0]
    expect(commit?.baseline.ok).toBe(true)
    expect(commit?.baseline.wallMs).toBeGreaterThan(0)
    expect(commit?.baseline.wallMs).toBeLessThan(removalHold)
  }, 600_000)

  it("holds the checkout, in the baseline and in each mode", async () => {
    // The clock jumps an hour at each checkout: one for the baseline's job, one for each mode's copy.
    const commit = (await replay("checkout")).commits[0]
    for (const wallMs of [commit?.baseline.wallMs, commit?.normal.wallMs, commit?.fast?.wallMs]) {
      expect(wallMs).toBeGreaterThanOrEqual(hour)
      expect(wallMs).toBeLessThan(2 * hour)
    }
    // Normal mode says where its time went: the checkout, then what Smithers build timed, and what is left.
    const spent = commit?.normal.parts?.ms ?? {}
    expect(spent["checkout"]).toBeGreaterThanOrEqual(hour)
    for (const part of ["start", "plan", "answer", "rest"]) expect(spent[part]).toBeGreaterThanOrEqual(0)
    expect(spent["start"]).toBeGreaterThan(0)
    const named = Object.values(spent).reduce((sum, ms) => sum + ms, 0)
    expect(Math.abs(named - (commit?.normal.wallMs ?? 0))).toBeLessThan(50)
    expect(commit?.baseline).not.toHaveProperty("parts")
  }, 600_000)
})
