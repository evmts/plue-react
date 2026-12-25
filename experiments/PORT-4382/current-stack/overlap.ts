/**
 * The best improvement on the current stack: calls the cell has already issued
 * overlap, up to the first one that may write.
 *
 * `overlap.patch` gives the drive loop one hook. This is the host side of it:
 * the same buffer the runahead engine uses, fed only by what `Promise.all` (or
 * an unawaited call) has really queued. No second realm, no streaming, no
 * guess. A cell that awaits its calls one by one gains nothing.
 */
import type * as Cell from "@smthrs/harness/Cell"
import type * as Sandbox from "@smthrs/harness/Sandbox"
import { Effect } from "effect"
import * as Buffer from "../src/buffer.ts"
import * as Effects from "../src/effects.ts"
import type { Harness } from "../src/runahead.ts"

/** Builds the hook and the runner in front of the raw flow runner. */
export const make = (harness: Harness, policy: Effects.Policy, now = () => performance.now()) => {
  const kind = Effects.kinds(policy)
  const descriptors = new Map(policy.flows.map((flow) => [flow.name, flow]))
  let raw: Buffer.Runner | undefined
  const buffer = Buffer.make({
    references: { Failures: harness.Cell.Failures, Journal: harness.AgentEvent.Journal },
    inFlight: policy.inFlight ?? 16,
    perFrame: policy.perFrame ?? 64,
    run: (flow, input, serial) =>
      raw!(harness.Cell.callOf(descriptors.get(flow)!, {
        input: input as never,
        identity: new harness.Cell.CallIdentity({
          session: "overlap",
          frame: 0,
          cell: "overlap",
          ordinal: serial,
          declaration: harness.Cell.declarationDigest(descriptors.get(flow)!),
          layers: []
        })
      })),
    settled: () => {},
    now
  })
  return {
    counts: buffer.counts,
    overlap: (issued: ReadonlyArray<Sandbox.PendingCall>) => {
      const seen = new Map<string, number>()
      for (const call of issued) {
        if (call.kind === "checkpoint") continue
        if (kind(call.flow) !== "read") return
        if (call.at !== undefined) continue
        const json = JSON.stringify(call.input ?? null)
        if (!policy.permitted(call.flow, call.input)) continue
        const question = `${call.flow} ${json}`
        const occurrence = seen.get(question) ?? 0
        seen.set(question, occurrence + 1)
        if (buffer.unclaimed(call.flow, json, occurrence) === undefined) {
          buffer.start(call.flow, json, buffer.retired, { past: false, streamed: false })
        }
      }
    },
    /** Forgets, at the end of each cell, whatever it queued and never waited for. */
    sandbox: (inner: Sandbox.Sandbox): Sandbox.Sandbox => ({
      ...inner,
      ...(inner.openRealm === undefined ? {} : {
        openRealm: (options: Sandbox.RealmOptions) =>
          Effect.map(inner.openRealm!(options), (realm): Sandbox.Realm => ({
            evaluate: (evaluation) => Effect.ensuring(realm.evaluate(evaluation), Effect.sync(() => buffer.clear()))
          }))
      })
    }),
    runner: <E>(inner: Buffer.Runner<E>): Buffer.Runner<E> => {
      raw = inner
      return (call: Cell.Call) =>
        Effect.suspend(() => {
          if (kind(call.flowName) !== "read") {
            return Effect.onExit(inner(call), () => Effect.sync(() => buffer.barrier(false)))
          }
          if (call.at !== undefined) return inner(call)
          return Effect.flatMap(
            buffer.claim(call.flowName, JSON.stringify(call.input ?? null)),
            (held) => held === undefined ? inner(call) : Effect.succeed(held)
          )
        })
    }
  }
}
