import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import {
  CandidateTarget,
  DatasetProvenance,
  DecisionReasonCode,
  DriftState,
  EconomicsConfig,
  EvidenceVerdict,
  FEATURE_VERSION,
  FeatureContribution,
  FrozenCurveCutoff,
  FrozenPolicyCutoffs,
  MandatoryPolicy,
  PendingChange,
  PredictiveConfig,
  PredictiveMode,
  PredictiveObservation,
  ReproducibilityReceipt,
  SCHEMA_VERSION,
  Stage,
  StageCalibration,
  TargetDecision,
  TargetImpact
} from "../../src/predictive/Contract.ts"
import {
  canonicalDigest,
  canonicalJson,
  coldStartGoals,
  compareText,
  curveGoals,
  defaultEconomics,
  defaultMandatoryPolicy,
  defaultPredictiveConfig,
  evidenceRequirements,
  hasCriticalFileChange,
  inferEnvironmentStage,
  isMandatoryTarget,
  killSwitchActive,
  matchesPattern,
  paperBars,
  performanceTargets,
  resolveStage,
  STAGE_RANK,
  stagePolicies
} from "../../src/predictive/Rules.ts"

describe("Predictive CI contracts and rules", () => {
  it("validates observation attempt consistency and rejects contradictory outcomes", () => {
    const decode = Schema.decodeUnknownSync(PredictiveObservation)
    const base = {
      commit: "abc1234",
      at: 1_700_000_000_000,
      target: "//pkg/a:test",
      project: "pkg/a",
      files: ["pkg/a/src/index.ts"],
      durationMs: 250,
      graphDistance: 0
    }
    expect(decode({ ...base, attempts: [true], failed: false, flaky: false }).failed).toBe(false)
    expect(decode({ ...base, runId: "r1", attempts: [false, false], failed: true, flaky: false }).failed).toBe(true)
    expect(decode({ ...base, attempts: [false, true], failed: false, flaky: true }).flaky).toBe(true)
    expect(() => decode({ ...base, attempts: [], failed: false, flaky: false })).toThrow()
    expect(() => decode({ ...base, attempts: [false, true], failed: true, flaky: true })).toThrow()
    expect(() => decode({ ...base, attempts: [false, true], failed: false, flaky: false })).toThrow()
    expect(() => decode({ ...base, attempts: [false], failed: false, flaky: false })).toThrow()
    expect(() => decode({ ...base, attempts: [true], failed: false, flaky: false, graphDistance: -2 })).toThrow()
  })

  it("exposes versioned schemas and decodes all contract records", () => {
    expect(SCHEMA_VERSION).toBe(2)
    expect(FEATURE_VERSION).toBe("predictive-features-v2")
    const decodedImpact = Schema.decodeUnknownSync(TargetImpact)({
      directInputMatch: true,
      affectedInputRatio: 0.5,
      conservativeSelection: false,
      importReachable: true,
      importDistance: 1,
      symbolOverlapRatio: 0.75,
      affectedTestFiles: 3,
      affectedTestFileRatio: 0.25,
      exportedSignatureChange: true,
      runtimeBodyChange: true,
      typeOnlyChange: false,
      commentOnlyChange: false,
      hasOpenImport: false,
      unitGranularity: false
    })
    expect(decodedImpact.symbolOverlapRatio).toBe(0.75)
    expect(Schema.decodeUnknownSync(Stage)("pr")).toBe("pr")
    expect(Schema.decodeUnknownSync(DatasetProvenance)("imported-external")).toBe("imported-external")
    expect(Schema.decodeUnknownSync(PredictiveMode)("shadow")).toBe("shadow")
    expect(Schema.decodeUnknownSync(DecisionReasonCode)("diff-unavailable-fallback")).toBe("diff-unavailable-fallback")
    expect(Schema.decodeUnknownSync(DecisionReasonCode)("skipping-disabled")).toBe("skipping-disabled")
    expect(Schema.decodeUnknownSync(MandatoryPolicy)(defaultMandatoryPolicy)).toEqual(defaultMandatoryPolicy)
    expect(Schema.decodeUnknownSync(EconomicsConfig)(defaultEconomics)).toEqual(defaultEconomics)
    expect(Schema.decodeUnknownSync(PredictiveConfig)(defaultPredictiveConfig)).toEqual(defaultPredictiveConfig)
    expect(Schema.decodeUnknownSync(CandidateTarget)({ target: "//a:t", project: "a", graphDistance: 0 }).target).toBe(
      "//a:t"
    )
    expect(
      Schema.decodeUnknownSync(PendingChange)({
        commit: "c1",
        at: 1000,
        files: ["a/x.ts"],
        diffUnknown: false,
        candidates: [{ target: "//a:t", project: "a", graphDistance: 0 }]
      }).candidates
    ).toHaveLength(1)
    expect(
      Schema.decodeUnknownSync(FeatureContribution)({
        feature: "same_project",
        value: 1,
        contribution: 0.4,
        direction: "increases-risk"
      }).direction
    ).toBe("increases-risk")
    expect(
      Schema.decodeUnknownSync(TargetDecision)({
        target: "//a:t",
        decision: "run",
        shadowDecision: "run",
        mandatory: false,
        probability: 0.5,
        riskDensity: 0.5,
        expectedDurationMs: 1000,
        priorityRank: 1,
        reasonCode: "above-score-cutoff",
        summary: "selected",
        topSignals: []
      }).priorityRank
    ).toBe(1)
    expect(
      Schema.decodeUnknownSync(FrozenCurveCutoff)({
        targetRecall: 0.9,
        maxComputeGoal: 0.05,
        scoreCutoff: 0.1,
        densityCutoff: 0,
        countCutoff: 0,
        densityExponent: 0.4
      }).targetRecall
    ).toBe(0.9)
    expect(
      Schema.decodeUnknownSync(FrozenPolicyCutoffs)({
        weeklyScoreCutoff: 0.1,
        facebookScoreCutoff: 0.05,
        facebookCountCutoff: 2,
        curveCutoffs: []
      }).facebookCountCutoff
    ).toBe(2)
    expect(
      Schema.decodeUnknownSync(StageCalibration)({
        stage: "pr",
        scoreCutoff: 0.1,
        densityCutoff: 0.05,
        countCutoff: 0,
        densityExponent: 0.4,
        calibrationChangeRecall: 1,
        calibrationTestRecall: 0.96,
        calibrationSelectionRate: 0.2,
        calibrationComputeFraction: 0.18,
        calibrationFailedChanges: 40,
        calibrationFailures: 60,
        wilsonChangeRecallLower95: 0.91,
        meetsStageBar: true
      }).meetsStageBar
    ).toBe(true)
    expect(
      Schema.decodeUnknownSync(ReproducibilityReceipt)({
        schemaVersion: SCHEMA_VERSION,
        featureVersion: FEATURE_VERSION,
        provenance: "real-local-workspace",
        modelDigest: "abc",
        configDigest: "def",
        seed: 42,
        trainingCutoffAt: 1000,
        trainingChanges: 10,
        trainingObservations: 100,
        trainingGenuineFailures: 5,
        trainingGenuineFailingChanges: 4,
        trainingFlakyObservations: 1
      }).seed
    ).toBe(42)
    expect(
      Schema.decodeUnknownSync(DriftState)({
        status: "healthy",
        windowHours: 24,
        evaluatedAt: 2000,
        observedChanges: 10,
        observedFailedChanges: 2,
        missedFailedChanges: 0,
        observedChangeRecall: 1,
        scorePsi: 0.01,
        brierScore: 0.02,
        baselineBrierScore: 0.02,
        reason: "ok"
      }).status
    ).toBe("healthy")
    expect(
      Schema.decodeUnknownSync(EvidenceVerdict)({
        weeklyPointEstimateWithinTarget: true,
        weeklyTestRecall: 0.95,
        weeklySelectionRate: 0.2,
        facebookPointEstimateWithinTarget: true,
        shadowDaysObserved: 0,
        eligibleStages: [],
        blockers: []
      }).eligibleStages
    ).toEqual([])
  })

  it("encodes stage policies, monotonic stage precedence and CI environment inference", () => {
    expect(stagePolicies.agent.targetChangeRecall).toBe(0.95)
    expect(stagePolicies.agent.targetComputeSavings).toBe(0.95)
    expect(stagePolicies.local.targetChangeRecall).toBe(0.99)
    expect(stagePolicies.local.targetComputeSavings).toBe(0.9)
    expect(stagePolicies.draft.targetChangeRecall).toBe(0.995)
    expect(stagePolicies.draft.targetComputeSavings).toBe(0.85)
    expect(stagePolicies.pr.targetChangeRecall).toBe(0.999)
    expect(stagePolicies.pr.targetComputeSavings).toBe(0.8)
    expect(stagePolicies.merge.targetChangeRecall).toBe(0.9999)
    expect(stagePolicies.merge.targetComputeSavings).toBe(0.5)
    expect(stagePolicies.release.allowSkipping).toBe(false)
    expect(stagePolicies.release.deterministicOnly).toBe(true)
    expect(STAGE_RANK.release).toBeGreaterThan(STAGE_RANK.merge)

    // P0-4 regression: CI/push/merge_group never inherit local or agent; explicit stage can only tighten safety
    expect(inferEnvironmentStage({ GITHUB_EVENT_NAME: "release" })).toBe("release")
    expect(inferEnvironmentStage({ GITHUB_REF: "refs/tags/v1.0.0" })).toBe("release")
    expect(inferEnvironmentStage({ GITHUB_EVENT_NAME: "merge_group" })).toBe("merge")
    expect(inferEnvironmentStage({ GITHUB_EVENT_NAME: "pull_request" })).toBe("pr")
    expect(inferEnvironmentStage({ GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_DRAFT: "true" })).toBe("draft")
    expect(inferEnvironmentStage({ GITHUB_EVENT_NAME: "push" })).toBe("merge")
    expect(inferEnvironmentStage({ CI: "true" })).toBe("merge")
    expect(inferEnvironmentStage({ GITHUB_ACTIONS: "true" })).toBe("merge")
    expect(inferEnvironmentStage({ SMITHERS_AGENT: "1" })).toBe("agent")
    expect(inferEnvironmentStage({})).toBe("local")

    expect(resolveStage("release", undefined)).toBe("release")
    expect(resolveStage("release", "local")).toBe("release")
    expect(resolveStage("merge", "agent")).toBe("merge")
    expect(resolveStage("pr", "draft")).toBe("pr")
    expect(resolveStage("local", "pr")).toBe("pr")
    expect(resolveStage("agent", "release")).toBe("release")

    expect(evidenceRequirements.minRepositories).toBe(50)
    expect(evidenceRequirements.minEcosystems).toBe(8)
    expect(evidenceRequirements.minChanges).toBe(1_000_000)
    expect(evidenceRequirements.minObservations).toBe(100_000_000)
    expect(evidenceRequirements.minGenuineFailingChanges).toBe(30_000)
    expect(evidenceRequirements.minShadowDays).toBe(30)
    expect(curveGoals.map((point) => point.recall)).toEqual([0.9, 0.95, 0.99, 0.999, 0.9999, 1])
    expect(coldStartGoals.map((point) => point.changes)).toEqual([0, 100, 1_000, 10_000, 100_000])
    expect(paperBars.facebookMaxSelectionRate).toBe(0.33)
    expect(paperBars.weeklyMaxSelectionRate).toBe(0.3)
    expect(performanceTargets.stretch.predictionP95Ms).toBe(50)
  })

  it("activates the one-setting kill switch from config or environment", () => {
    expect(killSwitchActive({})).toBe(false)
    expect(killSwitchActive({}, { enabled: true })).toBe(false)
    expect(killSwitchActive({}, { enabled: false })).toBe(true)
    for (const value of ["0", "off", "false", "disabled", " OFF "]) {
      expect(killSwitchActive({ SMITHERS_PREDICTIVE_CI: value })).toBe(true)
    }
    expect(killSwitchActive({ SMITHERS_PREDICTIVE_CI: "1" })).toBe(false)
    for (const value of ["1", "true", "yes", "on", " True "]) {
      expect(killSwitchActive({ SMITHERS_CI_PREDICTIVE_OFF: value })).toBe(true)
    }
    expect(killSwitchActive({ SMITHERS_CI_PREDICTIVE_OFF: "0" })).toBe(false)
  })

  it("matches single and double wildcards in linear time without ReDoS", () => {
    expect(matchesPattern("a/*/c", "a/b/c")).toBe(true)
    expect(matchesPattern("a/*/c", "a/b/d/c")).toBe(false)
    expect(matchesPattern("a/**/c", "a/c")).toBe(true)
    expect(matchesPattern("a/**/c", "a/b/d/c")).toBe(true)
    expect(matchesPattern(".github/workflows/**", ".github/workflows/ci.yml")).toBe(true)
    expect(matchesPattern(".github/workflows/**", ".github/workflows/nested/ci.yml")).toBe(true)
    expect(matchesPattern("abc**", "abc")).toBe(true)
    expect(matchesPattern("abc*", "abc")).toBe(true)
    expect(matchesPattern("abc", "abcd")).toBe(false)
    const started = performance.now()
    expect(matchesPattern("*a*a*a*a*a*a*a*a*a*b", "a".repeat(2000))).toBe(false)
    expect(performance.now() - started).toBeLessThan(50)
  })

  it("identifies mandatory canonical labels and critical file changes", () => {
    expect(isMandatoryTarget({ target: "//a:unit", mandatory: true })).toBe(true)
    expect(isMandatoryTarget({ target: "//a:unit", tags: ["Security"] })).toBe(true)
    expect(isMandatoryTarget({ target: "//a:unit", rule: "AUTH" })).toBe(true)
    // P0-3 regression: canonical labels with slashes match default double-star patterns
    expect(isMandatoryTarget({ target: "//pkg:security" })).toBe(true)
    expect(isMandatoryTarget({ target: "//a/b:security-audit" })).toBe(true)
    expect(isMandatoryTarget({ target: "//a/b:auth-check" })).toBe(true)
    expect(isMandatoryTarget({ target: "//a/b:release-verify" })).toBe(true)
    expect(isMandatoryTarget({ target: "//db:migrations" })).toBe(true)
    expect(isMandatoryTarget({ target: "//a:unit", tags: ["fast"], rule: "test" })).toBe(false)
    expect(hasCriticalFileChange([".github/workflows/release.yml"])).toBe(true)
    expect(hasCriticalFileChange(["SECURITY.md"])).toBe(true)
    expect(hasCriticalFileChange(["packages/a/src/math.ts"])).toBe(false)
  })

  it("produces canonical JSON and SHA-256 digests invariant to key ordering", () => {
    const a = { z: 1, a: [true, null, { d: 4, b: 2, skip: undefined }] }
    const b = { a: [true, null, { b: 2, d: 4 }], z: 1 }
    expect(canonicalJson(a)).toBe(canonicalJson(b))
    expect(canonicalJson(a)).toBe("{\"a\":[true,null,{\"b\":2,\"d\":4}],\"z\":1}")
    expect(canonicalDigest(a)).toBe(canonicalDigest(b))
    expect(canonicalDigest(a)).toMatch(/^[0-9a-f]{64}$/)
    expect(compareText("a", "b")).toBe(-1)
    expect(compareText("b", "a")).toBe(1)
    expect(compareText("a", "a")).toBe(0)
  })
})
