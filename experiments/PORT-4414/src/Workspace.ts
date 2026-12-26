/**
 * Files that commit with the step that wrote them.
 *
 * A step runs over a private draft of the tree. When it succeeds, its files
 * and its result commit in one SQLite transaction, in the database the engine
 * keeps its step record in; when it fails, is interrupted or its browser dies,
 * the tree never changed. If the browser dies after that commit and before the
 * engine recorded the step, the engine runs the step again and gets the
 * recorded result back without running its body, so an edit lands once.
 */
import { Action } from "@smthrs/flow"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as PubSub from "effect/PubSub"
import * as Schema from "effect/Schema"
import { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import * as Stream from "effect/Stream"
import * as Draft from "./Draft.ts"
import * as Store from "./Store.ts"
import { fileSystem, mutations, queries, type Result, type Volume, VolumeError } from "./Volume.ts"

export type StepError = SqlError | Store.Conflict | Store.Fenced

export interface Service {
  /**
   * Runs `body` as one change to the tree. Its `FileSystem` is a draft of the
   * tree as it was when the body started; nobody else sees it until it commits.
   * `name` tells two such changes in one action apart. A body that lost a race
   * for a file it looked at runs again on the newer tree, five times at most.
   */
  readonly step: <A, I extends Schema.Json, E, R>(
    name: string,
    success: Schema.Codec<A, I>,
    body: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | StepError, Exclude<R, FileSystem.FileSystem>>
  /** The tree now. Each change commits by itself. */
  readonly files: FileSystem.FileSystem
  /** Runs one change as its own commit under `key`, or answers that `key` already committed. */
  readonly change: (key: string, label: string, change: (volume: Volume) => Result<void>) => Result<void>
  /** The tree as commit `seq` left it, or the current one; `ESTALE` for a tree that was pruned or never was. */
  readonly at: (seq?: number) => Effect.Effect<Volume, VolumeError>
  /** The commits after `seq`, oldest first. */
  readonly log: (seq: number, limit?: number) => Effect.Effect<ReadonlyArray<Store.Commit>>
  /** Every commit from now on. */
  readonly commits: Stream.Stream<Store.Commit>
  /** Makes the tree what commit `seq` left, as a new commit, so a rewind can be rewound too. */
  readonly rewind: (seq: number, key?: string) => Effect.Effect<Store.Commit, VolumeError>
  /** Forgets every tree before commit `seq`, and the bytes only they held. */
  readonly prune: (seq: number) => Effect.Effect<void>
}

export class Workspace extends Context.Service<Workspace, Service>()("port-4414/Workspace") {}

/** The watch events a commit means under `path`. */
export const eventsUnder = (path: string, recursive: boolean, commit: Pick<Store.Commit, "changes">) => {
  const root = path.length > 1 ? path.replace(/\/+$/, "") : path
  const inside = root === "/" ? "/" : `${root}/`
  return commit.changes.flatMap(([kind, changed]): Array<FileSystem.WatchEvent> =>
    changed === root || (changed.startsWith(inside) && (recursive || !changed.slice(inside.length).includes("/")))
      ? [{ _tag: kind === "create" ? "Create" : kind === "update" ? "Update" : "Remove", path: changed }]
      : []
  )
}

/** Opens the workspace in `sql`'s database. */
export const make = (sql: SqlClient): Effect.Effect<Service, SqlError> =>
  Effect.gen(function*() {
    const store = yield* Store.make(sql)
    const published = yield* PubSub.unbounded<Store.Commit>()
    // Trees that running drafts still read, which a prune must keep.
    const reading = new Map<number, number>()

    /** Runs `body` over a fresh draft and commits it, again on a newer tree when it lost a race. */
    const attempt = <A, E, R>(
      body: (draft: Draft.Draft) => Effect.Effect<A, E, R>,
      receipt: (value: A) => Store.Receipt,
      fence: Action.Fence | undefined,
      left = 5
    ): Effect.Effect<A, E | StepError, R> =>
      Effect.gen(function*() {
        const base = yield* store.head
        const draft = Draft.make(store.at(base))
        yield* Effect.sync(() => reading.set(base, (reading.get(base) ?? 0) + 1))
        const value = yield* body(draft).pipe(Effect.ensuring(Effect.sync(() => {
          const others = reading.get(base)! - 1
          if (others === 0) reading.delete(base)
          else reading.set(base, others)
        })))
        const commit = yield* Effect.uninterruptible(
          store.commit({ base, changes: draft.changes, observed: draft.observed }, receipt(value), fence)
        )
        yield* PubSub.publish(published, commit)
        return value
      }).pipe(
        Effect.catch((error): Effect.Effect<A, E | StepError, R> =>
          error instanceof Store.Conflict && left > 1 ? attempt(body, receipt, fence, left - 1) : Effect.fail(error)
        )
      )

    /** The store failing is not something a file operation can answer for. */
    const refusals = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, VolumeError> =>
      Effect.catch(effect, (error) => error instanceof VolumeError ? Effect.fail(error) : Effect.die(error))

    const at: Service["at"] = (seq) =>
      refusals(Effect.gen(function*() {
        if (seq !== undefined && !(yield* store.kept(seq))) {
          return yield* Effect.fail(new VolumeError("ESTALE", `commit ${seq}`))
        }
        return Draft.make(store.at(seq ?? (yield* store.head)))
      }))

    const change: Service["change"] = (key, label, body) =>
      refusals(Effect.gen(function*() {
        if ((yield* store.receipt(key)) !== undefined) return
        yield* attempt(body, () => ({ key, label, result: "null" }), undefined)
      }))

    type Call = (...args: ReadonlyArray<unknown>) => Result<any>
    // A read takes the tree as it is now; a change commits by itself.
    const live = Object.fromEntries([
      ...queries.map((op) => [op, (...args: ReadonlyArray<unknown>) =>
        Effect.flatMap(at(), (volume) => (volume[op] as Call)(...args))]),
      ...mutations.map((op) => [op, (...args: ReadonlyArray<unknown>) =>
        change(crypto.randomUUID(), op, (volume) => (volume[op] as Call)(...args))])
    ]) as unknown as Volume

    const service: Service = {
      step: (name, success, body) =>
        Action.once(
          name,
          Action.keyed({
            find: (key) =>
              Effect.flatMap(store.receipt(key), (commit) =>
                commit === undefined
                  ? Effect.succeedNone
                  : Effect.map(Effect.orDie(Schema.decodeUnknownEffect(success)(JSON.parse(commit.result))), Option.some)),
            perform: (key) =>
              Effect.gen(function*() {
                const fence = yield* Action.CurrentFence
                const encode = Schema.encodeSync(success)
                return yield* attempt(
                  (draft) => Effect.provideService(body, FileSystem.FileSystem, fileSystem(draft)),
                  (value) => ({ key, label: name, result: JSON.stringify(encode(value)) }),
                  fence
                )
              })
          })
        ) as never,
      files: fileSystem(live, (path, options) =>
        Stream.flatMap(Stream.fromPubSub(published), (commit) =>
          Stream.fromIterable(eventsUnder(path, options?.recursive === true, commit)))),
      change,
      at,
      log: (seq, limit = 1000) => Effect.orDie(store.since(seq, limit)),
      commits: Stream.fromPubSub(published),
      rewind: (seq, key = crypto.randomUUID()) =>
        refusals(Effect.gen(function*() {
          const done = yield* store.receipt(key)
          if (done !== undefined) return done
          const commit = yield* Effect.uninterruptible(store.rewind(seq, { key, label: `rewind to ${seq}`, result: "null" }))
          yield* PubSub.publish(published, commit)
          return commit
        })),
      prune: (seq) => Effect.orDie(Effect.suspend(() => store.prune(Math.min(seq, ...reading.keys()))))
    }
    return service
  })

/** The workspace over the engine's own `SqlClient`, which `BrowserRuntime.run` gives a worker's flow registration. */
export const layer: Layer.Layer<Workspace, SqlError, SqlClient> = Layer.effect(Workspace, Effect.flatMap(SqlClient, make))
