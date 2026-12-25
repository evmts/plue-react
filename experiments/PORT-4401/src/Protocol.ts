/**
 * The two requests one caller makes to one holder, whatever the number of
 * placed runs between them.
 *
 * A call is a `FlowProxy` request the caller stored before sending: its wire
 * operation, its encoded payload and a key derived from both. The holder
 * answers with the same encoded exit `FlowProxyServer` would have put on the
 * wire, so the courier moves the package's own requests and adds no meaning.
 */
import { Cause, Deferred, Effect, Exit, Schema } from "effect"
import * as Rpc from "effect/rpc/Rpc"
import * as RpcGroup from "effect/rpc/RpcGroup"

/** The most calls or settlements one message carries. */
export const maxBatch = 256
/** A batch stops growing past this much JSON text; one larger item travels alone. */
export const maxBatchChars = 1_000_000

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))
const Natural = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const Call = Schema.Struct({
  key: Text,
  operation: Schema.String,
  executionId: Schema.String,
  /** The operation's payload, as the JSON text its own codec produced. */
  request: Schema.String
})
export type Call = typeof Call.Type

export const Settlement = Schema.Struct({
  key: Text,
  seq: Natural,
  /** The operation's exit, as the JSON text its own codec produced. */
  exit: Schema.String
})
export type Settlement = typeof Settlement.Type

/**
 * `Send` stores calls on the holder and returns once they are durable there.
 * `Receive` answers settlements after a cursor, waiting up to `waitMs` for the
 * first. `epoch` names the holder's store: a holder that lost it answers a new
 * one, and the caller sends again whatever it is still owed.
 */
export const Rpcs = RpcGroup.make(
  Rpc.make("Courier/Send", {
    payload: { link: Text, calls: Schema.Array(Call).check(Schema.isMaxLength(maxBatch)) },
    success: Schema.Struct({ epoch: Schema.String })
  }),
  Rpc.make("Courier/Receive", {
    payload: {
      link: Text,
      epoch: Schema.String,
      after: Natural,
      waitMs: Natural.check(Schema.isLessThanOrEqualTo(60_000))
    },
    success: Schema.Struct({ epoch: Schema.String, settled: Schema.Array(Settlement) })
  })
)

/** Names the one stored cancel of a placed run. */
export const cancelKey = (target: string, executionId: string): string => `cancel:${target}:${executionId}`
export const isCancel = (key: string): boolean => key.startsWith("cancel:")

/** An exit any operation's codec reads: no value and no declared failure, only a cause. */
const Bare = Schema.toCodecJson(Schema.Exit(Schema.Never, Schema.Never, Schema.Defect()))
const bare = (exit: Exit.Exit<never>): string => JSON.stringify(Schema.encodeSync(Bare)(exit))
/** Answers a call this side cannot run. */
export const refused = (message: string): string => bare(Exit.die(new Error(message)))
/** Answers a call that was cancelled before it ever ran. */
export const interrupted: string = bare(Exit.failCause(Cause.interrupt()))

/** Takes items until the batch is full by count or by text, and always at least one. */
export const batch = <A>(items: ReadonlyArray<A>, size: (item: A) => number): Array<A> => {
  const taken: Array<A> = []
  let chars = 0
  for (const item of items) {
    chars += size(item)
    if (taken.length > 0 && (chars > maxBatchChars || taken.length === maxBatch)) break
    taken.push(item)
  }
  return taken
}

/**
 * An in-process nudge that cannot be missed: arm it, read the store, then wait.
 * A nudge between the two ends the wait at once.
 */
export interface Pulse {
  readonly arm: () => Effect.Effect<void>
  readonly fire: Effect.Effect<void>
}
export const makePulse = (): Pulse => {
  let current = Deferred.makeUnsafe<void>()
  return {
    arm: () => Deferred.await(current),
    fire: Effect.sync(() => {
      const fired = current
      current = Deferred.makeUnsafe<void>()
      Deferred.doneUnsafe(fired, Exit.void)
    })
  }
}
