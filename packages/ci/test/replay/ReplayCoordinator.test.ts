import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as Ref from "effect/Ref"
import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { Options, Progress, run } from "../../src/replay/index.vibe"
import { afterCoordinatorLoss, plannerDirectory } from "../../src/replay/Replay.vibe"
import { tableFor, watchFor } from "../../src/replay/Stall.vibe"
import { commit, remove, temporary } from "../cli/repo.ts"
import { job, linkTargets, makeSmallRepository } from "./fixture.ts"
import { unconfined } from "./place.ts"
import { smallDisk } from "./SmallDisk.vibe"
import { parts } from "./TestParts.vibe"

const cli = fileURLToPath(new URL("../../../smithers/bin/smithers.mjs", import.meta.url))

it("gives the planner its mounted path on Linux and its private directory on macOS", () => {
  const machines = "/work/machines"
  const planner = "/work/planner-machines"
  expect(plannerDirectory({}, machines, planner)).toBe(machines)
  expect(plannerDirectory({ mac: ["/work/declared"] }, machines, planner)).toBe(planner)
})

it("retries a lost coordinator only before the replay has declared a stall", async () => {
  const watch = await Effect.runPromise(watchFor(1, tableFor()))
  const retry = Effect.succeed({ exitCode: 0, text: "completed" })
  expect(await Effect.runPromise(afterCoordinatorLoss(watch, retry))).toEqual({ exitCode: 0, text: "completed" })
  expect(await Effect.runPromise(Effect.flip(afterCoordinatorLoss(watch, retry, true))))
    .toMatchObject({ code: "command-failed", message: expect.stringContaining("interrupted after dispatch") })
  await Effect.runPromise(Ref.set(watch.stalled, true))
  const repeated = Effect.fail(new Error("a stalled target must not run again"))
  expect(await Effect.runPromise(afterCoordinatorLoss(watch, repeated))).toEqual({ exitCode: 124, text: "" })
})

it("rejects a generated declaration changed during preparation before starting a coordinator", async ({ onTestFinished }) => {
  const root = makeSmallRepository([job("check", "sh a.sh")])
  onTestFinished(() => remove(root))
  const failure = await Effect.runPromise(
    run({ root, commits: 1, modes: ["normal"] }, parts("none")).pipe(
      Effect.provideService(Options, {
        smthrs: [process.execPath, cli],
        reruns: 0,
        prepare: (directory) =>
          Effect.sync(() => {
            linkTargets(directory)
            // Even a valid declaration with a trailing newline differs from the one the replay checked.
            appendFileSync(join(directory, "WORKSPACE.smithers"), "\n")
          })
      }),
      Effect.provide(smallDisk(10_000_000_000, () => false)),
      Effect.provide(NodeServices.layer),
      Effect.flip
    )
  )
  expect(failure).toMatchObject({
    code: "invalid-document",
    message: "the generated declaration changed before execution"
  })
})

it(
  "streams each finished commit in report order with both the baseline and normal verdicts",
  async ({ onTestFinished }) => {
    const root = makeSmallRepository([job("check", "sh a.sh")])
    const output = temporary("replay-progress")
    onTestFinished(() => {
      remove(root)
      remove(output)
    })
    commit(root, "change the check", { "a.sh": "echo changed\n" })
    const stream = join(output, "commits.jsonl")
    const report = await Effect.runPromise(
      run({ root, commits: 2, modes: ["normal"] }, parts("none")).pipe(
        Effect.provideService(Options, {
          smthrs: [process.execPath, cli],
          reruns: 0,
          // The target itself uses Seatbelt. macOS refuses a second sandbox inside the replay.
          ...(process.platform === "darwin" ? { confine: unconfined } : {}),
          prepare: (directory) => Effect.sync(() => linkTargets(directory))
        }),
        Effect.provideService(Progress, {
          say: () => Effect.void,
          completed: (pair) => Effect.sync(() => appendFileSync(stream, JSON.stringify(pair) + "\n"))
        }),
        Effect.provide(smallDisk(10_000_000_000, () => false)),
        Effect.provide(NodeServices.layer)
      )
    )
    const commits = readFileSync(stream, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    expect(commits).toHaveLength(2)
    expect(commits).toEqual(report.commits)
    expect(commits.map(({ baseline, normal }) => [baseline.ok, normal.ok])).toEqual([[true, true], [true, true]])
  },
  540_000
)
