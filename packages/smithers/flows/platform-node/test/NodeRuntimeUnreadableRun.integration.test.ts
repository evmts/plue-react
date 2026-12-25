/**
 * A real Node host restarting over a database that holds a parked run it
 * cannot read, as after a rollback from a build that wrote a newer run state.
 *
 * The host recovers every registered flow's completions together while it
 * starts, so dying on that one run kept the host, and every flow it serves,
 * from starting at all, on each attempt.
 */
import { expect, it } from "@effect/vitest"
import { DurableDeferred, Flow, FlowRuntime } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import * as NodeRuntime from "../src/NodeRuntime.ts"

const gate = DurableDeferred.make("approval", { success: Schema.String })
const flowOf = (tag: string) =>
  Flow.make(tag, { payload: {}, success: Schema.String, body: () => Node.succeed("unused") })
const Release = flowOf("unreadable-run/release")
const Report = flowOf("unreadable-run/report")
const runs = [["release-1", Release], ["release-2", Release], ["report-1", Report]] as const

it("starts, serves its other runs, and leaves the unreadable one as it was", async () => {
  const directory = mkdtempSync(join(tmpdir(), "flows-unreadable-run-"))
  const filename = join(directory, "engine.sqlite")
  const lines: Array<string> = []
  const capture = Logger.make((entry) => {
    lines.push(JSON.stringify(Logger.formatStructured.log(entry)))
  })
  const serving = Layer.effectDiscard(
    Effect.flatMap(
      FlowRuntime.FlowRuntime,
      (runtime) =>
        Effect.forEach([Release, Report], (flow) => runtime.register(flow, () => DurableDeferred.await(gate)), {
          discard: true
        })
    )
  )
  const host = <A, E>(
    flows: Layer.Layer<never, never, FlowRuntime.FlowRuntime>,
    use: (runtime: FlowRuntime.FlowRuntime["Service"]) => Effect.Effect<A, E>
  ) =>
    Effect.runPromise(
      Effect.flatMap(FlowRuntime.FlowRuntime, use).pipe(
        Effect.provide(
          NodeRuntime.layerHost(
            {
              filename,
              workspaceRoot: directory,
              owner: { hostId: "rollback" },
              signals: [],
              isAlive: () => Effect.succeed(false)
            },
            Layer.provideMerge(flows, Layer.empty)
          )
        ),
        Effect.scoped,
        Effect.provide(Logger.layer([capture])),
        Effect.timeout("20 seconds")
      )
    )
  /** Waits until every run in `ids` has a result of this kind. */
  const settle = (runtime: FlowRuntime.FlowRuntime["Service"], ids: ReadonlyArray<string>, tag: string) =>
    Effect.forEach(runs.filter(([id]) => ids.includes(id)), ([id, flow]) =>
      runtime.poll(flow, id).pipe(
        Effect.filterOrFail((result) => Option.isSome(result) && result.value._tag === tag),
        Effect.retry(Schedule.spaced("10 millis"))
      ))
  const stored = <A>(read: (database: DatabaseSync) => A): A => {
    const database = new DatabaseSync(filename)
    try {
      return read(database)
    } finally {
      database.close()
    }
  }
  const evidence = () =>
    stored((database) => ({
      row: database.prepare("SELECT * FROM flows_runs WHERE run_id = 'release-1'").all(),
      completions: database.prepare("SELECT * FROM flows_deferred_completions WHERE execution_id = 'release-1'").all(),
      entries: database.prepare("SELECT * FROM flows_journal_events WHERE run_id = 'release-1' ORDER BY seq").all()
    }))

  try {
    await host(serving, (runtime) =>
      Effect.andThen(
        Effect.forEach(
          runs,
          ([executionId, flow]) => runtime.execute(flow, { executionId, payload: {}, discard: true })
        ),
        settle(runtime, runs.map(([id]) => id), "Suspended")
      ))
    // Someone approves all three while no worker is up.
    await host(Layer.empty, (runtime) =>
      Effect.forEach(runs, ([executionId, flow]) =>
        runtime.deferredDone(gate, {
          flowName: flow._tag,
          executionId,
          deferredName: gate.name,
          exit: Exit.succeed("approved")
        })))
    stored((database) =>
      database.exec(
        "UPDATE flows_runs SET state_json = json_set(state_json, '$.version', 2) WHERE run_id = 'release-1'"
      )
    )
    const before = evidence()
    lines.length = 0

    await host(serving, (runtime) => settle(runtime, ["release-2", "report-1"], "Complete"))

    expect(evidence()).toEqual(before)
    expect(before.completions).toHaveLength(1)
    // The operator is told which run was passed over, and at which level.
    const named = lines.filter((line) => line.includes("engine-store.recovery.unreadable-run"))
    expect(named).toHaveLength(1)
    expect(named[0]).toContain("\"level\":\"WARN\"")
    expect(named[0]).toContain("\"executionId\":\"release-1\"")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 90_000)
