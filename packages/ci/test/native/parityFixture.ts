import * as NodeServices from "@effect/platform-node/NodeServices"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { rmSync } from "node:fs"
import { afterAll, beforeEach } from "vitest"
import type { Failure, ReplayParts, ReplayRequest } from "../../src/contract/Parts.vibe"
import type { ReplayReport } from "../../src/contract/ReplayReport.vibe"
import { read } from "../../src/inventory/index.vibe"
import { type Host, own } from "../../src/native/index.vibe"
import { Options, type Probe, Progress } from "../../src/replay/index.vibe"
import { linkedPlannerEnv, smthrs } from "./own.ts"
import { rows, scoreKeeping } from "./support.vibe"

export type Parts = ReplayParts<Host>

const never = () => Effect.fail({ code: "invalid-document", message: "nothing may be generated", part: "generate" })
export const partsFor = (first: string): Parts => ({
  read,
  files: never as never,
  rows,
  score: scoreKeeping("//:c", first)
})

interface Machine {
  readonly confine?: () => Probe
  readonly stepTimeout?: Duration.Input
}

export const ownOf = (request: ReplayRequest, parts: Parts, file = "WORKSPACE.ts") =>
  own(request, parts, file) as unknown as Effect.Effect<ReplayReport, Failure, never>

export const linkedOwn = (...args: Parameters<typeof ownOf>) =>
  ownOf(...args).pipe(
    Effect.updateService(Options, (options) => ({ ...options, environment: linkedPlannerEnv(process.env) }))
  )

export const refused = (attempt: Promise<unknown>): Promise<Failure> =>
  attempt.then(
    () => {
      throw new Error("the replay succeeded")
    },
    (cause: Failure) => JSON.parse(JSON.stringify(cause)) as Failure
  )

export const allPass = { hit: 0, ran: 3, failed: 0, skipped: 0 }

// Vitest can run these suites in parallel. Keep temporary repositories
// and progress local to each suite even when a worker is reused.
export const parityFixture = () => {
  const made: Array<string> = []
  const keep = (root: string): string => {
    made.push(root)
    return root
  }
  afterAll(() => made.forEach((root) => rmSync(root, { recursive: true, force: true })))

  const said: Array<string> = []
  beforeEach(() => {
    said.length = 0
  })

  const hostWith = (machine: Machine) =>
    Layer.mergeAll(
      Layer.succeed(Options, { smthrs: [smthrs], reruns: 1, prepare: () => Effect.void, ...machine }),
      Layer.succeed(Progress, { say: (line) => Effect.sync(() => void said.push(line)) })
    )

  const replay = (
    work: Effect.Effect<ReplayReport, Failure, never>,
    machine: Machine = {},
    extra: Layer.Layer<never> = Layer.empty
  ): Promise<ReplayReport> =>
    Effect.runPromise(
      Effect.provide(
        work,
        Layer.provideMerge(Layer.merge(hostWith(machine), extra), NodeServices.layer)
      ) as Effect.Effect<
        ReplayReport,
        Failure
      >
    )

  return { keep, replay, said }
}
