import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import {
  aggregateAllWaves,
  aggregateFalseCacheMisses,
  compareRepos,
  formatMarkdownSummary,
  loadCorpus100,
  promoteDefault10InCorpus
} from "../../evals/customer-onboarding/aggregate.ts"
import { buildCustomerOnboardingPrompt, buildJourneyPrompt } from "../../evals/customer-onboarding/prompt.ts"
import {
  checkHostResourceGuard,
  executeWave,
  LOCAL_HEAVY_RAM_LIMIT_BYTES,
  parseRunnerArgs,
  planWaveExecution
} from "../../evals/customer-onboarding/runner.ts"
import {
  assertValidScorecard,
  type CustomerEvalReport,
  type CustomerOnboardingCorpus,
  REQUIRED_USER_JOURNEY_IDS,
  validateCorpus,
  validateScorecard,
  WAVE_NUMBERS
} from "../../evals/customer-onboarding/schema.ts"

const makeReport = (overrides: Partial<CustomerEvalReport> = {}): CustomerEvalReport => ({
  repo: "wevm/viem",
  wave: 1,
  ciTier: "default-10",
  evaluatorAgent: "codex-astra",
  evaluatedAt: "2026-12-18T03:00:00.000Z",
  zeroTouch: true,
  crashed: false,
  manualHacksRequired: false,
  verdict: "buy",
  score1to5: 5,
  ecstatic: true,
  willingToPayMonthlyUsd: 200,
  metrics: {
    baselineP50Ms: 10_000,
    smithersP50Ms: 5_000,
    baselineMeanMs: 11_000,
    smithersMeanMs: 5_500,
    baselineP95Ms: 18_000,
    smithersP95Ms: 8_500,
    speedupPct: 50,
    cacheHitRatePct: 82,
    mismatches: 0
  },
  falseCacheMissAutopsy: [],
  recommendedAction: "none_already_great",
  actionSummary: "Clean zero-touch onboarding with 50% P50 wall-clock speedup.",
  frictionNotes: [],
  highlights: ["Zero-touch setup worked on first run."],
  ...overrides
})

describe("CustomerOnboarding 100-repo corpus", () => {
  it("contains 100 unique repos, zero eliza entries, 10x10 waves, 10 default-10 / 90 triggered-90, and 6 user journeys", () => {
    const corpus = loadCorpus100()
    const validation = validateCorpus(corpus)
    expect(validation.errors).toEqual([])
    expect(validation.valid).toBe(true)

    expect(corpus.repos).toHaveLength(100)
    const uniqueLower = new Set(corpus.repos.map((r) => r.repo.toLowerCase()))
    expect(uniqueLower.size).toBe(100)

    // Strict zero-eliza check on raw corpus JSON as well as structured entries.
    const rawJson = readFileSync(
      new URL("../../evals/customer-onboarding/corpus-100.json", import.meta.url),
      "utf8"
    )
    expect(rawJson).not.toMatch(/eliza/i)

    // Exactly 10 waves x 10 repos
    expect(corpus.waves).toHaveLength(10)
    for (const waveNum of WAVE_NUMBERS) {
      const waveDef = corpus.waves.find((w) => w.wave === waveNum)
      expect(waveDef).toBeDefined()
      expect(waveDef?.repos).toHaveLength(10)
      const assigned = corpus.repos.filter((r) => r.wave === waveNum)
      expect(assigned).toHaveLength(10)
    }

    // Exactly 10 default-10 and 90 triggered-90
    expect(corpus.repos.filter((r) => r.ciTier === "default-10")).toHaveLength(10)
    expect(corpus.repos.filter((r) => r.ciTier === "triggered-90")).toHaveLength(90)

    // Includes all 18 benchmark repos and all 12 public inventory repos
    expect(corpus.repos.filter((r) => r.sources.includes("benchmark-18"))).toHaveLength(18)
    expect(corpus.repos.filter((r) => r.sources.includes("public-inventory-12"))).toHaveLength(12)

    // Includes all 6 required end-to-end customer journeys
    expect(corpus.userJourneys.map((j) => j.id)).toEqual([...REQUIRED_USER_JOURNEY_IDS])
  })

  it("lists the pinned benchmark repos with the workflow and package manager of their archived runs", () => {
    const benchmarks = new URL("../../benchmarks/", import.meta.url)
    const pins: ReadonlyArray<
      { readonly repo: string; readonly workflowPath: string; readonly archivedRunsFile: string }
    > = JSON.parse(readFileSync(new URL("predictive-repos.json", benchmarks), "utf8"))
    const entries = loadCorpus100().repos.filter((r) => r.sources.includes("benchmark-18"))
    expect(entries.map((r) => `${r.repo} ${r.workflow}`).sort()).toEqual(
      pins.map((pin) => `${pin.repo} ${pin.workflowPath}`).sort()
    )

    const lockfiles = {
      "bun.lock": "bun",
      "bun.lockb": "bun",
      "package-lock.json": "npm",
      "pnpm-lock.yaml": "pnpm",
      "yarn.lock": "yarn"
    }
    const wrong = pins.flatMap((pin) => {
      const entry = entries.find((r) => r.repo === pin.repo)!
      const runs: ReadonlyArray<{ readonly changedFiles?: ReadonlyArray<string> }> = gunzipSync(
        readFileSync(new URL(pin.archivedRunsFile, benchmarks))
      ).toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line))
      const changed = new Set(runs.flatMap((run) => run.changedFiles ?? []))
      const shown = Object.entries(lockfiles).flatMap(([file, manager]) => changed.has(file) ? [manager] : [])
      return shown.includes(entry.packageManager)
        ? []
        : [`${pin.repo}: ${entry.packageManager}, not ${shown.join("/")}`]
    })
    expect(wrong).toEqual([])
  })

  it("rejects corrupted corpus with duplicate repos, eliza entries, or unbalanced tiers", () => {
    const corpus = loadCorpus100()
    const mutated: CustomerOnboardingCorpus = {
      ...corpus,
      repos: corpus.repos.map((entry, idx) =>
        idx === 0
          ? { ...entry, repo: "elizaOS/eliza", ciTier: "triggered-90" }
          : idx === 1
          ? { ...entry, repo: corpus.repos[2]!.repo }
          : entry
      )
    }
    const result = validateCorpus(mutated)
    expect(result.valid).toBe(false)
    expect(result.errors.some((e) => e.includes("eliza"))).toBe(true)
    expect(result.errors.some((e) => e.includes("Duplicate repo"))).toBe(true)
    expect(result.errors.some((e) => e.includes("default-10"))).toBe(true)
  })
})

describe("CustomerOnboarding blind prompt & strict 1-5 scorecard caps", () => {
  it("measures the median of repo ratios and keeps missing onboarding times unknown", () => {
    const onboarding = { checkoutMs: 7, installMs: 12, planReadyMs: 45, firstVerifiedMs: 90 }
    const metrics = makeReport().metrics
    expect(compareRepos([]).medianRepoSpeedup).toBeNull()
    expect(compareRepos([makeReport({ metrics: { ...metrics, simulated: true } })]).measuredRepos).toBe(0)
    expect(compareRepos([makeReport()]).onboarding.installP50Ms).toBeNull()
    expect(compareRepos([
      makeReport({ metrics: { ...metrics, onboarding } }),
      makeReport({ repo: "org/b", metrics: { ...metrics, baselineP50Ms: 100, smithersP50Ms: 10, speedupPct: 90 } }),
      makeReport({
        repo: "org/c",
        verdict: "skip",
        score1to5: 2,
        ecstatic: false,
        metrics: { ...metrics, baselineP50Ms: 250, smithersP50Ms: 500, speedupPct: -100 }
      }),
      makeReport({ repo: "org/failed", crashed: true }),
      makeReport({ repo: "org/mismatch", metrics: { ...metrics, mismatches: 1 } }),
      makeReport({ repo: "org/retry" }),
      makeReport({ repo: "Org/Retry" })
    ])).toEqual({
      measuredRepos: 3,
      unqualifiedRepos: 3,
      slowerRepos: 1,
      unchangedRepos: 0,
      atLeast10xRepos: 1,
      medianRepoSpeedup: 2,
      onboarding: { repos: 1, checkoutP50Ms: 7, installP50Ms: 12, planReadyP50Ms: 45, firstVerifiedP50Ms: 90 }
    })
    for (
      const bad of [null, {}, { ...onboarding, installMs: 0 }, { ...onboarding, planReadyMs: 100 }, {
        ...onboarding,
        firstVerifiedMs: Infinity
      }]
    ) {
      const report = makeReport({ metrics: { ...metrics, onboarding: bad as typeof onboarding } })
      expect(validateScorecard(report).valid).toBe(false)
    }
  })

  it("generates zero-knowledge customer prompts for repos and all 6 user journeys", () => {
    const corpus = loadCorpus100()
    const repo = corpus.repos[0]!
    expect(buildCustomerOnboardingPrompt(repo)).not.toContain("--commits 10")
    const prompt = buildCustomerOnboardingPrompt(repo, { evaluatorAgent: "claude-fable", commitsToMeasure: 10 })

    const graph = prompt.indexOf("Optimize the build graph")
    const pilot = prompt.indexOf("--commits 1 --json")
    expect(graph).toBeGreaterThan(0)
    expect(pilot).toBeGreaterThan(graph)
    expect(prompt.indexOf("--commits 10 --json")).toBeGreaterThan(pilot)
    expect(prompt).toContain("firstVerifiedMs")
    expect(prompt).toContain(repo.repo)
    expect(prompt).toContain("Public info ONLY")
    expect(prompt).toContain("False Cache Miss Autopsy")
    expect(prompt).toContain("Score <= 1")
    expect(prompt).toContain("Score <= 2")
    expect(prompt).toContain("Score 5")
    expect(prompt).toContain("claude-fable")

    for (const journey of corpus.userJourneys) {
      const journeyPrompt = buildJourneyPrompt(journey, { evaluatorAgent: "gemini-neon" })
      expect(journeyPrompt).toContain(journey.id)
      expect(journeyPrompt).toContain(journey.title)
      expect(journeyPrompt).toContain("gemini-neon")
    }
  })

  it("accepts a clean ecstatic 5/5 buy scorecard with >=40% speedup", () => {
    const report = makeReport()
    const result = assertValidScorecard(report)
    expect(result.valid).toBe(true)
    expect(result.maxAllowedScore).toBe(5)
    expect(result.cappedScore).toBe(5)
  })

  it("caps score at <= 1 when crashed, exit-code mismatch, or verdict mismatch occurs", () => {
    const crashed = validateScorecard(makeReport({ crashed: true, score1to5: 4, verdict: "use" }))
    expect(crashed.valid).toBe(false)
    expect(crashed.maxAllowedScore).toBe(1)
    expect(crashed.cappedScore).toBe(1)
    expect(crashed.violations.some((v) => v.code === "crash_or_mismatch_cap")).toBe(true)

    const mismatched = validateScorecard(
      makeReport({
        score1to5: 3,
        verdict: "maybe",
        ecstatic: false,
        metrics: { ...makeReport().metrics, mismatches: 2 }
      })
    )
    expect(mismatched.valid).toBe(false)
    expect(mismatched.maxAllowedScore).toBe(1)
    expect(mismatched.cappedScore).toBe(1)

    const verdictMismatch = validateScorecard(
      makeReport({ verdict: "skip", score1to5: 4, ecstatic: false })
    )
    expect(verdictMismatch.valid).toBe(false)
    expect(verdictMismatch.maxAllowedScore).toBe(1)
    expect(verdictMismatch.cappedScore).toBe(1)
    expect(verdictMismatch.violations.some((v) => v.code === "verdict_score_mismatch")).toBe(true)

    const buyZeroUsd = validateScorecard(
      makeReport({ verdict: "buy", score1to5: 4, ecstatic: false, willingToPayMonthlyUsd: 0 })
    )
    expect(buyZeroUsd.valid).toBe(false)
    expect(buyZeroUsd.maxAllowedScore).toBe(1)
    expect(buyZeroUsd.violations.some((v) => v.code === "verdict_score_mismatch")).toBe(true)
  })

  it("caps score at <= 2 when net wall-clock is slower or manual hacks are required", () => {
    const slower = validateScorecard(
      makeReport({
        score1to5: 3,
        verdict: "maybe",
        ecstatic: false,
        willingToPayMonthlyUsd: 0,
        metrics: {
          baselineP50Ms: 10_000,
          smithersP50Ms: 11_000,
          baselineMeanMs: 10_500,
          smithersMeanMs: 11_500,
          baselineP95Ms: 15_000,
          smithersP95Ms: 16_000,
          speedupPct: -10,
          cacheHitRatePct: 25,
          mismatches: 0
        }
      })
    )
    expect(slower.valid).toBe(false)
    expect(slower.maxAllowedScore).toBe(2)
    expect(slower.cappedScore).toBe(2)
    expect(slower.violations.some((v) => v.code === "slower_or_hacks_cap")).toBe(true)

    const manualHacks = validateScorecard(
      makeReport({
        score1to5: 4,
        verdict: "use",
        ecstatic: false,
        zeroTouch: false,
        manualHacksRequired: true,
        willingToPayMonthlyUsd: 0
      })
    )
    expect(manualHacks.valid).toBe(false)
    expect(manualHacks.maxAllowedScore).toBe(2)
    expect(manualHacks.cappedScore).toBe(2)
    expect(manualHacks.violations.some((v) => v.code === "slower_or_hacks_cap")).toBe(true)
  })

  it("blocks score 5/5 unless ecstatic + zero-touch + >=40% faster", () => {
    const tooSlowFor5 = validateScorecard(
      makeReport({
        score1to5: 5,
        ecstatic: true,
        metrics: {
          ...makeReport().metrics,
          baselineP50Ms: 10_000,
          smithersP50Ms: 7_000,
          speedupPct: 30
        }
      })
    )
    expect(tooSlowFor5.valid).toBe(false)
    expect(tooSlowFor5.maxAllowedScore).toBe(4)
    expect(tooSlowFor5.cappedScore).toBe(4)
    expect(tooSlowFor5.violations.some((v) => v.code === "ecstatic_five_gate")).toBe(true)

    const notEcstatic = validateScorecard(makeReport({ score1to5: 5, ecstatic: false }))
    expect(notEcstatic.valid).toBe(false)
    expect(notEcstatic.maxAllowedScore).toBe(4)
    expect(notEcstatic.cappedScore).toBe(4)

    const notZeroTouch = validateScorecard(makeReport({ score1to5: 5, zeroTouch: false }))
    expect(notZeroTouch.valid).toBe(false)
    expect(notZeroTouch.maxAllowedScore).toBe(4)
    expect(notZeroTouch.cappedScore).toBe(4)
  })

  it("rejects forbidden eliza reports, speedup inflation, and missing action summaries", () => {
    const bad = validateScorecard(
      makeReport({
        repo: "elizaOS/plugin-foo",
        metrics: { ...makeReport().metrics, speedupPct: 90 },
        recommendedAction: "smithers_engine_pr",
        actionSummary: "   "
      })
    )
    expect(bad.valid).toBe(false)
    const codes = bad.violations.map((v) => v.code)
    expect(codes).toContain("forbidden_repo")
    expect(codes).toContain("speedup_inconsistent")
    expect(codes).toContain("missing_action_summary")
  })
})

describe("CustomerOnboarding wave aggregation, false cache miss autopsy & default-10 auto-promotion", () => {
  it("aggregates wave-by-wave Zero-Touch 4-5/5 Rate, pooled P50/Mean/P95, false cache misses, and auto-promotes hardest 10", () => {
    const corpus = loadCorpus100()
    const reports: ReadonlyArray<CustomerEvalReport> = [
      // Wave 1: 1 ecstatic 5/5, 1 solid 4/5, 1 crashed (claimed 3 but capped to 1)
      makeReport({
        repo: "vitejs/vite",
        wave: 1,
        ciTier: "triggered-90",
        score1to5: 5,
        verdict: "buy",
        ecstatic: true
      }),
      makeReport({
        repo: "trpc/trpc",
        wave: 1,
        ciTier: "triggered-90",
        score1to5: 4,
        verdict: "use",
        ecstatic: false,
        willingToPayMonthlyUsd: 0,
        metrics: {
          baselineP50Ms: 20_000,
          smithersP50Ms: 12_000,
          baselineMeanMs: 22_000,
          smithersMeanMs: 13_000,
          baselineP95Ms: 30_000,
          smithersP95Ms: 18_000,
          speedupPct: 40,
          cacheHitRatePct: 70,
          mismatches: 0
        },
        falseCacheMissAutopsy: [
          {
            commitSha: "abc1234",
            editedPaths: ["README.md"],
            unexpectedlyReranTarget: "typecheck",
            rootCauseInput: ".git/HEAD",
            category: "git_metadata"
          }
        ],
        recommendedAction: "smithers_engine_pr",
        actionSummary: "Exclude .git/HEAD from typecheck action digest."
      }),
      makeReport({
        repo: "wevm/ox",
        wave: 1,
        ciTier: "triggered-90",
        crashed: true,
        zeroTouch: false,
        score1to5: 3, // Intentionally inflated -> aggregator must cap to 1!
        verdict: "broken",
        ecstatic: false,
        willingToPayMonthlyUsd: 0,
        metrics: {
          baselineP50Ms: 8_000,
          smithersP50Ms: 9_000,
          baselineMeanMs: 8_500,
          smithersMeanMs: 9_500,
          baselineP95Ms: 12_000,
          smithersP95Ms: 14_000,
          speedupPct: -12.5,
          cacheHitRatePct: 10,
          mismatches: 1
        },
        falseCacheMissAutopsy: [
          {
            commitSha: "def5678",
            editedPaths: ["packages/ox/docs.md"],
            unexpectedlyReranTarget: "test",
            rootCauseInput: "pnpm-lock.yaml + CI_ENV",
            category: "lockfile_env"
          },
          {
            commitSha: "ghi9012",
            editedPaths: ["CHANGELOG.md"],
            unexpectedlyReranTarget: "test",
            rootCauseInput: "**/*",
            category: "monolithic_glob"
          }
        ],
        recommendedAction: "both_prs",
        actionSummary: "Fix crash on pnpm workspace glob and document env inputs."
      }),
      // Wave 2: 2 clean repos + 1 slow repo with repeated lockfile_env false cache miss
      makeReport({
        repo: "colinhacks/zod",
        wave: 2,
        ciTier: "triggered-90",
        score1to5: 2,
        verdict: "skip",
        ecstatic: false,
        zeroTouch: true,
        manualHacksRequired: false,
        willingToPayMonthlyUsd: 0,
        metrics: {
          baselineP50Ms: 4_000,
          smithersP50Ms: 4_600,
          baselineMeanMs: 4_200,
          smithersMeanMs: 4_800,
          baselineP95Ms: 6_000,
          smithersP95Ms: 7_000,
          speedupPct: -15,
          cacheHitRatePct: 40,
          mismatches: 0
        },
        falseCacheMissAutopsy: [
          {
            commitSha: "111aaaa",
            editedPaths: ["docs/intro.md"],
            unexpectedlyReranTarget: "test-node",
            rootCauseInput: "NODE_OPTIONS",
            category: "lockfile_env"
          },
          {
            commitSha: "222bbbb",
            editedPaths: ["docs/api.md"],
            unexpectedlyReranTarget: "lint",
            rootCauseInput: "SMITHERS_WRAPPER_STARTUP",
            category: "wrapper_overhead"
          }
        ],
        recommendedAction: "smithers_engine_pr",
        actionSummary: "Reduce short-command wrapper overhead and filter benign NODE_OPTIONS."
      }),
      makeReport({
        repo: "honojs/hono",
        wave: 2,
        ciTier: "triggered-90",
        score1to5: 5,
        verdict: "buy",
        ecstatic: true
      })
    ]

    const falseMisses = aggregateFalseCacheMisses(reports)
    expect(falseMisses[0]?.category).toBe("lockfile_env")
    expect(falseMisses[0]?.count).toBe(2)
    expect(falseMisses[0]?.affectedRepos).toEqual(["colinhacks/zod", "wevm/ox"])

    const summary = aggregateAllWaves(reports, corpus)
    expect(summary.totalReports).toBe(5)
    expect(summary.validReports).toBe(4)
    expect(summary.invalidReports).toBe(1)

    const wave1 = summary.waves.find((w) => w.wave === 1)
    expect(wave1).toBeDefined()
    expect(wave1?.repoCount).toBe(3)
    expect(wave1?.zeroTouch4To5Count).toBe(2)
    expect(wave1?.zeroTouch4To5RatePct).toBe(66.7)
    expect(wave1?.crashCount).toBe(1)
    expect(wave1?.mismatchRepoCount).toBe(1)
    expect(wave1?.pooled.baselineP50Ms).toBe(10_000)
    expect(wave1?.pooled.smithersP50Ms).toBe(9_000)

    const wave2 = summary.waves.find((w) => w.wave === 2)
    expect(wave2).toBeDefined()
    expect(wave2?.zeroTouch4To5RatePct).toBe(50)

    // Auto-promotion puts hardest evaluated repos (wevm/ox, colinhacks/zod) into default-10
    // while keeping exact 10 default-10 / 90 triggered-90 invariant.
    const promotion = promoteDefault10InCorpus(corpus, reports)
    expect(promotion.selectedDefault10).toHaveLength(10)
    expect(promotion.selectedDefault10[0]?.repo).toBe("wevm/ox")
    expect(promotion.selectedDefault10[1]?.repo).toBe("colinhacks/zod")
    expect(promotion.promoted).toContain("wevm/ox")
    expect(promotion.promoted).toContain("colinhacks/zod")
    expect(validateCorpus(promotion.updatedCorpus).valid).toBe(true)

    const markdown = formatMarkdownSummary(summary)
    expect(markdown).toContain("Wave-by-Wave Breakdown")
    expect(markdown).toContain("Top Recurring False Cache Miss Categories")
    expect(markdown).toContain("lockfile_env")
    expect(markdown).toContain("wevm/ox")
  })
})

describe("CustomerOnboarding wave runner CLI & host RAM guard", () => {
  it("refuses heavy local execution on <= 16 GiB RAM hosts and blocks decommissioned Latitude hosts", () => {
    const blocked16G = checkHostResourceGuard({
      backend: "local",
      mbpHost: "williams-macbook-pro-2.tailb2be76.ts.net",
      repoCount: 10,
      totalMemoryBytes: LOCAL_HEAVY_RAM_LIMIT_BYTES
    })
    expect(blocked16G.allowed).toBe(false)
    expect(blocked16G.reason).toContain("<= 16 GiB")

    const blockedLocalhostMbp = checkHostResourceGuard({
      backend: "mbp-codex",
      mbpHost: "localhost",
      repoCount: 10,
      totalMemoryBytes: 8 * 1024 * 1024 * 1024
    })
    expect(blockedLocalhostMbp.allowed).toBe(false)

    const blockedLatitude = checkHostResourceGuard({
      backend: "mbp-codex",
      mbpHost: "nyc-01.example.com",
      repoCount: 10,
      totalMemoryBytes: 64 * 1024 * 1024 * 1024
    })
    expect(blockedLatitude.allowed).toBe(false)
    expect(blockedLatitude.reason).toContain("Latitude")

    // Allowed on <= 16 GiB when dry-run, cfbox, or remote mbp-codex
    expect(
      checkHostResourceGuard({
        backend: "dry-run",
        mbpHost: "williams-macbook-pro-2.tailb2be76.ts.net",
        repoCount: 10,
        totalMemoryBytes: LOCAL_HEAVY_RAM_LIMIT_BYTES
      }).allowed
    ).toBe(true)

    expect(
      checkHostResourceGuard({
        backend: "cfbox",
        mbpHost: "williams-macbook-pro-2.tailb2be76.ts.net",
        repoCount: 10,
        totalMemoryBytes: LOCAL_HEAVY_RAM_LIMIT_BYTES
      }).allowed
    ).toBe(true)

    expect(
      checkHostResourceGuard({
        backend: "mbp-codex",
        mbpHost: "williams-macbook-pro-2.tailb2be76.ts.net",
        repoCount: 10,
        totalMemoryBytes: LOCAL_HEAVY_RAM_LIMIT_BYTES
      }).allowed
    ).toBe(true)

    // Allowed locally on > 16 GiB RAM host
    expect(
      checkHostResourceGuard({
        backend: "local",
        mbpHost: "williams-macbook-pro-2.tailb2be76.ts.net",
        repoCount: 10,
        totalMemoryBytes: 64 * 1024 * 1024 * 1024
      }).allowed
    ).toBe(true)
  })

  it("executes --dry-run wave and tier runs cleanly and writes prompts when --out is given", async () => {
    const corpus = loadCorpus100()
    const tempDir = mkdtempSync(join(tmpdir(), "smithers-eval-dry-run-"))

    try {
      const parsed = parseRunnerArgs([
        "--wave",
        "1",
        "--backend",
        "dry-run",
        "--concurrency",
        "10",
        "--agent",
        "codex-astra",
        "--out",
        tempDir
      ])
      expect(parsed).not.toBe("help")
      if (parsed === "help") return

      const result = await executeWave(corpus, {
        ...parsed,
        totalMemoryBytes: LOCAL_HEAVY_RAM_LIMIT_BYTES
      })
      expect(result.plan.selectedCount).toBe(10)
      expect(result.plan.batchCount).toBe(1)
      expect(result.okCount).toBe(10)
      expect(result.errorCount).toBe(0)
      expect(result.outcomes.every((o) => o.status === "dry-run")).toBe(true)
      expect(existsSync(join(tempDir, "plan.json"))).toBe(true)
      expect(existsSync(join(tempDir, "prompts", "smithersai__smithers.prompt.md"))).toBe(true)

      const default10Plan = planWaveExecution(corpus, {
        tier: "default-10",
        backend: "cfbox",
        concurrency: 5,
        evaluatorAgent: "claude-fable",
        mbpHost: "williams-macbook-pro-2.tailb2be76.ts.net",
        commitsToMeasure: 10,
        smithersCiPackage: "smithers-ci@1.0.0-rc.25",
        totalMemoryBytes: LOCAL_HEAVY_RAM_LIMIT_BYTES
      })
      expect(default10Plan.selectedCount).toBe(10)
      expect(default10Plan.batchCount).toBe(2)

      const triggered90Plan = planWaveExecution(corpus, {
        tier: "triggered-90",
        backend: "dry-run",
        concurrency: 10,
        evaluatorAgent: "gemini-neon",
        mbpHost: "williams-macbook-pro-2.tailb2be76.ts.net",
        commitsToMeasure: 10,
        smithersCiPackage: "smithers-ci@1.0.0-rc.25",
        totalMemoryBytes: LOCAL_HEAVY_RAM_LIMIT_BYTES
      })
      expect(triggered90Plan.selectedCount).toBe(90)
      expect(triggered90Plan.batchCount).toBe(9)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it("throws when planning local execution on <= 16 GiB RAM host or invalid CLI args", () => {
    const corpus = loadCorpus100()
    expect(() =>
      planWaveExecution(corpus, {
        wave: 1,
        backend: "local",
        concurrency: 10,
        evaluatorAgent: "codex-astra",
        mbpHost: "williams-macbook-pro-2.tailb2be76.ts.net",
        commitsToMeasure: 10,
        smithersCiPackage: "smithers-ci@1.0.0-rc.25",
        totalMemoryBytes: LOCAL_HEAVY_RAM_LIMIT_BYTES
      })
    ).toThrow(/<= 16 GiB/)

    expect(() => parseRunnerArgs(["--wave", "11"])).toThrow(/1\.\.10/)
    expect(() => parseRunnerArgs(["--tier", "unknown"])).toThrow(/default-10/)
    expect(() => parseRunnerArgs(["--backend", "bogus"])).toThrow(/cfbox/)
    expect(() => parseRunnerArgs(["--concurrency", "0"])).toThrow(/positive integer/)
  })
})

describe.skipIf(process.platform === "win32")("onboarding with independently released CLI versions", () => {
  it.each(
    [
      ["28", "legacy", true, "inventory --json"],
      ["29", "legacy", true, "inventory --json"],
      ["30", "legacy", true, "apply --check --json"],
      ["30", "plan", true, "apply --check --json"],
      ["30", "runtime", true, "apply --check --json"],
      ["30", "mismatch", false, "apply --check --json"],
      ["30", "multiple", false, "apply --check --json"],
      ["30", "drift", false, "apply --check --json"],
      ["30", "invalid", false, "apply --check --json"],
      ["30", "refusal", false, "apply --check --json"]
    ] as const
  )("checks rc.%s in %s mode before replay", (rc, mode, ok, first) => {
    const root = mkdtempSync(join(tmpdir(), "onboarding-pin-"))
    try {
      // Only local stand-ins on PATH. No registry or real checkout.
      const stub = (name: string, script: string) =>
        writeFileSync(join(root, name), "#!/bin/sh\n" + script + "\n", { mode: 0o755 })
      stub("git", "exit 0")
      stub("npm", "echo \"$@\" >> \"$INSTALLS\"")
      stub("node", "echo v26.5.0")
      mkdirSync(join(root, "runtime/node_modules/.bin"), { recursive: true })
      stub("runtime/node_modules/.bin/node", mode === "mismatch" ? "echo v25.0.0" : "echo v24.18.0")
      stub("runtime/node_modules/.bin/pnpm", "echo 10.33.0")
      for (const dir of ["repo", "scratch", "tool/node_modules/smithers-ci/bin"]) {
        mkdirSync(join(root, dir), { recursive: true })
      }
      writeFileSync(
        join(root, "tool/node_modules/smithers-ci/bin/smithers-ci.mjs"),
        `
        import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
        const cmd = process.argv.slice(2).join(" ")
        const mode = process.env.MODE
        const output = x => console.log(JSON.stringify(x))
        if (cmd !== "--version") appendFileSync(process.env.CALLS, cmd + "\\n")
        if (cmd === "--version") console.log(process.env.EVAL_PACKAGE.split("@")[1])
        else if (cmd === "apply --check --json") {
          if (mode === "legacy") console.error("smithers-ci: Unrecognized flag: --json in command smithers-ci apply.")
          if (["plan", "runtime", "multiple", "mismatch", "drift"].includes(mode)) {
            const toolchains = mode === "plan" || mode === "drift" ? [] : [
              {name: "node", job: "test", version: "24"},
              {name: "node", source: "package.json", version: ">=24"},
              {name: "pnpm", job: "test"},
              {name: "pnpm", source: "package.json", version: "10.33.0"}
            ]
            if (mode === "multiple") toolchains.push({name:"node", job:"other", version:"22"})
            output({ targetMap: {targets: [{label: "//:unit"}]}, notReplayed: [], inventory: { toolchains } })
            process.exit(1)
          }
          process.exitCode = mode === "invalid" ? 1 : 3
        } else if (cmd === "inventory --json") output({})
        else if (cmd === "apply") {
          mkdirSync(".smithers")
          writeFileSync(".smithers/WORKSPACE.smithers", "S.Shell.Test(")
        } else if (cmd === "--commits 1 --json") {
          const jobs = {total: 1, replayed: 1}
          const run = {ok: true, wallMs: 10, counts: {hit: 0, ran: 1, skipped: 0}}
          const toolVersions = mode === "drift" ? [{tool:"node", asked:"20", found:"24"}] : []
          output({jobs, toolVersions, firstRun: {normalMs: 10}, mismatches: 0, commits: [
            {commit: "a".repeat(40), jobs, mismatches: [], baseline: run, normal: run}
          ]})
        } else process.exitCode = 7
      `
      )
      const calls = join(root, "calls")
      const result = spawnSync(process.execPath, [
        join(import.meta.dirname, "../../evals/customer-onboarding/sandbox.mjs")
      ], {
        cwd: root,
        encoding: "utf8",
        env: {
          PATH: root,
          CALLS: calls,
          INSTALLS: join(root, "installs"),
          MODE: mode,
          EVAL_REPO: "example/project",
          EVAL_PACKAGE: "smithers-ci@1.0.0-rc." + rc,
          EVAL_COMMITS: "1"
        }
      })
      const log = readFileSync(calls, "utf8").trim().split("\n")
      expect(result.status === 0, result.stderr).toBe(ok)
      const installs = readFileSync(join(root, "installs"), "utf8").trim().split("\n")
      if (mode === "runtime" || mode === "mismatch") {
        expect(installs).toHaveLength(2)
        expect(installs[1]).toContain("--prefix runtime node@24 pnpm@10.33.0")
      } else expect(installs).toHaveLength(1)
      expect(log[0]).toBe(first)
      expect(log.includes("apply")).toBe(mode === "legacy")
      expect(log.includes("--commits 1 --json")).toBe(ok || mode === "drift")
      if (mode === "drift") expect(result.stderr).toContain("Workflow tool versions differ")
      if (ok) expect(JSON.parse(result.stdout).targets).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)
})
