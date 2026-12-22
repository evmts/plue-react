/**
 * Replay historical launches to measure forecast error, coverage and budget decisions.
 *
 * @since 1.0.0-rc.29
 */

import { Cause, Effect } from "effect"
import * as CaseExecutor from "./CaseExecutor.ts"
import { EvalError } from "./EvalError.ts"
import * as Runner from "./Runner.ts"
import * as Suite from "./Suite.ts"

/**
 * The measure shared by a prediction, its observed outcome and the budget threshold.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export type Unit = "turns" | "tokens" | "wall_seconds"

/**
 * Joins a recorded launch to the outcome for the same run and attempt.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export interface EstimateKey {
  readonly runId: string
  readonly launchId: string
  readonly attempt: number
}

/**
 * The saved request, launch context and versioned strategies available before the outcome
 * was known.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export interface ReplayInput {
  readonly key: EstimateKey
  readonly context: { readonly provider: string; readonly prompt: string }
  readonly request: unknown
  readonly strategies: ReadonlyArray<{ readonly name: string; readonly unit: Unit }>
  readonly version: string
}

/**
 * The observed launch state and any available measurements for scoring.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export interface OutcomeRecord {
  readonly key: EstimateKey
  readonly status: "completed" | "failed" | "stopped" | "running"
  readonly actuals: Partial<Record<Unit, number>>
}

/**
 * A prediction function with its prompt, model, unit and budget for a comparison run.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export interface VariantSettings {
  readonly name: string
  readonly prompt: string
  readonly modelId: string
  readonly provider: string
  readonly unit: Unit
  readonly budget: number
  readonly predict: (
    input: Readonly<Omit<ReplayInput, "key">>,
    settings: Readonly<Omit<VariantSettings, "predict">>
  ) => Effect.Effect<number, Error>
}

interface VariantUnitReport {
  readonly variant: string
  readonly unit: Unit
  readonly mae: number | null
  readonly eligible: number
  readonly missing: number
  readonly coverage: number
  readonly failed: number
  readonly censored: number
  readonly tp: number
  readonly fp: number
  readonly tn: number
  readonly fn: number
  readonly failures: ReadonlyArray<{ readonly key: string; readonly code: string }>
}

/**
 * Per-variant error, coverage, missing observations and counts of correct and incorrect
 * budget classifications.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export interface Report {
  readonly variants: ReadonlyArray<VariantUnitReport>
}

function deepFreeze<T extends object>(obj: T): T {
  Object.freeze(obj)
  for (const v of Object.values(obj as Record<string, unknown>)) {
    if (typeof v === "object" && v !== null && !Object.isFrozen(v)) deepFreeze(v)
  }
  return obj
}

/**
 * Replay each variant against the saved inputs and score predictions by launch identity.
 * Duplicate identities and executor defects fail the evaluation.
 *
 * @category execution
 * @since 1.0.0-rc.29
 */
export const run = (
  inputs: ReadonlyArray<ReplayInput>,
  outcomes: ReadonlyArray<OutcomeRecord>,
  variants: ReadonlyArray<VariantSettings>
): Effect.Effect<Report, EvalError> =>
  Effect.gen(function*() {
    // Validate no duplicate input keys
    const inputKeySet = new Set<string>()
    for (const inp of inputs) {
      const k = JSON.stringify([inp.key.runId, inp.key.launchId, inp.key.attempt])
      if (inputKeySet.has(k)) {
        return yield* Effect.fail(
          new EvalError({ code: "invalid_suite", path: "launch", message: "Duplicate identity" })
        )
      }
      inputKeySet.add(k)
    }

    // Validate no duplicate variant names
    const variantNameSet = new Set<string>()
    for (const v of variants) {
      if (variantNameSet.has(v.name)) {
        return yield* Effect.fail(
          new EvalError({ code: "invalid_suite", path: "launch", message: "Duplicate identity" })
        )
      }
      variantNameSet.add(v.name)
    }

    // Build outcome map, reject duplicate keys
    const outcomeMap = new Map<string, OutcomeRecord>()
    for (const o of outcomes) {
      const k = JSON.stringify([o.key.runId, o.key.launchId, o.key.attempt])
      if (outcomeMap.has(k)) {
        return yield* Effect.fail(
          new EvalError({ code: "invalid_suite", path: "launch", message: "Duplicate outcome key" })
        )
      }
      outcomeMap.set(k, o)
    }

    const suite = yield* Suite.make({
      name: "launch",
      cases: inputs.map((x, i) => ({
        name: String(i),
        input: structuredClone({ context: x.context, request: x.request, strategies: x.strategies, version: x.version })
      })),
      concurrency: 1
    })

    // predictions[variantName][caseIndex] = number | null
    const predictions = new Map<string, Map<number, unknown>>()

    for (const variant of variants) {
      const settings: Readonly<Omit<VariantSettings, "predict">> = Object.freeze({
        name: variant.name,
        prompt: variant.prompt,
        modelId: variant.modelId,
        provider: variant.provider,
        unit: variant.unit,
        budget: variant.budget
      })

      const executor = CaseExecutor.make((c: { readonly name: string; readonly input: unknown }) => {
        const raw = c.input as Omit<ReplayInput, "key">
        const input = deepFreeze(structuredClone(raw))
        const ctx = input.context
        if (ctx.provider !== variant.provider) {
          return Effect.succeed({
            output: { __mismatch: true },
            stepKey: c.name,
            latencyMs: 0,
            target: { name: "estimate" }
          })
        }
        return Effect.suspend(() => variant.predict(input, settings)).pipe(
          Effect.catchCause((cause) => {
            // A concurrent typed failure must not mask a cancellation or a defect.
            const fatal = cause.reasons.filter((reason) => !Cause.isFailReason(reason))
            return fatal.length > 0
              ? Effect.failCause(Cause.fromReasons<never>(fatal))
              : Effect.succeed({ __error: true })
          }),
          Effect.map((output) => ({
            output,
            stepKey: c.name,
            latencyMs: 0,
            target: { name: "estimate" }
          }))
        )
      })

      const result = yield* Runner.run(suite, { runId: variant.name, at: "2026-01-01T00:00:00.000Z" }).pipe(
        Effect.provideService(CaseExecutor.CaseExecutor, executor)
      )

      const variantMap = new Map<number, unknown>()
      for (const row of result.cases) {
        // The runner propagates interruption and reports defects at their case.
        // Only a typed prediction error belongs in the forecast statistics.
        if (row.error !== undefined) return yield* Effect.fail(row.error)
        const idx = Number(row.case)
        const output = row.execution?.output
        variantMap.set(idx, output)
      }
      predictions.set(variant.name, variantMap)
    }

    const variantReports: Array<VariantUnitReport> = []

    for (const variant of variants) {
      const preds = predictions.get(variant.name)!
      let eligible = 0
      let missing = 0
      let failed = 0
      let censored = 0
      let tp = 0
      let fp = 0
      let tn = 0
      let fn = 0
      const errors: Array<number> = []
      const failures: Array<{ readonly key: string; readonly code: string }> = []

      for (let i = 0; i < inputs.length; i++) {
        const inp = inputs[i]!
        const k = JSON.stringify([inp.key.runId, inp.key.launchId, inp.key.attempt])
        const outcome = outcomeMap.get(k)

        if (!outcome || outcome.status !== "completed") {
          censored++
          continue
        }

        const actual = outcome.actuals[variant.unit]
        if (actual === undefined || actual === null) {
          missing++
          continue
        }

        eligible++

        const pred = preds.get(i)
        const predObj = pred

        // Provider mismatch or prediction error => eligible but failed
        if (
          predObj !== null && predObj !== undefined && typeof predObj === "object" &&
          ("__mismatch" in (predObj as Record<string, unknown>) || "__error" in (predObj as Record<string, unknown>))
        ) {
          failed++
          failures.push({
            key: k,
            code: "__mismatch" in (predObj as Record<string, unknown>) ? "provider_mismatch" : "prediction_error"
          })
          continue
        }

        if (pred === null || pred === undefined) {
          failed++
          failures.push({ key: k, code: "no_prediction" })
          continue
        }

        if (typeof pred !== "number" || !Number.isFinite(pred) || pred < 0) {
          failed++
          failures.push({ key: k, code: "invalid_prediction" })
          continue
        }

        errors.push(Math.abs(pred - actual))

        const actualOver = actual > variant.budget
        const predOver = pred > variant.budget

        if (predOver && actualOver) tp++
        else if (predOver && !actualOver) fp++
        else if (!predOver && !actualOver) tn++
        else fn++
      }

      const scored = errors.length
      const mae = scored > 0 ? errors.reduce((a, b) => a + b, 0) / scored : null
      const coverage = eligible > 0 ? scored / eligible : 0

      variantReports.push({
        variant: variant.name,
        unit: variant.unit,
        mae,
        eligible,
        missing,
        coverage,
        failed,
        censored,
        tp,
        fp,
        tn,
        fn,
        failures
      })
    }

    return { variants: variantReports } satisfies Report
  })
