/**
 * Ten steps over real modules of this repository, run in one process.
 *
 * `record` runs every step and writes its trace. `check` prints, per step, the
 * result of really running it and whether each policy would have reused the
 * recorded result instead.
 *
 * The harness copies this file next to a copy of `packages/ci/src`.
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { make } from "../src/CodeTrace.ts"
import { trainPredictiveModel } from "./ci/predictive/Calibrate.ts"
import { groupChronologically, toPendingChange } from "./ci/predictive/Chronology.ts"
import { freezePolicyCutoffs, wilsonLower95 } from "./ci/predictive/Cutoffs.ts"
import { evaluateDrift, populationStabilityIndex } from "./ci/predictive/Drift.ts"
import { planChange } from "./ci/predictive/Policy.ts"
import { brierScore, fitPlattCalibrator, scoreHistogram } from "./ci/predictive/Prior.ts"
import { canonicalJson, inferEnvironmentStage, resolveStage } from "./ci/predictive/Rules.ts"
import { fields, fill, toText, unknown, value, variable } from "./ci/inventory/Expression.ts"
import { wildcard } from "./ci/inventory/Wildcard.ts"

const random = (seed: number) => () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return seed / 2 ** 32
}

const observations = (commits: number) => {
  const next = random(7)
  const rows = []
  for (let commit = 0; commit < commits; commit++) {
    const files = Array.from({ length: 1 + Math.floor(next() * 3) }, () => `packages/p${Math.floor(next() * 6)}/src/f${Math.floor(next() * 5)}.ts`)
    for (let target = 0; target < 12; target++) {
      const near = files.some((file) => file.startsWith(`packages/p${target % 6}/`))
      const failed = next() < (near ? 0.35 : 0.02)
      const flaky = !failed && next() < 0.03
      const at = 1_760_000_000_000 + commit * 7_200_000
      rows.push({
        commit: `c${commit}`, at, completedAt: at + 60_000, target: `//packages/p${target % 6}:t${target}`, project: `p${target % 6}`,
        files, attempts: flaky ? [false, true] : [!failed], failed, flaky, durationMs: 1000 + target * 500, graphDistance: near ? 0 : 2,
        changedLines: files.length * 10
      })
    }
  }
  return rows
}

const rows = observations(60)
const samples = Array.from({ length: 400 }, (_, i) => {
  const next = random(i + 1)
  const probability = next()
  return { runKey: `r${i % 40}`, target: `t${i % 10}`, probability, failed: next() < probability * 0.4, durationMs: 500 + i, estMs: 500 + i, mandatory: false, commit: `r${i % 40}` }
})
const driftModel = { receipt: { modelDigest: "m", trainingCutoffAt: 999_000_000 }, calibrationHistogram: [0.6, 0.1, 0.1, 0.1, 0.05, 0.05, 0, 0, 0, 0], baselineBrier: 0.1 }
const scope = {
  context: (name: string) =>
    name === "github" ? fields((field) => field === "ref" ? value("refs/heads/main") : field === "sha" ? variable("sha", "SHA") : undefined)
      : name === "matrix" ? value({ os: ["linux", "macos"], node: 26 })
      : name === "vars" ? unknown("a repository variable") : undefined
}

const steps: Record<string, () => unknown> = {
  group: () => groupChronologically(rows).map(toPendingChange),
  train: () => trainPredictiveModel(rows),
  plan: () => {
    const { predictionLatencyMs: _, ...plan } = planChange(toPendingChange(groupChronologically(rows).at(-1)!), trainPredictiveModel(rows.slice(0, 240)), { stage: "pr", mode: "shadow" })
    return plan
  },
  drift: () => evaluateDrift(driftModel as never, samples.map((sample, i) => ({
    commit: sample.runKey, at: 1e9 - i, stage: "pr" as const, modelDigest: "m", fullVerification: true, target: sample.target,
    probability: sample.probability, shadowDecision: "run" as const, failed: sample.failed, flaky: false
  })), "pr", 1e9),
  cutoffs: () => freezePolicyCutoffs(samples as never),
  calibrator: () => fitPlattCalibrator(samples.map((sample) => sample.probability * 4 - 2), Uint8Array.from(samples, (sample) => sample.failed ? 1 : 0)),
  scores: () => [brierScore([0.1, 0.8], Uint8Array.of(0, 1)), scoreHistogram(samples.map((sample) => sample.probability)), wilsonLower95(18, 20), populationStabilityIndex([0.2, 0.8], [0.4, 0.6])],
  stage: () => [inferEnvironmentStage({ CI: "true", GITHUB_EVENT_NAME: "pull_request" }), resolveStage("pr", "local"), canonicalJson({ b: 1, a: [2, null] })],
  expression: () => [
    fill("on ${{ github.ref }} at ${{ github.sha }}", scope as never),
    fill("${{ matrix.node >= 20 && 'new' || 'old' }} ${{ format('{0}-{1}', matrix.os[0], contains(github.ref, 'main')) }}", scope as never),
    fill("${{ vars.x }}", scope as never), toText(1e21)
  ],
  wildcard: () => [
    wildcard([..."src/*.ts"], [..."src/index.ts"], (token) => token === "*", (token, item) => token === "*" ? item !== "/" : token === item),
    wildcard([..."src/*.ts"], [..."src/a/b.ts"], (token) => token === "*", (token, item) => token === "*" ? item !== "/" : token === item)
  ]
}

const digest = (work: () => unknown): string => {
  let text: string
  try { text = JSON.stringify(work()) } catch (error) { text = `threw ${String(error)}` }
  return createHash("sha256").update(text).digest("hex")
}

const site = { url: import.meta.url, line: readFileSync(new URL(import.meta.url), "utf8").split("\n").findIndex((line) => line.startsWith("const steps")) + 1 }
const file = process.env["TRACES"] ?? fileURLToPath(new URL("traces.log", import.meta.url))
const traced = make({ file })
const program = make({ file, policy: "program" })
const only = process.env["STEPS"]?.split(",")

const out: Record<string, unknown> = {}
for (const step of only ?? Object.keys(steps)) {
  const before = traced.tokenFor(step, "")
  const started = performance.now()
  const result = digest(process.argv.includes("record") ? () => traced.observe(step, "", site, steps[step]!) : steps[step]!)
  out[step] = { result, traced: before, program: program.tokenFor(step, ""), why: traced.explained.get(step), ms: performance.now() - started }
}
console.log(JSON.stringify(out))
