import { Action, FlowRuntime } from "@smthrs/flow"
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import assert from "node:assert/strict"
import { test } from "node:test"
import { type Evidence, settledOnce } from "../src/settledOnce.ts"

interface Attempt {
  readonly redispatch?: boolean
  readonly number?: number
}
/** Runs one write as the engine would run the attempt described. */
const run = (evidence: Evidence<string, string, never>, perform: () => Effect.Effect<string, string>, attempt: Attempt) => {
  let performed = 0
  return Effect.runPromise(
    settledOnce("send", {
      evidence,
      perform: () => Effect.suspend(() => {
        performed++
        return perform()
      })
    }).pipe(
      Effect.provideService(FlowRuntime.FlowInstance, { executionId: "e1" } as never),
      Effect.provideService(Action.CurrentInvocationKey, "send"),
      Effect.provideService(Action.CurrentRedispatch, attempt.redispatch ?? false),
      Effect.provideService(Action.CurrentAttempt, attempt.number ?? 1),
      Effect.provide(NodeCrypto.layer),
      Effect.match({
        onSuccess: (value) => ({ value }),
        onFailure: (error) => typeof error === "string" ? { error } : { stopped: error.reason }
      })
    )
  ).then((result) => ({ result, performed }))
}
const made = () => Effect.succeed("made")
const lookup = (answers: Array<string | undefined>, settlesWithinMs?: number): Evidence<string, string, never> => ({
  _tag: "Lookup",
  settlesWithinMs,
  find: () => Effect.sync(() => Option.fromUndefinedOr(answers.length > 1 ? answers.shift() : answers[0]))
})

test("a first attempt writes once, whatever the provider can prove", async () => {
  for (const evidence of [{ _tag: "EnforcesKey" }, { _tag: "None" }, lookup([undefined], 5)] as const) {
    assert.deepEqual(await run(evidence, made, {}), { result: { value: "made" }, performed: 1 })
  }
})

test("an interrupted write with no evidence stops without repeating", async () => {
  const stopped = { result: { stopped: "no-evidence" }, performed: 0 }
  assert.deepEqual(await run({ _tag: "None" }, made, { redispatch: true }), stopped)
  // A numbered retry does not set CurrentRedispatch, but its predecessor may have written.
  assert.deepEqual(await run({ _tag: "None" }, made, { number: 2 }), stopped)
})

test("a write that lands between two lookups is adopted, not repeated", async () => {
  assert.deepEqual(await run(lookup([undefined, "late"], 5), made, { redispatch: true }), {
    result: { value: "late" },
    performed: 0
  })
})

test("a write absent after the bound is made", async () => {
  assert.deepEqual(await run(lookup([undefined], 5), made, { redispatch: true }), {
    result: { value: "made" },
    performed: 1
  })
})

test("without a bound, a found object is adopted and an absent one stops", async () => {
  assert.deepEqual(await run(lookup(["there"]), made, { redispatch: true }), { result: { value: "there" }, performed: 0 })
  assert.deepEqual(await run(lookup([undefined]), made, { redispatch: true }), {
    result: { stopped: "no-settle-bound" },
    performed: 0
  })
})

test("a lookup that cannot tell fails without writing", async () => {
  const evidence = { _tag: "Lookup", settlesWithinMs: 5, find: () => Effect.fail("search incomplete") } as const
  assert.deepEqual(await run(evidence, made, { redispatch: true }), {
    result: { error: "search incomplete" },
    performed: 0
  })
})

test("a live process that loses the answer settles the write the same way", async () => {
  const lost = () => Effect.fail("connection lost")
  assert.deepEqual(await run(lookup([undefined, undefined, "landed"], 5), lost, {}), {
    result: { value: "landed" },
    performed: 1
  })
  assert.deepEqual(await run(lookup([undefined], 5), lost, {}), { result: { error: "connection lost" }, performed: 1 })
  assert.deepEqual(await run({ _tag: "None" }, lost, {}), { result: { stopped: "no-evidence" }, performed: 1 })
})
