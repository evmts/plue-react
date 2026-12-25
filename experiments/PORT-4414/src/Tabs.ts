/**
 * The workspace in every tab. The leader's worker serves its tree on a
 * `BroadcastChannel`; a tab reads, writes, watches and rewinds it from there,
 * whichever worker leads. A change carries a key, so a request a dead leader
 * left unanswered is sent again to the next one and still lands once; and a
 * watch resumes from the last commit it saw, so a handover loses no event.
 */
import { TabChannel } from "@smthrs/platform-browser"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as PubSub from "effect/PubSub"
import * as Queue from "effect/Queue"
import * as Stream from "effect/Stream"
import type { Commit } from "./Store.ts"
import { fileSystem, mutations, queries, type Result, type Volume, VolumeError } from "./Volume.ts"
import { eventsUnder, Workspace } from "./Workspace.ts"

type Operation = keyof Volume

type Request = { readonly client: string; readonly id: number } & (
  | { readonly _tag: "Call"; readonly op: Operation; readonly args: ReadonlyArray<unknown>; readonly at?: number }
  | { readonly _tag: "Log"; readonly seq: number }
  | { readonly _tag: "Rewind"; readonly seq: number }
)

type Message =
  | Request
  | { readonly _tag: "Done"; readonly client: string; readonly id: number; readonly value: unknown }
  | { readonly _tag: "Refused"; readonly client: string; readonly id: number; readonly code: string; readonly path: string }
  | { readonly _tag: "Committed"; readonly commit: Notice }
  | { readonly _tag: "Serving" }

/** What a tab hears of a commit: its place in history and what it changed. */
export type Notice = Pick<Commit, "seq" | "label" | "at" | "changes">

const channelOf = (name: string): string => `${name}/workspace`
const noticeOf = ({ at, changes, label, seq }: Commit): Notice => ({ at, changes, label, seq })
const isQuery = (op: Operation): boolean => (queries as ReadonlyArray<string>).includes(op)
const isOperation = (op: string): op is Operation => isQuery(op as Operation) || (mutations as ReadonlyArray<string>).includes(op)

/** Serves the workspace to every tab until the scope closes. Build it in the leader's flow registration. */
export const serve = (name: string) =>
  Layer.effectDiscard(Effect.gen(function*() {
    const workspace = yield* Workspace
    const port = yield* (yield* TabChannel.TabChannel).open(channelOf(name))
    const inbox = yield* port.subscribe
    const answer = (request: Request): Effect.Effect<unknown, VolumeError> => {
      switch (request._tag) {
        case "Log":
          return Effect.map(workspace.log(request.seq), (commits) => commits.map(noticeOf))
        case "Rewind":
          return Effect.map(workspace.rewind(request.seq, `${request.client}/${request.id}`), noticeOf)
        case "Call": {
          const { args, op } = request
          if (!isOperation(op)) return Effect.fail(new VolumeError("ENOTSUP", String(op)))
          const call = (volume: Volume) => (volume[op] as (...args: ReadonlyArray<unknown>) => Result<unknown>)(...args)
          return isQuery(op)
            ? Effect.flatMap(workspace.at(request.at), call)
            : workspace.change(`${request.client}/${request.id}`, op, call as (volume: Volume) => Result<void>)
        }
      }
    }
    yield* Effect.forkScoped(Stream.runForEach(workspace.commits, (commit) =>
      port.post({ _tag: "Committed", commit: noticeOf(commit) } satisfies Message)))
    yield* Effect.forkScoped(Effect.forever(Effect.flatMap(Queue.take(inbox), (message) => {
      const request = message as Message
      if (request._tag !== "Call" && request._tag !== "Log" && request._tag !== "Rewind") return Effect.void
      const { client, id } = request
      return Effect.forkScoped(Effect.matchCauseEffect(answer(request), {
        onSuccess: (value) => port.post({ _tag: "Done", client, id, value } satisfies Message),
        onFailure: (cause) => {
          const error = cause.reasons.flatMap((reason) => reason._tag === "Fail" ? [reason.error] : [])[0]
          return port.post(
            { _tag: "Refused", client, id, code: error?.code ?? "EIO", path: error?.path ?? "" } satisfies Message
          )
        }
      }))
    })))
    yield* port.post({ _tag: "Serving" } satisfies Message)
  }))

export interface Service {
  /** The tree now, with a `watch` that misses nothing. */
  readonly files: FileSystem.FileSystem
  /** The tree as commit `seq` left it, read only by use: a change goes to the current tree. */
  readonly at: (seq: number) => FileSystem.FileSystem
  readonly log: (seq: number) => Effect.Effect<ReadonlyArray<Notice>>
  /** Every commit from now on, in order, across leaders. */
  readonly commits: Stream.Stream<Notice>
  readonly rewind: (seq: number) => Effect.Effect<Notice, VolumeError>
}

export class WorkspaceTab extends Context.Service<WorkspaceTab, Service>()("port-4414/WorkspaceTab") {}

/** Reaches the workspace the engine `name` serves. */
export const layer = (options: { readonly name: string }): Layer.Layer<WorkspaceTab, never, TabChannel.TabChannel> =>
  Layer.effect(WorkspaceTab, Effect.gen(function*() {
    const port = yield* (yield* TabChannel.TabChannel).open(channelOf(options.name))
    const inbox = yield* port.subscribe
    const client = crypto.randomUUID()
    const pending = new Map<number, { readonly request: Request; readonly reply: Deferred.Deferred<unknown, VolumeError> }>()
    const published = yield* PubSub.unbounded<Notice>()
    let ids = 0
    let last: number | undefined

    type Unsent = Request extends infer R ? R extends Request ? Omit<R, "client" | "id"> : never : never
    const ask = <A>(unsent: Unsent): Effect.Effect<A, VolumeError> =>
      Effect.gen(function*() {
        const id = ++ids
        const request = { ...unsent, client, id } as Request
        const reply = yield* Deferred.make<unknown, VolumeError>()
        pending.set(id, { request, reply })
        yield* port.post(request)
        return (yield* Deferred.await(reply)) as A
      })

    const publish = (commit: Notice) =>
      Effect.suspend(() => {
        if (last !== undefined && commit.seq <= last) return Effect.void
        last = commit.seq
        return PubSub.publish(published, commit)
      })
    /** Asks the leader what this tab has not heard, and publishes it in order. */
    const catchUp = Effect.gen(function*() {
      while (last !== undefined) {
        const missed = yield* ask<ReadonlyArray<Notice>>({ _tag: "Log", seq: last })
        for (const commit of missed) yield* publish(commit)
        if (missed.length === 0) return
      }
    })

    yield* Effect.forkScoped(Effect.forever(Effect.flatMap(Queue.take(inbox), (raw) => {
      const message = raw as Message
      switch (message._tag) {
        case "Serving":
          return Effect.andThen(
            Effect.forEach(Array.from(pending.values()), ({ request }) => port.post(request), { discard: true }),
            Effect.forkScoped(catchUp)
          )
        case "Committed":
          // The next commit is published as it comes; a gap means some were missed, so ask for them.
          return last === undefined || message.commit.seq === last + 1
            ? publish(message.commit)
            : message.commit.seq > last
            ? Effect.forkScoped(catchUp)
            : Effect.void
        case "Done":
        case "Refused": {
          const waiting = message.client === client ? pending.get(message.id) : undefined
          if (waiting === undefined) return Effect.void
          pending.delete(message.id)
          return message._tag === "Done"
            ? Deferred.succeed(waiting.reply, message.value)
            : Deferred.fail(waiting.reply, new VolumeError(message.code, message.path))
        }
        default:
          return Effect.void
      }
    })))

    const remote = (at?: number): Volume =>
      Object.fromEntries([...queries, ...mutations].map((op) => [
        op,
        (...args: ReadonlyArray<unknown>) => ask({ _tag: "Call", op, args, ...(at === undefined ? {} : { at }) })
      ])) as unknown as Volume

    const commits = Stream.fromPubSub(published)
    return {
      files: fileSystem(remote(), (path, options) =>
        Stream.flatMap(commits, (commit) =>
          Stream.fromIterable(eventsUnder(path, options?.recursive === true, commit)))),
      at: (seq) => fileSystem(remote(seq)),
      log: (seq) => Effect.orDie(ask<ReadonlyArray<Notice>>({ _tag: "Log", seq })),
      commits,
      rewind: (seq) => ask<Notice>({ _tag: "Rewind", seq })
    }
  }))
