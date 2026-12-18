import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  computeDemoContentHash,
  type DemoCatalog,
  type DemoCategory,
  type DemoManifest,
  parseDemoSpec,
  parseWalkthroughSpec
} from "./schema.ts"

/**
 * The 6 verification pillars audited for every Smithers end-user flow.
 *
 * @since 1.0.0
 */
export type PillarKey = "A_docs" | "B_formal" | "C_e2e" | "D_unit" | "E_bench" | "F_fuzz"

/**
 * Verification maturity state for a single pillar on a flow.
 *
 * @since 1.0.0
 */
export type PillarStatus = "pass" | "partial" | "gap"

/**
 * Severity for open verification gaps blocking release confidence.
 *
 * @since 1.0.0
 */
export type GapSeverity = "P0" | "P1" | "P2"

/**
 * Freshness state of a linked narrated demo against the current git tree.
 *
 * @since 1.0.0
 */
export type DemoFreshness = "fresh" | "stale" | "unrecorded"

/**
 * A single repo-relative evidence path verified dynamically on disk.
 *
 * @since 1.0.0
 */
export interface VerifiedEvidencePath {
  readonly path: string
  readonly exists: boolean
  readonly kind: "file" | "dir" | "missing"
  readonly fileCount?: number
}

/**
 * Evidence record for one of the 6 verification pillars (A-F).
 *
 * @since 1.0.0
 */
export interface PillarEvidence {
  readonly status: PillarStatus
  readonly summary: string
  readonly evidencePaths: ReadonlyArray<VerifiedEvidencePath>
  readonly metrics?: Readonly<Record<string, number | string>>
}

/**
 * Open verification gap surfaced in the Release Review App and CLI lookup.
 *
 * @since 1.0.0
 */
export interface VerificationGap {
  readonly severity: GapSeverity
  readonly pillar: PillarKey
  readonly title: string
  readonly detail: string
}

/**
 * Demo media & freshness binding attached to a flow row.
 *
 * @since 1.0.0
 */
export interface LinkedDemoRecord {
  readonly id: string
  readonly title: string
  readonly category: DemoCategory
  readonly adapter: string
  readonly freshness: DemoFreshness
  readonly freshnessReason: string
  readonly gitSha: string | null
  readonly contentHash: string | null
  readonly durationSeconds: number | null
  readonly artifacts: {
    readonly mp4: string
    readonly gif: string
    readonly vtt: string
    readonly posterPng: string
  } | null
  readonly codeHighlights: ReadonlyArray<{
    readonly file: string
    readonly startLine: number
    readonly endLine: number
    readonly title: string
    readonly subtitle?: string
    readonly badge?: string
    readonly what?: string
    readonly why?: string
    readonly cueId?: string
    readonly startSeconds?: number
    readonly endSeconds?: number
  }>
  readonly narrationCues: ReadonlyArray<{
    readonly id: string
    readonly startSeconds: number
    readonly endSeconds: number
    readonly text: string
  }>
}

/**
 * Flow-level benchmark highlight attached to a verification matrix row.
 *
 * @since 1.0.0
 */
export interface FlowBenchmarkMetric {
  readonly label: string
  readonly value: string
  readonly baseline?: string
  readonly note: string
}

/**
 * Strongly-typed verification matrix row covering one major Smithers end-user flow.
 *
 * @since 1.0.0
 */
export interface VerificationFlowRow {
  readonly id: string
  readonly name: string
  readonly lane: string
  readonly category: DemoCategory
  readonly ownerSurface: string
  readonly description: string
  readonly pillars: Readonly<Record<PillarKey, PillarEvidence>>
  readonly gaps: ReadonlyArray<VerificationGap>
  readonly benchmarks: ReadonlyArray<FlowBenchmarkMetric>
  readonly linkedDemos: ReadonlyArray<LinkedDemoRecord>
  readonly plannedDemoIds: ReadonlyArray<string>
}

/**
 * Real 18-repo predictive & caching benchmark corpus entry.
 *
 * @since 1.0.0
 */
export interface PredictiveRepoBenchmarkEntry {
  readonly repo: string
  readonly commit: string
  readonly runCount: number
  readonly staticallyEligible: boolean
  readonly eligibleJobsNote: string
}

/**
 * Aggregated 18-repo benchmark summary loaded from `packages/ci/benchmarks/`.
 *
 * @since 1.0.0
 */
export interface BenchmarkCorpusSummary {
  readonly sourceFile: string
  readonly corpusRepoCount: number
  readonly staticallyEligibleRepos: number
  readonly eligibleJobSharePct: number
  readonly highlights: ReadonlyArray<{
    readonly id: string
    readonly title: string
    readonly metric: string
    readonly detail: string
    readonly evidencePath: string
  }>
  readonly structuralBlockers: ReadonlyArray<{
    readonly id: string
    readonly title: string
    readonly impactedRepos: number
    readonly detail: string
  }>
  readonly repos: ReadonlyArray<PredictiveRepoBenchmarkEntry>
}

/**
 * Curated Company Brain / workroom link displayed in the Release Review App.
 *
 * @since 1.0.0
 */
export interface WorkroomBrainLink {
  readonly id: string
  readonly title: string
  readonly path: string
  readonly summary: string
}

/**
 * Counts of pass/partial/gap for a single pillar across all flows.
 *
 * @since 1.0.0
 */
export interface PillarRollup {
  readonly pass: number
  readonly partial: number
  readonly gap: number
}

/**
 * Complete 6-Pillar Verification Matrix document (`demos/verification-matrix.json`).
 *
 * @since 1.0.0
 */
export interface VerificationMatrix {
  readonly schemaVersion: 1
  readonly generatedAt: string
  readonly gitSha: string
  readonly auditBaselineSha: string
  readonly summary: {
    readonly totalFlows: number
    readonly pillarRollup: Readonly<Record<PillarKey, PillarRollup>>
    readonly overallScorePct: number
    readonly demoCoverage: {
      readonly totalFlows: number
      readonly flowsWithRecordedDemos: number
      readonly recordedDemos: number
      readonly freshDemos: number
      readonly staleDemos: number
      readonly missingDemos: number
    }
    readonly releaseGate: {
      readonly status: "ready" | "attention" | "blocked"
      readonly p0Gaps: number
      readonly p1Gaps: number
      readonly p2Gaps: number
      readonly headline: string
    }
    readonly repoEvidence: {
      readonly verifiedPaths: number
      readonly totalDeclaredPaths: number
      readonly leanDiffTestCount: number
      readonly leanFileCount: number
      readonly mvpPlaywrightCount: number
      readonly tuiE2eCount: number
      readonly fuzzFileCount: number
    }
  }
  readonly benchmarks: BenchmarkCorpusSummary
  readonly workroomLinks: ReadonlyArray<WorkroomBrainLink>
  readonly flows: ReadonlyArray<VerificationFlowRow>
}

interface PillarSeed {
  readonly status: PillarStatus
  readonly summary: string
  readonly paths: ReadonlyArray<string>
  readonly metrics?: Readonly<Record<string, number | string>>
}

interface FlowSeed {
  readonly id: string
  readonly name: string
  readonly lane: string
  readonly category: DemoCategory
  readonly ownerSurface: string
  readonly description: string
  readonly demoIds: ReadonlyArray<string>
  readonly plannedDemoIds: ReadonlyArray<string>
  readonly pillars: Readonly<Record<PillarKey, PillarSeed>>
  readonly gaps: ReadonlyArray<VerificationGap>
  readonly benchmarks: ReadonlyArray<FlowBenchmarkMetric>
}

export const PILLAR_KEYS: ReadonlyArray<PillarKey> = [
  "A_docs",
  "B_formal",
  "C_e2e",
  "D_unit",
  "E_bench",
  "F_fuzz"
]

export const PILLAR_LABELS: Readonly<Record<PillarKey, { readonly code: string; readonly name: string }>> = {
  A_docs: { code: "A", name: "Documented" },
  B_formal: { code: "B", name: "Lean 4 / Formal" },
  C_e2e: { code: "C", name: "End-to-End" },
  D_unit: { code: "D", name: "Unit Tests" },
  E_bench: { code: "E", name: "Benchmarks" },
  F_fuzz: { code: "F", name: "Heavy Fuzz" }
}

const ELIGIBLE_BENCHMARK_REPOS: Readonly<Record<string, string>> = {
  "trpc/trpc": "~5-6/7 jobs eligible (plain pnpm install frozen-lockfile bug affects cache hit)",
  "microsoft/TypeScript": "~8-10/16 jobs eligible (heaviest test/test-extra blocked by id-token: write)",
  "wevm/incur": "2/6 jobs eligible",
  "vitejs/vite": "1/5 jobs eligible (lint only; remaining gated by change-detector)",
  "typeorm/typeorm": "1/24 jobs eligible (format only; remaining gated by change-detector)"
}

const WORKROOM_LINKS: ReadonlyArray<WorkroomBrainLink> = [
  {
    id: "alpha-review",
    title: "Alpha Release Review Notes",
    path: "~/workroom/wiki/alpha-review.md",
    summary: "Release gate checklist, alpha launch posture, and open P0/P1 blockers."
  },
  {
    id: "narrated-walkthrough",
    title: "Narrated Demo & Walkthrough Guide",
    path: "~/workroom/wiki/narrated-walkthrough.md",
    summary: "Company Brain release-review video format and 32-lane walkthrough strategy."
  },
  {
    id: "last-48-hours",
    title: "Last 48 Hours Field Log",
    path: "~/workroom/wiki/last-48-hours.md",
    summary: "Recent ship velocity, CI fixes, and cross-lane verification milestones."
  },
  {
    id: "factories",
    title: "Autonomous Factories & Lanes",
    path: "~/workroom/wiki/factories.md",
    summary: "Parallel verification, benchmark, and demo factory lane coordination."
  },
  {
    id: "portfolio",
    title: "Smithers Subsystem Portfolio",
    path: "~/workroom/wiki/portfolio.md",
    summary: "Surface map across smithers-ci, smthrs build, smithers.sh, MVP, TUI, and Debugger."
  }
]

const FLOW_SEEDS: ReadonlyArray<FlowSeed> = [
  {
    id: "ci-inventory-apply",
    name: "Smithers CI — Inventory, Drift Check & Zero-Drift Apply",
    lane: "ci",
    category: "cli",
    ownerSurface: "packages/ci",
    description:
      "Static GitHub Actions workflow inventory without executing untrusted repo code, deterministic Smithers workspace generation, byte-exact apply --check drift gates, and hardened launcher startup.",
    demoIds: ["ci-inventory", "ci-cli-walkthrough"],
    plannedDemoIds: ["02-walkthrough-ci-core-architecture"],
    pillars: {
      A_docs: {
        status: "pass",
        summary: "Comprehensive CLI quickstart, apply/drift contract, and security docs in packages/ci/docs.",
        paths: ["packages/ci/docs", "packages/ci/README.md"]
      },
      B_formal: {
        status: "partial",
        summary:
          "Lean 4 lifecycle & inventory/apply oracle suites exist with 0 sorry, but lake build / verify:lean is not yet gated in ci.yml.",
        paths: [
          "packages/ci/spec/lean/lifecycle",
          "packages/ci/test/inventory/Inventory.lean-diff.test.ts",
          "packages/ci/test/apply/GenerateApply.lean-diff.test.ts",
          ".github/workflows/ci.yml"
        ],
        metrics: { sorryCount: 0, customAxioms: 0 }
      },
      C_e2e: {
        status: "partial",
        summary:
          "Packaged tarball E2E and VHS inventory/apply demo verified; fresh Copy-Prompt onboarding journey E2E still open.",
        paths: [
          "packages/ci/test/package/tarball.e2e.mjs",
          "demos/features/ci-inventory/demo.json"
        ]
      },
      D_unit: {
        status: "pass",
        summary: "Strict Vitest coverage over CLI parsing, inventory rules, code generation, and apply drift checks.",
        paths: ["packages/ci/test/inventory", "packages/ci/test/apply", "packages/ci/test/cli"]
      },
      E_bench: {
        status: "partial",
        summary:
          "18-repo predictive dataset & public-inventory eval exist, but only 5/18 repos (~11% jobs) are statically eligible today.",
        paths: ["packages/ci/benchmarks/predictive-repos.json", "packages/ci/docs/about/benchmarks.md"]
      },
      F_fuzz: {
        status: "partial",
        summary:
          "CI protocol/frame fuzzers and nightly reliability.yml exist; Split/Decompose equivalence fuzzer still needed.",
        paths: ["packages/ci/test/replay/CoordinatorFrames.fuzz.test.ts", ".github/workflows/reliability.yml"]
      }
    },
    gaps: [
      {
        severity: "P0",
        pillar: "B_formal",
        title: "Enforce Lean 4 verification in ci.yml",
        detail: "23 Lean 4 packages pass with 0 sorry, but lake build / verify:lean is not required on pull requests."
      },
      {
        severity: "P1",
        pillar: "C_e2e",
        title: "Fresh Copy-Prompt onboarding E2E",
        detail:
          "Need an end-to-end journey testing a clean developer copying the smithers-ci prompt onto an unknown repo."
      }
    ],
    benchmarks: [
      {
        label: "Static Onboarding Coverage",
        value: "5 / 18 repos (~11% jobs)",
        baseline: "Target >= 14 / 18 repos",
        note: "6 structural blockers account for >85% of missed static eligibility."
      }
    ]
  },
  {
    id: "ci-replay-caching",
    name: "Smithers CI — Observed Replay, Caching & Decomposition",
    lane: "ci",
    category: "code-walkthrough",
    ownerSurface: "packages/ci/src/replay + decompose",
    description:
      "Syscall-traced local & CI replay using smthrs-observe, lockfile-safe caching, monorepo task decomposition (tsc, Vitest, vp, nx, hereby), and predictive failure-first ordering.",
    demoIds: ["predictor-sgrd-walkthrough", "decompose-render-walkthrough"],
    plannedDemoIds: ["03-walkthrough-build-cache-soundness", "ci-replay-live"],
    pillars: {
      A_docs: {
        status: "pass",
        summary: "Detailed benchmark methodology, replay semantics, and recording overhead docs.",
        paths: ["packages/ci/docs/about/benchmarks.md", "packages/ci/benchmarks/README.md"]
      },
      B_formal: {
        status: "pass",
        summary:
          "Lean 4 differential oracle tests cover Worker, Stall, Activity, Framing, Reporting, SelectShard, Decompose, and ObservedReads.",
        paths: [
          "packages/ci/spec/lean/select_shard",
          "packages/ci/test/replay/Worker.lean-diff.test.ts",
          "packages/ci/test/select/SelectShard.lean-diff.test.ts",
          "packages/ci/test/decompose/Decompose.lean-diff.test.ts",
          "packages/smithers/build/build-cli/test/ObservedReads.lean-diff.test.ts"
        ]
      },
      C_e2e: {
        status: "partial",
        summary: "Replay tests run locally, but true 2-client CAS reuse and SIGKILL crash-resume CLI E2E are missing.",
        paths: ["packages/ci/test/replay", "packages/ci/test/report/ReportReplay.lean-diff.test.ts"]
      },
      D_unit: {
        status: "pass",
        summary: "Extensive unit suite covering ObservedReads soundness, replay caching, and decomposition rules.",
        paths: [
          "packages/smithers/build/build-cli/src/internal/ObservedReads.ts",
          "packages/ci/test/decompose",
          "packages/ci/test/replay/Cache.test.ts"
        ]
      },
      E_bench: {
        status: "partial",
        summary:
          "RecordCost, FirstRun/Miss, TinyCloud 5.25x, and WhatsABI 12.56x measured; vitest.benchmark.config.ts excluded from default CI and dense-read CPU is 1.46x-1.57x.",
        paths: [
          "packages/ci/vitest.benchmark.config.ts",
          "packages/ci/test/replay/RecordCost.benchmark.test.ts",
          "packages/ci/benchmarks/predictive-repos.json"
        ],
        metrics: { tinyCloudSpeedup: "5.25x", whatsAbiSpeedup: "12.56x" }
      },
      F_fuzz: {
        status: "partial",
        summary:
          "observe_fuzz.zig fuzzes syscall observation, but real-OS cached-vs-uncached differential replay fuzzer and Split/Decompose equivalence fuzzer are missing.",
        paths: ["packages/smithers/build/build-cli/native/fuzz/observe_fuzz.zig"]
      }
    },
    gaps: [
      {
        severity: "P0",
        pillar: "E_bench",
        title: "Unfrozen pnpm install zero-hit & vp/nx/hereby decomposition blindness",
        detail:
          "ObservedReads only exempts explicit --frozen-lockfile and Runners.vibe misses vp (6/18 repos), nx (3/18), and hereby."
      },
      {
        severity: "P1",
        pillar: "E_bench",
        title: "Wire vitest.benchmark.config.ts into default CI",
        detail: "packages/ci/vitest.benchmark.config.ts is currently excluded from default CI pull-request runs."
      },
      {
        severity: "P1",
        pillar: "F_fuzz",
        title: "Cached-vs-uncached differential replay & Split/Decompose fuzzers",
        detail: "Add real-OS differential replay fuzzing and Split/Decompose semantic equivalence fuzzing."
      }
    ],
    benchmarks: [
      {
        label: "TinyCloud SDK (100 merges)",
        value: "37.4s mean (5.25x faster)",
        baseline: "196.1s Turbo x64",
        note: "15,030/15,030 Web test outcomes matched; 9,527 reused."
      },
      {
        label: "WhatsABI Warm Local (5 PRs)",
        value: "230 ms (12.56x faster)",
        baseline: "2,883 ms clean",
        note: "122/122 output hashes matched across 15 pairs."
      },
      {
        label: "smthrs-observe Seccomp Overhead",
        value: "1.01x-1.08x wall / 1.46x-1.57x CPU",
        baseline: "Thresholds: 1.20x wall / 1.30x CPU",
        note: "Dense file-reading stress exceeds CPU threshold (tracked xfail)."
      }
    ]
  },
  {
    id: "build-graph-cas",
    name: "Smithers Build (smthrs) — Graph Planner, CAS & Remote Cobuild",
    lane: "build",
    category: "cli",
    ownerSurface: "packages/smithers/build",
    description:
      "Declarative PACKAGE.ts/WORKSPACE.ts build graph, private target canonicalization, closed TypeScript declaration boundaries, and remote CAS/cobuild artifact sharing.",
    demoIds: ["smthrs-build-cli"],
    plannedDemoIds: ["03-walkthrough-build-cache-soundness"],
    pillars: {
      A_docs: {
        status: "pass",
        summary: "Full package target, workspace, and build graph documentation under packages/smithers/docs.",
        paths: ["packages/smithers/docs", "packages/smithers/build"]
      },
      B_formal: {
        status: "partial",
        summary:
          "ObservedReads has Lean oracle verification, but build/infra CAS and cobuild lease state machines have 0 Lean models.",
        paths: ["packages/smithers/build/build-cli/test/ObservedReads.lean-diff.test.ts"]
      },
      C_e2e: {
        status: "partial",
        summary: "Local build/test graph E2Es pass; true 2-client remote CAS reuse E2E journey is still missing.",
        paths: ["packages/smithers/build/build-cli/test", "packages/ci/benchmarks/cobuild.mjs"]
      },
      D_unit: {
        status: "pass",
        summary: "Comprehensive Vitest coverage across Planner, Resolver, Cache, Affected, and TestUnits.",
        paths: ["packages/smithers/build/build-cli", "packages/smithers/build/targets"]
      },
      E_bench: {
        status: "pass",
        summary: "Counter-based PR regression gate and cobuild benchmark harness track build/cache performance.",
        paths: ["packages/ci/benchmarks/cobuild.mjs", "packages/ci/benchmarks/incremental"]
      },
      F_fuzz: {
        status: "gap",
        summary: "0 fuzz tests in packages/smithers/build/infra for CAS protocol, leases, and cobuild coordination.",
        paths: ["packages/smithers/build"]
      }
    },
    gaps: [
      {
        severity: "P0",
        pillar: "C_e2e",
        title: "True 2-client remote CAS reuse E2E",
        detail: "Verify client A populates remote CAS and a clean client B achieves verified remote cache hits."
      },
      {
        severity: "P1",
        pillar: "B_formal",
        title: "Lean 4 model for CAS & cobuild leases",
        detail: "No formal proof yet for remote CAS lease expiry, partial upload rejection, or cobuild deduplication."
      },
      {
        severity: "P1",
        pillar: "F_fuzz",
        title: "Fuzz packages/smithers/build/infra",
        detail: "Zero fuzz harnesses exist for build/infra CAS and cobuild wire protocols."
      }
    ],
    benchmarks: [
      {
        label: "Short-step Wrap Guard",
        value: "4.4x-7.6x slowdown below 2s",
        baseline: "SMITHERS_CI_MIN_WRAP_MS=3000",
        note: "Sub-2s steps require wrap threshold guard to avoid overhead inversion."
      }
    ]
  },
  {
    id: "confinement-jail-security",
    name: "Multi-OS Confinement, SafeFs, JobKeeper & SecretProxy",
    lane: "security",
    category: "code-walkthrough",
    ownerSurface: "packages/ci/src/replay + packages/smithers/build/targets",
    description:
      "FD-pinned TOCTOU-safe filesystem operations (SafeFs), macOS Seatbelt & Linux userns/bubblewrap replay jails, credential masking, wire-level SecretProxy, and orphan-free process-tree teardown.",
    demoIds: [],
    plannedDemoIds: ["04-walkthrough-confinement-security"],
    pillars: {
      A_docs: {
        status: "partial",
        summary: "Untrusted repo guide exists, but formal confinement threat model documentation is light.",
        paths: ["packages/ci/docs", "packages/ci/src/replay/Confine.vibe"]
      },
      B_formal: {
        status: "gap",
        summary: "0 Lean 4 models exist for confinement/jail policy invariants or SafeFs symlink/escape rules.",
        paths: ["packages/ci/src/replay/Jail.ts", "packages/smithers/build/targets/src/SafeFs.ts"]
      },
      C_e2e: {
        status: "gap",
        summary: "Cross-OS confinement escape E2E suite (attempting host read, symlink escape, git push) is missing.",
        paths: ["packages/ci/src/replay/Confine.vibe", "packages/smithers/build/targets/src/SecretProxy.ts"]
      },
      D_unit: {
        status: "pass",
        summary: "Strong unit coverage on Jail, SafeFs, JobKeeper, and SecretProxy policies.",
        paths: [
          "packages/ci/src/replay/Jail.ts",
          "packages/smithers/build/targets/src/SafeFs.ts",
          "packages/smithers/build/targets/src/JobKeeper.ts",
          "packages/smithers/build/targets/src/SecretProxy.ts"
        ]
      },
      E_bench: {
        status: "gap",
        summary: "0 dedicated benchmarks measuring confinement & SecretProxy overhead across macOS/Linux.",
        paths: ["packages/ci/src/replay/Confine.vibe"]
      },
      F_fuzz: {
        status: "partial",
        summary: "Native observe_fuzz.zig covers syscall layer; jail path/env policy fuzzer still needed.",
        paths: ["packages/smithers/build/build-cli/native/fuzz/observe_fuzz.zig"]
      }
    },
    gaps: [
      {
        severity: "P0",
        pillar: "C_e2e",
        title: "Cross-OS confinement escape E2E",
        detail: "Must prove hostile repo steps cannot read host creds, escape jail via symlinks, or push over git."
      },
      {
        severity: "P1",
        pillar: "A_docs",
        title: "Confinement threat model specification",
        detail: "Document exact macOS Seatbelt vs Linux bubblewrap/seccomp security boundaries and assumptions."
      },
      {
        severity: "P1",
        pillar: "B_formal",
        title: "Lean 4 policy model for confinement/jail",
        detail: "Formalize allowed/denied path and env projection invariants."
      }
    ],
    benchmarks: []
  },
  {
    id: "onboarding-funnel-sh",
    name: "smithers.sh — Landing, Pricing, GitHub Auth & Deferred-Clock Team Gifts",
    lane: "sh",
    category: "funnel",
    ownerSurface: "apps/sh",
    description:
      "Public developer funnel on smithers.sh: zero-signup local quickstart, transparent per-second /pricing calculator, GitHub OAuth sign-in, and /cloud?gift=1 deferred 30-day team gifts.",
    demoIds: ["onboarding-to-paying-funnel", "gifts-lean-fuzz-walkthrough", "sh-cloud-ci-live"],
    plannedDemoIds: ["05-walkthrough-sh-cloud-billing-gifts"],
    pillars: {
      A_docs: {
        status: "partial",
        summary: "Strong README and AGENT-CI docs, but light on formal deferred-gift FSM specification.",
        paths: ["apps/sh/README.md", "apps/sh/AGENT-CI.md"]
      },
      B_formal: {
        status: "gap",
        summary: "0 Lean 4 models for apps/sh deferred-clock gift redemption, activation, and expiry invariants.",
        paths: ["apps/sh/worker/cloud/Gifts.ts"]
      },
      C_e2e: {
        status: "partial",
        summary:
          "Playwright tests exist in apps/sh/e2e, but Gift/Stripe funnel is currently mocked via page.route instead of real backend.",
        paths: ["apps/sh/e2e", "apps/sh/playwright.config.ts"]
      },
      D_unit: {
        status: "pass",
        summary: "Unit and integration tests cover ShApi, CitcHub, and Cloud gift/fork handlers.",
        paths: ["apps/sh/test"]
      },
      E_bench: {
        status: "gap",
        summary: "0 performance benchmarks exist for apps/sh worker routes, cold start, or gift/fork latency.",
        paths: ["apps/sh/worker/ShApi.ts"]
      },
      F_fuzz: {
        status: "gap",
        summary: "0 fuzz tests in apps/sh for gift code state transitions, auth cookies, or HTTP routing.",
        paths: ["apps/sh/worker"]
      }
    },
    gaps: [
      {
        severity: "P0",
        pillar: "C_e2e",
        title: "Real-backend apps/sh Gift & Stripe funnel E2E",
        detail: "Replace page.route mocks with a real backend end-to-end test covering redeem -> activate -> fork."
      },
      {
        severity: "P0",
        pillar: "B_formal",
        title: "Lean 4 FSM for deferred-clock gifts",
        detail: "Prove pending_activation -> active 30-day clock invariants and single-redemption guarantees."
      },
      {
        severity: "P1",
        pillar: "F_fuzz",
        title: "Fuzz apps/sh gift & worker endpoints",
        detail: "Add property/fuzz tests for gift redemption races and malformed requests."
      }
    ],
    benchmarks: []
  },
  {
    id: "billing-stripe-ledger",
    name: "Prepaid Credit Packs, Stripe Webhooks & Micro-USD Billing Ledger",
    lane: "billing",
    category: "api",
    ownerSurface: "apps/mvp/worker/billing + apps/sh/worker/cloud/Cost.ts",
    description:
      "Self-serve prepaid credit packs via Stripe Checkout, HMAC-SHA256 webhook verification, idempotent micro-USD Postgres ledger credits, rate-locked cloud leases, and honest per-second refunds.",
    demoIds: ["onboarding-to-paying-funnel"],
    plannedDemoIds: ["05-walkthrough-sh-cloud-billing-gifts"],
    pillars: {
      A_docs: {
        status: "partial",
        summary: "MVP docs cover billing integration; explicit double-entry billing FSM invariants spec is light.",
        paths: ["apps/mvp/docs", "apps/mvp/worker/billing"]
      },
      B_formal: {
        status: "gap",
        summary: "0 Lean 4 models for apps/mvp Stripe billing ledger (conservation of micro-USD, idempotent webhooks).",
        paths: ["apps/mvp/worker/billing"]
      },
      C_e2e: {
        status: "partial",
        summary:
          "Checkout and webhook handlers tested in isolation; real-backend Stripe webhook -> paid fork E2E needed.",
        paths: ["apps/mvp/worker/billing", "apps/sh/worker/cloud/Cost.ts"]
      },
      D_unit: {
        status: "pass",
        summary: "Unit tests verify HMAC Stripe signature crypto, billing store accounting, and credit top-ups.",
        paths: ["apps/mvp/worker/billing/StripeCrypto.ts", "apps/mvp/worker/billing"]
      },
      E_bench: {
        status: "partial",
        summary: "MVP has bench harness, though no dedicated high-contention billing ledger throughput benchmark.",
        paths: ["apps/mvp/bench"]
      },
      F_fuzz: {
        status: "gap",
        summary:
          "0 fuzz tests in apps/mvp/worker/billing for duplicate webhooks, concurrent leases, and refund rounding.",
        paths: ["apps/mvp/worker/billing"]
      }
    },
    gaps: [
      {
        severity: "P0",
        pillar: "B_formal",
        title: "Lean 4 conservation & idempotency model for Stripe billing ledger",
        detail: "Formally verify micro-USD conservation, duplicate webhook replay safety, and reserve/refund bounds."
      },
      {
        severity: "P0",
        pillar: "F_fuzz",
        title: "Fuzz apps/mvp/worker/billing",
        detail: "Fuzz concurrent lease reserves, cancellations, partial refunds, and out-of-order Stripe webhooks."
      }
    ],
    benchmarks: []
  },
  {
    id: "cloud-sandboxes-agent-ci",
    name: "Hosted Cloud Forks, Live /ci Stream & Agentic MCP Loop",
    lane: "cloud",
    category: "api",
    ownerSurface: "apps/sh/worker/cloud + packages/ci/src/mcp + packages/smithers/mcp",
    description:
      "Rate-locked Cloudflare Sandbox forks, live streaming /ci DAG status, SQLite-leased saved runs, and redacted stdio/hosted MCP servers for agentic red -> fix -> green iteration.",
    demoIds: ["onboarding-to-paying-funnel", "mcp-agentic-loop", "sh-cloud-ci-live"],
    plannedDemoIds: [],
    pillars: {
      A_docs: {
        status: "pass",
        summary: "Documented in apps/sh/AGENT-CI.md and packages/ci/docs.",
        paths: ["apps/sh/AGENT-CI.md", "packages/ci/src/mcp/Server.vibe"]
      },
      B_formal: {
        status: "pass",
        summary: "Lean 4 differential oracle tests cover both CI MCP (Mcp.lean-diff) and Smithers MCP protocol.",
        paths: [
          "packages/ci/spec/lean/lifecycle/Mcp.lean",
          "packages/ci/test/mcp/Mcp.lean-diff.test.ts",
          "packages/smithers/mcp/test/McpProtocol.lean-diff.test.ts"
        ]
      },
      C_e2e: {
        status: "gap",
        summary: "Agentic red -> fix -> green MCP loop end-to-end customer journey is missing.",
        paths: ["packages/ci/src/mcp", "apps/sh/worker/cloud"]
      },
      D_unit: {
        status: "pass",
        summary: "Unit tests verify MCP secret/ANSI redaction, saved run leases, and cloud fork worker APIs.",
        paths: ["packages/ci/test/mcp", "packages/smithers/mcp", "apps/sh/test"]
      },
      E_bench: {
        status: "gap",
        summary: "0 benchmarks for MCP saved report latency or hosted fork boot/stream time.",
        paths: ["packages/ci/src/mcp/Server.vibe"]
      },
      F_fuzz: {
        status: "partial",
        summary: "Shared @smthrs/fuzz framework exists, but MCP saved report redaction/protocol fuzzing is light.",
        paths: ["packages/fuzz"]
      }
    },
    gaps: [
      {
        severity: "P0",
        pillar: "C_e2e",
        title: "Agentic red -> fix -> green MCP loop E2E",
        detail:
          "Prove an agent reads a failing saved run via MCP, applies a fix, re-runs, and sees green with zero secret leaks."
      },
      {
        severity: "P1",
        pillar: "E_bench",
        title: "Benchmark MCP saved reports",
        detail: "Measure latency and payload size of redacted MCP saved-run diagnostics on large monorepos."
      }
    ],
    benchmarks: []
  },
  {
    id: "durable-flows-engine",
    name: "Durable Flows Engine, Crash-Resume & VibeLang Runtime",
    lane: "flows",
    category: "api",
    ownerSurface: "packages/smithers/flows",
    description:
      "Deterministic durable execution engine with journaled steps, capability tokens, canonical keys, time-travel replay, and crash-safe resumption across CLI and Durable Objects.",
    demoIds: [],
    plannedDemoIds: ["durable-flows-crash-resume"],
    pillars: {
      A_docs: {
        status: "pass",
        summary: "Well-documented durable flow primitives, journal model, and patterns under packages/smithers/docs.",
        paths: ["packages/smithers/docs", "packages/smithers/flows"]
      },
      B_formal: {
        status: "partial",
        summary:
          "Journal, Patterns, Canonical, Capability, Keys, TimeTravel, and Flow have Lean oracle tests; flows/engine crash-resume still has 0 Lean model.",
        paths: [
          "packages/smithers/flows/journal/test/Journal.lean-diff.test.ts",
          "packages/smithers/flows/patterns/test/Patterns.lean-diff.test.ts",
          "packages/smithers/flows/canonical/test/Canonical.lean-diff.test.ts",
          "packages/smithers/flows/capability/test/Capability.lean-diff.test.ts",
          "packages/smithers/flows/keys/test/Keys.lean-diff.test.ts",
          "packages/smithers/flows/time-travel/test/TimeTravel.lean-diff.test.ts",
          "packages/smithers/flows/flow/test/Flow.lean-diff.test.ts"
        ]
      },
      C_e2e: {
        status: "partial",
        summary: "In-process durable replay works; real SIGKILL crash-resume CLI E2E journey is still missing.",
        paths: ["packages/smithers/flows"]
      },
      D_unit: {
        status: "pass",
        summary: "High-coverage unit suites across journal, engine, keys, capabilities, and time-travel.",
        paths: ["packages/smithers/flows"]
      },
      E_bench: {
        status: "partial",
        summary:
          "Engine performance tracked indirectly in MVP benches; dedicated flow-step throughput benchmark optional.",
        paths: ["apps/mvp/bench"]
      },
      F_fuzz: {
        status: "pass",
        summary: "Backed by @smthrs/fuzz and .smithers/flows/vibelang-fuzz running in nightly reliability.yml.",
        paths: ["packages/fuzz", ".github/workflows/reliability.yml"]
      }
    },
    gaps: [
      {
        severity: "P0",
        pillar: "C_e2e",
        title: "SIGKILL crash-resume CLI E2E journey",
        detail: "Kill a live flow process with SIGKILL mid-step and verify exact idempotent resumption from journal."
      },
      {
        severity: "P1",
        pillar: "B_formal",
        title: "Lean 4 model for flows/engine crash-resume",
        detail: "Formalize crash-boundary idempotency and partial-commit recovery in flows/engine."
      }
    ],
    benchmarks: []
  },
  {
    id: "mvp-workspace-workbench",
    name: "Smithers MVP Web Workbench, ChatApi & Electric Sync",
    lane: "mvp",
    category: "ui",
    ownerSurface: "apps/mvp",
    description:
      "Full-stack React/Vite + Cloudflare Worker + Neon Postgres + Electric sync workspace with branch sandboxes, live agent transcripts, CI gates, and sealed repo secrets.",
    demoIds: [],
    plannedDemoIds: ["mvp-workbench-tour"],
    pillars: {
      A_docs: {
        status: "pass",
        summary: "Extensive feature, architecture, sign-in, secrets, and deployment docs in apps/mvp/docs.",
        paths: ["apps/mvp/docs", "apps/mvp/AGENTS.md", "apps/mvp/alchemy.run.ts"]
      },
      B_formal: {
        status: "pass",
        summary: "lean/smithers-state models PlanTree, Machine, Chat, and Sync state invariants with 0 sorry.",
        paths: [
          "lean/smithers-state/lakefile.lean",
          "lean/smithers-state/SmithersState/Chat.lean",
          "lean/smithers-state/SmithersState/Sync.lean",
          "lean/smithers-state/SmithersState/PlanTree.lean"
        ]
      },
      C_e2e: {
        status: "pass",
        summary: "357 Playwright E2E spec files covering UI flows, chat, branches, progress, and sync.",
        paths: ["apps/mvp/e2e", "apps/mvp/playwright.config.ts"]
      },
      D_unit: {
        status: "pass",
        summary: "Broad Vitest coverage with strict V8 gates and worker/frontend ESLint invariants.",
        paths: ["apps/mvp/tests", "apps/mvp/vitest.config.ts"]
      },
      E_bench: {
        status: "pass",
        summary: "Dedicated apps/mvp/bench suite tracking UI, sync, and worker performance.",
        paths: ["apps/mvp/bench"]
      },
      F_fuzz: {
        status: "pass",
        summary:
          "Dedicated vitest.fuzz.config.ts fuzzing core workspace/state invariants (billing gap tracked separately).",
        paths: ["apps/mvp/vitest.fuzz.config.ts"]
      }
    },
    gaps: [
      {
        severity: "P2",
        pillar: "B_formal",
        title: "Enforce smithers-state Lean build on PRs",
        detail: "Ensure lean/smithers-state lake build runs in ci.yml alongside TypeScript checks."
      }
    ],
    benchmarks: []
  },
  {
    id: "tui-terminal-workbench",
    name: "Smithers OpenTUI Terminal Workbench (apps/tui)",
    lane: "tui",
    category: "cli",
    ownerSurface: "apps/tui",
    description:
      "Keyboard-first terminal workbench for live agent runs, plan trees, diffs, and interactive command workflows built on OpenTUI.",
    demoIds: [],
    plannedDemoIds: ["tui-workbench-vhs"],
    pillars: {
      A_docs: {
        status: "pass",
        summary: "Documented in apps/tui/README.md, AGENTS.md, and apps/tui/docs.",
        paths: ["apps/tui/README.md", "apps/tui/docs", "apps/tui/AGENTS.md"]
      },
      B_formal: {
        status: "partial",
        summary:
          "Shares SmithersState/PlanTree and RepoPaths Lean models; TUI-specific keymap FSM not separately modeled.",
        paths: [
          "lean/smithers-state/SmithersState/PlanTree.lean",
          "packages/smithers/ui/repo-view/test/RepoPaths.lean-diff.test.ts"
        ]
      },
      C_e2e: {
        status: "pass",
        summary: "54 TUI end-to-end test files covering interactive rendering, navigation, and terminal workflows.",
        paths: ["apps/tui/e2e"]
      },
      D_unit: {
        status: "pass",
        summary: "Unit tests with explicit coverage roster in apps/tui/coverage-roster.json.",
        paths: ["apps/tui/test", "apps/tui/coverage-roster.json"]
      },
      E_bench: {
        status: "pass",
        summary: "Dedicated apps/tui/bench rendering & layout benchmarks.",
        paths: ["apps/tui/bench"]
      },
      F_fuzz: {
        status: "partial",
        summary: "Shared @smthrs/fuzz infrastructure available; expand terminal escape/resize fuzzing.",
        paths: ["apps/tui/test", "packages/fuzz"]
      }
    },
    gaps: [
      {
        severity: "P2",
        pillar: "F_fuzz",
        title: "Expand ANSI/resize fuzzing for OpenTUI",
        detail: "Fuzz arbitrary terminal resize events and malformed ANSI streams in apps/tui."
      }
    ],
    benchmarks: []
  },
  {
    id: "debugger-trace-inspector",
    name: "Smithers Debugger & Execution Trace Inspector (apps/debugger)",
    lane: "debugger",
    category: "ui",
    ownerSurface: "apps/debugger",
    description:
      "Visual time-travel debugger and execution trace inspector for inspecting durable flow step journals, inputs/outputs, and failures.",
    demoIds: [],
    plannedDemoIds: ["debugger-time-travel-ui"],
    pillars: {
      A_docs: {
        status: "partial",
        summary: "Light documentation in apps/debugger/README.md; needs deeper trace schema and usage guide.",
        paths: ["apps/debugger/README.md"]
      },
      B_formal: {
        status: "partial",
        summary:
          "Underlying time-travel journal has Lean oracle tests, but debugger UI projection has no formal model.",
        paths: ["packages/smithers/flows/time-travel/test/TimeTravel.lean-diff.test.ts"]
      },
      C_e2e: {
        status: "pass",
        summary: "Debugger end-to-end tests verify live trace loading and step inspection.",
        paths: ["apps/debugger/test"]
      },
      D_unit: {
        status: "pass",
        summary: "Vitest unit tests verify debugger state and trace parsing.",
        paths: ["apps/debugger/vitest.config.ts", "apps/debugger/test"]
      },
      E_bench: {
        status: "gap",
        summary: "0 benchmarks for apps/debugger large-trace rendering or timeline scrubbing.",
        paths: ["apps/debugger/src"]
      },
      F_fuzz: {
        status: "gap",
        summary: "0 fuzz tests in apps/debugger for malformed or truncated trace JSONL inputs.",
        paths: ["apps/debugger/src"]
      }
    },
    gaps: [
      {
        severity: "P1",
        pillar: "A_docs",
        title: "Expand apps/debugger documentation",
        detail: "Document trace format, keyboard shortcuts, and remote flow attachment workflow."
      },
      {
        severity: "P1",
        pillar: "E_bench",
        title: "Add large-trace rendering benchmark for apps/debugger",
        detail: "Benchmark 10k-step trace load and scrubbing latency."
      },
      {
        severity: "P1",
        pillar: "F_fuzz",
        title: "Fuzz apps/debugger trace parser",
        detail: "Ensure corrupted or partial execution traces never crash the inspector UI."
      }
    ],
    benchmarks: []
  }
]

const resolveRepoRoot = (): string => resolve(import.meta.dirname, "../..")

const readGitSha = (repoRoot: string): string => {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim()
  } catch {
    return "unknown"
  }
}

const countFilesRecursive = (dirPath: string, predicate?: (fileName: string) => boolean, maxDepth = 6): number => {
  if (!existsSync(dirPath)) return 0
  let count = 0
  const walk = (current: string, depth: number): void => {
    if (depth > maxDepth) return
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist" || entry.name === "out") {
        continue
      }
      const fullPath = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1)
      } else if (entry.isFile()) {
        if (!predicate || predicate(entry.name)) {
          count += 1
        }
      }
    }
  }
  walk(dirPath, 0)
  return count
}

/**
 * Verifies a single repo-relative path against disk, returning existence and file count for directories.
 *
 * @since 1.0.0
 */
export const verifyEvidencePath = (repoRoot: string, relPath: string): VerifiedEvidencePath => {
  const absPath = resolve(repoRoot, relPath)
  if (!existsSync(absPath)) {
    return { path: relPath, exists: false, kind: "missing" }
  }
  const st = statSync(absPath)
  if (st.isDirectory()) {
    return {
      path: relPath,
      exists: true,
      kind: "dir",
      fileCount: countFilesRecursive(absPath)
    }
  }
  return { path: relPath, exists: true, kind: "file" }
}

/**
 * Loads the 18-repo predictive & real-caching benchmark summary from `packages/ci/benchmarks/predictive-repos.json`.
 *
 * @since 1.0.0
 */
export const loadBenchmarkCorpusSummary = (repoRoot: string): BenchmarkCorpusSummary => {
  const relPath = "packages/ci/benchmarks/predictive-repos.json"
  const absPath = resolve(repoRoot, relPath)
  const repos: Array<PredictiveRepoBenchmarkEntry> = []

  if (existsSync(absPath)) {
    try {
      const parsed = JSON.parse(readFileSync(absPath, "utf8")) as ReadonlyArray<{
        readonly repo?: string
        readonly commit?: string
        readonly runIds?: ReadonlyArray<number>
      }>
      for (const item of parsed) {
        if (typeof item.repo !== "string") continue
        const eligibleNote = ELIGIBLE_BENCHMARK_REPOS[item.repo]
        const isNative = item.repo === "smithersai/smithers" || item.repo === "evmts/tevm"
        repos.push({
          repo: item.repo,
          commit: typeof item.commit === "string" ? item.commit.slice(0, 10) : "unknown",
          runCount: Array.isArray(item.runIds) ? item.runIds.length : 0,
          staticallyEligible: eligibleNote !== undefined,
          eligibleJobsNote: eligibleNote ??
            (isNative
              ? "Native smthrs workspace (uses PACKAGE.ts directly)"
              : "0 jobs statically eligible (blocked by GHA inventory rules)")
        })
      }
    } catch {
      // Fall back to empty list if malformed in isolated unit test fixture.
    }
  }

  const eligibleCount = repos.filter((r) => r.staticallyEligible).length

  return {
    sourceFile: relPath,
    corpusRepoCount: repos.length > 0 ? repos.length : 18,
    staticallyEligibleRepos: repos.length > 0 ? eligibleCount : 5,
    eligibleJobSharePct: 11,
    highlights: [
      {
        id: "tinycloud-sdk",
        title: "TinyCloud SDK — 100 Consecutive Merges",
        metric: "5.25x faster (196.1s -> 37.4s mean)",
        detail: "15,030/15,030 Web test outcomes matched; 9,527 reused and 5,503 executed.",
        evidencePath: "packages/ci/docs/about/benchmarks.md"
      },
      {
        id: "whatsabi-local",
        title: "WhatsABI — Warm Local PR Checks",
        metric: "12.56x faster (2,883ms -> 230ms)",
        detail: "15 pairs across 5 PRs; 122/122 output hashes matched with 82/165 tests reused.",
        evidencePath: "packages/ci/docs/about/benchmarks.md"
      },
      {
        id: "observe-overhead",
        title: "smthrs-observe Linux Seccomp-Unotify Overhead",
        metric: "1.01x-1.08x wall / 1.46x-1.57x dense-read CPU",
        detail: "Thresholds: 1.20x wall / 1.30x CPU. Dense-read CPU case tracked as expected failure.",
        evidencePath: "packages/ci/test/replay/RecordCost.benchmark.test.ts"
      },
      {
        id: "corpus-coverage",
        title: "18-Repo Real-Caching Static Eligibility",
        metric: `${repos.length > 0 ? eligibleCount : 5} / ${repos.length > 0 ? repos.length : 18} repos (~11% jobs)`,
        detail: "6 structural blockers account for >85% of missed onboarding coverage & speedup.",
        evidencePath: relPath
      }
    ],
    structuralBlockers: [
      {
        id: "change-detector-gates",
        title: "Heuristic change-detector gate jobs (changed-files / paths-filter / nx-set-shas)",
        impactedRepos: 6,
        detail:
          "Transitively blocks downstream jobs via needs: + if: across vite, vitest, typeorm, t3code, TanStack, aomi."
      },
      {
        id: "org-composite-actions",
        title: "Vendored / cross-repo org composite actions",
        impactedRepos: 7,
        detail: "wevm/actions/vendor/* and TanStack/config/.github/setup rejected by static allowlist."
      },
      {
        id: "overbroad-id-token",
        title: "Over-broad id-token: write permission (Codecov / OIDC)",
        impactedRepos: 5,
        detail: "Blocks TypeScript test/test-extra, vitest, t3code, wagmi, and abitype."
      },
      {
        id: "checkout-submodules",
        title: "actions/checkout submodules: true / sparse-checkout",
        impactedRepos: 3,
        detail: "Blocks viem, ox, and t3code during static workflow eligibility checks."
      },
      {
        id: "unfrozen-pnpm-install",
        title: "Unfrozen pnpm install zero-hit bug (CI=true implicit frozen)",
        impactedRepos: 5,
        detail:
          "ObservedReads.ts only exempts explicit --frozen-lockfile argv, missing plain pnpm install under CI=true."
      },
      {
        id: "monorepo-runners",
        title: "Monorepo decomposition blindness (vp, nx, hereby, tsc -b, vitest --project)",
        impactedRepos: 10,
        detail: "Runners.vibe does not yet recognize Vite+ (vp, 6/18 repos), nx (3/18), or hereby (TypeScript)."
      }
    ],
    repos
  }
}

/**
 * Evaluates whether a recorded {@link DemoManifest} is fresh against the
 * current working tree's files and artifact presence.
 *
 * @since 1.0.0
 */
export const evaluateDemoFreshness = (
  repoRoot: string,
  manifest: DemoManifest
): { readonly freshness: DemoFreshness; readonly reason: string } => {
  const mp4Exists = existsSync(resolve(repoRoot, manifest.artifacts.mp4))
  if (!mp4Exists) {
    return { freshness: "unrecorded", reason: `Artifact missing on disk: ${manifest.artifacts.mp4}` }
  }
  const demoDir = resolve(repoRoot, "demos/features", manifest.id)
  const specPath = join(demoDir, "demo.json")
  if (!existsSync(specPath)) {
    return { freshness: "stale", reason: `Demo spec missing: demos/features/${manifest.id}/demo.json` }
  }
  try {
    const spec = parseDemoSpec(JSON.parse(readFileSync(specPath, "utf8")), specPath)
    const filesToHash: Array<string> = [
      `demos/features/${spec.id}/demo.json`,
      `demos/features/${spec.id}/${spec.narration}`,
      `demos/features/${spec.id}/${spec.entry}`,
      ...(spec.setupScript ? [`demos/features/${spec.id}/${spec.setupScript}`] : []),
      ...spec.featureSrcs
    ]
    if (manifest.codeHighlights) {
      for (const highlight of manifest.codeHighlights) {
        filesToHash.push(highlight.file)
      }
    }
    const ttsProvider = manifest.narration[0]?.ttsProvider ?? "silent"
    const currentHash = computeDemoContentHash(repoRoot, filesToHash, [spec.adapter, ttsProvider])
    if (currentHash === manifest.contentHash) {
      return { freshness: "fresh", reason: `Content hash ${currentHash} matches current feature sources.` }
    }
    return {
      freshness: "stale",
      reason: `Feature sources changed (recorded ${manifest.contentHash}, current ${currentHash}).`
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return { freshness: "stale", reason: `Unable to validate spec freshness: ${msg}` }
  }
}

const enrichCodeHighlights = (
  repoRoot: string,
  manifest: DemoManifest
): LinkedDemoRecord["codeHighlights"] => {
  const cueById = new Map(manifest.narration.map((cue) => [cue.id, cue]))
  const walkthroughPath = resolve(repoRoot, "demos/features", manifest.id, "walkthrough.json")
  if (existsSync(walkthroughPath)) {
    try {
      const parsed = parseWalkthroughSpec(JSON.parse(readFileSync(walkthroughPath, "utf8")), walkthroughPath)
      return parsed.steps.map((step, idx) => {
        const cue = (step.cueId ? cueById.get(step.cueId) : undefined) ?? manifest.narration[idx]
        return {
          file: step.file,
          startLine: step.startLine,
          endLine: step.endLine,
          title: step.title,
          ...(step.subtitle ? { subtitle: step.subtitle } : {}),
          ...(step.badge ? { badge: step.badge } : {}),
          what: step.what,
          why: step.why,
          ...(cue ? { cueId: cue.id, startSeconds: cue.startSeconds, endSeconds: cue.endSeconds } : {})
        }
      })
    } catch {
      // Fall back to manifest.codeHighlights
    }
  }
  return (manifest.codeHighlights ?? []).map((h, idx) => {
    const cue = manifest.narration[idx]
    return {
      file: h.file,
      startLine: h.startLine,
      endLine: h.endLine,
      title: h.title,
      ...(cue ? { cueId: cue.id, startSeconds: cue.startSeconds, endSeconds: cue.endSeconds } : {})
    }
  })
}

const buildLinkedDemoRecord = (repoRoot: string, manifest: DemoManifest): LinkedDemoRecord => {
  const { freshness, reason } = evaluateDemoFreshness(repoRoot, manifest)
  return {
    id: manifest.id,
    title: manifest.title,
    category: manifest.category,
    adapter: manifest.adapter,
    freshness,
    freshnessReason: reason,
    gitSha: manifest.gitSha,
    contentHash: manifest.contentHash,
    durationSeconds: manifest.durationSeconds,
    artifacts: manifest.artifacts,
    codeHighlights: enrichCodeHighlights(repoRoot, manifest),
    narrationCues: manifest.narration.map((cue) => ({
      id: cue.id,
      startSeconds: cue.startSeconds,
      endSeconds: cue.endSeconds,
      text: cue.text
    }))
  }
}

const loadCatalogManifests = (repoRoot: string, catalogPath?: string): ReadonlyArray<DemoManifest> => {
  const resolvedCatalog = catalogPath ?? resolve(repoRoot, "demos/out/catalog.json")
  if (existsSync(resolvedCatalog)) {
    try {
      const parsed = JSON.parse(readFileSync(resolvedCatalog, "utf8")) as DemoCatalog
      if (Array.isArray(parsed.demos)) {
        return parsed.demos
      }
    } catch {
      // Fall through to scanning demos/out/*/manifest.json
    }
  }
  const outDir = resolve(repoRoot, "demos/out")
  if (!existsSync(outDir)) return []
  const manifests: Array<DemoManifest> = []
  for (const entry of readdirSync(outDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const manifestFile = join(outDir, entry.name, "manifest.json")
    if (!existsSync(manifestFile)) continue
    try {
      manifests.push(JSON.parse(readFileSync(manifestFile, "utf8")) as DemoManifest)
    } catch {
      // Skip malformed manifest
    }
  }
  return manifests.sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * Generates the complete 6-Pillar Verification Matrix by combining the audited
 * 11-flow model, live filesystem evidence verification, 18-repo benchmark data,
 * and recorded narrated demo manifests from `demos/out/catalog.json`.
 *
 * @since 1.0.0
 */
export const generateVerificationMatrix = (options: {
  readonly repoRoot: string
  readonly catalogPath?: string
  readonly gitSha?: string
  readonly generatedAt?: string
}): VerificationMatrix => {
  const { repoRoot } = options
  const gitSha = options.gitSha ?? readGitSha(repoRoot)
  const generatedAt = options.generatedAt ?? new Date().toISOString()
  const manifests = loadCatalogManifests(repoRoot, options.catalogPath)
  const manifestById = new Map<string, DemoManifest>(manifests.map((m) => [m.id, m]))

  let verifiedPaths = 0
  let totalDeclaredPaths = 0

  const pillarRollup: Record<PillarKey, { pass: number; partial: number; gap: number }> = {
    A_docs: { pass: 0, partial: 0, gap: 0 },
    B_formal: { pass: 0, partial: 0, gap: 0 },
    C_e2e: { pass: 0, partial: 0, gap: 0 },
    D_unit: { pass: 0, partial: 0, gap: 0 },
    E_bench: { pass: 0, partial: 0, gap: 0 },
    F_fuzz: { pass: 0, partial: 0, gap: 0 }
  }

  let p0Gaps = 0
  let p1Gaps = 0
  let p2Gaps = 0
  let scorePoints = 0
  const maxPoints = FLOW_SEEDS.length * PILLAR_KEYS.length * 2

  const flows: Array<VerificationFlowRow> = FLOW_SEEDS.map((seed) => {
    const pillars = {} as Record<PillarKey, PillarEvidence>
    for (const key of PILLAR_KEYS) {
      const pSeed = seed.pillars[key]
      const evidencePaths = pSeed.paths.map((relPath) => {
        const verified = verifyEvidencePath(repoRoot, relPath)
        totalDeclaredPaths += 1
        if (verified.exists) verifiedPaths += 1
        return verified
      })
      pillars[key] = {
        status: pSeed.status,
        summary: pSeed.summary,
        evidencePaths,
        ...(pSeed.metrics !== undefined ? { metrics: pSeed.metrics } : {})
      }
      pillarRollup[key][pSeed.status] += 1
      scorePoints += pSeed.status === "pass" ? 2 : pSeed.status === "partial" ? 1 : 0
    }

    for (const gap of seed.gaps) {
      if (gap.severity === "P0") p0Gaps += 1
      else if (gap.severity === "P1") p1Gaps += 1
      else p2Gaps += 1
    }

    const linkedDemos: Array<LinkedDemoRecord> = []
    for (const demoId of seed.demoIds) {
      const manifest = manifestById.get(demoId)
      if (manifest) {
        linkedDemos.push(buildLinkedDemoRecord(repoRoot, manifest))
      }
    }

    return {
      id: seed.id,
      name: seed.name,
      lane: seed.lane,
      category: seed.category,
      ownerSurface: seed.ownerSurface,
      description: seed.description,
      pillars,
      gaps: seed.gaps,
      benchmarks: seed.benchmarks,
      linkedDemos,
      plannedDemoIds: seed.plannedDemoIds
    }
  })

  const uniqueRecordedDemos = new Map<string, LinkedDemoRecord>()
  for (const flow of flows) {
    for (const demo of flow.linkedDemos) {
      uniqueRecordedDemos.set(demo.id, demo)
    }
  }
  // Include any catalog demos not explicitly mapped to a seed row under ci-inventory-apply metrics
  for (const manifest of manifests) {
    if (!uniqueRecordedDemos.has(manifest.id)) {
      uniqueRecordedDemos.set(manifest.id, buildLinkedDemoRecord(repoRoot, manifest))
    }
  }

  let freshDemos = 0
  let staleDemos = 0
  for (const demo of uniqueRecordedDemos.values()) {
    if (demo.freshness === "fresh") freshDemos += 1
    else if (demo.freshness === "stale") staleDemos += 1
  }

  const flowsWithRecordedDemos = flows.filter((f) => f.linkedDemos.length > 0).length
  const missingDemos = flows.length - flowsWithRecordedDemos

  const leanDiffTestCount = countFilesRecursive(
    resolve(repoRoot, "packages"),
    (name) => name.endsWith(".lean-diff.test.ts")
  )
  const leanFileCount = countFilesRecursive(resolve(repoRoot, "lean"), (name) => name.endsWith(".lean")) +
    countFilesRecursive(resolve(repoRoot, "packages"), (name) => name.endsWith(".lean"))
  const mvpPlaywrightCount = countFilesRecursive(
    resolve(repoRoot, "apps/mvp/e2e"),
    (name) => name.endsWith(".spec.ts") || name.endsWith(".test.ts")
  )
  const tuiE2eCount = countFilesRecursive(
    resolve(repoRoot, "apps/tui/e2e"),
    (name) => name.endsWith(".test.ts") || name.endsWith(".spec.ts")
  )
  const fuzzFileCount = countFilesRecursive(
    resolve(repoRoot, "packages"),
    (name) => name.includes("fuzz")
  ) + countFilesRecursive(resolve(repoRoot, "apps"), (name) => name.includes("fuzz"))

  const gateStatus: "ready" | "attention" | "blocked" = p0Gaps > 0
    ? "blocked"
    : p1Gaps > 0 || staleDemos > 0
    ? "attention"
    : "ready"

  const overallScorePct = Math.round((scorePoints / maxPoints) * 100)

  const headline = gateStatus === "blocked"
    ? `${p0Gaps} P0 verification gaps open across ${flows.length} flows (${overallScorePct}% 6-pillar maturity).`
    : gateStatus === "attention"
    ? `${p1Gaps} P1 gaps and ${staleDemos} stale demos to review before ship (${overallScorePct}% maturity).`
    : `All ${flows.length} flows pass 6-pillar release gates (${overallScorePct}% maturity).`

  return {
    schemaVersion: 1,
    generatedAt,
    gitSha,
    auditBaselineSha: "5836a57eead3",
    summary: {
      totalFlows: flows.length,
      pillarRollup,
      overallScorePct,
      demoCoverage: {
        totalFlows: flows.length,
        flowsWithRecordedDemos,
        recordedDemos: uniqueRecordedDemos.size,
        freshDemos,
        staleDemos,
        missingDemos
      },
      releaseGate: {
        status: gateStatus,
        p0Gaps,
        p1Gaps,
        p2Gaps,
        headline
      },
      repoEvidence: {
        verifiedPaths,
        totalDeclaredPaths,
        leanDiffTestCount,
        leanFileCount,
        mvpPlaywrightCount,
        tuiE2eCount,
        fuzzFileCount
      }
    },
    benchmarks: loadBenchmarkCorpusSummary(repoRoot),
    workroomLinks: WORKROOM_LINKS,
    flows
  }
}

const parseArg = (argv: ReadonlyArray<string>, flag: string): string | undefined => {
  const idx = argv.indexOf(flag)
  return idx >= 0 ? argv[idx + 1] : undefined
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)

if (isEntrypoint) {
  const argv = process.argv.slice(2)
  const repoRoot = resolveRepoRoot()
  const outPath = resolve(repoRoot, parseArg(argv, "--out") ?? "demos/verification-matrix.json")
  const catalogArg = parseArg(argv, "--catalog")
  const catalogPath = catalogArg ? resolve(repoRoot, catalogArg) : undefined

  const matrix = generateVerificationMatrix({ repoRoot, catalogPath })
  mkdirSync(resolve(outPath, ".."), { recursive: true })
  writeFileSync(outPath, `${JSON.stringify(matrix, null, 2)}\n`, "utf8")
  process.stdout.write(
    `[smithers-demo] wrote verification matrix (${matrix.summary.totalFlows} flows, ${matrix.summary.overallScorePct}% maturity, ${matrix.summary.repoEvidence.verifiedPaths}/${matrix.summary.repoEvidence.totalDeclaredPaths} paths verified) -> ${outPath}\n`
  )
}
