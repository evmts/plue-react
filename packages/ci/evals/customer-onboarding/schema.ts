export const WAVE_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const
export type WaveNumber = (typeof WAVE_NUMBERS)[number]

export const CI_TIERS = ["default-10", "triggered-90"] as const
export type CiTier = (typeof CI_TIERS)[number]

export const CORPUS_SOURCES = ["benchmark-18", "public-inventory-12", "curated-70"] as const
export type CorpusSource = (typeof CORPUS_SOURCES)[number]

export const PACKAGE_MANAGERS = ["pnpm", "npm", "yarn", "bun", "polyglot"] as const
export type PackageManager = (typeof PACKAGE_MANAGERS)[number]

export const CUSTOMER_VERDICTS = ["buy", "use", "maybe", "skip", "broken"] as const
export type CustomerVerdict = (typeof CUSTOMER_VERDICTS)[number]

export const SCORES_1_TO_5 = [1, 2, 3, 4, 5] as const
export type Score1to5 = (typeof SCORES_1_TO_5)[number]

export const FALSE_CACHE_MISS_CATEGORIES = [
  "lockfile_env",
  "git_metadata",
  "monolithic_glob",
  "tool_unrecognized",
  "wrapper_overhead",
  "other"
] as const
export type FalseCacheMissCategory = (typeof FALSE_CACHE_MISS_CATEGORIES)[number]

export const RECOMMENDED_ACTIONS = [
  "none_already_great",
  "onboarding_prompt_pr",
  "smithers_engine_pr",
  "both_prs"
] as const
export type RecommendedAction = (typeof RECOMMENDED_ACTIONS)[number]

export const REQUIRED_USER_JOURNEY_IDS = [
  "landing-copy-prompt",
  "two-client-cloud-cas",
  "agentic-red-fix-green-mcp",
  "invite-gift-stripe-cancel",
  "chaos-fail-open",
  "day-30-drift"
] as const
export type CustomerUserJourneyId = (typeof REQUIRED_USER_JOURNEY_IDS)[number]

export interface CorpusRepo {
  readonly repo: string
  readonly wave: WaveNumber
  readonly ciTier: CiTier
  readonly sources: ReadonlyArray<CorpusSource>
  readonly workflow: string
  readonly packageManager: PackageManager
  readonly stack: ReadonlyArray<string>
  readonly difficultyNotes: string
}

export interface WaveDefinition {
  readonly wave: WaveNumber
  readonly name: string
  readonly focus: string
  readonly repos: ReadonlyArray<string>
}

export interface CustomerUserJourney {
  readonly id: CustomerUserJourneyId
  readonly title: string
  readonly description: string
  readonly persona: string
  readonly preconditions: ReadonlyArray<string>
  readonly steps: ReadonlyArray<string>
  readonly successCriteria: ReadonlyArray<string>
  readonly failureRedFlags: ReadonlyArray<string>
}

export interface CustomerOnboardingCorpus {
  readonly version: 1
  readonly name: string
  readonly description: string
  readonly totalRepos: number
  readonly waveCount: number
  readonly reposPerWave: number
  readonly defaultCiCount: number
  readonly triggeredCiCount: number
  readonly waves: ReadonlyArray<WaveDefinition>
  readonly repos: ReadonlyArray<CorpusRepo>
  readonly userJourneys: ReadonlyArray<CustomerUserJourney>
}

export interface OnboardingTiming {
  readonly checkoutMs: number
  /** Time spent installing Smithers, including retries. */
  readonly installMs: number
  /** Elapsed from before checkout through review of the generated graph. */
  readonly planReadyMs: number
  /** Same origin through the first verified baseline and Smithers pair. */
  readonly firstVerifiedMs: number
}

export interface CustomerEvalMetrics {
  readonly simulated?: boolean
  /** Missing in historical reports and attempts that never verified a pair. */
  readonly onboarding?: OnboardingTiming
  readonly baselineP50Ms: number
  readonly smithersP50Ms: number
  readonly baselineMeanMs: number
  readonly smithersMeanMs: number
  readonly baselineP95Ms: number
  readonly smithersP95Ms: number
  readonly speedupPct: number
  readonly cacheHitRatePct: number
  readonly mismatches: number
}

export interface FalseCacheMissAutopsy {
  readonly commitSha: string
  readonly editedPaths: ReadonlyArray<string>
  readonly unexpectedlyReranTarget: string
  readonly rootCauseInput: string
  readonly category: FalseCacheMissCategory
}

export interface CustomerEvalReport {
  readonly repo: string
  readonly wave: WaveNumber
  readonly ciTier: CiTier
  readonly evaluatorAgent: string
  readonly evaluatedAt: string
  readonly zeroTouch: boolean
  readonly crashed: boolean
  readonly manualHacksRequired: boolean
  readonly verdict: CustomerVerdict
  readonly score1to5: Score1to5
  readonly ecstatic: boolean
  readonly willingToPayMonthlyUsd: number
  readonly metrics: CustomerEvalMetrics
  readonly falseCacheMissAutopsy: ReadonlyArray<FalseCacheMissAutopsy>
  readonly recommendedAction: RecommendedAction
  readonly actionSummary: string
  readonly frictionNotes?: ReadonlyArray<string>
  readonly highlights?: ReadonlyArray<string>
}

export interface ScorecardViolation {
  readonly code:
    | "forbidden_repo"
    | "invalid_score"
    | "invalid_verdict"
    | "invalid_metric"
    | "speedup_inconsistent"
    | "crash_or_mismatch_cap"
    | "verdict_score_mismatch"
    | "slower_or_hacks_cap"
    | "ecstatic_five_gate"
    | "missing_action_summary"
    | "invalid_autopsy"
  readonly message: string
}

export interface ScorecardValidationResult {
  readonly valid: boolean
  readonly maxAllowedScore: Score1to5
  readonly cappedScore: Score1to5
  readonly violations: ReadonlyArray<ScorecardViolation>
}

export interface CorpusValidationResult {
  readonly valid: boolean
  readonly errors: ReadonlyArray<string>
}

const FORBIDDEN_REPO_PATTERN = /eliza/i
const REPO_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

const isFiniteNonNegative = (value: number): boolean => Number.isFinite(value) && value >= 0

const isVerdictScoreConsistent = (
  verdict: CustomerVerdict,
  score1to5: Score1to5,
  willingToPayMonthlyUsd: number
): boolean => {
  switch (verdict) {
    case "broken":
      return score1to5 === 1
    case "skip":
      return score1to5 <= 2
    case "maybe":
      return score1to5 >= 2 && score1to5 <= 3
    case "use":
      return score1to5 >= 3 && score1to5 <= 5
    case "buy":
      return score1to5 >= 4 && willingToPayMonthlyUsd > 0
  }
}

/**
 * Computes the strict upper-bound score allowed by the Customer-Persona rubric
 * independent of what the evaluator agent claimed.
 */
export const computeMaxAllowedScore = (report: CustomerEvalReport): Score1to5 => {
  const verdictConsistent = isVerdictScoreConsistent(
    report.verdict,
    report.score1to5,
    report.willingToPayMonthlyUsd
  )

  if (report.crashed || report.metrics.mismatches > 0 || report.verdict === "broken" || !verdictConsistent) {
    return 1
  }

  const netSlower = report.metrics.baselineP50Ms > 0
    ? report.metrics.smithersP50Ms >= report.metrics.baselineP50Ms || report.metrics.speedupPct <= 0
    : report.metrics.speedupPct <= 0

  if (netSlower || report.manualHacksRequired || report.verdict === "skip") {
    return 2
  }

  if (report.verdict === "maybe") {
    return 3
  }

  const meetsFiveBar = report.ecstatic &&
    report.zeroTouch &&
    !report.manualHacksRequired &&
    report.metrics.speedupPct >= 40 &&
    (report.verdict === "buy" || report.verdict === "use")

  if (!meetsFiveBar) {
    return 4
  }

  return 5
}

/**
 * Validates a CustomerEvalReport against all schema invariants and hard scoring caps:
 * - <= 1 if crashed, verdict/score mismatch, mismatches > 0, or verdict === "broken"
 * - <= 2 if net wall-clock slower (smithersP50Ms >= baselineP50Ms or speedupPct <= 0) or manualHacksRequired
 * - 5 ONLY if ecstatic + clean zero-touch setup + >= 40% faster
 */
export const validateScorecard = (report: CustomerEvalReport): ScorecardValidationResult => {
  const violations: Array<ScorecardViolation> = []

  if (FORBIDDEN_REPO_PATTERN.test(report.repo)) {
    violations.push({
      code: "forbidden_repo",
      message: `Repository "${report.repo}" matches forbidden eliza/elizaOS security blocklist`
    })
  }

  if (!SCORES_1_TO_5.includes(report.score1to5)) {
    violations.push({
      code: "invalid_score",
      message: `score1to5 must be an integer 1..5, received ${String(report.score1to5)}`
    })
  }

  if (!CUSTOMER_VERDICTS.includes(report.verdict)) {
    violations.push({
      code: "invalid_verdict",
      message: `verdict must be one of ${CUSTOMER_VERDICTS.join(", ")}`
    })
  }

  const m = report.metrics
  const t = m.onboarding
  if (
    t !== undefined && (
      t === null || ![t.checkoutMs, t.installMs, t.planReadyMs, t.firstVerifiedMs].every((v) =>
        Number.isFinite(v) && v > 0
      ) ||
      t.checkoutMs > t.planReadyMs || t.installMs > t.planReadyMs || t.planReadyMs > t.firstVerifiedMs
    )
  ) {
    violations.push({
      code: "invalid_metric",
      message:
        "onboarding requires finite positive durations, checkout and install within graph time, then first verified pair"
    })
  }
  const metricPairs: ReadonlyArray<readonly [string, number]> = [
    ["baselineP50Ms", m.baselineP50Ms],
    ["smithersP50Ms", m.smithersP50Ms],
    ["baselineMeanMs", m.baselineMeanMs],
    ["smithersMeanMs", m.smithersMeanMs],
    ["baselineP95Ms", m.baselineP95Ms],
    ["smithersP95Ms", m.smithersP95Ms],
    ["mismatches", m.mismatches],
    ["willingToPayMonthlyUsd", report.willingToPayMonthlyUsd]
  ]
  for (const [name, value] of metricPairs) {
    if (!isFiniteNonNegative(value)) {
      violations.push({
        code: "invalid_metric",
        message: `${name} must be a finite non-negative number, received ${String(value)}`
      })
    }
  }

  if (!Number.isFinite(m.cacheHitRatePct) || m.cacheHitRatePct < 0 || m.cacheHitRatePct > 100) {
    violations.push({
      code: "invalid_metric",
      message: `cacheHitRatePct must be within [0, 100], received ${String(m.cacheHitRatePct)}`
    })
  }

  if (!Number.isFinite(m.speedupPct)) {
    violations.push({
      code: "invalid_metric",
      message: `speedupPct must be finite, received ${String(m.speedupPct)}`
    })
  } else if (m.baselineP50Ms > 0) {
    const expectedSpeedupPct = ((m.baselineP50Ms - m.smithersP50Ms) / m.baselineP50Ms) * 100
    if (Math.abs(m.speedupPct - expectedSpeedupPct) > 2.0) {
      violations.push({
        code: "speedup_inconsistent",
        message: `speedupPct (${m.speedupPct.toFixed(1)}%) diverges from P50 delta (${expectedSpeedupPct.toFixed(1)}%)`
      })
    }
  }

  const verdictConsistent = isVerdictScoreConsistent(
    report.verdict,
    report.score1to5,
    report.willingToPayMonthlyUsd
  )
  if (!verdictConsistent) {
    violations.push({
      code: "verdict_score_mismatch",
      message:
        `Verdict "${report.verdict}" is inconsistent with score ${report.score1to5} and willingToPayMonthlyUsd=${report.willingToPayMonthlyUsd}`
    })
  }

  if ((report.crashed || m.mismatches > 0 || report.verdict === "broken") && report.score1to5 > 1) {
    violations.push({
      code: "crash_or_mismatch_cap",
      message: `Score must be <= 1 when crashed=${
        String(report.crashed)
      }, mismatches=${m.mismatches}, or verdict="${report.verdict}"`
    })
  }

  const netSlower = m.baselineP50Ms > 0 ? m.smithersP50Ms >= m.baselineP50Ms || m.speedupPct <= 0 : m.speedupPct <= 0
  if ((netSlower || report.manualHacksRequired) && report.score1to5 > 2) {
    violations.push({
      code: "slower_or_hacks_cap",
      message:
        `Score must be <= 2 when net wall-clock is not faster (speedupPct=${m.speedupPct}%) or manualHacksRequired=${
          String(report.manualHacksRequired)
        }`
    })
  }

  if (report.score1to5 === 5) {
    const failures: Array<string> = []
    if (!report.ecstatic) failures.push("ecstatic must be true")
    if (!report.zeroTouch) failures.push("zeroTouch must be true")
    if (report.manualHacksRequired) failures.push("manualHacksRequired must be false")
    if (m.speedupPct < 40) failures.push(`speedupPct must be >= 40% (got ${m.speedupPct}%)`)
    if (report.verdict !== "buy" && report.verdict !== "use") {
      failures.push(`verdict must be "buy" or "use" (got "${report.verdict}")`)
    }
    if (failures.length > 0) {
      violations.push({
        code: "ecstatic_five_gate",
        message: `Score 5/5 requires ecstatic + clean zero-touch setup + >=40% speedup: ${failures.join("; ")}`
      })
    }
  }

  if (report.recommendedAction !== "none_already_great" && report.actionSummary.trim().length === 0) {
    violations.push({
      code: "missing_action_summary",
      message: `actionSummary is required when recommendedAction is "${report.recommendedAction}"`
    })
  }

  for (const [index, autopsy] of report.falseCacheMissAutopsy.entries()) {
    if (!FALSE_CACHE_MISS_CATEGORIES.includes(autopsy.category)) {
      violations.push({
        code: "invalid_autopsy",
        message: `falseCacheMissAutopsy[${index}] has invalid category "${String(autopsy.category)}"`
      })
    }
    if (
      autopsy.commitSha.trim().length === 0 ||
      autopsy.unexpectedlyReranTarget.trim().length === 0 ||
      autopsy.rootCauseInput.trim().length === 0
    ) {
      violations.push({
        code: "invalid_autopsy",
        message: `falseCacheMissAutopsy[${index}] must specify commitSha, unexpectedlyReranTarget, and rootCauseInput`
      })
    }
    if (autopsy.editedPaths.length === 0) {
      violations.push({
        code: "invalid_autopsy",
        message: `falseCacheMissAutopsy[${index}] must include at least one editedPath`
      })
    }
  }

  const maxAllowedScore = computeMaxAllowedScore(report)
  const rawScore: Score1to5 = SCORES_1_TO_5.includes(report.score1to5) ? report.score1to5 : 1
  const cappedScore: Score1to5 = rawScore > maxAllowedScore ? maxAllowedScore : rawScore

  return {
    valid: violations.length === 0,
    maxAllowedScore,
    cappedScore,
    violations
  }
}

export const assertValidScorecard = (report: CustomerEvalReport): ScorecardValidationResult => {
  const result = validateScorecard(report)
  if (!result.valid) {
    const details = result.violations.map((v) => `[${v.code}] ${v.message}`).join("\n")
    throw new Error(`Invalid CustomerEvalReport for ${report.repo}:\n${details}`)
  }
  return result
}

/**
 * Validates all structural invariants of the 100-repo tiered corpus:
 * - Exactly 100 unique repos, zero eliza/elizaOS entries
 * - Exactly 10 waves x 10 repos (consistent between `repos` and `waves`)
 * - Exactly 10 repos in `default-10` and 90 in `triggered-90`
 * - All 6 required end-to-end customer user journeys present
 */
export const validateCorpus = (corpus: CustomerOnboardingCorpus): CorpusValidationResult => {
  const errors: Array<string> = []

  if (corpus.repos.length !== 100) {
    errors.push(`Expected exactly 100 repos, found ${corpus.repos.length}`)
  }
  if (corpus.totalRepos !== corpus.repos.length) {
    errors.push(`totalRepos (${corpus.totalRepos}) does not match repos.length (${corpus.repos.length})`)
  }
  if (corpus.waves.length !== 10) {
    errors.push(`Expected exactly 10 waves, found ${corpus.waves.length}`)
  }

  const seenLower = new Set<string>()
  const waveCounts = new Map<WaveNumber, Array<string>>()
  for (const w of WAVE_NUMBERS) waveCounts.set(w, [])

  let defaultCount = 0
  let triggeredCount = 0

  for (const entry of corpus.repos) {
    if (!REPO_SLUG_PATTERN.test(entry.repo)) {
      errors.push(`Invalid repo slug "${entry.repo}"`)
    }
    const lower = entry.repo.toLowerCase()
    if (seenLower.has(lower)) {
      errors.push(`Duplicate repo "${entry.repo}"`)
    }
    seenLower.add(lower)

    const haystacks = [entry.repo, entry.difficultyNotes, ...entry.stack]
    if (haystacks.some((text) => FORBIDDEN_REPO_PATTERN.test(text))) {
      errors.push(`Forbidden eliza/elizaOS reference found in repo "${entry.repo}"`)
    }

    if (!WAVE_NUMBERS.includes(entry.wave)) {
      errors.push(`Repo "${entry.repo}" has invalid wave ${String(entry.wave)}`)
    } else {
      waveCounts.get(entry.wave)?.push(entry.repo)
    }

    if (entry.ciTier === "default-10") {
      defaultCount += 1
    } else if (entry.ciTier === "triggered-90") {
      triggeredCount += 1
    } else {
      errors.push(`Repo "${entry.repo}" has invalid ciTier "${String(entry.ciTier)}"`)
    }

    if (entry.sources.length === 0) {
      errors.push(`Repo "${entry.repo}" must list at least one provenance source`)
    }
  }

  if (defaultCount !== 10) {
    errors.push(`Expected exactly 10 default-10 repos, found ${defaultCount}`)
  }
  if (triggeredCount !== 90) {
    errors.push(`Expected exactly 90 triggered-90 repos, found ${triggeredCount}`)
  }

  const seenWaveNumbers = new Set<number>()
  for (const waveDef of corpus.waves) {
    if (seenWaveNumbers.has(waveDef.wave)) {
      errors.push(`Duplicate wave definition for Wave ${waveDef.wave}`)
    }
    seenWaveNumbers.add(waveDef.wave)

    if (waveDef.repos.length !== 10) {
      errors.push(`Wave ${waveDef.wave} lists ${waveDef.repos.length} repos; expected 10`)
    }
    const fromRepos = waveCounts.get(waveDef.wave) ?? []
    if (fromRepos.length !== 10) {
      errors.push(`Wave ${waveDef.wave} has ${fromRepos.length} assigned repo objects; expected 10`)
    }
    const sortedDef = [...waveDef.repos].sort()
    const sortedAssigned = [...fromRepos].sort()
    if (sortedDef.join(",") !== sortedAssigned.join(",")) {
      errors.push(`Wave ${waveDef.wave} repo list diverges from repos[].wave assignments`)
    }
  }

  const journeyIds = new Set(corpus.userJourneys.map((j) => j.id))
  if (corpus.userJourneys.length !== REQUIRED_USER_JOURNEY_IDS.length) {
    errors.push(
      `Expected ${REQUIRED_USER_JOURNEY_IDS.length} userJourneys, found ${corpus.userJourneys.length}`
    )
  }
  for (const requiredId of REQUIRED_USER_JOURNEY_IDS) {
    if (!journeyIds.has(requiredId)) {
      errors.push(`Missing required customer user journey "${requiredId}"`)
    }
  }
  for (const journey of corpus.userJourneys) {
    if (
      journey.steps.length === 0 ||
      journey.successCriteria.length === 0 ||
      journey.failureRedFlags.length === 0
    ) {
      errors.push(`Journey "${journey.id}" must define steps, successCriteria, and failureRedFlags`)
    }
    if (FORBIDDEN_REPO_PATTERN.test(journey.description) || FORBIDDEN_REPO_PATTERN.test(journey.title)) {
      errors.push(`Forbidden eliza reference found in journey "${journey.id}"`)
    }
  }

  return {
    valid: errors.length === 0,
    errors
  }
}
