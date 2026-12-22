import { Cause, Effect, Exit } from "effect"
import { describe, expect, it, vi } from "vitest"
import { type OutcomeRecord, type ReplayInput, run, type VariantSettings } from "../src/EstimateBacktest.ts"

function makeKey(runId: string, launchId: string, attempt: number) {
  return { runId, launchId, attempt } as const
}

function makeInput(id: string, provider: string): ReplayInput {
  return {
    key: makeKey("run-" + id, "launch-" + id, 1),
    context: { provider, prompt: "test" },
    request: { data: id },
    strategies: [{ name: "s1", unit: "turns" as const }],
    version: "v1"
  }
}

describe("EstimateBacktest", () => {
  it("computes MAE and confusion for two variants", async () => {
    const i1 = makeInput("1", "openai")
    const i2 = makeInput("2", "openai")
    const iMissing = makeInput("3", "openai") // no outcome
    const iStopped = makeInput("4", "openai")
    const iFailed = makeInput("5", "openai")
    const iRunning = makeInput("6", "openai")

    const inputs: readonly ReplayInput[] = [i1, i2, iMissing, iStopped, iFailed, iRunning]

    const outcomes: readonly OutcomeRecord[] = [
      { key: i1.key, status: "completed", actuals: { turns: 60 } },
      { key: i2.key, status: "completed", actuals: { turns: 160 } },
      // i3 missing
      { key: iStopped.key, status: "stopped", actuals: { turns: 100 } },
      { key: iFailed.key, status: "failed", actuals: {} },
      { key: iRunning.key, status: "running", actuals: {} }
    ]

    const predictA = vi.fn((_inp: unknown, _s: unknown) => Effect.succeed(50))
    const predictB = vi.fn((_inp: unknown, _s: unknown) => Effect.succeed(150))

    const variantA: VariantSettings = {
      name: "low",
      prompt: "p",
      modelId: "m",
      provider: "openai",
      unit: "turns",
      budget: 100,
      predict: predictA
    }
    const variantB: VariantSettings = {
      name: "high",
      prompt: "p",
      modelId: "m",
      provider: "openai",
      unit: "turns",
      budget: 100,
      predict: predictB
    }

    const report = await Effect.runPromise(run(inputs, outcomes, [variantA, variantB]))

    // Variant A: predicts 50 for actuals 60,160. errors=10,110. MAE=(10+110)/2=60
    // 50<=100 actual60<=100 => TN; 50<=100 actual160>100 => FN
    const a = report.variants[0]!
    expect(a.variant).toBe("low")
    expect(a.mae).toBe(60)
    expect(a.tn).toBe(1)
    expect(a.fn).toBe(1)
    expect(a.tp).toBe(0)
    expect(a.fp).toBe(0)
    expect(a.censored).toBe(4) // no outcome, stopped, failed, running

    // Variant B: predicts 150 for actuals 60,160. errors=90,10. MAE=50
    // 150>100 actual60<=100 => FP; 150>100 actual160>100 => TP
    const b = report.variants[1]!
    expect(b.variant).toBe("high")
    expect(b.mae).toBe(50)
    expect(b.fp).toBe(1)
    expect(b.tp).toBe(1)
    expect(b.tn).toBe(0)
    expect(b.fn).toBe(0)

    // Verify predict received no key and no outcome, and frozen nested input
    for (const call of predictA.mock.calls) {
      const inp = call[0] as Record<string, unknown>
      expect(inp).not.toHaveProperty("key")
      expect(inp).not.toHaveProperty("outcome")
      expect(Object.isFrozen(inp)).toBe(true)
      expect(Object.isFrozen(inp["context"])).toBe(true)
    }
  })

  it("skips predict on provider mismatch", async () => {
    const i1 = makeInput("1", "anthropic")
    const outcomes: readonly OutcomeRecord[] = [
      { key: i1.key, status: "completed", actuals: { turns: 60 } }
    ]

    const predict = vi.fn(() => Effect.succeed(50))
    const variant: VariantSettings = {
      name: "v",
      prompt: "p",
      modelId: "m",
      provider: "openai",
      unit: "turns",
      budget: 100,
      predict
    }

    const report = await Effect.runPromise(run([i1], outcomes, [variant]))
    expect(predict).not.toHaveBeenCalled()
    // provider mismatch => eligible but failed
    const v = report.variants[0]!
    expect(v.eligible).toBe(1)
    expect(v.failed).toBe(1)
    expect(v.coverage).toBe(0)
    expect(v.mae).toBeNull()
  })

  it("handles prediction errors gracefully", async () => {
    const i1 = makeInput("1", "openai")
    const outcomes: readonly OutcomeRecord[] = [
      { key: i1.key, status: "completed", actuals: { turns: 60 } }
    ]

    const variant: VariantSettings = {
      name: "err",
      prompt: "p",
      modelId: "m",
      provider: "openai",
      unit: "turns",
      budget: 100,
      predict: () => Effect.fail(new Error("boom"))
    }

    const report = await Effect.runPromise(run([i1], outcomes, [variant]))
    const v = report.variants[0]!
    // prediction error => eligible but failed
    expect(v.eligible).toBe(1)
    expect(v.failed).toBe(1)
    expect(v.failures.map((failure) => failure.code)).toEqual(["prediction_error"])
    expect(v.coverage).toBe(0)
    expect(v.mae).toBeNull()
  })

  const variantFor = (predict: VariantSettings["predict"]): VariantSettings => ({
    name: "forecast",
    prompt: "Estimate turns",
    provider: "openai",
    modelId: "m",
    unit: "turns",
    budget: 2,
    predict
  })

  const singlePrediction = (predict: VariantSettings["predict"]) => {
    const input = makeInput("failure", "openai")
    return run([input], [{ key: input.key, status: "completed", actuals: { turns: 1 } }], [variantFor(predict)])
  }

  it.each(["launch", "variant", "outcome"])("rejects a duplicate %s before calling the predictor", async (kind) => {
    const input = makeInput("dupe", "openai")
    const outcome: OutcomeRecord = { key: input.key, status: "completed", actuals: { turns: 1 } }
    let calls = 0
    const variant = variantFor(() => {
      calls++
      return Effect.succeed(1)
    })
    const result = await Effect.runPromise(Effect.result(run(
      kind === "launch" ? [input, structuredClone(input)] : [input],
      kind === "outcome" ? [outcome, structuredClone(outcome)] : [outcome],
      kind === "variant" ? [variant, { ...variant }] : [variant]
    )))
    expect(result).toMatchObject({ _tag: "Failure", failure: { code: "invalid_suite" } })
    expect(calls).toBe(0)
  })

  it.each(
    [
      [null, "no_prediction"],
      [undefined, "no_prediction"],
      [-1, "invalid_prediction"],
      [Number.NaN, "invalid_prediction"],
      ["1", "invalid_prediction"]
    ] as const
  )("excludes unusable predictor output %s from error averages", async (value, code) => {
    // A JavaScript predictor can return values outside the declared TypeScript contract.
    const raw: unknown = value
    const report = await Effect.runPromise(singlePrediction(() => Effect.succeed(raw as number)))
    expect(report.variants[0]).toMatchObject({
      eligible: 1,
      failed: 1,
      coverage: 0,
      mae: null,
      failures: [{ code }]
    })
  })

  it("keeps an interrupted prediction interrupted", async () => {
    const exit = await Effect.runPromiseExit(singlePrediction(() => Effect.interrupt))
    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true)
  })

  it("surfaces a predictor defect as an executor failure instead of scoring it", async () => {
    const result = await Effect.runPromise(Effect.result(singlePrediction(() => Effect.die(new Error("defect")))))
    expect(result).toMatchObject({ _tag: "Failure", failure: { code: "executor", path: "cases['0']" } })
  })

  it("preserves interruption even alongside a typed prediction failure", async () => {
    const cause = Cause.combine(Cause.fail(new Error("typed")), Cause.interrupt(1))
    const exit = await Effect.runPromiseExit(singlePrediction(() => Effect.failCause(cause)))
    expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true)
  })

  it("retains the defect when a predictor also fails with a typed error", async () => {
    const cause = Cause.combine(Cause.fail(new Error("typed")), Cause.die(new Error("crashed")))
    const result = await Effect.runPromise(Effect.result(singlePrediction(() => Effect.failCause(cause))))
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { code: "executor", path: "cases['0']", message: expect.stringContaining("crashed") }
    })
  })

  it("excludes stopped and failed from eligible", async () => {
    const i1 = makeInput("1", "openai")
    const i2 = makeInput("2", "openai")
    const outcomes: readonly OutcomeRecord[] = [
      { key: i1.key, status: "stopped", actuals: { turns: 50 } },
      { key: i2.key, status: "failed", actuals: {} }
    ]

    const variant: VariantSettings = {
      name: "v",
      prompt: "p",
      modelId: "m",
      provider: "openai",
      unit: "turns",
      budget: 100,
      predict: () => Effect.succeed(50)
    }

    const report = await Effect.runPromise(run([i1, i2], outcomes, [variant]))
    const v = report.variants[0]!
    expect(v.censored).toBe(2)
    expect(v.eligible).toBe(0)
    expect(v.coverage).toBe(0)
    expect(v.mae).toBeNull()
  })

  it("separates units correctly", async () => {
    const i1 = makeInput("1", "openai")
    const outcomes: readonly OutcomeRecord[] = [
      { key: i1.key, status: "completed", actuals: { turns: 60 } }
    ]

    const variant: VariantSettings = {
      name: "v",
      prompt: "p",
      modelId: "m",
      provider: "openai",
      unit: "tokens", // different unit than actuals
      budget: 100,
      predict: () => Effect.succeed(50)
    }

    const report = await Effect.runPromise(run([i1], outcomes, [variant]))
    const v = report.variants[0]!
    // actual for tokens is missing
    expect(v.missing).toBe(1)
    expect(v.eligible).toBe(0)
    expect(v.mae).toBeNull()
  })
})
