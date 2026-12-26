/** Two ordinary hosts: the published engine over its own database, and the handoff beside it. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as NodePath from "@effect/platform-node/NodePath"
import { ArtifactStore } from "@smthrs/artifacts"
import { DurableWriter } from "@smthrs/database"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import { EngineStore, RunInspection, StepBoundary, WorkspaceSandbox } from "@smthrs/engine-store"
import { Action, FlowRuntime, WaitFor } from "@smthrs/flow"
import { HostLiveness, NodeRuntime, TestNodeRuntime } from "@smthrs/platform-node"
import * as AtomicFileSystem from "@smthrs/platform-node/AtomicFileSystem"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Option from "effect/Option"
import * as SqlClient from "effect/sql/SqlClient"
import { mkdirSync } from "node:fs"
import * as Handoff from "../../src/Handoff.ts"
import type { HandoffError } from "../../src/HandoffError.ts"
import * as Release from "./release.ts"

export interface Site {
  /** Shared by both hosts only for the effects log, which stands in for the outside world. */
  readonly directory: string
  /** Everything else is this host's alone, under `directory/name`. */
  readonly name: string
  readonly stepMs?: number
  readonly token?: string
  /** A PostgreSQL URL or a SQLite file; its own file under `directory/name` otherwise. */
  readonly filename?: string
  /** Reuses other runs' sealed results. */
  readonly shareSteps?: boolean
}
const home = (site: Site) => {
  mkdirSync(`${site.directory}/${site.name}/workspace`, { recursive: true })
  return `${site.directory}/${site.name}`
}
export const database = (site: Site) => site.filename ?? `${home(site)}/runs.db`
export const effects = (site: Site) => `${site.directory}/effects.log`
const workspace = (site: Site) => `${home(site)}/workspace`
/** Where `NodeRuntime` keeps the files of a database beside it. */
const artifacts = (site: Site) =>
  ArtifactStore.layerFileSystem({ directory: `${home(site)}/objects` }).pipe(
    Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, AtomicFileSystem.layer, NodePath.layer))
  )

/** The current engine, composed as `TestNodeRuntime.durableEngine` composes it, plus a file store. */
export const engine = (site: Site) =>
  Release.registrations({ host: site.name, effects: effects(site), stepMs: site.stepMs ?? 20, token: site.token, workspace: workspace(site) }).pipe(
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(NodeRuntime.layer(
      {
        filename: database(site),
        workspaceRoot: workspace(site),
        owner: { hostId: site.name },
        isAlive: HostLiveness.sameHostPidProbe,
        ...(site.shareSteps ? { cacheEnvironment: { layers: [], capabilities: {} } } : {})
      },
      StepBoundary.layer,
      WorkspaceSandbox.layerFileSystem(),
      Layer.empty
    )),
    Layer.provideMerge(TestNodeRuntime.stubJj),
    Layer.provideMerge(artifacts(site)),
    Layer.provideMerge(Logger.layer([]))
  )

/** The handoff on its own connection, as a command beside a running engine has it. */
export const handoff = (site: Site) =>
  Layer.merge(Handoff.layer, RunInspection.layer).pipe(
    Layer.provideMerge(DurableWriter.layer()),
    Layer.provideMerge(NodeDatabase.layer({ filename: database(site) })),
    Layer.provideMerge(artifacts(site))
  )

/** Any fixture flow. The engine layer registers them all, so their requirements are met. */
export type Runnable = typeof Release.Gated | typeof Release.Release | typeof Release.Timed | typeof Release.Packaged | typeof Release.Migrated | typeof Release.Parent | typeof Release.Relay | typeof Release.Lanes | typeof Release.Listening

/** A running host: what its owner can ask of it, until it is closed. */
export const open = (site: Site, options: { readonly engine: boolean } = { engine: true }) => {
  const engineRuntime = ManagedRuntime.make(engine(site))
  const moveRuntime = ManagedRuntime.make(handoff(site))
  // The engine creates the tables the fence guards.
  const moving = options.engine ? engineRuntime.context().then(() => moveRuntime) : Promise.resolve(moveRuntime)
  return {
    site,
    /** Starts or resumes the run, and answers what the caller finally sees. */
    execute: (flow: Runnable, runId: string, input = "v1") =>
      engineRuntime.runPromiseExit((flow as typeof Release.Gated).execute({ input }, { executionId: runId })),
    /** Drives the run for one budgeted slice, as a hosted worker does. */
    slice: (flow: Runnable, runId: string, budgetMs: number) =>
      engineRuntime.runPromise(Effect.flatMap(EngineStore.Driver, (driver) =>
        driver.drive(flow, { executionId: runId, payload: { input: "v1" }, budgetMs }))),
    approve: (flow: Runnable, runId: string, name = "approve") =>
      engineRuntime.runPromiseExit(Effect.flatMap(FlowRuntime.FlowRuntime, (runtime) =>
        runtime.deferredDone(WaitFor.deferred(name), {
          flowName: flow._tag,
          executionId: runId,
          deferredName: WaitFor.deferred(name).name,
          exit: Exit.succeed("yes")
        }))),
    inspect: async (runId: string) => (await moving).runPromise(Effect.flatMap(RunInspection.RunInspection, (runs) => runs.inspect(runId))),
    /** One handoff operation, on the handoff's own connection. */
    move: async <A, E>(use: (service: Handoff.Service) => Effect.Effect<A, E>) =>
      (await moving).runPromise(Effect.flatMap(Handoff.Handoff, use)),
    refused: async <A>(use: (service: Handoff.Service) => Effect.Effect<A, HandoffError>) =>
      (await moving).runPromise(Effect.flatMap(Handoff.Handoff, use).pipe(
        Effect.match({ onFailure: (error): string => error.code, onSuccess: () => "accepted" })
      )),
    /** Who may run it according to this database: nobody has the row, it left, or it is here. */
    holds: async (runId: string) =>
      (await moving).runPromise(Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        const rows = yield* sql`SELECT 1 FROM flows_runs WHERE run_id = ${runId}`
        const move = yield* (yield* Handoff.Handoff).whereabouts(runId)
        return rows.length === 1 && !(Option.isSome(move) && move.value.state === "departed")
      })),
    query: async <Row extends object>(statement: string) =>
      (await moving).runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<Row>(statement))),
    close: async () => {
      await moveRuntime.dispose()
      await engineRuntime.dispose()
    }
  }
}
export type Host = ReturnType<typeof open>

export const until = async (what: string, ready: () => boolean | Promise<boolean>, withinMs = 20_000) => {
  for (const deadline = Date.now() + withinMs; !(await ready());) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 3))
  }
}

/** Waits until the run is parked on a person or a timer. */
export const parked = (host: Host, runId: string, reason = "event") =>
  until(`${runId} to park`, async () =>
    (await host.query(`SELECT 1 FROM flows_runs WHERE run_id = '${runId}' AND status = 'suspended' AND waiting_reason = '${reason}'`)).length === 1)
