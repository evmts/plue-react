import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  type CustomerEvalReport,
  type CustomerOnboardingCorpus,
  FALSE_CACHE_MISS_CATEGORIES,
  type FalseCacheMissCategory,
  RECOMMENDED_ACTIONS,
  type RecommendedAction,
  type Score1to5,
  validateCorpus,
  validateScorecard,
  WAVE_NUMBERS,
  type WaveNumber
} from "./schema.ts"

export interface ComparisonMetrics {
  readonly measuredRepos: number
  readonly unqualifiedRepos: number
  readonly slowerRepos: number
  readonly unchangedRepos: number
  readonly atLeast10xRepos: number
  readonly medianRepoSpeedup: number | null
  readonly onboarding: {
    readonly repos: number
    readonly checkoutP50Ms: number | null
    readonly installP50Ms: number | null
    readonly planReadyP50Ms: number | null
    readonly firstVerifiedP50Ms: number | null
  }
}

export interface PooledLatencyMetrics {
  readonly comparison: ComparisonMetrics
  readonly baselineP50Ms: number
  readonly smithersP50Ms: number
  readonly baselineMeanMs: number
  readonly smithersMeanMs: number
  readonly baselineP95Ms: number
  readonly smithersP95Ms: number
  readonly pooledSpeedupPct: number
  readonly meanCacheHitRatePct: number
}

export interface WaveAggregateSummary {
  readonly wave: WaveNumber
  readonly repoCount: number
  readonly validReportCount: number
  readonly invalidReportCount: number
  readonly zeroTouch4To5Count: number
  readonly zeroTouch4To5RatePct: number
  readonly ecstatic5Count: number
  readonly ecstatic5RatePct: number
  readonly buyCount: number
  readonly useCount: number
  readonly buyOrUseRatePct: number
  readonly crashCount: number
  readonly mismatchRepoCount: number
  readonly manualHacksCount: number
  readonly meanScore1to5: number
  readonly medianScore1to5: number
  readonly pooled: PooledLatencyMetrics
  readonly recommendedActions: Readonly<Record<RecommendedAction, number>>
}

export interface FalseCacheMissCategorySummary {
  readonly category: FalseCacheMissCategory
  readonly count: number
  readonly sharePct: number
  readonly affectedRepos: ReadonlyArray<string>
  readonly sampleRootCauses: ReadonlyArray<string>
}

export interface HardnessRankingEntry {
  readonly repo: string
  readonly wave: WaveNumber
  readonly hardnessScore: number
  readonly cappedScore: Score1to5 | null
  readonly speedupPct: number | null
  readonly falseCacheMissCount: number
  readonly evaluated: boolean
  readonly reason: string
}

export interface Default10PromotionResult {
  readonly updatedCorpus: CustomerOnboardingCorpus
  readonly selectedDefault10: ReadonlyArray<HardnessRankingEntry>
  readonly promoted: ReadonlyArray<string>
  readonly demoted: ReadonlyArray<string>
  readonly unchanged: ReadonlyArray<string>
}

export interface FullEvalAggregate {
  readonly totalReports: number
  readonly validReports: number
  readonly invalidReports: number
  readonly overallZeroTouch4To5RatePct: number
  readonly overallEcstatic5RatePct: number
  readonly overallBuyOrUseRatePct: number
  readonly overallMeanScore1to5: number
  readonly overallPooled: PooledLatencyMetrics
  readonly waves: ReadonlyArray<WaveAggregateSummary>
  readonly topFalseCacheMissCategories: ReadonlyArray<FalseCacheMissCategorySummary>
  readonly default10Promotion?: Default10PromotionResult
}

const DEFAULT_CORPUS_URL = new URL("./corpus-100.json", import.meta.url)

export const round1 = (value: number): number => Math.round(value * 10) / 10

export const mean = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) return 0
  let total = 0
  for (const v of values) total += v
  return total / values.length
}

/**
 * Deterministic nearest-rank / linear interpolation percentile for p in [0, 100].
 */
export const percentile = (values: ReadonlyArray<number>, p: number): number => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 1) return sorted[0] ?? 0
  const clamped = Math.max(0, Math.min(100, p))
  const rank = (clamped / 100) * (sorted.length - 1)
  const lowerIndex = Math.floor(rank)
  const upperIndex = Math.ceil(rank)
  const lower = sorted[lowerIndex] ?? 0
  const upper = sorted[upperIndex] ?? lower
  if (lowerIndex === upperIndex) return lower
  return lower + (upper - lower) * (rank - lowerIndex)
}

export const loadCorpus100 = (corpusPath?: string): CustomerOnboardingCorpus => {
  const raw = corpusPath !== undefined
    ? readFileSync(corpusPath, "utf8")
    : readFileSync(DEFAULT_CORPUS_URL, "utf8")
  const parsed = JSON.parse(raw) as CustomerOnboardingCorpus
  const validation = validateCorpus(parsed)
  if (!validation.valid) {
    throw new Error(`Invalid corpus-100.json:\n${validation.errors.join("\n")}`)
  }
  return parsed
}

// Do not give repeated submissions extra weight or silently select the best retry.
export const compareRepos = (reports: ReadonlyArray<CustomerEvalReport>): ComparisonMetrics => {
  const unique = new Map<string, CustomerEvalReport | null>()
  for (const r of reports) {
    const key = r.repo.toLowerCase()
    unique.set(key, unique.has(key) ? null : r)
  }
  const factors: number[] = []
  const checkout: number[] = []
  const install: number[] = []
  const plan: number[] = []
  const verified: number[] = []
  for (const r of unique.values()) {
    if (!r || r.metrics.simulated || r.crashed || r.metrics.mismatches !== 0 || !validateScorecard(r).valid) continue
    const { baselineP50Ms, smithersP50Ms, onboarding } = r.metrics
    if (baselineP50Ms <= 0 || smithersP50Ms <= 0) continue
    const ratio = baselineP50Ms / smithersP50Ms
    if (!Number.isFinite(ratio)) continue
    factors.push(ratio)
    if (onboarding) {
      checkout.push(onboarding.checkoutMs)
      install.push(onboarding.installMs)
      plan.push(onboarding.planReadyMs)
      verified.push(onboarding.firstVerifiedMs)
    }
  }
  const median = (values: number[]) => values.length ? percentile(values, 50) : null
  return {
    measuredRepos: factors.length,
    unqualifiedRepos: unique.size - factors.length,
    slowerRepos: factors.filter((x) => x < 1).length,
    unchangedRepos: factors.filter((x) => x === 1).length,
    atLeast10xRepos: factors.filter((x) => x >= 10).length,
    medianRepoSpeedup: median(factors),
    onboarding: {
      repos: install.length,
      checkoutP50Ms: median(checkout),
      installP50Ms: median(install),
      planReadyP50Ms: median(plan),
      firstVerifiedP50Ms: median(verified)
    }
  }
}

const computePooledMetrics = (reports: ReadonlyArray<CustomerEvalReport>): PooledLatencyMetrics => {
  const comparison = compareRepos(reports)
  if (reports.length === 0) {
    return {
      comparison,
      baselineP50Ms: 0,
      smithersP50Ms: 0,
      baselineMeanMs: 0,
      smithersMeanMs: 0,
      baselineP95Ms: 0,
      smithersP95Ms: 0,
      pooledSpeedupPct: 0,
      meanCacheHitRatePct: 0
    }
  }
  const baselineP50s = reports.map((r) => r.metrics.baselineP50Ms)
  const smithersP50s = reports.map((r) => r.metrics.smithersP50Ms)
  const baselineMeans = reports.map((r) => r.metrics.baselineMeanMs)
  const smithersMeans = reports.map((r) => r.metrics.smithersMeanMs)
  const baselineP95s = reports.map((r) => r.metrics.baselineP95Ms)
  const smithersP95s = reports.map((r) => r.metrics.smithersP95Ms)
  const hitRates = reports.map((r) => r.metrics.cacheHitRatePct)

  const baselineP50Ms = round1(percentile(baselineP50s, 50))
  const smithersP50Ms = round1(percentile(smithersP50s, 50))
  const baselineMeanMs = round1(mean(baselineMeans))
  const smithersMeanMs = round1(mean(smithersMeans))
  const baselineP95Ms = round1(percentile(baselineP95s, 95))
  const smithersP95Ms = round1(percentile(smithersP95s, 95))
  const pooledSpeedupPct = baselineP50Ms > 0
    ? round1(((baselineP50Ms - smithersP50Ms) / baselineP50Ms) * 100)
    : 0

  return {
    comparison,
    baselineP50Ms,
    smithersP50Ms,
    baselineMeanMs,
    smithersMeanMs,
    baselineP95Ms,
    smithersP95Ms,
    pooledSpeedupPct,
    meanCacheHitRatePct: round1(mean(hitRates))
  }
}

export const aggregateWaveReports = (
  wave: WaveNumber,
  reports: ReadonlyArray<CustomerEvalReport>
): WaveAggregateSummary => {
  const waveReports = reports.filter((r) => r.wave === wave)
  const count = waveReports.length

  const actionCounts: Record<RecommendedAction, number> = {
    none_already_great: 0,
    onboarding_prompt_pr: 0,
    smithers_engine_pr: 0,
    both_prs: 0
  }

  let validReportCount = 0
  let invalidReportCount = 0
  let zeroTouch4To5Count = 0
  let ecstatic5Count = 0
  let buyCount = 0
  let useCount = 0
  let crashCount = 0
  let mismatchRepoCount = 0
  let manualHacksCount = 0
  const cappedScores: Array<number> = []

  for (const report of waveReports) {
    const validation = validateScorecard(report)
    if (validation.valid) {
      validReportCount += 1
    } else {
      invalidReportCount += 1
    }
    const effectiveScore = validation.cappedScore
    cappedScores.push(effectiveScore)

    if (
      report.zeroTouch &&
      !report.crashed &&
      !report.manualHacksRequired &&
      report.metrics.mismatches === 0 &&
      effectiveScore >= 4
    ) {
      zeroTouch4To5Count += 1
    }
    if (effectiveScore === 5) ecstatic5Count += 1
    if (report.verdict === "buy") buyCount += 1
    if (report.verdict === "use") useCount += 1
    if (report.crashed) crashCount += 1
    if (report.metrics.mismatches > 0) mismatchRepoCount += 1
    if (report.manualHacksRequired) manualHacksCount += 1

    if (RECOMMENDED_ACTIONS.includes(report.recommendedAction)) {
      actionCounts[report.recommendedAction] += 1
    }
  }

  const pct = (n: number): number => (count === 0 ? 0 : round1((n / count) * 100))

  return {
    wave,
    repoCount: count,
    validReportCount,
    invalidReportCount,
    zeroTouch4To5Count,
    zeroTouch4To5RatePct: pct(zeroTouch4To5Count),
    ecstatic5Count,
    ecstatic5RatePct: pct(ecstatic5Count),
    buyCount,
    useCount,
    buyOrUseRatePct: pct(buyCount + useCount),
    crashCount,
    mismatchRepoCount,
    manualHacksCount,
    meanScore1to5: round1(mean(cappedScores)),
    medianScore1to5: round1(percentile(cappedScores, 50)),
    pooled: computePooledMetrics(waveReports),
    recommendedActions: actionCounts
  }
}

export const aggregateFalseCacheMisses = (
  reports: ReadonlyArray<CustomerEvalReport>
): ReadonlyArray<FalseCacheMissCategorySummary> => {
  const byCategory = new Map<
    FalseCacheMissCategory,
    { count: number; repos: Set<string>; causes: Set<string> }
  >()
  for (const category of FALSE_CACHE_MISS_CATEGORIES) {
    byCategory.set(category, { count: 0, repos: new Set(), causes: new Set() })
  }

  let totalAutopsies = 0
  for (const report of reports) {
    for (const autopsy of report.falseCacheMissAutopsy) {
      const bucket = byCategory.get(autopsy.category)
      if (bucket === undefined) continue
      bucket.count += 1
      bucket.repos.add(report.repo)
      if (bucket.causes.size < 5) {
        bucket.causes.add(autopsy.rootCauseInput)
      }
      totalAutopsies += 1
    }
  }

  const results: Array<FalseCacheMissCategorySummary> = []
  for (const [category, bucket] of byCategory.entries()) {
    if (bucket.count === 0) continue
    results.push({
      category,
      count: bucket.count,
      sharePct: totalAutopsies === 0 ? 0 : round1((bucket.count / totalAutopsies) * 100),
      affectedRepos: [...bucket.repos].sort(),
      sampleRootCauses: [...bucket.causes]
    })
  }

  results.sort((a, b) => b.count - a.count || a.category.localeCompare(b.category))
  return results
}

/**
 * Deterministic hardness score identifying the most regression-prone repos for promotion to `default-10`.
 */
export const computeRepoHardness = (
  report: CustomerEvalReport
): { readonly score: number; readonly reason: string } => {
  const validation = validateScorecard(report)
  const capped = validation.cappedScore
  let score = 0
  const reasons: Array<string> = []

  if (report.crashed) {
    score += 100
    reasons.push("crashed")
  }
  if (report.metrics.mismatches > 0) {
    score += 80 + Math.min(20, report.metrics.mismatches * 5)
    reasons.push(`${report.metrics.mismatches} mismatches`)
  }
  if (report.verdict === "broken") {
    score += 50
    reasons.push("verdict=broken")
  }
  if (report.manualHacksRequired) {
    score += 30
    reasons.push("manual hacks")
  }
  const scoreDeficit = 5 - capped
  if (scoreDeficit > 0) {
    score += scoreDeficit * 15
    reasons.push(`score=${capped}/5`)
  }
  if (report.metrics.speedupPct <= 0) {
    score += 25
    reasons.push(`speedup=${round1(report.metrics.speedupPct)}%`)
  } else if (report.metrics.speedupPct < 20) {
    score += 10
    reasons.push(`low-speedup=${round1(report.metrics.speedupPct)}%`)
  }
  if (report.falseCacheMissAutopsy.length > 0) {
    score += Math.min(25, report.falseCacheMissAutopsy.length * 5)
    reasons.push(`${report.falseCacheMissAutopsy.length} false-misses`)
  }
  if (!report.zeroTouch) {
    score += 5
    reasons.push("non-zero-touch")
  }

  return {
    score,
    reason: reasons.length > 0 ? reasons.join(", ") : "clean baseline candidate"
  }
}

/**
 * Selects the exact 10 hardest / most regression-prone repos to run in `default-10` CI.
 * If fewer than 10 distinct corpus repos have reports, remaining slots are preserved from existing `default-10` repos.
 */
export const selectDefault10Hardest = (
  reports: ReadonlyArray<CustomerEvalReport>,
  corpus: CustomerOnboardingCorpus
): ReadonlyArray<HardnessRankingEntry> => {
  const corpusByLower = new Map(corpus.repos.map((r) => [r.repo.toLowerCase(), r] as const))

  // If multiple reports exist for the same repo, use the latest by evaluatedAt.
  const latestByLower = new Map<string, CustomerEvalReport>()
  for (const report of reports) {
    const key = report.repo.toLowerCase()
    if (!corpusByLower.has(key)) continue
    const prev = latestByLower.get(key)
    if (prev === undefined || report.evaluatedAt >= prev.evaluatedAt) {
      latestByLower.set(key, report)
    }
  }

  const evaluatedRankings: Array<HardnessRankingEntry> = []
  for (const [key, report] of latestByLower.entries()) {
    const corpusRepo = corpusByLower.get(key)
    if (corpusRepo === undefined) continue
    const validation = validateScorecard(report)
    const hardness = computeRepoHardness(report)
    evaluatedRankings.push({
      repo: corpusRepo.repo,
      wave: corpusRepo.wave,
      hardnessScore: hardness.score,
      cappedScore: validation.cappedScore,
      speedupPct: round1(report.metrics.speedupPct),
      falseCacheMissCount: report.falseCacheMissAutopsy.length,
      evaluated: true,
      reason: hardness.reason
    })
  }

  evaluatedRankings.sort((a, b) =>
    b.hardnessScore - a.hardnessScore ||
    (a.cappedScore ?? 5) - (b.cappedScore ?? 5) ||
    (a.speedupPct ?? 0) - (b.speedupPct ?? 0) ||
    b.falseCacheMissCount - a.falseCacheMissCount ||
    a.repo.localeCompare(b.repo)
  )

  const selected: Array<HardnessRankingEntry> = evaluatedRankings.slice(0, 10)
  const selectedSet = new Set(selected.map((entry) => entry.repo.toLowerCase()))

  // Backfill up to 10 from existing default-10 repos (then remaining corpus if needed) when < 10 evaluated.
  if (selected.length < 10) {
    const incumbents = corpus.repos.filter(
      (r) => r.ciTier === "default-10" && !selectedSet.has(r.repo.toLowerCase())
    )
    for (const repo of incumbents) {
      if (selected.length >= 10) break
      selected.push({
        repo: repo.repo,
        wave: repo.wave,
        hardnessScore: 0,
        cappedScore: null,
        speedupPct: null,
        falseCacheMissCount: 0,
        evaluated: false,
        reason: "existing default-10 incumbent (not yet evaluated)"
      })
      selectedSet.add(repo.repo.toLowerCase())
    }
  }

  if (selected.length < 10) {
    for (const repo of corpus.repos) {
      if (selected.length >= 10) break
      if (selectedSet.has(repo.repo.toLowerCase())) continue
      selected.push({
        repo: repo.repo,
        wave: repo.wave,
        hardnessScore: 0,
        cappedScore: null,
        speedupPct: null,
        falseCacheMissCount: 0,
        evaluated: false,
        reason: "corpus fallback slot"
      })
      selectedSet.add(repo.repo.toLowerCase())
    }
  }

  return selected
}

/**
 * Returns a new corpus with the 10 hardest repos promoted to `default-10` and the other 90 in `triggered-90`.
 */
export const promoteDefault10InCorpus = (
  corpus: CustomerOnboardingCorpus,
  reports: ReadonlyArray<CustomerEvalReport>
): Default10PromotionResult => {
  const selectedDefault10 = selectDefault10Hardest(reports, corpus)
  const nextDefaultSet = new Set(selectedDefault10.map((entry) => entry.repo.toLowerCase()))
  const prevDefaultSet = new Set(
    corpus.repos.filter((r) => r.ciTier === "default-10").map((r) => r.repo.toLowerCase())
  )

  const promoted: Array<string> = []
  const demoted: Array<string> = []
  const unchanged: Array<string> = []

  const updatedRepos = corpus.repos.map((entry) => {
    const key = entry.repo.toLowerCase()
    const isNextDefault = nextDefaultSet.has(key)
    const wasDefault = prevDefaultSet.has(key)
    if (isNextDefault && !wasDefault) promoted.push(entry.repo)
    else if (!isNextDefault && wasDefault) demoted.push(entry.repo)
    else if (isNextDefault && wasDefault) unchanged.push(entry.repo)

    return {
      ...entry,
      ciTier: isNextDefault ? ("default-10" as const) : ("triggered-90" as const)
    }
  })

  const updatedCorpus: CustomerOnboardingCorpus = {
    ...corpus,
    repos: updatedRepos
  }

  const check = validateCorpus(updatedCorpus)
  if (!check.valid) {
    throw new Error(`Promoted corpus violated invariants:\n${check.errors.join("\n")}`)
  }

  return {
    updatedCorpus,
    selectedDefault10,
    promoted: promoted.sort(),
    demoted: demoted.sort(),
    unchanged: unchanged.sort()
  }
}

export const aggregateAllWaves = (
  reports: ReadonlyArray<CustomerEvalReport>,
  corpus?: CustomerOnboardingCorpus
): FullEvalAggregate => {
  const waves: Array<WaveAggregateSummary> = []
  for (const wave of WAVE_NUMBERS) {
    const summary = aggregateWaveReports(wave, reports)
    if (summary.repoCount > 0) {
      waves.push(summary)
    }
  }

  let validReports = 0
  let invalidReports = 0
  let zeroTouch4To5 = 0
  let ecstatic5 = 0
  let buyOrUse = 0
  const cappedScores: Array<number> = []

  for (const report of reports) {
    const validation = validateScorecard(report)
    if (validation.valid) validReports += 1
    else invalidReports += 1
    cappedScores.push(validation.cappedScore)
    if (
      report.zeroTouch &&
      !report.crashed &&
      !report.manualHacksRequired &&
      report.metrics.mismatches === 0 &&
      validation.cappedScore >= 4
    ) {
      zeroTouch4To5 += 1
    }
    if (validation.cappedScore === 5) ecstatic5 += 1
    if (report.verdict === "buy" || report.verdict === "use") buyOrUse += 1
  }

  const total = reports.length
  const pct = (n: number): number => (total === 0 ? 0 : round1((n / total) * 100))

  const base: FullEvalAggregate = {
    totalReports: total,
    validReports,
    invalidReports,
    overallZeroTouch4To5RatePct: pct(zeroTouch4To5),
    overallEcstatic5RatePct: pct(ecstatic5),
    overallBuyOrUseRatePct: pct(buyOrUse),
    overallMeanScore1to5: round1(mean(cappedScores)),
    overallPooled: computePooledMetrics(reports),
    waves,
    topFalseCacheMissCategories: aggregateFalseCacheMisses(reports)
  }

  if (corpus !== undefined) {
    return {
      ...base,
      default10Promotion: promoteDefault10InCorpus(corpus, reports)
    }
  }

  return base
}

export const formatMarkdownSummary = (summary: FullEvalAggregate): string => {
  const { comparison } = summary.overallPooled
  const timing = comparison.onboarding
  const ms = (value: number | null) => value === null ? "unmeasured" : String(value) + "ms"
  const lines: Array<string> = [
    `# Customer-Persona Onboarding Eval Summary`,
    ``,
    `- **Evaluated reports:** ${summary.totalReports} (${summary.validReports} valid, ${summary.invalidReports} capped/invalid)`,
    `- **Zero-Touch 4–5/5 Rate:** ${summary.overallZeroTouch4To5RatePct}%`,
    `- **Ecstatic 5/5 Rate:** ${summary.overallEcstatic5RatePct}%`,
    `- **Buy/Use Rate:** ${summary.overallBuyOrUseRatePct}%`,
    `- **Mean Capped Score:** ${summary.overallMeanScore1to5} / 5`,
    `- **Per-repo P50 speedup** ${
      comparison.medianRepoSpeedup === null ? "unmeasured" : String(comparison.medianRepoSpeedup) + "× median"
    } across ${comparison.measuredRepos} repos. ${comparison.slowerRepos} slower, ${comparison.unchangedRepos} unchanged, ${comparison.atLeast10xRepos} at least 10×, ${comparison.unqualifiedRepos} unqualified among submitted repos.`,
    `- **Onboarding medians** across ${timing.repos} timed repos. Checkout ${ms(timing.checkoutP50Ms)}, install ${
      ms(timing.installP50Ms)
    }, checkout through graph review ${ms(timing.planReadyP50Ms)}, checkout through first verified pair ${
      ms(timing.firstVerifiedP50Ms)
    }.`,
    `- **Pooled P50 / Mean / P95:** Baseline ${summary.overallPooled.baselineP50Ms}ms / ${summary.overallPooled.baselineMeanMs}ms / ${summary.overallPooled.baselineP95Ms}ms vs Smithers ${summary.overallPooled.smithersP50Ms}ms / ${summary.overallPooled.smithersMeanMs}ms / ${summary.overallPooled.smithersP95Ms}ms (${summary.overallPooled.pooledSpeedupPct}% P50 speedup)`,
    ``,
    `## Wave-by-Wave Breakdown`,
    `| Wave | Repos | Zero-Touch 4–5/5 | Ecstatic 5/5 | Mean Score | Pooled P50 Speedup | Cache Hit | Crashes | Mismatches |`,
    `| ---: | ----: | ---------------: | -----------: | ---------: | -----------------: | --------: | ------: | ---------: |`,
    ...summary.waves.map((w) =>
      `| ${w.wave} | ${w.repoCount} | ${w.zeroTouch4To5RatePct}% | ${w.ecstatic5RatePct}% | ${w.meanScore1to5} | ${w.pooled.pooledSpeedupPct}% | ${w.pooled.meanCacheHitRatePct}% | ${w.crashCount} | ${w.mismatchRepoCount} |`
    )
  ]

  if (summary.topFalseCacheMissCategories.length > 0) {
    lines.push(
      ``,
      `## Top Recurring False Cache Miss Categories`,
      `| Category | Occurrences | Share | Affected Repos |`,
      `| -------- | ----------: | ----: | -------------- |`,
      ...summary.topFalseCacheMissCategories.map((c) =>
        `| \`${c.category}\` | ${c.count} | ${c.sharePct}% | ${c.affectedRepos.join(", ")} |`
      )
    )
  }

  if (summary.default10Promotion !== undefined) {
    lines.push(
      ``,
      `## Auto-Promoted \`default-10\` Hardest Repos`,
      ...summary.default10Promotion.selectedDefault10.map((entry, idx) =>
        `${idx + 1}. \`${entry.repo}\` (Wave ${entry.wave}, hardness=${entry.hardnessScore}, reason: ${entry.reason})`
      )
    )
  }

  return lines.join("\n")
}

export const loadReportsFromPath = (inputPath: string): ReadonlyArray<CustomerEvalReport> => {
  const resolved = resolve(inputPath)
  const stat = statSync(resolved)
  const reports: Array<CustomerEvalReport> = []

  const parseFile = (filePath: string): void => {
    const content = readFileSync(filePath, "utf8").trim()
    if (content.length === 0) return
    if (filePath.endsWith(".jsonl")) {
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed.length === 0) continue
        reports.push(JSON.parse(trimmed) as CustomerEvalReport)
      }
    } else {
      const parsed = JSON.parse(content) as CustomerEvalReport | Array<CustomerEvalReport>
      if (Array.isArray(parsed)) {
        reports.push(...parsed)
      } else {
        reports.push(parsed)
      }
    }
  }

  if (stat.isDirectory()) {
    for (const entry of readdirSync(resolved).sort()) {
      if (entry.endsWith(".json") || entry.endsWith(".jsonl")) {
        parseFile(join(resolved, entry))
      }
    }
  } else {
    parseFile(resolved)
  }

  return reports
}

const runCli = (argv: ReadonlyArray<string>): number => {
  let reportsPath: string | undefined
  let promoteOutPath: string | undefined
  let markdown = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--reports" && argv[i + 1] !== undefined) {
      reportsPath = argv[i + 1]
      i += 1
    } else if (arg === "--promote-out" && argv[i + 1] !== undefined) {
      promoteOutPath = argv[i + 1]
      i += 1
    } else if (arg === "--markdown") {
      markdown = true
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        [
          "Usage: aggregate.ts --reports <file.json|file.jsonl|dir> [--markdown] [--promote-out <corpus.json>]",
          "Computes wave-by-wave Zero-Touch 4-5/5 Rate, pooled P50/Mean/P95, top False Cache Miss categories,",
          "and auto-promotes the 10 hardest repos into default-10."
        ].join("\n") + "\n"
      )
      return 0
    }
  }

  if (reportsPath === undefined) {
    process.stderr.write("Error: --reports <path> is required\n")
    return 1
  }

  const corpus = loadCorpus100()
  const reports = loadReportsFromPath(reportsPath)
  const summary = aggregateAllWaves(reports, corpus)

  if (promoteOutPath !== undefined && summary.default10Promotion !== undefined) {
    writeFileSync(promoteOutPath, JSON.stringify(summary.default10Promotion.updatedCorpus, null, 2) + "\n", "utf8")
  }

  const output = markdown ? formatMarkdownSummary(summary) : JSON.stringify(summary, null, 2)
  process.stdout.write(output + "\n")
  return 0
}

const isDirectExecution = process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectExecution) {
  process.exitCode = runCli(process.argv.slice(2))
}
