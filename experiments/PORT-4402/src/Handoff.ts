/**
 * Moves one run between hosts that share nothing but a way to pass a message.
 *
 *     origin                                     destination
 *     depart  -> capsule ----------------------> adopt    -> receipt "adopted"
 *     export  -> the same capsule, again ------> adopt    -> the same receipt
 *     reclaim <- receipt "declined" <----------- decline
 *
 * One rule makes it safe: a run is released in one transaction on the origin
 * before any other host can hold it, and the destination decides exactly once,
 * in its own database, whether it takes that hop. So at every instant, and
 * after a crash at any instant, at most one database will run it, and either
 * the destination has it or the origin can send it again.
 *
 * What moved is executable state, not a transcript. The destination's
 * unmodified engine resumes it as it resumes any run a stopped host released:
 * recorded steps replay, waits keep their tokens and deadlines, and a step
 * that was interrupted follows the engine's own crash policy.
 */
import { ArtifactStore } from "@smthrs/artifacts"
import { syncCrypto } from "@smthrs/crypto"
import { DurableWriter } from "@smthrs/database"
import { Ownership } from "@smthrs/run-store"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as SqlClient from "effect/sql/SqlClient"
import * as Capsule from "./Capsule.ts"
import * as Fence from "./Fence.ts"
import { HandoffError, refuse } from "./HandoffError.ts"

export interface DepartOptions {
  readonly runId: string
  /** The destination's {@link Service.address}. No other database accepts the capsule. */
  readonly to: string
  /** A name for the destination, shown wherever the origin reports the run. */
  readonly label?: string | undefined
  /** How long to wait for running steps to finish. Defaults to 30 seconds. */
  readonly within?: Duration.Input | undefined
  /**
   * What to do when a step is still running after that. `refuse` (the default)
   * leaves the run here. `interrupt` moves it anyway, and the destination
   * treats the step as one whose host crashed; a step whose repeat the engine
   * would refuse (irreversible, with no idempotency key) is never interrupted.
   */
  readonly whenBusy?: "refuse" | "interrupt" | undefined
}

export interface Departure {
  readonly runId: string
  readonly hop: number
  /** The runs of the tree, children and earlier rounds included. */
  readonly runs: number
  /** Steps that were running and will be retried by the destination. */
  readonly interrupted: number
  readonly digest: string
  readonly bytes: number
  /** Send this. It holds everything the run was given and produced, unredacted. */
  readonly capsule: string
}

export interface Receipt {
  readonly runId: string
  readonly hop: number
  readonly digest: string
  readonly state: "adopted" | "declined"
  /** False when this hop had already been decided here. */
  readonly fresh: boolean
}

export interface Whereabouts {
  readonly state: Fence.State
  readonly hop: number
  readonly peer: string | null
}

export interface Service {
  /**
   * This database's durable identity (`flows_run_source`), which names it as a
   * destination. Restoring a backup changes it, so a capsule sent to the
   * database that was lost is refused by the copy that forgot its decision.
   */
  readonly address: Effect.Effect<string, HandoffError>
  readonly depart: (options: DepartOptions) => Effect.Effect<Departure, HandoffError>
  /** The capsule of a run that already departed, byte for byte. */
  readonly export: (runId: string) => Effect.Effect<Departure, HandoffError>
  /** Takes the run. Safe to repeat: a second delivery changes nothing. */
  readonly adopt: (capsule: string, options?: {
    readonly digest?: string | undefined
    readonly from?: string | undefined
  }) => Effect.Effect<Receipt, HandoffError>
  /** Promises never to take this hop, unless it already did. */
  readonly decline: (capsule: string) => Effect.Effect<Receipt, HandoffError>
  /** Takes a declined run back. */
  readonly reclaim: (receipt: Receipt) => Effect.Effect<void, HandoffError>
  /** Where the run's last move left it; none for a run that never moved. */
  readonly whereabouts: (runId: string) => Effect.Effect<Option.Option<Whereabouts>, HandoffError>
}

export class Handoff extends Context.Service<Handoff, Service>()("port-4402/Handoff") {}

/** A crash test stops the process at a named point. Production leaves it alone. */
export const Checkpoint = Context.Reference<(point: string) => Effect.Effect<void>>("port-4402/Handoff/Checkpoint", {
  defaultValue: () => () => Effect.void
})
const at = (point: string) => Effect.flatMap(Checkpoint, (reach) => reach(point))

interface MoveRow {
  readonly run_id: string
  readonly root_id: string
  readonly hop: number | string
  readonly state: Fence.State
  readonly peer: string | null
  readonly address: string | null
  readonly digest: string | null
  readonly parked_json: string | null
}

interface RunRow {
  readonly run_id: string
  readonly status: string
  readonly heartbeat_at_ms: number | string | null
  readonly waiting_reason: string | null
  readonly waiting_wake_at_ms: number | string | null
  readonly waiting_token: string | null
  readonly waiting_request: string | null
}

const terminal: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"])
/** Reads as a wait of kind `other` in every existing listing and inspection. */
const movedReason = "moved"

export const make = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const writer = yield* DurableWriter.DurableWriter
  const artifacts = yield* Effect.serviceOption(ArtifactStore.ArtifactStore)
  const staleAfterMs = Duration.toMillis(Ownership.heartbeatStaleAfter)

  const guarded = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, HandoffError, R> =>
    Effect.mapError(effect, (cause) =>
      cause instanceof HandoffError ? cause : refuse("persistence_failed", "the database refused", cause))
  const write = <A, E, R>(effect: Effect.Effect<A, E, R>) => guarded(writer.write(effect))

  yield* write(Fence.install(sql))

  const moveOf = (runId: string) =>
    Effect.map(sql<MoveRow>`SELECT * FROM flows_run_handoffs WHERE run_id = ${runId}`, (rows) => rows[0])
  const record = (runId: string, move: Omit<MoveRow, "run_id">) =>
    Effect.gen(function*() {
      const atMs = yield* Clock.currentTimeMillis
      yield* sql`INSERT INTO flows_run_handoffs (run_id, root_id, hop, state, peer, address, digest, parked_json, at_ms)
        VALUES (${runId}, ${move.root_id}, ${move.hop}, ${move.state}, ${move.peer}, ${move.address}, ${move.digest}, ${move.parked_json}, ${atMs})
        ON CONFLICT (run_id) DO UPDATE SET root_id = excluded.root_id, hop = excluded.hop, state = excluded.state,
          peer = excluded.peer, address = excluded.address, digest = excluded.digest, parked_json = excluded.parked_json, at_ms = excluded.at_ms`
    })

  const address = guarded(Effect.map(
    sql<{ readonly source: string }>`SELECT source FROM flows_run_source WHERE singleton = 1`,
    (rows) => rows[0]!.source
  ))

  /** Steps at work in runs a live owner is driving. Waits, parked bodies and orphans are not at work. */
  const working = (runIds: ReadonlyArray<string>, nowMs: number) =>
    Effect.map(
      sql<{ readonly steps: number | string; readonly unsafe: number | string }>`
        SELECT ${sql.literal(Fence.working(sql, "r.run_id"))} AS steps,
          (SELECT count(*) FROM flows_attempts WHERE run_id = r.run_id AND state = 'running'
            AND meta_json LIKE '%"tier":"irreversible"%' AND meta_json NOT LIKE '%"keyed":true%') AS unsafe
        FROM flows_runs r WHERE ${sql.in("r.run_id", runIds)} AND r.status = 'running'
          AND r.heartbeat_at_ms >= ${nowMs - staleAfterMs}`,
      (rows) => ({
        steps: rows.reduce((sum, row) => sum + Number(row.steps), 0),
        unsafe: rows.some((row) => Number(row.unsafe) > 0)
      })
    )

  /** Releases the tree and closes this database to it, or reports what is still running. */
  const release = (options: DepartOptions, interrupt: boolean) =>
    write(Effect.gen(function*() {
      if (options.to === (yield* address)) {
        return yield* Effect.fail(refuse("wrong_destination", "the run is already here"))
      }
      const last = yield* moveOf(options.runId)
      if (last?.state === "departed") {
        return yield* Effect.fail(refuse("wrong_state", `${options.runId} already moved to ${last.peer}`))
      }
      const runIds = yield* Capsule.tree(sql, options.runId)
      const nowMs = yield* Clock.currentTimeMillis
      const { steps, unsafe } = yield* working(runIds, nowMs)
      if (steps > 0 && (!interrupt || unsafe)) return { busy: steps, unsafe }
      const bound = yield* sql`SELECT 1 AS found FROM flows_attempts
        WHERE ${sql.in("run_id", runIds)} AND meta_json LIKE '%"tier":"compensable"%' LIMIT 1`
      if (bound.length > 0) {
        return yield* Effect.fail(refuse("workspace_bound", "a compensable step of this run is undone from this host's repository"))
      }
      yield* Capsule.assertCarried(sql, runIds)
      const hop = Number(last?.hop ?? 0) + 1
      const rows = yield* sql<RunRow>`SELECT run_id, status, heartbeat_at_ms, waiting_reason, waiting_wake_at_ms,
        waiting_token, waiting_request FROM flows_runs WHERE ${sql.in("run_id", runIds)}`
      for (const row of rows) {
        // A running row is what a stopped host leaves: suspended, released, claimable at once.
        const parked = row.status === "running"
          ? { status: "suspended", waiting_reason: "released", waiting_wake_at_ms: null, waiting_token: null, waiting_request: null }
          : {
            status: row.status,
            waiting_reason: row.waiting_reason,
            waiting_wake_at_ms: row.waiting_wake_at_ms === null ? null : Number(row.waiting_wake_at_ms),
            waiting_token: row.waiting_token,
            waiting_request: row.waiting_request
          }
        yield* sql`UPDATE flows_runs SET owner_host_id = NULL, owner_pid = NULL, owner_nonce = NULL, heartbeat_at_ms = NULL,
          claim_host_id = NULL, claim_pid = NULL, claim_nonce = NULL, claimed_at_ms = NULL,
          status = ${terminal.has(row.status) ? row.status : "suspended"},
          waiting_reason = ${terminal.has(row.status) ? row.waiting_reason : movedReason},
          waiting_wake_at_ms = NULL, waiting_token = NULL, waiting_request = NULL WHERE run_id = ${row.run_id}`
        for (const id of Capsule.streamsOf([row.run_id])) {
          yield* record(id, {
            root_id: options.runId,
            hop,
            state: "departed",
            peer: options.label ?? options.to,
            address: options.to,
            digest: null,
            parked_json: id === row.run_id ? JSON.stringify(parked) : null
          })
        }
      }
      yield* sql`DELETE FROM flows_consensus_leases WHERE ${sql.in("run_id", runIds)}`
      yield* sql`DELETE FROM flows_run_departing WHERE ${sql.in("run_id", runIds)}`
      yield* at("depart:before-commit")
      return { interrupted: steps }
    }))

  const departedRuns = (runId: string) =>
    Effect.gen(function*() {
      const root = yield* moveOf(runId)
      if (root?.state !== "departed" || root.root_id !== runId) {
        return yield* Effect.fail(refuse("wrong_state", `${runId} has not departed from here`))
      }
      const rows = yield* sql<MoveRow>`SELECT * FROM flows_run_handoffs
        WHERE root_id = ${runId} AND state = 'departed' AND parked_json IS NOT NULL ORDER BY run_id`
      return {
        hop: Number(root.hop),
        to: root.address!,
        runs: new Map(rows.map((row) => [row.run_id, JSON.parse(row.parked_json!) as Capsule.Record_]))
      }
    })

  const exported = Effect.fn("Handoff.export")((runId: string) =>
    guarded(Effect.gen(function*() {
      const { hop, runs, to } = yield* departedRuns(runId)
      // The fence froze these rows, so this read needs no lock and always says the same thing.
      const capsule = yield* Capsule.read(sql, { runId, hop, to, runIds: [...runs.keys()], overlay: runs })
      const { bytes, digest, text } = yield* Capsule.encode(capsule)
      return { runId, hop, runs: runs.size, interrupted: 0, digest, bytes, capsule: text }
    }))
  )

  /** Asks the tree to stop at its next step boundary, until `untilMs`. */
  const ask = (runIds: ReadonlyArray<string>, untilMs: number) =>
    write(Effect.forEach(runIds, (runId) =>
      sql`INSERT INTO flows_run_departing (run_id, until_ms) VALUES (${runId}, ${untilMs})
        ON CONFLICT (run_id) DO UPDATE SET until_ms = excluded.until_ms`, { discard: true }))

  const depart = Effect.fn("Handoff.depart")((options: DepartOptions) =>
    guarded(Effect.gen(function*() {
      const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(options.within ?? "30 seconds")
      let asked: ReadonlyArray<string> = []
      const withdraw = Effect.suspend(() =>
        asked.length === 0 ? Effect.void : write(sql`DELETE FROM flows_run_departing WHERE ${sql.in("run_id", asked)}`))
      return yield* Effect.gen(function*() {
        while (true) {
          const late = (yield* Clock.currentTimeMillis) >= deadline
          const outcome = yield* release(options, late && options.whenBusy === "interrupt")
          if (!("busy" in outcome)) {
            yield* at("depart:after-commit")
            return { ...yield* exported(options.runId), interrupted: outcome.interrupted }
          }
          if (late) {
            return yield* Effect.fail(refuse("busy", outcome.unsafe
              ? "an irreversible step without an idempotency key is running; moving now could not tell whether it happened"
              : `${outcome.busy} step(s) still running`))
          }
          // Children started since the last pass are asked too.
          const runIds = yield* Capsule.tree(sql, options.runId)
          if (runIds.length !== asked.length) yield* ask(asked = runIds, deadline + 1000)
          yield* at("depart:asked")
          // Reads only, until nothing runs: a poll must not queue behind the engine's own writes.
          while ((yield* working(runIds, yield* Clock.currentTimeMillis)).steps > 0) {
            if ((yield* Clock.currentTimeMillis) >= deadline) break
            yield* Effect.sleep("2 millis")
          }
        }
      }).pipe(Effect.onError(() => Effect.ignore(withdraw)))
    }))
  )

  const storeFiles = (capsule: Capsule.Capsule) =>
    Effect.gen(function*() {
      if (capsule.files.length === 0) return
      if (Option.isNone(artifacts)) {
        return yield* Effect.fail(refuse("artifacts_unavailable", "the run carries files; provide an ArtifactStore"))
      }
      for (const file of capsule.files) {
        const bytes = Base64.decode(file.base64)
        const stored = Result.isSuccess(bytes)
          ? yield* artifacts.value.put(bytes.success).pipe(Effect.provideService(Digest.Digest, syncCrypto))
          : undefined
        if (stored !== file.digest) {
          return yield* Effect.fail(refuse("invalid_capsule", `file ${file.digest} does not hash to its name`))
        }
      }
    })

  /** Clears the frozen copy a returning run replaces. */
  const forget = (rootId: string) =>
    Effect.gen(function*() {
      const rows = yield* sql<MoveRow>`SELECT * FROM flows_run_handoffs WHERE root_id = ${rootId}`
      const ids = rows.map((row) => row.run_id)
      yield* sql`DELETE FROM flows_run_handoffs WHERE root_id = ${rootId}`
      let left = yield* sql<{ readonly run_id: string; readonly parent_run_id: string | null }>`
        SELECT run_id, parent_run_id FROM flows_runs WHERE ${sql.in("run_id", ids)}`
      for (const table of [...Capsule.carried].reverse()) {
        if (table.name !== "flows_runs") yield* sql`DELETE FROM ${sql(table.name)} WHERE ${sql.in(table.run, ids)}`
      }
      // Children before the parents their rows reference.
      while (left.length > 0) {
        const parents = new Set(left.map((row) => row.parent_run_id))
        const leaves = left.filter((row) => !parents.has(row.run_id))
        if (leaves.length === 0) return yield* Effect.fail(refuse("persistence_failed", "the run's lineage is cyclic"))
        yield* sql`DELETE FROM flows_runs WHERE ${sql.in("run_id", leaves.map((row) => row.run_id))}`
        left = left.filter((row) => parents.has(row.run_id))
      }
    })

  const receipt = (move: MoveRow, fresh: boolean): Receipt => ({
    runId: move.root_id,
    hop: Number(move.hop),
    digest: move.digest!,
    state: move.state === "declined" ? "declined" : "adopted",
    fresh
  })

  /** What this database already decided about the hop, or none when it is still open. */
  const decided = (capsule: Capsule.Capsule, digest: string) =>
    Effect.gen(function*() {
      if (capsule.to !== (yield* address)) {
        return yield* Effect.fail(refuse("wrong_destination", `${capsule.runId} was sent to another database`))
      }
      const last = yield* moveOf(capsule.runId)
      if (last === undefined || Number(last.hop) < capsule.hop) {
        if (last !== undefined && last.state !== "departed" && last.state !== "declined") {
          return yield* Effect.fail(refuse("wrong_state", `${capsule.runId} is already running here`))
        }
        return { last, receipt: undefined }
      }
      if (Number(last.hop) === capsule.hop && last.digest === digest) return { last, receipt: receipt(last, false) }
      return yield* Effect.fail(refuse("stale", `hop ${capsule.hop} of ${capsule.runId} is over; it is at hop ${last.hop}`))
    })

  const adopt = Effect.fn("Handoff.adopt")((text: string, options: Parameters<Service["adopt"]>[1] = {}) =>
    guarded(Effect.gen(function*() {
      const { capsule, digest, runIds } = yield* Capsule.decode(text, options.digest)
      yield* storeFiles(capsule)
      const answer = yield* write(Effect.gen(function*() {
        const open = yield* decided(capsule, digest)
        if (open.receipt !== undefined) return open.receipt
        if (open.last?.state === "departed") yield* forget(capsule.runId)
        const existing = yield* sql<{ readonly run_id: string }>`SELECT run_id FROM flows_runs WHERE ${sql.in("run_id", runIds)}`
        if (existing.length > 0) {
          return yield* Effect.fail(refuse("run_exists", `this database already holds ${existing[0]!.run_id}`))
        }
        yield* Capsule.write(sql, capsule)
        yield* at("adopt:rows-written")
        const move = { root_id: capsule.runId, hop: capsule.hop, state: "adopted", peer: options.from ?? null, address: null, digest, parked_json: null } as const
        for (const runId of runIds) yield* record(runId, move)
        return receipt({ run_id: capsule.runId, ...move }, true)
      }))
      yield* at("adopt:after-commit")
      return answer
    }))
  )

  const decline = Effect.fn("Handoff.decline")((text: string) =>
    guarded(Effect.gen(function*() {
      const { capsule, digest } = yield* Capsule.decode(text)
      return yield* write(Effect.gen(function*() {
        const open = yield* decided(capsule, digest)
        if (open.receipt !== undefined) return open.receipt
        if (open.last?.state === "departed") {
          return yield* Effect.fail(refuse("wrong_state", "a returning run cannot be declined by the host it left"))
        }
        const move = { root_id: capsule.runId, hop: capsule.hop, state: "declined", peer: null, address: null, digest, parked_json: null } as const
        yield* record(capsule.runId, move)
        return receipt({ run_id: capsule.runId, ...move }, true)
      }))
    }))
  )

  const reclaim = Effect.fn("Handoff.reclaim")((answer: Receipt) =>
    guarded(Effect.gen(function*() {
      const sent = yield* exported(answer.runId)
      if (answer.state !== "declined" || answer.hop !== sent.hop || answer.digest !== sent.digest) {
        return yield* Effect.fail(refuse("wrong_state", "only a receipt declining this very hop returns the run"))
      }
      yield* write(Effect.gen(function*() {
        const { runs } = yield* departedRuns(answer.runId)
        yield* sql`UPDATE flows_run_handoffs SET state = 'held', digest = ${answer.digest} WHERE root_id = ${answer.runId}`
        for (const [runId, parked] of runs) {
          yield* sql`UPDATE flows_runs SET status = ${parked["status"]}, waiting_reason = ${parked["waiting_reason"]},
            waiting_wake_at_ms = ${parked["waiting_wake_at_ms"]}, waiting_token = ${parked["waiting_token"]},
            waiting_request = ${parked["waiting_request"]} WHERE run_id = ${runId}`
        }
      }))
    }))
  )

  const whereabouts = (runId: string) =>
    guarded(Effect.map(moveOf(runId), (move) =>
      move === undefined ? Option.none() : Option.some({ state: move.state, hop: Number(move.hop), peer: move.peer })))

  return Handoff.of({
    address,
    depart,
    export: exported,
    adopt,
    decline,
    reclaim,
    whereabouts
  })
})

/** Needs the database the engine runs over, and its `ArtifactStore` when steps produce files. */
export const layer: Layer.Layer<Handoff, HandoffError, SqlClient.SqlClient | DurableWriter.DurableWriter> = Layer.effect(Handoff)(make)
