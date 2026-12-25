/**
 * Candidate C: a flow tree without a shared database.
 *
 * Every execution lineage has its own object and its own embedded store. A
 * parent's store holds a `pending` row for each child it admitted, exactly as
 * the engine writes it; this module never lets that row run. It asks the
 * child's object to run the child, and the child's object answers with how the
 * child settled. Both messages are durable, idempotent and sent until they are
 * acknowledged:
 *
 * - `Ask`, parent to child: run this intent under this authority, or cancel it.
 *   The parent's `pending` row is the outbox: the host offers it again at every
 *   alarm until `federation_asked` says it was acknowledged.
 * - `Answer`, child to parent: the lineage's settled rounds. The object's
 *   durable `settled` handler is the outbox, `federation_inbox` the inbox.
 *
 * The engine is not changed or bypassed: `ExecutionObject` still drives,
 * parks, retries and cancels, and applying an answer is one guarded settlement
 * of the child's row followed by the engine's own announcement to its parents.
 *
 * Nothing here imports a platform module. A host supplies a transactional
 * key-value store with SQL, one alarm, and a way to call an object by name.
 */
import * as Capability from "@smthrs/capability/Capability"
import { EngineStore, RunState } from "@smthrs/engine-store"
import { Flow } from "@smthrs/flow"
import { ExecutionObject, ObjectDatabase } from "@smthrs/platform-cloudflare"
import { type Ownership, RunStore } from "@smthrs/run-store"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as SqlClient from "effect/sql/SqlClient"
import { type RawOperations, type RawStorage, rows, storageOf } from "./storage.ts"

/** Authority in its transported form: groups of pattern text, where a group nobody can parse denies. */
type Ceilings = ReadonlyArray<ReadonlyArray<string>>

/** Run this execution, or cancel it. Sending it twice is the same as sending it once. */
export interface Ask {
  readonly intent: ExecutionObject.Intent
  /** The authority the parent admitted the child under. */
  readonly ceilings: Ceilings
  /** The object to answer; absent for a run nobody waits on. */
  readonly caller?: string | undefined
  readonly cancelled: boolean
}

/** One settled round of a lineage, as its own store holds it. */
export interface Round {
  readonly runId: string
  readonly ordinal: number
  readonly status: RunStore.RunStatus
  readonly state: string | null
}

/** How a child's lineage settled: its first round and, when it handed off, its last. */
export interface Answer {
  readonly child: string
  readonly rounds: ReadonlyArray<Round>
}

/** Calls another object by name. A failure is retried; a repeat is harmless. */
export interface Peers {
  readonly ask: (object: string, ask: Ask) => Effect.Effect<void, Error>
  readonly answer: (object: string, answer: Answer) => Effect.Effect<void, Error>
}

/** Switches the negative controls use to break the protocol on purpose. */
export interface Sabotage {
  /** Accept answers and never apply them. */
  readonly ignoreAnswers?: boolean
}

interface Mirror {
  readonly run_id: string
  readonly status: RunStore.RunStatus
  readonly state_json: string
  readonly cancel_requested_at_ms: number | null
  readonly lineage_id: string | null
  readonly round_ordinal: number | null
}

const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(RunState.RunState))
const encodeState = Schema.encodeEffect(Schema.fromJsonString(RunState.RunState))

const schema = [
  `CREATE TABLE IF NOT EXISTS federation_asked (child TEXT PRIMARY KEY, cancelled INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS federation_inbox (child TEXT PRIMARY KEY, answer TEXT NOT NULL, applied INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS federation_callers (object TEXT PRIMARY KEY, answered INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS federation_self (id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT NOT NULL, ceilings TEXT NOT NULL)`
]

/** The object that holds an execution: its lineage's first round names it. */
const objectOf = (row: Pick<Mirror, "run_id" | "lineage_id">): string => row.lineage_id ?? row.run_id

/**
 * The handlers of one federated execution object.
 *
 * `runtime` builds the engine over the `SqlClient` it is provided, which is
 * always this object's own store.
 */
export const make = (raw: RawStorage, options: {
  readonly flows: ReadonlyArray<Flow.Any>
  readonly runtime: (
    intent: ExecutionObject.Intent
  ) => Layer.Layer<ExecutionObject.Services, unknown, SqlClient.SqlClient>
  /** Mints this incarnation's owner, as the runtime does for the runs it drives. */
  readonly owner: Effect.Effect<Ownership.OwnerId>
  readonly peers: Peers
  readonly driveBudgetMs?: number | undefined
  readonly sabotage?: () => Sabotage
}) => {
  for (const statement of schema) raw.sql.exec(statement)
  const storage = storageOf(raw)
  const run = (id: string): Mirror | undefined =>
    rows<Mirror>(
      raw,
      `SELECT run_id, status, state_json, cancel_requested_at_ms, lineage_id, round_ordinal FROM flows_runs WHERE run_id = ?`,
      id
    )[0]

  /** Whether an admission is a later round of a lineage, which stays in its lineage's object. */
  const isLaterRound = (id: string): boolean => (run(id)?.round_ordinal ?? 0) > 0

  /** Sends a child's object what this store holds about the child, unless it already has it. */
  const ask = (intent: ExecutionObject.Intent): Effect.Effect<void, Error | Schema.SchemaError> =>
    Effect.gen(function*() {
      const child = run(intent.executionId)
      if (child === undefined || (child.round_ordinal ?? 0) > 0) return
      const cancelled = child.cancel_requested_at_ms !== null
      const sent = rows<{ cancelled: number }>(raw, `SELECT cancelled FROM federation_asked WHERE child = ?`, child.run_id)[0]
      if (sent !== undefined && (sent.cancelled === 1 || !cancelled)) return
      const state = yield* decodeState(child.state_json)
      const parent = state.parentExecutionId === undefined ? undefined : run(state.parentExecutionId)
      yield* options.peers.ask(child.run_id, {
        intent: {
          ...intent,
          ...(state.origin === undefined ? {} : { origin: { door: state.origin.door, actor: state.origin.actor } })
        },
        ceilings: (state.capabilityCeilings ?? []).map((group) => group.map(Capability.format)),
        caller: parent === undefined ? undefined : objectOf(parent),
        cancelled
      })
      raw.sql.exec(
        `INSERT INTO federation_asked (child, cancelled) VALUES (?, ?)
         ON CONFLICT (child) DO UPDATE SET cancelled = max(cancelled, excluded.cancelled)`,
        child.run_id,
        cancelled ? 1 : 0
      )
    })

  /** Tells every caller that has not heard yet how this object's lineage settled. */
  const answerCallers = (executionId: string): Effect.Effect<void, Error> =>
    Effect.gen(function*() {
      const waiting = rows<{ object: string }>(raw, `SELECT object FROM federation_callers WHERE answered = 0`)
      if (waiting.length === 0) return
      const last = run(executionId)
      const child = last === undefined ? executionId : objectOf(last)
      const first = run(child)
      // A lineage cancelled before it was admitted has no row: it settled cancelled. So does one whose payload the
      // deployed flow no longer decodes, which a finished protocol should report as a failure instead.
      const settled = first === undefined || last === undefined
        ? [{ runId: child, ordinal: 0, status: "cancelled" as const, state: null }]
        : (first.run_id === last.run_id ? [first] : [first, last]).map((row) => ({
          runId: row.run_id,
          ordinal: row.round_ordinal ?? 0,
          status: row.status,
          state: row.state_json
        }))
      yield* Effect.forEach(
        waiting,
        ({ object }) =>
          options.peers.answer(object, { child, rounds: settled }).pipe(
            Effect.andThen(Effect.sync(() => {
              raw.sql.exec(`UPDATE federation_callers SET answered = 1 WHERE object = ?`, object)
            }))
          ),
        { concurrency: 8, discard: true }
      )
    })

  const unapplied = () =>
    rows<{ answer: string }>(raw, `SELECT answer FROM federation_inbox WHERE applied = 0 ORDER BY child`)
      .map((row) => JSON.parse(row.answer) as Answer)

  /** Settles a child's row as its own object settled it, through the store's own guarded transitions. */
  const settle = (answer: Answer) =>
    Effect.gen(function*() {
      const store = yield* RunStore.RunStore
      const owner = yield* options.owner
      for (const round of answer.rounds) {
        const settled = round.state === null ? undefined : yield* decodeState(round.state)
        const known = run(round.runId)
        if (known === undefined) {
          // A later round the parent never saw: it joins the lineage of the child the parent admitted.
          yield* store.create(round.runId, round.state!, {
            parentRunId: answer.child,
            lineageId: answer.child,
            roundOrdinal: round.ordinal
          })
        }
        const row = yield* store.get(round.runId)
        if (RunStore.isTerminalRunStatus(row.status)) continue
        // The parent's own record of what it admitted, with only the settlement taken from the child.
        const state = yield* encodeState({
          ...(yield* decodeState(row.stateJson)),
          ...(settled?.result === undefined ? {} : { result: settled.result }),
          ...(settled?.failure === undefined ? {} : { failure: settled.failure }),
          ...(settled?.failureSites === undefined ? {} : { failureSites: settled.failureSites })
        })
        const now = Math.floor(yield* Clock.currentTimeMillis)
        const claimed = yield* store.claimAndOwn(round.runId, row, owner, now)
        if (claimed._tag !== "Activated") return yield* Effect.die(new Error(`answer not claimed: ${claimed._tag}`))
        const moved = yield* store.transitionOwned(round.runId, owner, round.status, state)
        if (moved._tag !== "Transitioned") return yield* Effect.die(new Error(`answer not applied: ${moved._tag}`))
      }
    })

  /**
   * Applies every answer waiting in the inbox before the run is driven: the
   * children's rows settle in one transaction, then the engine announces each
   * settlement to the parents it recorded, which makes them due. A reset
   * anywhere in between repeats an announcement, which the engine deduplicates.
   */
  const apply = Effect.gen(function*() {
    const answers = options.sabotage?.().ignoreAnswers === true ? [] : unapplied()
    if (answers.length === 0) return
    const sql = yield* SqlClient.SqlClient
    yield* sql.withTransaction(Effect.forEach(answers, settle, { discard: true }))
    for (const answer of answers) {
      const last = answer.rounds[answer.rounds.length - 1]!
      const state = yield* decodeState(run(last.runId)!.state_json)
      const flow = options.flows.find((candidate) => candidate._tag === state.flowName)
      if (flow === undefined) return yield* Effect.die(new Error(`no flow ${state.flowName}`))
      yield* EngineStore.drive(flow, { executionId: last.runId, payload: {} })
      yield* sql`UPDATE federation_inbox SET applied = 1 WHERE child = ${answer.child}`
    }
  })

  const object = ExecutionObject.make(storage, {
    flows: options.flows,
    runtime: (intent) =>
      Layer.effectDiscard(apply).pipe(
        Layer.provideMerge(options.runtime(intent)),
        Layer.provide(ObjectDatabase.layer(raw))
      ),
    router: {
      start: ask,
      // Only a later round of this lineage has a row here that is due and not `pending`. Children stay `pending`
      // until they settle, and a caller's row is in the caller's store.
      wake: (executionId) => isLaterRound(executionId) ? Effect.asVoid(ExecutionObject.wake(storage)) : Effect.void
    },
    continueHere: (intent) => isLaterRound(intent.executionId),
    settled: answerCallers,
    driveBudgetMs: options.driveBudgetMs
  })

  const self = () => rows<{ name: string; ceilings: string }>(raw, `SELECT name, ceilings FROM federation_self`)[0]

  /** The lineage this object holds and the authority it was admitted under, fixed by the first message. */
  const claim = (name: string, ceilings: Ceilings): void => {
    raw.sql.exec(`INSERT OR IGNORE INTO federation_self (id, name, ceilings) VALUES (1, ?, ?)`, name, JSON.stringify(ceilings))
  }

  return {
    /** Starts a root: a run nobody waits on, under the host's own authority. */
    begin: (intent: ExecutionObject.Intent) =>
      Effect.suspend(() => {
        claim(intent.executionId, [])
        return object.start(intent)
      }),

    /** Receives an {@link Ask}. */
    ask: (message: Ask) =>
      Effect.gen(function*() {
        const { caller } = message
        yield* Effect.promise(() =>
          raw.transaction(async (transaction: RawOperations) => {
            claim(message.intent.executionId, message.ceilings)
            if (caller === undefined) return
            const known = rows(raw, `SELECT object FROM federation_callers WHERE object = ?`, caller).length > 0
            if (known) return
            raw.sql.exec(`INSERT INTO federation_callers (object) VALUES (?)`, caller)
            // A caller that arrives after the settlement was reported is told too.
            await transaction.delete(ExecutionObject.reportedKey)
          })
        )
        if (message.cancelled) yield* object.cancel()
        yield* object.start(message.intent)
      }),

    /** Receives an {@link Answer}: durable first, then an alarm to apply it. */
    answer: (message: Answer) =>
      Effect.suspend(() => {
        raw.sql.exec(
          `INSERT OR IGNORE INTO federation_inbox (child, answer) VALUES (?, ?)`,
          message.child,
          JSON.stringify(message)
        )
        return ExecutionObject.wake(storage)
      }),

    wake: () => object.wake(),
    cancel: () => object.cancel(),

    /**
     * One alarm. An answer that lands while the run is driven would have its
     * alarm overwritten by the drive's own, so a run that has not settled and
     * still holds unapplied answers is armed again.
     */
    alarm: () =>
      Effect.suspend(() => {
        const ceilings = JSON.parse(self()?.ceilings ?? "[]") as Ceilings
        return object.alarm().pipe(Flow.attenuateCapabilities(ceilings))
      }).pipe(
        Effect.tap((outcome) =>
          outcome._tag === "Settled" || outcome._tag === "Retrying" || outcome._tag === "Forgotten" ||
            options.sabotage?.().ignoreAnswers === true || unapplied().length === 0
            ? Effect.void
            : ExecutionObject.wake(storage)
        )
      ),

    /** This lineage's rounds and the children it admitted, for a reader that walks the tree. */
    tree: () => {
      const admitted = rows(raw, `SELECT name FROM sqlite_master WHERE name = 'flows_runs'`).length > 0
      const all = admitted
        ? rows<Mirror>(
          raw,
          `SELECT run_id, status, state_json, cancel_requested_at_ms, lineage_id, round_ordinal FROM flows_runs
           ORDER BY round_ordinal, run_id`
        )
        : []
      const name = self()?.name
      const asked = new Set(rows<{ child: string }>(raw, `SELECT child FROM federation_asked`).map((row) => row.child))
      return {
        rounds: all.filter((row) => objectOf(row) === name).map((row) => ({
          id: row.run_id,
          status: row.status,
          flow: (JSON.parse(row.state_json) as RunState.RunState).flowName
        })),
        /** `asked` children have an object to read; the others have not been handed over yet. */
        children: all.filter((row) => objectOf(row) !== name && (row.round_ordinal ?? 0) === 0).map((row) => ({
          id: row.run_id,
          asked: asked.has(row.run_id)
        }))
      }
    }
  }
}
