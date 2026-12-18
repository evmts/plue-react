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
 * Compiles all recorded demo manifests into `demos/out/catalog.json` for
 * direct mounting in the Company Brain Release Review App.
 *
 * @since 1.0.0
 */
const catalog = SmithersDemoCatalog({
  demos: [
    { id: "ci-inventory", target: ciInventory },
    { id: "ci-cli-walkthrough", target: ciCliWalkthrough }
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
    catalog,
    verificationMatrix,
    r2Manifest,
    reviewApp,
    test,
    check,
    lint
  }
})
