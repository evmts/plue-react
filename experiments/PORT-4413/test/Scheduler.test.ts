/** The shipped `PlanScheduler`, unchanged, over the recording store. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as PlanScheduler from "@smthrs/engine-store/PlanScheduler"
import * as StepBoundary from "@smthrs/engine-store/StepBoundary"
import * as TestStores from "@smthrs/engine-store/test/TestStores"
import { Jj } from "@smthrs/kernel"
import * as Plan from "@smthrs/plan/Plan"
import { RunStore } from "@smthrs/run-store"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { expect, it } from "vitest"
import * as Migrations from "../src/Migrations.ts"
import * as PlanHistory from "../src/PlanHistory.ts"
import { compile, draft, shortRuns } from "./Harness.ts"

const owner = { hostId: "history-host", pid: 1, nonce: "history-process" }

const workspace = Layer.succeed(
  Jj.Jj,
  Jj.make({
    snapshot: () => Effect.succeed({ commitId: "snapshot" as never, changeId: "snapshot" as never }),
    restore: () => Effect.void,
    diff: () => Effect.succeed(""),
    workspaceAdd: () => Effect.void,
    workspaceForget: () => Effect.void,
    status: () => Effect.succeed("")
  })
)

/** The engine's own stores, with `PlanStore` replaced by the recording one. */
const stores = PlanHistory.layerRecording.pipe(
  Layer.provideMerge(PlanHistory.layer),
  Layer.provideMerge(Migrations.layer),
  Layer.provideMerge(TestStores.layerAt(":memory:")),
  Layer.provideMerge(NodeCrypto.layer)
)

const activate = (runId: string) =>
  Effect.gen(function*() {
    const runs = yield* RunStore.RunStore
    yield* runs.create(runId, "{}")
    const { heartbeatAtMs, owner: held, status } = yield* runs.get(runId)
    const seen = { status, owner: held, heartbeatAtMs }
    const claim = yield* runs.claim(runId, seen, owner, 1)
    if (claim._tag !== "Claimed") return yield* Effect.die(new Error("the test lost its claim"))
    yield* runs.activate(runId, owner, claim.claimedAtMs, seen)
  })

it("records two runs of a flow, the second grown before it ran, and explains both changes", async () => {
  const executor: PlanScheduler.Executor = { execute: ({ node }) => Effect.succeed({ out: node.id }) }
  const revision = (body: string) => [
    { id: "research" },
    { id: "fix", from: ["research"], body },
    { id: "test", from: ["fix"] }
  ]
  const outcome = await Effect.runPromise(
    Effect.gen(function*() {
      const history = yield* PlanHistory.PlanHistory
      const drive = (runId: string) => PlanScheduler.make({ runId, owner, sourceId: runId })
      yield* activate("run-1")
      yield* activate("run-2")
      const first = yield* compile("plan-1", revision("v1"))
      yield* drive("run-1").record(first)
      const before = yield* drive("run-1").run(first)
      const base = yield* compile("plan-2", revision("v2"))
      const grown = yield* Plan.append(base, [draft({ id: "retry", from: ["test"] })])
      yield* drive("run-2").record(base)
      yield* drive("run-2").append(grown)
      const after = yield* drive("run-2").run(grown)
      const versions = yield* history.versions("example/Build")
      return {
        reports: [before, after],
        versions,
        approved: yield* history.compare(versions[2]!.receipt, versions[1]!.receipt),
        growth: yield* history.compare(versions[1]!.receipt, versions[0]!.receipt)
      }
    }).pipe(
      Effect.provide(Layer.mergeAll(
        StepBoundary.layerTest(),
        workspace,
        PlanScheduler.layerExecutor(executor)
      )),
      Effect.provide(stores),
      shortRuns,
      Effect.scoped
    )
  )
  expect(outcome.reports.map((report) => report.settlements.map(({ nodeId, outcome }) => [nodeId, outcome]))).toEqual([
    [["research", "built"], ["fix", "built"], ["test", "built"]],
    // `test` cascaded in the plan, yet its new input came out equal, so the
    // scheduler served it. A cascaded step may run again; it need not.
    [["research", "clean"], ["fix", "built"], ["test", "clean"], ["retry", "built"]]
  ])
  expect(outcome.versions.map(({ generation, planId }) => [planId, generation])).toEqual([
    ["plan-2", 1],
    ["plan-2", 0],
    ["plan-1", 0]
  ])
  expect(outcome.versions[0]!.digest).toBe(outcome.reports[1]!.digest)
  expect(outcome.approved).toMatchObject({ edited: [{ id: "fix" }], cascaded: [{ id: "test" }], added: [], unchanged: 1 })
  expect(outcome.growth).toMatchObject({ added: ["retry"], edited: [], cascaded: [], unchanged: 3 })
})
