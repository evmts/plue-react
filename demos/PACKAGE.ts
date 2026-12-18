import { Smithers } from "@smthrs/targets"
import {
  SmithersDemo,
  SmithersDemoCatalog,
  SmithersR2Manifest,
  SmithersReviewApp,
  SmithersVerificationMatrix
} from "./harness/target.ts"

const cwd = "demos"

const harnessSources = Smithers.glob("harness/**/*.ts")
const reviewAppSources = Smithers.glob("review-app/**/*.ts")
const testSources = Smithers.glob("test/**/*.test.ts")
const configFiles = [
  Smithers.file("PACKAGE.ts"),
  Smithers.file("tsconfig.json"),
  Smithers.file("eslint.config.js"),
  Smithers.file("dprint.json")
]

/**
 * Golden Reference Demo #1: Narrated CLI walkthrough of `smithers-ci`
 * (`inventory`, `apply --check`, `apply`) wired strictly to the CI CLI's
 * own source files so unrelated edits hit cache 100% of the time.
 *
 * @since 1.0.0
 */
const ciInventory = SmithersDemo({
  id: "ci-inventory",
  summary: "Record narrated VHS CLI demo of smithers-ci inventory and apply.",
  featureSrcs: [
    "packages/ci/bin/smithers-ci.mjs",
    {
      cwd: "packages/ci",
      globs: [
        "src/cli/**",
        "src/inventory/**",
        "src/apply/**",
        "src/generate/**",
        "src/contract/**"
      ]
    }
  ]
})

/**
 * Code-Walkthrough Adapter Proof: Syntax-highlighted 1080p engineering
 * walkthrough of `smithers-ci`'s hardened launcher & signal-safe runner,
 * automatically invalidated whenever either walked source file changes.
 *
 * @since 1.0.0
 */
const ciCliWalkthrough = SmithersDemo({
  id: "ci-cli-walkthrough",
  summary: "Render 1080p narrated code-walkthrough video for smithers-ci launcher & runner.",
  featureSrcs: [
    "packages/ci/bin/smithers-ci.mjs",
    "packages/ci/src/cli/main.vibe"
  ]
})

/**
 * Flagship Funnel Video: End-to-end narrated walkthrough of the real user
 * onboarding -> paying customer funnel across smithers.sh, smithers-ci,
 * deferred 30-day team gifts, rate-capped cloud forks, and Stripe billing.
 *
 * @since 1.0.0
 */
const onboardingToPayingFunnel = SmithersDemo({
  id: "onboarding-to-paying-funnel",
  summary: "Render 1080p narrated flagship onboarding-to-paying-customer funnel walkthrough.",
  featureSrcs: [
    "apps/sh/index.html",
    "packages/ci/src/cli/Cli.vibe",
    "packages/ci/src/apply/Check.vibe",
    "apps/sh/worker/cloud/Gifts.ts",
    "apps/sh/worker/cloud/Cloud.ts",
    "apps/mvp/worker/billing/BillingFlows.vibe"
  ]
})

/**
 * Lane A Predictor & SGRD Walkthrough: Syntax-highlighted 1080p walkthrough of
 * monotone GBDT constraints, submodular co-failure dispatch, SGRD makespan
 * guards, and per-observation calibration fail-open.
 *
 * @since 1.0.0
 */
const predictorSgrdWalkthrough = SmithersDemo({
  id: "predictor-sgrd-walkthrough",
  summary: "Render 1080p narrated code-walkthrough video for Lane A monotone GBDT, SGRD, and calibration.",
  featureSrcs: [
    "packages/ci/src/predictive/Gbdt.ts",
    "packages/ci/src/predictive/Policy.ts",
    "packages/ci/src/predictive/Calibrate.ts"
  ]
})

/**
 * Lane F Formal Verification & Fuzzing Walkthrough: Syntax-highlighted 1080p
 * walkthrough of CloudGifts.lean deferred-clock/monotonicity proofs and the
 * 4,370-trace stateful SQLite differential oracle.
 *
 * @since 1.0.0
 */
const giftsLeanFuzzWalkthrough = SmithersDemo({
  id: "gifts-lean-fuzz-walkthrough",
  summary: "Render 1080p narrated code-walkthrough video for Lane F Lean 4 gift proofs and SQLite fuzz oracle.",
  featureSrcs: [
    "apps/sh/spec/lean/cloud_gifts/CloudGifts.lean",
    "apps/sh/test/CloudGift.fuzz.test.ts",
    "apps/sh/worker/cloud/Gifts.ts"
  ]
})

/**
 * Wave 2 VHS CLI Demo: Live terminal recording of `smthrs init`, declarative
 * `PACKAGE.ts` target inspection, cold `smthrs build`, and instant CAS cache-hit replay.
 *
 * @since 1.0.0
 */
const smthrsBuildCli = SmithersDemo({
  id: "smthrs-build-cli",
  summary: "Record narrated VHS CLI demo of smthrs init, build, and content-addressed cache-hit replay.",
  featureSrcs: [
    "packages/smithers/bin/smithers.mjs",
    "packages/smithers/src/Init.ts",
    "packages/smithers/build/build-cli/src/Cli.ts",
    "packages/smithers/build/build-cli/src/Planner.ts",
    "packages/smithers/build/build-cli/src/Cache.ts",
    "packages/smithers/build/build-cli/src/Executor.ts"
  ]
})

/**
 * Wave 2 Playwright UI Demo: Live browser tour of `apps/sh` landing, interactive
 * `/pricing` per-second calculator, and streaming `/ci` DAG dashboard.
 *
 * @since 1.0.0
 */
const shCloudCiLive = SmithersDemo({
  id: "sh-cloud-ci-live",
  summary: "Record narrated Playwright UI demo of apps/sh landing, /pricing calculator, and live /ci DAG.",
  featureSrcs: [
    "apps/sh/index.html",
    "apps/sh/pricing.html",
    "apps/sh/ci.html",
    "apps/sh/src/ui/LandingView.ts",
    "apps/sh/src/ui/pricing.ts",
    "apps/sh/src/ui/CiPage.ts",
    "apps/sh/src/ui/CiLayout.ts",
    "apps/sh/src/protocol/CiRun.ts"
  ]
})

/**
 * Wave 2 API / MCP Demo: Live executable E2E demo of `smithers-ci mcp` stdio
 * JSON-RPC 2.0 Code Mode cells, read-only fail-closed guards, and allow-run APIs.
 *
 * @since 1.0.0
 */
const mcpAgenticLoop = SmithersDemo({
  id: "mcp-agentic-loop",
  summary: "Record narrated API/MCP E2E demo of smithers-ci stdio MCP server and programmatic CI JSON APIs.",
  featureSrcs: [
    "packages/ci/bin/smithers-ci.mjs",
    "packages/ci/src/mcp/Server.vibe",
    "packages/ci/src/mcp/Cell.vibe",
    "packages/ci/src/cli/LocalReport.ts",
    "packages/ci/src/cli/Saved.ts",
    "packages/ci/src/cli/SavedProgram.vibe"
  ]
})

/**
 * Wave 2 Code Walkthrough: Syntax-highlighted 1080p engineering walkthrough of
 * static analysis, monolith decomposition (`packages/ci/src/decompose/`), and
 * deterministic target generation (`packages/ci/src/generate/Render.ts`).
 *
 * @since 1.0.0
 */
const decomposeRenderWalkthrough = SmithersDemo({
  id: "decompose-render-walkthrough",
  summary: "Render 1080p narrated code-walkthrough video for static analysis, decompose, and Render.ts.",
  featureSrcs: [
    "packages/ci/src/decompose/Plan.vibe",
    "packages/ci/src/decompose/Runners.vibe",
    "packages/ci/src/decompose/Split.vibe",
    "packages/ci/src/decompose/Tsc.ts",
    "packages/ci/src/generate/Render.ts"
  ]
})

/**
 * Confinement & Security Walkthrough: 1080p narrated walkthrough of SafeFs,
 * Replay Jail credential/daemon masking, SecretProxy, and JobKeeper namespaces.
 *
 * @since 1.0.0
 */
const confinementSecurityWalkthrough = SmithersDemo({
  id: "confinement-security-walkthrough",
  summary: "Render 1080p narrated code-walkthrough video for SafeFs, Replay Jail, SecretProxy, and JobKeeper.",
  featureSrcs: [
    "packages/smithers/build/targets/src/SafeFs.ts",
    "packages/ci/src/replay/Jail.ts",
    "packages/ci/src/replay/Confine.vibe",
    "packages/smithers/build/targets/src/SecretProxy.ts",
    "packages/smithers/build/targets/src/JobKeeper.ts"
  ]
})

/**
 * Durable Flows Engine Crash-Resume API Demo: Live SIGKILL crash & SQLite
 * journal replay proving Step 1 executes once with zero duplicate side effects.
 *
 * @since 1.0.0
 */
const durableFlowsCrashResume = SmithersDemo({
  id: "durable-flows-crash-resume",
  summary: "Record narrated API E2E demo of real SIGKILL crash-resume over SQLite FlowEngine journal.",
  featureSrcs: [
    "packages/smithers/flows/engine/src/FlowProxy.ts",
    "packages/smithers/flows/engine-store/src/EngineStore.ts",
    "packages/smithers/flows/engine-store/src/DurableEngineState.ts",
    "packages/smithers/flows/engine-store/src/StepBoundary.ts",
    "packages/smithers/flows/journal/src/index.ts",
    "packages/smithers/flows/flow/src/index.ts"
  ]
})

/**
 * Smithers MVP Workbench Walkthrough: 1080p narrated walkthrough of Lean 4
 * verified sync/chat/plan-tree state machines, local-first outbox, and boot telemetry.
 *
 * @since 1.0.0
 */
const mvpWorkbenchTour = SmithersDemo({
  id: "mvp-workbench-tour",
  summary: "Render 1080p narrated walkthrough of apps/mvp local-first workbench and Lean 4 state proofs.",
  featureSrcs: [
    "lean/smithers-state/SmithersState/Sync.lean",
    "lean/smithers-state/SmithersState/Chat.lean",
    "lean/smithers-state/SmithersState/PlanTree.lean",
    "apps/mvp/src/outbox.vibe",
    "apps/mvp/src/bootStages.vibe"
  ]
})

/**
 * Smithers OpenTUI Workbench VHS Demo: Live PTY capture of native OpenTUI
 * recursive review tree delegation, composer steering, and shortcut overlay.
 *
 * @since 1.0.0
 */
const tuiWorkbenchVhs = SmithersDemo({
  id: "tui-workbench-vhs",
  summary: "Record narrated VHS PTY demo of apps/tui native OpenTUI terminal workbench.",
  featureSrcs: [
    "apps/tui/src/app.tsx",
    "apps/tui/src/main.tsx",
    "apps/tui/src/host.ts",
    "apps/tui/e2e/main-view-fixture.tsx"
  ]
})

/**
 * Smithers Debugger Time-Travel UI Demo: Live Playwright Chromium tour of
 * apps/debugger loopback studio stepping into child frames, retries, and failures.
 *
 * @since 1.0.0
 */
const debuggerTimeTravelUi = SmithersDemo({
  id: "debugger-time-travel-ui",
  summary: "Record narrated Playwright UI demo of apps/debugger loopback time-travel trace inspector.",
  featureSrcs: [
    "apps/debugger/bin/smithers-debugger.mjs",
    "apps/debugger/src/Server.ts",
    "apps/debugger/src/Catalog.ts",
    "apps/debugger/src/main.ts",
    "apps/debugger/examples/release.vibe",
    "apps/debugger/examples/audit.vibe"
  ]
})

/**
 * Compiles all recorded demo manifests into `demos/out/catalog.json` for
 * direct mounting in the Company Brain Release Review App.
 *
 * @since 1.0.0
 */
const catalog = SmithersDemoCatalog({
  demos: [
    { id: "ci-inventory", target: ciInventory },
    { id: "ci-cli-walkthrough", target: ciCliWalkthrough },
    { id: "onboarding-to-paying-funnel", target: onboardingToPayingFunnel },
    { id: "predictor-sgrd-walkthrough", target: predictorSgrdWalkthrough },
    { id: "gifts-lean-fuzz-walkthrough", target: giftsLeanFuzzWalkthrough },
    { id: "smthrs-build-cli", target: smthrsBuildCli },
    { id: "sh-cloud-ci-live", target: shCloudCiLive },
    { id: "mcp-agentic-loop", target: mcpAgenticLoop },
    { id: "decompose-render-walkthrough", target: decomposeRenderWalkthrough },
    { id: "confinement-security-walkthrough", target: confinementSecurityWalkthrough },
    { id: "durable-flows-crash-resume", target: durableFlowsCrashResume },
    { id: "mvp-workbench-tour", target: mvpWorkbenchTour },
    { id: "tui-workbench-vhs", target: tuiWorkbenchVhs },
    { id: "debugger-time-travel-ui", target: debuggerTimeTravelUi }
  ]
})

/**
 * Generates the 6-Pillar (A-F) Verification Matrix (`demos/verification-matrix.json`)
 * across all 11 major Smithers end-user flows with live repo evidence scans
 * and 18-repo benchmark corpus summaries.
 *
 * @since 1.0.0
 */
const verificationMatrix = SmithersVerificationMatrix()

/**
 * Generates the content-addressed Cloudflare R2 upload manifest & URL index
 * (`demos/out/r2-manifest.json`) in safe dry-run mode.
 *
 * @since 1.0.0
 */
const r2Manifest = SmithersR2Manifest({ verificationMatrix })

/**
 * Builds the self-contained Smithers Release Review Studio SPA
 * (`demos/out/review-app/index.html`) bundling `catalog.json`,
 * `verification-matrix.json`, `r2-manifest.json`, and demo media assets.
 *
 * @since 1.0.0
 */
const reviewApp = SmithersReviewApp({
  verificationMatrix,
  r2Manifest
})

const test = Smithers.NodeTest({
  summary: "Unit and smoke tests for the Smithers narrated demo harness, verification matrix, R2 sync, and Review App.",
  runner: Smithers.testRunner([
    Smithers.file("test/schema.test.ts"),
    Smithers.file("test/target.test.ts"),
    Smithers.file("test/tts-and-media.test.ts"),
    Smithers.file("test/code-walkthrough.test.ts"),
    Smithers.file("test/verification-matrix.test.ts"),
    Smithers.file("test/r2-sync-and-lookup.test.ts"),
    Smithers.file("test/review-app.test.ts")
  ]),
  srcs: [harnessSources, reviewAppSources, testSources, Smithers.file("PACKAGE.ts")],
  cwd
})

const check = Smithers.Shell.Test({
  summary: "Typecheck demos/ harness, review-app, tests, and PACKAGE.ts.",
  shell: "node_modules/.bin/tsc -p demos/tsconfig.json --noEmit",
  data: [harnessSources, reviewAppSources, testSources, ...configFiles],
  sandbox: "none"
})

const lint = Smithers.Shell.Test({
  summary: "ESLint check (--max-warnings=0) for demos/.",
  shell: "(cd demos && ../node_modules/.bin/eslint --max-warnings=0 PACKAGE.ts harness review-app test)",
  data: [harnessSources, reviewAppSources, testSources, ...configFiles],
  sandbox: "none"
})

export const Package = Smithers.Package({
  targets: {
    ciInventory,
    ciCliWalkthrough,
    onboardingToPayingFunnel,
    predictorSgrdWalkthrough,
    giftsLeanFuzzWalkthrough,
    smthrsBuildCli,
    shCloudCiLive,
    mcpAgenticLoop,
    decomposeRenderWalkthrough,
    confinementSecurityWalkthrough,
    durableFlowsCrashResume,
    mvpWorkbenchTour,
    tuiWorkbenchVhs,
    debuggerTimeTravelUi,
    catalog,
    verificationMatrix,
    r2Manifest,
    reviewApp,
    test,
    check,
    lint
  }
})
