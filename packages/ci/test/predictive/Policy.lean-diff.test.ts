/** Expected results come from Policy.vectors in spec/lean/lifecycle/Policy.lean. */
import { describe, expect, it } from "vitest"
import { trainPredictiveModel } from "../../src/predictive/Calibrate.ts"
import type { DriftState, PendingChange, PredictiveMode, Stage } from "../../src/predictive/Contract.ts"
import { planChange } from "../../src/predictive/Policy.ts"
import { inferEnvironmentStage, resolveStage, STAGE_RANK } from "../../src/predictive/Rules.ts"
import fixture from "../fixtures/lifecycle.ts"

const stages: Stage[] = ["agent", "local", "draft", "pr", "merge", "release"]
const modes: PredictiveMode[] = ["off", "prioritize", "shadow", "select"]
const models: Array<"missing" | DriftState["status"]> = [
  "missing",
  "healthy",
  "warning",
  "drifted",
  "stale",
  "insufficient-data"
]
const environments: Record<Stage, Record<string, string>> = {
  agent: { SMITHERS_AGENT: "1" },
  local: {},
  draft: { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_DRAFT: "true", CI: "true" },
  pr: { GITHUB_EVENT_NAME: "pull_request", CI: "true" },
  merge: { GITHUB_EVENT_NAME: "merge_group", SMITHERS_AGENT: "1" },
  release: { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/tags/v1.0.0", CI: "true" }
}
const resolutionCount = stages.length * (stages.length + 1)

describe("predictive policy against Lean", () => {
  it("resolves every detected stage with and without each explicit stage", () => {
    const ranks = stages.flatMap((stage) => {
      const detected = inferEnvironmentStage(environments[stage])
      expect(detected).toBe(stage)
      return [undefined, ...stages].map((request) => STAGE_RANK[resolveStage(detected, request)])
    })
    expect(ranks).toEqual(fixture.policy.slice(0, resolutionCount))
  })

  it("distinguishes a shadow proposal from permission to skip a required check", () => {
    // On an unrelated docs edit all six ordinary targets fall below the cold-start score threshold.
    // The top-five floor protects five of them. The empty trained model protects all six.
    const trained = trainPredictiveModel([])
    const change: PendingChange = {
      commit: "head",
      at: 1_700_000_000_000,
      files: ["docs/a.md"],
      candidates: Array.from({ length: 7 }, (_, i) => ({
        target: `//p${i}:test`,
        project: `p${i}`,
        graphDistance: -1,
        mandatory: i === 0
      }))
    }
    const labels = change.candidates.map((candidate) => candidate.target)
    let cursor = resolutionCount
    for (const stage of stages) {
      for (const mode of modes) {
        for (const status of models) {
          const model = status === "missing" ? undefined : trained
          const drift = status === "missing" ? undefined : { ...trained.drift, status }
          for (const killed of [false, true]) {
            for (const diffUnknown of [false, true]) {
              const env = killed ? { SMITHERS_PREDICTIVE_CI: "off" } : {}
              const context = JSON.stringify({ stage, mode, status, killed, diffUnknown })
              const result = planChange({ ...change, diffUnknown }, model, { stage, mode, drift, env })
              const observed = [
                modes.indexOf(result.effectiveMode),
                Number(result.fallback),
                result.shadowWouldSkipTargets.length,
                result.skippedTargets.length
              ]
              expect(observed, context).toEqual(fixture.policy.slice(cursor, cursor + 4))
              cursor += 4
              expect([...result.selectedTargets].sort(), context).toEqual(labels)
              expect(result.decisions.map((d) => d.target), context).toEqual(result.selectedTargets)
              expect(result.decisions.every((d) => d.decision === "run"), context).toBe(true)
              const proposals = result.decisions.filter((d) => d.shadowDecision === "skip").map((d) => d.target)
              expect(result.shadowWouldSkipTargets, context).toEqual(proposals)
              expect(proposals, context).not.toContain(labels[0])
            }
          }
        }
      }
    }
    expect(cursor).toBe(fixture.policy.length)
  })
})
