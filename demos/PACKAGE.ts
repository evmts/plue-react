import { Smithers } from "@smthrs/targets"
import { SmithersDemo, SmithersDemoCatalog } from "./harness/target.ts"

const cwd = "demos"

const harnessSources = Smithers.glob("harness/**/*.ts")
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

const test = Smithers.NodeTest({
  summary: "Unit and smoke tests for the Smithers narrated demo harness.",
  runner: Smithers.testRunner([
    Smithers.file("test/schema.test.ts"),
    Smithers.file("test/target.test.ts"),
    Smithers.file("test/tts-and-media.test.ts"),
    Smithers.file("test/code-walkthrough.test.ts")
  ]),
  srcs: [harnessSources, testSources, Smithers.file("PACKAGE.ts")],
  cwd
})

const check = Smithers.Shell.Test({
  summary: "Typecheck demos/ harness, tests, and PACKAGE.ts.",
  shell: "node_modules/.bin/tsc -p demos/tsconfig.json --noEmit",
  data: [harnessSources, testSources, ...configFiles],
  sandbox: "none"
})

const lint = Smithers.Shell.Test({
  summary: "ESLint check (--max-warnings=0) for demos/.",
  shell: "(cd demos && ../node_modules/.bin/eslint --max-warnings=0 PACKAGE.ts harness test)",
  data: [harnessSources, testSources, ...configFiles],
  sandbox: "none"
})

export const Package = Smithers.Package({
  targets: {
    ciInventory,
    ciCliWalkthrough,
    catalog,
    test,
    check,
    lint
  }
})
