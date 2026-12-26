/** Repository flows, release workflows, and the retained migration fixtures. */
import { WorkspaceSources } from "@smthrs/repo-targets"
import { Smithers } from "@smthrs/targets"
import { existsSync, readdirSync } from "node:fs"
import { Package as mvpPackage } from "../../apps/mvp/PACKAGE.ts"
import { Package as ciPackage } from "../../packages/ci/PACKAGE.ts"
import { Package as repoTargetsPackage } from "../../packages/repo-targets/PACKAGE.ts"
import { libraryPackages, repoRoot } from "../../packages/repo-targets/scripts/workspace-packages.mjs"
import { Package as testingPackage } from "../../packages/testing/PACKAGE.ts"
import codingProject from "../coding-project.json" with { type: "json" }
import { mutants as behavioralMutations } from "./bench/mutations/manifest.mjs"
import { Package as reviewPackage } from "./review/PACKAGE.ts"
import { Package as wikiPackage } from "./wiki/PACKAGE.ts"

const pack = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/pack.test.mjs")]),
  srcs: [
    Smithers.glob("//.smithers/flows/**/flow.mdx"),
    Smithers.glob("//.smithers/flows/**/flow.ts"),
    Smithers.file("//.smithers/factory.json"),
    Smithers.file("//.smithers/home.json")
  ]
})

/** Files read by the app's durable fuzz runner, owned by this flow package. */
const vibelangFuzzSources = Smithers.Filegroup({
  cwd: ".smithers/flows",
  srcs: [Smithers.glob("vibelang-fuzz/*.{vibe,ts}"), Smithers.file("package.json"), Smithers.file("tsconfig.json")]
})

const cwd = ".smithers/flows"
const workspaceSources = WorkspaceSources({ cwd })
const sources = Smithers.glob("//.smithers/flows/**/*.ts")
// The repository automation modules flows import and run (release, evidence,
// issue claims, landing).
const automationModules = Smithers.Filegroup({ cwd: ".smithers/flows", srcs: [Smithers.glob("**/*.mjs")] })
const customerOnboardingEvalFiles = [
  Smithers.file("//packages/ci/evals/customer-onboarding/corpus-100.json"),
  Smithers.file("//packages/ci/evals/customer-onboarding/schema.ts"),
  Smithers.file("//packages/ci/evals/customer-onboarding/prompt.ts"),
  Smithers.file("//packages/ci/evals/customer-onboarding/aggregate.ts")
]
const customerOnboardingEvalInputs = Smithers.Filegroup({
  srcs: customerOnboardingEvalFiles
})

const repoAdvice = Smithers.file("//apps/sh/src/repoAdvice.ts")
const check = Smithers.Typecheck({
  srcs: [sources, repoAdvice],
  tsconfig: Smithers.file("tsconfig.json"),
  buildMode: false,
  incremental: false,
  cwd
}).provide(automationModules, customerOnboardingEvalInputs, testingPackage.check)
// The coding host fingerprints its registry and bundled prompts on startup.
const codingRegistryInputs = [
  // `@smthrs/coding`'s export map: what `.smithers/flows/todo/flow.ts` resolves its steps to.
  Smithers.file("//.smithers/flows/coding/package.json"),
  Smithers.glob("//.smithers/flows/create-flow/**/flow.mdx"),
  Smithers.file("//.smithers/flows/issue/repro/flow.mdx"),
  Smithers.file("//.smithers/flows/issue/poc/flow.mdx"),
  Smithers.file("//.smithers/flows/pr-triage/flow.mdx"),
  Smithers.file("//.smithers/flows/review/change/flow.mdx")
]
// Workspace imports and the nested review and wiki packages are outside the flow glob.
const suite = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/test/content.test.ts"),
    Smithers.file("//.smithers/flows/test/claude-sync.test.ts"),
    Smithers.file("//.smithers/flows/test/host-registries.test.ts"),
    Smithers.file("//.smithers/flows/test/release-redaction.test.ts"),
    Smithers.file("//.smithers/flows/test/release-io.test.ts"),
    Smithers.file("//.smithers/flows/test/release-operations.test.ts"),
    Smithers.file("//.smithers/flows/test/release-retry.test.ts"),
    Smithers.file("//.smithers/flows/test/publication.test.ts"),
    Smithers.file("//.smithers/flows/test/review-flow.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-wiki-relay.test.ts"),
    Smithers.file("//.smithers/flows/test/command-receipts.test.ts"),
    Smithers.file("//.smithers/flows/test/host-jev-routing.test.ts"),
    Smithers.file("//.smithers/flows/test/workflows.test.ts"),
    Smithers.file("//.smithers/flows/test/rollout.test.ts"),
    Smithers.file("//.smithers/flows/test/worker-rollout.test.ts"),
    Smithers.file("//.smithers/flows/test/alchemy-rollout.test.ts"),
    Smithers.file("//.smithers/flows/test/notes.test.ts"),
    Smithers.file("//.smithers/flows/test/report-ci-bug.test.ts"),
    Smithers.file("//.smithers/flows/test/telegram-inbox.test.ts"),
    Smithers.file("//.smithers/flows/commitment-extract/flow.test.ts"),
    Smithers.file("//.smithers/flows/dependency-updates/test/dependency-updates.test.ts"),
    Smithers.file("//.smithers/flows/evals/repo-prompt/suite.test.ts"),
    Smithers.file("//.smithers/flows/evals/customer-journeys/suite.test.ts")
  ]),
  srcs: [
    sources,
    Smithers.file("//.smithers/factory.json"),
    Smithers.file("//.smithers/workflows/dependency-updates.ts"),
    Smithers.file("//package.json"),
    Smithers.file("//pnpm-lock.yaml"),
    Smithers.file("//pnpm-workspace.yaml"),
    Smithers.file("//.gitignore"),
    ...codingRegistryInputs,
    Smithers.file("//.smithers/target-index.json"),
    Smithers.file("//packages/repo-targets/ci/shards.ts"),
    Smithers.file("//packages/repo-targets/ci/timings.json"),
    Smithers.file("//packages/repo-targets/scripts/workspace-root.mjs"),
    Smithers.file("//packages/repo-targets/scripts/workspace-packages.mjs"),
    Smithers.file("//packages/rpc/src/FlowAuthoring.ts"),
    Smithers.file("//packages/smithers/build/build-cli/scripts/build-observe.mjs"),
    Smithers.file("//.smithers/flows/tsconfig.json"),
    Smithers.file("//.smithers/flows/claude-sync/flow.vibe"),
    Smithers.file("//.smithers/flows/claude-sync/tsconfig.json"),
    Smithers.file("//.smithers/flows/rollout/refuse-unqualified.mjs"),
    Smithers.file("//apps/bug-worker/src/bugReportSchema.ts"),
    Smithers.file("//apps/bug-worker/package.json"),
    repoAdvice,
    Smithers.file("//apps/sh/index.html"),
    // Shipped guidance read by the customer journey tests.
    Smithers.file("//.agents/skills/smithers-ci/SKILL.md"),
    Smithers.file("//.agents/skills/smithers-factory/SKILL.md"),
    Smithers.file("//apps/site/public/docs/commands.md"),
    Smithers.file("//apps/site/public/docs/factory.md"),
    Smithers.file("//apps/site/public/docs/flows.md"),
    Smithers.file("//apps/site/public/docs/local-quickstart.md"),
    Smithers.file("//apps/site/public/docs/quickstart.md"),
    Smithers.file("//apps/site/public/llms.txt"),
    Smithers.file("//packages/ci/docs/README.md"),
    Smithers.file("//packages/ci/docs/cheat-sheet.md"),
    Smithers.file("//packages/ci/docs/cloud.md"),
    Smithers.file("//packages/ci/docs/concepts/modes.md"),
    Smithers.file("//packages/ci/docs/getting-started/agents.md"),
    Smithers.file("//packages/ci/docs/getting-started/quickstart.md"),
    Smithers.file("//packages/ci/docs/reference/cli.md"),
    Smithers.file("//packages/ci/scripts/site/onboarding-prompt.md")
  ],
  cwd
}).provide(automationModules, ...Object.values(workspaceSources), reviewPackage.reviewSources, wikiPackage.wikiSources)

// Lints flow sources; suites and fixtures are formatted, not linted.
const lint = Smithers.EsLint({
  sources: [Smithers.glob("**/*.ts")],
  configs: [
    Smithers.file("eslint.config.js"),
    Smithers.file("//eslint.invariants.js"),
    Smithers.file("//eslint.jsdoc.js")
  ],
  data: [
    Smithers.file("tsconfig.json"),
    Smithers.file("//tsconfig.base.json"),
    Smithers.file("//.smithers/coding-project.json"),
    Smithers.glob("**/*.json"),
    Smithers.glob("**/*.mjs"),
    Smithers.glob("**/*.vibe"),
    Smithers.file("//.smithers/flows/review/flow.ts"),
    Smithers.file("//.smithers/flows/review/PACKAGE.ts"),
    Smithers.file("//packages/repo-targets/package.json"),
    Smithers.file("//packages/repo-targets/src/index.ts"),
    Smithers.file("//packages/repo-targets/PACKAGE.ts"),
    Smithers.file("//packages/repo-targets/scripts/workspace-packages.mjs"),
    Smithers.file("//apps/mvp/PACKAGE.ts"),
    Smithers.file("//packages/testing/PACKAGE.ts"),
    Smithers.file("//packages/rpc/src/FlowAuthoring.ts"),
    Smithers.file("//packages/smithers/flows/engine-store/test/Sha256.ts"),
    ...customerOnboardingEvalFiles,
    repoAdvice
  ],
  maxWarnings: 0,
  fix: false,
  cwd
}).provide(...Object.values(workspaceSources), reviewPackage.reviewSources, wikiPackage.wikiSources)
const fmt = Smithers.Dprint({
  sources: [Smithers.glob("**/*.{ts,tsx,js,jsx,mjs,json,md}")],
  config: Smithers.file("dprint.json"),
  fix: false,
  cwd
})

const recording = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/test/recording.test.ts")]),
  srcs: [sources],
  cwd
})
// The coding host build's default-file listing, against the build script and
// the flow sources it may bundle. The bundle shim check itself runs in the
// uncached `codingRuntime` runner, which says why.
const codingHostBundle = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/test/coding-default-files.test.ts")]),
  srcs: [sources, Smithers.file("//.smithers/flows/coding/build.mjs")],
  cwd
})
const issueSweep = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/issue-sweep/test/decide.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/sweep-failure.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/disk.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/accounts.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/identity.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/claude.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/land.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/land-baselines.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/land-jj.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/work.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/remote-job.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/remote-job-restart.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/receipts.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/vm.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/github.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/host.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/verdict.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/land-queue.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/triage.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/judge.test.ts")
  ]),
  srcs: [sources, Smithers.glob("//.smithers/flows/land/**/*")],
  cwd
})
// The runner placement against a real `smthrs runner serve` and the ACP test agent.
const issueSweepRunner = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/issue-sweep/test/runner.test.ts")]),
  srcs: [
    sources,
    Smithers.file("//packages/smithers/bin/smithers.mjs"),
    Smithers.file("//packages/smithers/agent/test/fixtures/acp-test-agent.mjs")
  ],
  cwd
})
// Boots real microVMs; skips itself, naming why, without msb or the snapshot.
const issueSweepVm = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/issue-sweep/test/vm.real.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/job-restart.real.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/vm.shared.real.test.ts"),
    Smithers.file("//.smithers/flows/issue-sweep/test/vm.claude.real.test.ts")
  ]),
  srcs: [sources],
  cwd
})
const provider = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/test/provider-runtime.test.ts")]),
  srcs: [sources],
  cwd
})

// Source-only dependencies keep the backend graph reactive without building
// every backend package before an uncached coding test. The inventory is checked
// against pnpm workspace membership; each glob retains its owning package boundary.
const codingPackages = [
  // Coding modules and fixtures import `packages/rpc/src` by relative path.
  // Without the member here those targets cache across an rpc edit.
  "packages/rpc",
  "packages/smithers",
  "packages/smithers/agent",
  "packages/smithers/agent/chain",
  "packages/smithers/agent/evals",
  "packages/smithers/agent/fs",
  "packages/smithers/agent/harness",
  "packages/smithers/agent/harness-detect",
  "packages/smithers/agent/integrations",
  "packages/smithers/agent/memory",
  "packages/smithers/agent/model",
  "packages/smithers/agent/model-host",
  "packages/smithers/agent/plugin",
  "packages/smithers/agent/registry",
  "packages/smithers/agent/scorers",
  "packages/smithers/agent/std",
  "packages/smithers/agent/triggers",
  "packages/smithers/build",
  "packages/smithers/build/build-cli",
  "packages/smithers/build/infra",
  "packages/smithers/build/targets",
  "packages/smithers/control",
  "packages/smithers/flows",
  "packages/smithers/flows/artifacts",
  "packages/smithers/flows/canonical",
  "packages/smithers/flows/capability",
  "packages/smithers/flows/core",
  "packages/smithers/flows/crypto",
  "packages/smithers/flows/database",
  "packages/smithers/flows/engine",
  "packages/smithers/flows/engine-store",
  "packages/smithers/flows/flow",
  "packages/smithers/flows/jj",
  "packages/smithers/flows/journal",
  "packages/smithers/flows/kernel",
  "packages/smithers/flows/keys",
  "packages/smithers/flows/merge-queue",
  "packages/smithers/flows/observability",
  "packages/smithers/flows/patterns",
  "packages/smithers/flows/plan",
  "packages/smithers/flows/plan-store",
  "packages/smithers/flows/platform-browser",
  "packages/smithers/flows/platform-bun",
  "packages/smithers/flows/platform-node",
  "packages/smithers/flows/run-store",
  "packages/smithers/flows/sandbox",
  "packages/smithers/flows/step-cache",
  "packages/smithers/flows/sync",
  "packages/smithers/flows/time-travel",
  "packages/smithers/gateway",
  "packages/smithers/mcp",
  "packages/smithers/migrate",
  "packages/smithers/notifications",
  "packages/smithers/ui",
  "packages/smithers/ui/ui-styleguide"
] as const
const codingBackend = codingPackages.map((cwd) =>
  Smithers.Filegroup({
    cwd,
    srcs: [Smithers.glob("src/**"), Smithers.file("package.json"), Smithers.file("tsconfig.json")]
  })
)
const codingScripts = automationModules
const codingWiki = Smithers.Filegroup({ cwd: ".smithers/flows/wiki", srcs: [Smithers.glob("**/*.ts")] })
const codingFiles = [
  sources,
  Smithers.glob("//.smithers/flows/**/*.mjs"),
  Smithers.glob("//.smithers/flows/coding/**/*.md"),
  ...codingRegistryInputs,
  Smithers.file("//.smithers/flows/tsconfig.json")
]
const codingSources = [
  ...codingFiles,
  Smithers.pnpmWorkspace("//pnpm-workspace.yaml"),
  Smithers.file("//pnpm-lock.yaml")
]
const codingDependencies = [...codingBackend, codingScripts, codingWiki]
const codingHostInputs = Smithers.Filegroup({ srcs: [...codingFiles, ...codingDependencies] })
// The repository config test reads every wiki page's document and inputs too.
// Declare them so both runtime targets track changes outside their TS sources.
const codingProjectSources = [
  ".smithers/coding-project.json",
  ".smithers/factory.json",
  ...new Set(codingProject.pages.flatMap((page) => [page.document, ...page.inputs]))
].map((path) => Smithers.file(`//${path}`))
const codingProjectInputs = [
  ...codingProjectSources,
  Smithers.glob("//.smithers/flows/checks/**/flow.mdx")
]
const bun = Smithers.Runtime.Bun({ version: ">=1.4.0" })

// Existing policy integration uses actual JJ and the Node SQLite fixture.
const node = Smithers.Runtime.Node({ version: ">=26.15.1", imports: ["vibelang/register"] })

const coding = Smithers.NodeTest({
  runtime: node,
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/test/coding.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-state.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-learnings.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-recovery-policy.test.ts"),
    // Every plan callback keeps its identity across rebuilds, so a parked TODO resumes.
    Smithers.file("//.smithers/flows/test/coding-stable-plan.test.ts"),
    Smithers.file("//.smithers/flows/test/learning.test.ts"),
    // The local landers over a real colocated jj repository and a recording `gh`.
    Smithers.file("//.smithers/flows/test/coding-local-landing.test.ts"),
    // First red across a stack: bisects a real jj stack and replays after a restart.
    Smithers.file("//.smithers/flows/test/coding-first-red.test.ts"),
    // A rewritten stack replaces its branch on a real bare remote under a lease, and is confirmed.
    Smithers.file("//.smithers/flows/test/coding-publish-stack.test.ts"),
    // Outside jj stacks appended to the mythical tip, over a real jj repository.
    Smithers.file("//.smithers/flows/test/coding-outside-stack.test.ts"),
    // The coding host's bundle shim, checked against every `bun:sqlite` import
    // under `packages/smithers` and `flows`. It reads more than this target's
    // srcs name, so it belongs to this uncached runner: a cached verdict would
    // survive a new import the shim does not re-export, which is the build
    // break it exists to catch (#3839).
    Smithers.file("//.smithers/flows/test/coding-host-bundle.test.ts")
  ]),
  srcs: codingSources,
  cwd
}).provide(...codingDependencies)
const codingPolicy = Smithers.NodeTest({
  runtime: node,
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/test/coding-host.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-input-fence.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-stale-read.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-host-registry.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-wiki-selection.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-build-only.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-install-project.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-builtin-routes.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-flow-load.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-runtime-bridge.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-gates.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-pool-default-model.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-planning-wiki-prior.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-policy-identity.test.ts")
  ]),
  // `coding-host.test.ts` and `coding-builtin-routes.test.ts` load the checked-in project configuration.
  srcs: [
    ...codingSources,
    ...codingProjectInputs,
    Smithers.file("//packages/smithers/flows/flow/test/MemoryFlowRuntime.ts")
  ],
  cwd,
  cache: true
}).provide(...codingDependencies)
const codingRuntime = Smithers.NodeTest({
  runtime: node,
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/test/coding-planning-authority.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-planning-sources.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-planning-placement.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-planning-answers.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-project-memory.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-stack-base.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-stack-reserved.test.ts"),
    Smithers.file("//.smithers/flows/test/source-refusal-sites.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-project-config.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-project-defaults.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-candidate-equality.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-pinned-source.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-steering.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-request-coordinator.test.ts"),
    Smithers.file("//.smithers/flows/test/factory-todo.test.ts"),
    Smithers.file("//.smithers/flows/test/todo-pause.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-todo-failures.test.ts"),
    Smithers.file("//.smithers/flows/test/todo-conflict.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-correction-stall.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-correct-change.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-host-policy.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-host-modules.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-wiki-registry.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-create-flow-registry.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-pr-triage-host.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-jev-check.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-jev-rules.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-review-check.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-security-review-check.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-wiki-memory.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-catalog-refresh.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-vibe-evidence.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-vibe-admission.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-landing.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-landing-config.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-check-environment.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-check-output.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-vibe-landing.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-source-publication.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-dispatch.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-binding-refusal.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-metered-steps.test.ts"),
    Smithers.file("//.smithers/flows/test/moved-off-agent-dispatch.test.ts")
  ]),
  srcs: [...codingSources, ...codingProjectInputs],
  cwd,
  cache: true
}).provide(...codingDependencies)
// Agent memory: the dependency-doc import, calibration, the transcript miner
// and the wrapped-harness launch, each over `@smthrs/agent/Memory`.
const memory = Smithers.NodeTest({
  runtime: node,
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/test/memory-deps.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-wiki-import-docs.test.ts"),
    Smithers.file("//.smithers/flows/test/memory-calibrate.test.ts"),
    Smithers.file("//.smithers/flows/test/memory-mine.test.ts"),
    Smithers.file("//.smithers/flows/test/wrapped.test.ts")
  ]),
  srcs: [
    ...codingSources,
    ...codingProjectInputs,
    Smithers.file("//.smithers/flows/test/fixtures/memory-calibrate-e2e.jsonl")
  ],
  cwd,
  cache: true
}).provide(...codingDependencies)
const codingConfigBun = Smithers.NodeTest({
  runtime: bun,
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/test/coding-project-config.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-host-policy.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-host-modules.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-wiki-registry.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-vibe-evidence.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-vibe-admission.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-landing.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-landing-config.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-vibe-landing.test.ts"),
    Smithers.file("//.smithers/flows/test/coding-source-publication.test.ts")
  ]),
  srcs: [...codingSources, ...codingProjectInputs],
  cwd
}).provide(...codingDependencies)

// Explicit uncached slow gates: preflight refuses missing native tools instead
// of letting integration cases silently skip. The JJ and exporter bytes the
// gate spawns are declared through `tools`.
const nativeTools = [
  Smithers.Host.bin("jj"),
  Smithers.Host.bin("smithers-jj-export", { env: "SMITHERS_WORKSPACE_JJ_EXPORT_BINARY" })
]
const codingNative = Smithers.Shell.Test({
  bin: Smithers.Runtime.bin,
  runtime: node,
  args: [".smithers/flows/test/coding-native-gate.mjs", "source"],
  tools: nativeTools,
  data: [...codingSources, ...codingDependencies],
  timeout: "45m"
})

// These fixtures spawn the checkout CLI in disposable Git repositories.
// Keep them separate from the model-free guide checks and exercise the installed tools on every run.
const customerJourneyCli = Smithers.NodeTest({
  runtime: node,
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/evals/customer-journeys/cli.test.ts")]),
  srcs: [Smithers.glob("evals/customer-journeys/*.ts")],
  cwd,
  cache: false
}).provide(ciPackage.cliSources)

// The target index runs this inventory before accepting a declaration set.
const testCoverage = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/test/target-coverage.test.ts")]),
  srcs: [
    ...codingSources,
    Smithers.file("//.smithers/flows/PACKAGE.ts"),
    Smithers.file("//.smithers/flows/test/coding-native-gate.mjs")
  ],
  cwd
}).provide(...codingDependencies)
// Snapshot regeneration must preserve the formatting gate it feeds.
const coverageSnapshotFormat = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/test/coverage-campaign/format.test.mjs")]),
  srcs: [Smithers.glob("test/coverage-campaign/*.mjs"), Smithers.file("dprint.json"), Smithers.file("package.json")],
  cwd
})
const codingNativeBun = Smithers.Shell.Test({
  bin: Smithers.Runtime.bin,
  runtime: bun,
  args: [".smithers/flows/test/coding-native-gate.mjs", "source"],
  tools: nativeTools,
  data: [...codingSources, ...codingDependencies],
  timeout: "45m"
})
// Builds the real coding host and holds it to the size Plue can stage into a
// hosted workspace; the build itself refuses a larger host (plue#863).
const codingHostSize = Smithers.NodeTest({
  runtime: node,
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/test/coding-host-size.test.ts")]),
  srcs: codingSources,
  cwd,
  // The NodeTest runner has no complete executable/input cache contract.
  // Measure the current bundle instead of reusing an earlier size receipt.
  cache: false
}).provide(...codingDependencies)
const codingBundle = Smithers.Shell.Test({
  bin: Smithers.Runtime.bin,
  runtime: node,
  args: [".smithers/flows/test/coding-native-gate.mjs", "bundle"],
  tools: nativeTools,
  data: [...codingSources, ...codingDependencies],
  timeout: "45m"
})
const codingBundleBun = Smithers.Shell.Test({
  bin: Smithers.Runtime.bin,
  runtime: bun,
  args: [".smithers/flows/test/coding-native-gate.mjs", "bundle"],
  tools: nativeTools,
  data: [...codingSources, ...codingDependencies],
  timeout: "45m"
})
const wiki = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/test/wiki.test.ts"),
    Smithers.file("//.smithers/flows/test/wiki-scripted-reviewer.test.ts"),
    Smithers.file("//.smithers/flows/test/builtin-script-teachings.test.ts")
  ]),
  srcs: [sources],
  // The scripted reviewer and the teachings pin import @smthrs/testing's BuiltinScript.
  cwd
}).provide(testingPackage.check)

// Subscription judges share the native resolver and use the configured proxy.
// The fixtures serve a local account pool and refuse a proxy tunnel, so no
// live subscription or provider credential is needed.
const egress = Smithers.NodeTest({
  runtime: node,
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/test/jev-egress.test.ts"),
    Smithers.file("//.smithers/flows/test/subscription-judge.test.ts")
  ]),
  srcs: codingSources,
  cwd
}).provide(...codingDependencies)

/** Explicit cross-package inputs; declaration-scoped globs do not cross child packages. */
const packageDocInputs = libraryPackages().flatMap(({ dir }) => {
  const docs = `${repoRoot}/${dir}/docs`
  const walk = (path: string): Array<string> =>
    readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(`${path}/${entry.name}`) : [`${path}/${entry.name}`]
    )
  return [
    Smithers.file(`//${dir}/package.json`),
    ...(existsSync(`${repoRoot}/${dir}/README.md`) ? [Smithers.file(`//${dir}/README.md`)] : []),
    ...(existsSync(docs) ? walk(docs).map((path) => Smithers.file(`//${path.slice(repoRoot.length + 1)}`)) : [])
  ]
})

/**
 * The `docs-sync` flow and the modules it runs. `flow.test.ts` drives the
 * real graph over `check` on this checkout, which packs every published
 * package (`package-docs.test.mjs`); `package-docs-redirect.test.mjs` holds the
 * Worker's generated page map to the docs it is built from.
 *
 * @since 1.0.0
 * @category test
 */
const packageDocs = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/docs-sync/package-docs-redirect.test.mjs"),
    Smithers.file("//.smithers/flows/docs-sync/flow.test.ts")
  ]),
  timeout: "30m",
  cache: false,
  srcs: [
    sources,
    Smithers.file("//.smithers/flows/docs-sync/package-docs.mjs"),
    Smithers.file("//.smithers/flows/docs-sync/package-docs.d.mts"),
    Smithers.file("//.smithers/flows/docs-sync/package-docs.test.mjs"),
    Smithers.file("//packages/repo-targets/scripts/workspace-packages.mjs"),
    Smithers.file("//pnpm-workspace.yaml"),
    Smithers.file("//apps/site/docs-redirect/src/docsRedirectMap.ts"),
    ...packageDocInputs
  ],
  cwd
})

const fixture = (name: string) => Smithers.file(`//.smithers/flows/test/${name}`)
// This repository's own notification policy flow, against the app's contract.
// The label stays `repository`: CI and the release gates run it by that name.
const repository = Smithers.NodeTest({
  runtime: node,
  runner: Smithers.testRunner([fixture("repository-notification-policy.test.ts")]),
  // It reads this repository's own projected catalog to prove the policy flow
  // is discovered into it.
  srcs: [...codingSources, Smithers.file("//.smithers/factory.json")],
  cwd
}).provide(...codingDependencies)

// The wiki, release-content and canary fixtures, also in no target until now.
// Grouped by the inputs they read, as `suite` and `codingRuntime` are: each
// reaches a backend package, so none fits `suite` or `wiki`, which declare no
// dependency. `wiki-reuse` replays a whole reuse pass, two minutes on a loaded
// machine, so the group carries an explicit deadline.
const fixtures = Smithers.NodeTest({
  runtime: node,
  runner: Smithers.testRunner([
    fixture("coding-typecheck-build.test.mjs"),
    fixture("coding-flow-typecheck-build.test.mjs"),
    fixture("wiki-reuse.test.ts"),
    fixture("wiki-install-defaults.test.ts"),
    fixture("wiki-jev-citations.test.ts"),
    fixture("content-jev-template.test.ts"),
    fixture("coding-fault.test.ts"),
    fixture("canary-coding-setup.test.mjs"),
    fixture("invoke-native-host.test.ts"),
    fixture("decide-with-jev-docs.test.ts")
  ]),
  // `decide-with-jev-docs` reads the guide.
  srcs: [
    ...codingSources,
    Smithers.file("//packages/smithers/agent/model/docs/guides/decide-with-jev.md")
  ],
  cwd,
  timeout: "20m"
}).provide(...codingDependencies)

// Security review over the files this package owns. `wiki/` is a nested
// package with its own review; suites, fixtures and installs are excluded.
/**
 * The `issues/file-tree` flow that files an issue import plan as a tree of GitHub sub-issues. `flow.test.ts` drives
 * its real graph on the in-memory engine against a fake smithers.sh (what it files, whom it refuses, exact-identity
 * recovery); `resume.test.mjs` runs it through this checkout's CLI, kills it between a create and its attach and right
 * after a send, and resumes it each time.
 *
 * @since 1.0.0
 * @category test
 */
const issuesFileTree = Smithers.NodeTest({
  summary: "Filing an issue plan as GitHub sub-issues recovers by exact key and survives a kill.",
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/issues/file-tree/flow.test.ts"),
    Smithers.file("//packages/smithers/test/roundbytes.test.mjs"),
    Smithers.file("//.smithers/flows/issues/file-tree/resume.test.mjs")
  ]),
  timeout: "30m",
  cache: false,
  srcs: [
    sources,
    Smithers.file("//.smithers/flows/issues/file-tree/steps.mjs"),
    Smithers.file("//.smithers/flows/issues/file-tree/fake-smithers.mjs"),
    Smithers.file("//packages/smithers/test/roundbytes.mjs")
  ],
  cwd
}).provide(mvpPackage.issueFileTreeSources)

/**
 * The untrusted-report boundary for issue and pull-request triage.
 *
 * The model never receives a GitHub token; this suite holds the deterministic
 * publisher to an allowlisted schema and proves that a failed model run still
 * asks the author for the concrete evidence needed to continue. `flow.test.ts`
 * runs the `triage-publish` flow's real graph and layer over the module.
 *
 * @since 1.0.0
 * @category test
 */
const triagePublish = Smithers.NodeTest({
  summary:
    "GitHub triage publishes only validated labels and mention-free comments to the event's own issue, updating only its own comment.",
  featured: true,
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/triage-publish/github-triage.test.mjs"),
    Smithers.file("//.smithers/flows/triage-publish/flow.test.ts")
  ]),
  srcs: [
    sources,
    Smithers.file("//.smithers/flows/triage-publish/github-triage.mjs"),
    Smithers.file("//packages/repo-targets/scripts/workspace-packages.mjs"),
    Smithers.file("//.smithers/flows/issue-triage/flow.mdx"),
    Smithers.file("//.smithers/flows/pr-triage/flow.mdx")
  ],
  cwd
})

// Benchmarks and reliability campaign verifiers. Each runnable entry is a
// flow under `bench/`; the gates
// below run the same modules from the checkout root, where their evidence
// directories resolve, and the suites run each flow's graph over its module.
const runModuleSource = Smithers.file("//.smithers/flows/automation/run-module.ts")
const benchSources = [
  Smithers.glob("//.smithers/flows/bench/**/*"),
  runModuleSource,
  Smithers.file("//packages/repo-targets/scripts/workspace-packages.mjs")
]
const mutationSubjects = [...new Set(behavioralMutations.map((mutant) => mutant.package))].map((cwd) =>
  Smithers.Filegroup({
    cwd,
    srcs: [
      Smithers.glob("src/**"),
      Smithers.glob("test/**"),
      Smithers.file("tsconfig.json"),
      ...(existsSync(new URL(`../../${cwd}/tsconfig.test.json`, import.meta.url))
        ? [Smithers.file("tsconfig.test.json")]
        : []),
      Smithers.file("package.json")
    ]
  })
)

/** Required fast behavioral mutation tier, including both exact-byte guards. */
const mutationGate = Smithers.NodeTest({
  runner: Smithers.entrypoint(Smithers.file("//.smithers/flows/bench/mutations/check-mutations.mjs")),
  srcs: [...benchSources, Smithers.file("//tsconfig.base.json"), Smithers.file("//tsconfig.json")]
}).provide(...mutationSubjects, ...codingDependencies)

/** Deterministic scheduler and journal cost regressions, after output validation. */
const benchmarkGate = Smithers.NodeTest({
  runner: Smithers.entrypoint(Smithers.file("//.smithers/flows/bench/gate/gate.mjs")),
  srcs: benchSources
})

/**
 * The scheduled signal campaign's evidence check refuses a missing case, a
 * truncated history, a wrong seed and a failed result.
 *
 * @since 1.0.0
 * @category test
 */
const signalCampaign = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/bench/signal-campaign/check-signal-campaign.test.mjs"),
    Smithers.file("//.smithers/flows/bench/signal-campaign/flow.test.ts")
  ]),
  srcs: [sources, ...benchSources],
  cwd
})

/** Fail-closed benchmark and campaign-verifier regressions, and each bench flow over its module. */
const campaignVerifiers = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/bench/mutations/check-mutations.test.mjs"),
    Smithers.file("//.smithers/flows/bench/mutations/flow.test.ts"),
    Smithers.file("//.smithers/flows/bench/soak-campaign/check-soak-campaign.test.mjs"),
    Smithers.file("//.smithers/flows/bench/soak-campaign/flow.test.ts"),
    Smithers.file("//.smithers/flows/bench/gate/gate.test.mjs"),
    Smithers.file("//.smithers/flows/bench/gate/flow.test.ts"),
    Smithers.file("//.smithers/flows/bench/jj-abi-campaign/run-jj-abi-campaign.test.mjs"),
    Smithers.file("//.smithers/flows/bench/jj-abi-campaign/flow.test.ts"),
    Smithers.file("//.smithers/flows/bench/predictive-ci/sandbox-driver.test.mjs"),
    Smithers.file("//.smithers/flows/bench/predictive-ci/flow.test.ts"),
    Smithers.file("//.smithers/flows/bench/rebase-cache/flow.test.ts")
  ]),
  srcs: [
    sources,
    Smithers.file("//tsconfig.base.json"),
    Smithers.file("//tsconfig.json"),
    ...benchSources,
    Smithers.file("//.smithers/flows/release/release-rehearsal.mjs"),
    Smithers.file("//.github/workflows/reliability.yml")
  ],
  cwd
}).provide(...mutationSubjects, ...codingDependencies)

/** Offline quality definitions, GitHub page replay, fallback, and artifact rendering. */
const quality = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/quality/metrics.test.mjs"),
    Smithers.file("//.smithers/flows/quality/github.test.mjs"),
    Smithers.file("//.smithers/flows/quality/red-time.test.mjs"),
    Smithers.file("//.smithers/flows/quality/output.test.mjs"),
    Smithers.file("//.smithers/flows/quality/flow.test.ts")
  ]),
  srcs: [
    sources,
    Smithers.glob("//.smithers/flows/quality/**/*.mjs"),
    Smithers.glob("//.smithers/flows/quality/fixtures/*.json")
  ],
  cwd
}).provide(automationModules)

/**
 * The runner every `checks/*` command check spawns, `checks/coding-check.sh`,
 * and its host check cache: real-runner sentinels and fail-closed gate
 * regressions. The runner is not a flow; the `checks/*` bodies name it in
 * their argv and their `proc:spawn` grant.
 */
const checkRunner = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/checks/coding-check.test.mjs"),
    Smithers.file("//.smithers/flows/checks/check-cache.test.mjs")
  ]),
  srcs: [
    Smithers.file("//.smithers/flows/checks/coding-check.sh"),
    Smithers.file("//.smithers/flows/checks/check-cache.mjs"),
    Smithers.file("//packages/smithers/build/build-cli/src/KnownRed.ts")
  ],
  cwd
})

/** `runModule`, which every automation flow runs its module through. */
const automation = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/automation/run-module.test.ts")]),
  srcs: [runModuleSource],
  cwd
})

/** Reusable example verification and per-example evidence capture. */
const exampleVerify = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/example-verify/flow.test.ts")]),
  srcs: [
    sources,
    runModuleSource,
    Smithers.glob("//.smithers/flows/example-verify/**/*")
  ],
  cwd
})

/**
 * The landing helper: the `land` and `land/lane-gates` flows over their
 * modules and the lane gate and prerequisite regressions. The gates read the
 * checkout they land, so all of it is an input.
 *
 * @since 1.0.0
 * @category test
 */
const landSources = [Smithers.glob("//.smithers/flows/land/**/*"), runModuleSource]
const land = Smithers.NodeTest({
  timeout: "20m",
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/land/flow.test.ts"),
    Smithers.file("//.smithers/flows/land/lane-gates/flow.test.ts"),
    Smithers.file("//.smithers/flows/land/projection-drift.test.mjs"),
    Smithers.file("//.smithers/flows/land/lane-gates.test.mjs"),
    Smithers.file("//.smithers/flows/land/lane-prerequisites.test.mjs"),
    Smithers.file("//.smithers/flows/land/review.test.mjs"),
    Smithers.file("//.smithers/flows/land/typecheck.test.mjs"),
    Smithers.file("//.smithers/flows/land/affected.test.mjs"),
    Smithers.file("//.smithers/flows/land/affected-policy.test.mjs"),
    Smithers.file("//.smithers/flows/land/lock.test.mjs"),
    Smithers.file("//.smithers/flows/land/lock-recovery.test.mjs"),
    Smithers.file("//.smithers/flows/land/stranded.test.mjs"),
    Smithers.file("//.smithers/flows/land/workspace.test.mjs"),
    Smithers.file("//.smithers/flows/land/numbering.test.mjs"),
    Smithers.file("//.smithers/flows/land/process.test.mjs"),
    Smithers.file("//.smithers/flows/land/projection.test.mjs"),
    Smithers.file("//.smithers/flows/land/generated.test.mjs"),
    Smithers.file("//.smithers/flows/land/conversion.test.mjs"),
    Smithers.file("//.smithers/flows/land/files.test.mjs"),
    Smithers.file("//.smithers/flows/land/affected-receipt.test.mjs")
  ]),
  srcs: [sources, ...landSources],
  cwd
}).provide(repoTargetsPackage.repositoryInputs)

// Farm contracts need the host's ShellCheck and Python. The mini proof
// additionally opts in through the farm suite's live-host configuration.
const landFarm = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/land/farm/farm.test.mjs"),
    Smithers.file("//.smithers/flows/land/farm/mini-live.test.mjs")
  ]),
  srcs: [Smithers.glob("//.smithers/flows/land/farm/**/*"), Smithers.file("//.smithers/flows/land/process.mjs")],
  exclusive: true,
  cwd
})

// 53 end-to-end cases drive commit.mjs through real git, jj and the production
// build CLI's gates: 798 s on a loaded 48-core lane host, past the 10-minute
// default that timed the target out in the Release gates lane (#3765).
const landCommit = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/land/commit.test.mjs")]),
  srcs: [
    ...landSources,
    Smithers.file("//packages/repo-targets/contracts/check-tracked-hygiene.mjs"),
    Smithers.file("//packages/repo-targets/scripts/workspace-root.mjs")
  ],
  timeout: "30m",
  cwd
})

/**
 * The release tooling: the modules the Release workflow and the
 * `smithers/Release` flow run, in `release/`, a typed flow for each runnable
 * step in `release/<step>/`, and the C-REL host evidence recorders in
 * `release/host/` and `release/journeys/`. The module suites run from the
 * checkout root, where they ran under `scripts/`, because they read the
 * workflows and the root manifest by repository path.
 */
const releaseSources = [
  Smithers.file("//packages/repo-targets/scripts/workspace-root.mjs"),
  Smithers.glob("//.smithers/flows/release/**/*"),
  runModuleSource,
  Smithers.file("//packages/repo-targets/scripts/workspace-packages.mjs"),
  Smithers.file("//packages/repo-targets/contracts/check-single-effect-version.mjs")
]

const packDirectory = "dist/release-packs"

const privateAdapterManifests = [
  "packages/ci",
  "packages/smithers",
  "packages/smithers/build/build-cli",
  "packages/smithers/migrate",
  "packages/smithers/flows/platform-node",
  "packages/smithers/flows/platform-bun",
  "packages/smithers/gateway",
  "packages/smithers/flows"
].map((directory) => Smithers.file(`//${directory}/package.json`))

/**
 * Checks the release manifest: which packages are published, in what order, and
 * with which internal ranges retargeted.
 *
 * @since 0.1.0
 * @category test
 */
const packManifest = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/release/pack-release.test.mjs")]),
  // Both workflows are inputs: the suite compares the release workflow's gate
  // and toolchain steps against the generated CI workflow's, so an edit to
  // either one has to re-run this gate rather than read a cached pass.
  srcs: [
    ...releaseSources,
    Smithers.file("//.github/workflows/ci.yml"),
    Smithers.file("//.github/workflows/release.yml"),
    Smithers.file("//.github/workflows/npm-dist-tag.yml")
  ]
})

/**
 * Checks the changelog generator: the commit-subject parse, the grouping, the
 * rendering, and that a second run over one range writes the same bytes.
 *
 * The cases drive real temporary repositories. The generator's whole input is
 * `git log`, `git describe`, and `git tag --points-at`, so a recorded log would
 * only prove that the recording agrees with itself.
 *
 * @since 1.0.0
 * @category test
 */
const changelog = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/release/generate-changelog.test.mjs")]),
  srcs: releaseSources
})

/**
 * Checks that a cut writes the version and the changelog, verifies both, and
 * tags without pushing.
 *
 * The fixture is a temporary repository holding copies of the scripts a cut
 * spawns, so a case cannot reach this checkout's manifests: every one of them
 * resolves its repository root from its own location.
 *
 * @since 1.0.0
 * @category test
 */
const releaseCut = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/release/cut-release.test.mjs")]),
  srcs: releaseSources
})

/**
 * Checks release preparation, installed consumer boundaries and runtime floors,
 * and the publication path's registry adapter.
 *
 * Several assertions read `release.yml` itself, so an edit that breaks the
 * release fails here instead of at the next release.
 *
 * @since 0.1.0
 * @category test
 */
const releaseSuite = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/release/release-publish.test.mjs"),
    Smithers.file("//.smithers/flows/release/build-release.test.mjs"),
    Smithers.file("//.smithers/flows/release/check-api-baseline.test.mjs"),
    Smithers.file("//.smithers/flows/release/release-consumers.test.mjs"),
    Smithers.file("//.smithers/flows/release/release-npm-support.test.mjs"),
    Smithers.file("//.smithers/flows/release/release-node-support.test.mjs"),
    Smithers.file("//.smithers/flows/release/release-peer-ranges.test.mjs"),
    Smithers.file("//.smithers/flows/release/release-registry.test.mjs"),
    Smithers.file("//.smithers/flows/release/release-process.test.mjs"),
    Smithers.file("//.smithers/flows/release/runtime-node-support.test.mjs"),
    Smithers.file("//.smithers/flows/release/release-mcp-handshake.test.mjs"),
    Smithers.file("//.smithers/flows/release/observe-gate.test.mjs")
  ]),
  srcs: [
    ...releaseSources,
    Smithers.file("//packages/repo-targets/scripts/build-library.mjs"),
    Smithers.file("//packages/repo-targets/scripts/private-effect-adapters.mjs"),
    Smithers.file("//packages/repo-targets/contracts/package-contract.test.mjs"),
    Smithers.file("//.pnpmfile.mjs"),
    Smithers.file("//.github/workflows/release.yml"),
    Smithers.file("//.github/workflows/ci.yml")
  ]
})

/**
 * Every public package's declarations hash to the reviewed
 * `release/fixtures/public-api-baseline.json`.
 *
 * Compare the declarations that the library targets produced for packing,
 * including private adapters. Keep every library as a direct dependency so
 * this check works on its own, on a clean build and after cache replay.
 *
 * @since 1.0.0
 * @category build
 */
const apiBaseline = Smithers.NodeBinary({
  entry: Smithers.file("//.smithers/flows/release/check-api-baseline.mjs"),
  args: [],
  timeout: "30m",
  srcs: [
    ...releaseSources,
    Smithers.file("//packages/repo-targets/scripts/build-library.mjs"),
    Smithers.file("//packages/repo-targets/scripts/private-effect-adapters.mjs"),
    Smithers.file("//packages/repo-targets/package.json"),
    Smithers.file("//packages/smithers/scripts/compile-commonjs.mjs"),
    ...privateAdapterManifests,
    Smithers.file("//tsconfig.base.json"),
    Smithers.file("//package.json"),
    Smithers.file("//pnpm-lock.yaml"),
    Smithers.file("//pnpm-workspace.yaml")
  ]
}).provide(Smithers.Target.subtree("//packages/...", "lib"))

/**
 * Packs every publishable workspace package into {@link packDirectory}.
 *
 * A build target rather than a test: its product is the pack tree the smoke
 * check then installs from.
 *
 * @since 0.1.0
 * @category build
 */
const releasePack = Smithers.NodeBinary({
  entry: Smithers.file("//.smithers/flows/release/pack-release.mjs"),
  args: [packDirectory, "--built"],
  srcs: releaseSources
}).provide(
  // Most packages use workspace default-target synthesis and therefore have
  // no PACKAGE.ts export this file can import. --built reuses these completed
  // graph builds; standalone packing still rebuilds. The selector is a real
  // graph edge: every package `lib` settles before packing, including future
  // packages admitted under `packages/`. `lib` is the whole distribution,
  // `dist/esm` and `dist/cjs`, which is what `assertBuilt` in the packing
  // program requires; nothing here depends on a prior `pnpm run build`.
  // `smthrs-observe` is built by build-cli's `observe`, not its `lib`; packing refuses a build-cli without it.
  apiBaseline,
  Smithers.Target.subtree("//packages/...", "lib"),
  Smithers.Target.subtree("//packages/smithers/build/build-cli/...", "observe")
)

/**
 * Installs the packed artifacts into a scratch project and imports every
 * published entry point, ESM and CJS.
 *
 * The dependency edge on {@link releasePack} is what sequences the two; before
 * this target they were two shell lines in one step that agreed only by naming
 * the same environment variable.
 *
 * @since 0.1.0
 * @category test
 */
const releaseSmoke = Smithers.NodeTest({
  // See smoke-release.mjs for the measured 1110.40 s Node 24 baseline.
  // Keep this gate uncached and allow its complete installed-consumer matrix.
  timeout: "30m",
  runner: Smithers.entrypoint(Smithers.file("//.smithers/flows/release/smoke-release.mjs"), [packDirectory]),
  srcs: releaseSources,
  cache: false
}).provide(releasePack)

/**
 * What an npm consumer of the published set actually resolves.
 *
 * pnpm settles every internal edge from one workspace-wide pin, so
 * `//packages/repo-targets:effectVersion` stays green while an npm install of
 * the same tarballs duplicates Effect or drags a test runner into a production
 * dependency tree. This packs the release manifests, resolves them with npm's
 * own arborist, and asserts a single `effect` copy and no optional peer in the
 * default install.
 *
 * The resolution reads registry metadata, so this target needs the network and
 * is not cacheable. It re-runs regardless, which is what a gate over an
 * external resolver has to do.
 *
 * @since 0.1.0
 * @category test
 */
const npmDedupe = Smithers.NodeTest({
  runner: Smithers.entrypoint(Smithers.file("//.smithers/flows/release/check-npm-dedupe.mjs")),
  srcs: releaseSources,
  cache: false
})

/**
 * The gate's own two claims, named one per cell.
 *
 * The script reports both through one exit code, so a regression reads as an
 * opaque failure. This suite says which claim broke and which package broke it.
 *
 * @since 0.1.0
 * @category test
 */
const npmDedupeUnit = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/release/check-npm-dedupe.test.mjs")]),
  srcs: releaseSources
})

/** Verifies immutable-artifact publication and partial-retry refusal using a fake registry. */
const releaseIntegrity = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/release/publish-release.test.mjs"),
    Smithers.file("//.smithers/flows/release/installer-release.test.mjs"),
    Smithers.file("//.smithers/flows/release/restore-release.test.mjs")
  ]),
  srcs: releaseSources
})

/**
 * The documentation-lane checks a cut runs and the C-REL-02/03/06 recorders'
 * portable logic.
 */
const releaseTools = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/release/lane-checks.test.mjs"),
    Smithers.file("//.smithers/flows/release/journeys/release-install.test.mjs"),
    Smithers.file("//.smithers/flows/release/host/host-maintenance-evidence.test.mjs")
  ]),
  srcs: releaseSources
}).provide(repoTargetsPackage.repositoryInputs)

/**
 * Every `release/<step>` flow through the flow API: the real graph and layer
 * over a real child process running the step's module, for a refusal and,
 * where the module has a side-effect-free path, a success. `release/gates`
 * runs the real inventory against a journaling child per gate.
 *
 * @since 1.0.0
 * @category test
 */
const releaseSteps = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/release/build-packages/flow.test.ts"),
    Smithers.file("//.smithers/flows/release/api-baseline/flow.test.ts"),
    Smithers.file("//.smithers/flows/release/version/flow.test.ts"),
    Smithers.file("//.smithers/flows/release/changelog/flow.test.ts"),
    Smithers.file("//.smithers/flows/release/cut/flow.test.ts"),
    Smithers.file("//.smithers/flows/release/gates/flow.test.ts"),
    Smithers.file("//.smithers/flows/release/pack/flow.test.ts"),
    Smithers.file("//.smithers/flows/release/smoke/flow.test.ts"),
    Smithers.file("//.smithers/flows/release/restore/flow.test.ts"),
    Smithers.file("//.smithers/flows/release/publish/flow.test.ts"),
    Smithers.file("//.smithers/flows/release/installer/flow.test.ts"),
    Smithers.file("//.smithers/flows/release/rehearsal/flow.test.ts"),
    Smithers.file("//.smithers/flows/release/runbook/flow.test.ts"),
    Smithers.file("//.smithers/flows/release/npm-dedupe/flow.test.ts")
  ]),
  srcs: [sources, ...releaseSources],
  cwd
})

const securityReview = Smithers.SecurityReview({
  cwd,
  include: [
    // The lane gates are bash; they were reviewed under scripts/ before.
    Smithers.glob("land/**/*.sh"),
    Smithers.glob("**/*.{ts,mjs,js,mdx}", {
      exclude: ["wiki/**", "test/**", "node_modules/**", "migrate-smithers-v1/test/**", "**/*.test.ts", "**/*.test.mjs"]
    }),
    Smithers.glob("checks/*.sh"),
    // The C-REL-05 credential soak recorder; it was reviewed under scripts/ before.
    Smithers.glob("release/host/*.{sh,py}", { exclude: ["**/*.test.py"] })
  ],
  checks: [
    {
      id: "repository-credential-containment",
      title: "The reserved repository token and gateway credential never reach tools, models, logs or child processes",
      threat:
        "A prompt-injected agent or approved shell tool reads SMITHERS_JJHUB_TOKEN or the gateway credential and acts as the workspace on its repository.",
      lookFor: [
        "SMITHERS_JJHUB_TOKEN read from process.env anywhere other than coding/landing-config.ts, or read before it is deleted there.",
        "A spawned process or check environment built from process.env instead of the PATH/HOME/proxy allowlist in coding/check-environment.ts.",
        "SMITHERS_CACHE_URL, SMITHERS_CACHE_TOKEN, SMITHERS_CACHE_READ_TOKEN or SMITHERS_CACHE_WRITE_TOKEN left in process.env after coding/check-environment.ts consumes them, or given to any process.",
        "A token or credential passed to a model prompt, a run output, a receipt, an error message, or Redacted.value outside the HTTP bearer header.",
        "invoke/serve.ts rpc or serve paths that print or journal the credential file contents."
      ],
      paths: [
        "coding/serve.ts",
        "coding/check-environment.ts",
        "coding/landing-config.ts",
        "coding/landing.ts",
        "coding/host.ts",
        "invoke/**",
        "coding/check-detection.ts"
      ]
    },
    {
      id: "remote-url-construction",
      title: "Repository API URLs are built only from validated, encoded identifiers",
      threat:
        "A server response or repository text steers a credentialed request to another repository, gateway or host.",
      lookFor: [
        "A path segment interpolated into a URL without encodeURIComponent or a pattern check (the repository slug, a change id from a landing response).",
        "apiBaseUrl accepted over plain http: outside a loopback test host while carrying a bearer token."
      ],
      paths: ["coding/landing.ts"]
    },
    {
      id: "source-tree-confinement",
      title: "Every read, write and process cwd stays inside its captured source tree",
      threat: "A prompt-named path or repository symlink reads or overwrites host files outside the isolated checkout.",
      lookFor: [
        "A path from a model, event or repository joined to a root without normalizePath plus realPath containment (contained, inside).",
        "A check done on the path string but the write or read done through a symlinked ancestor created after the check (TOCTOU).",
        "A host-private path (coding/private-paths.ts) read or sent to a model through a symlink or a diff path the check does not re-test.",
        "release-support atomicWrite/inside accepting an absolute, backslash or .. path."
      ],
      paths: [
        "coding/private-paths.ts",
        "coding/filesystem.ts",
        "coding/immutable-source.ts",
        "coding/snapshots.ts",
        "release-support/io.ts",
        "coding/check-detection.ts"
      ]
    },
    {
      id: "process-exec-argv",
      title: "Spawned commands use fixed programs and argv arrays, never shell strings built from untrusted text",
      threat:
        "An issue author or model output runs arbitrary commands on the coding or release host with its credentials.",
      lookFor: [
        "ChildProcess.make or spawn with a shell (sh -c, shell: true) whose string includes event, model or repository text.",
        "jj revsets or templates built by interpolating a commit id or ref that is not pattern-checked to hex first.",
        "A check command's argv run without a timeout, output bound, or the isolated source cwd.",
        "A flow.mdx/flow.ts capability grant `proc:spawn:<cmd> *` broader than the commands the body runs."
      ],
      paths: ["coding/**", "release-support/**", "**/flow.mdx", "**/flow.ts"]
    },
    {
      id: "check-command-provenance",
      title: "Check commands come only from loaded check bodies or detected commands and run without credentials",
      threat:
        "A change author or issue author gets an arbitrary command run on the coding host, or reads host credentials from inside a check.",
      lookFor: [
        "A check argv taken from the candidate tree, event payload or model output instead of a check body the host loaded or a command it detected (coding/checks.ts, coding/check-detection.ts).",
        "checkEnvironment or ImmutableSourceOptions.environment carrying SMITHERS_JJHUB_TOKEN, a gateway credential or process.env instead of an explicit allowlist (runSourceProcess uses extendEnv: false).",
        "A command check run with no deadline, or outside the scoped immutable export root."
      ],
      paths: [
        "coding/checks.ts",
        "coding/check-detection.ts",
        "coding/immutable-source.ts",
        "coding/host.ts",
        "coding/serve.ts"
      ]
    },
    {
      id: "untrusted-event-prompt-injection",
      title: "Issue, PR and comment text is treated as data and cannot authorize actions",
      threat:
        "An outside GitHub user writes an issue or comment that makes an agent land code, publish a reply, approve a step or exfiltrate repository content.",
      lookFor: [
        "Issue, PR or comment author text put into a prompt without the untrusted-content framing issue-triage/flow.mdx and pr-triage/flow.mdx state, or into the issue-sweep/triage.ts judge outside the fields it names as author text.",
        "A publish, land, approve or pause decision keyed on text the event author controls rather than a verified role or approved digest (triage-publish/).",
        "A steering or correction message accepted from someone other than the run owner."
      ],
      paths: [
        "issue-sweep/triage.ts",
        "triage-publish/**",
        "coding/jev-rules.ts",
        "coding/steering.ts",
        "coding/correction.ts",
        "coding/feedback.ts",
        "issue-triage/**",
        "pr-triage/**",
        "review/**"
      ]
    },
    {
      id: "pinned-invocation-integrity",
      title: "An invocation runs only the approved flow bytes under its own tag",
      threat:
        "A repository author swaps the body of an approved flow via a sibling module or node_modules alias and runs it with the invocation credential.",
      lookFor: [
        "invoke/host.ts digest covering only flow.ts while relative imports run live.",
        "registerPinnedLibraries replacing or trusting an existing repository node_modules entry.",
        "A flow name with ./.. or backslash segments accepted by options.flow.",
        "A descriptor registered whose declaredTag differs from its path-derived name."
      ],
      paths: [
        "invoke/**",
        "coding/host-modules.ts",
        "coding/host-modules-build.mjs",
        "coding/build.mjs",
        "coding/registry.ts"
      ]
    },
    {
      id: "landing-authority",
      title: "Landing and publication write only the approved change to the bound repository",
      threat:
        "A coding run pushes unreviewed commits, rewrites main, or publishes to a repository or ref it was not bound to.",
      lookFor: [
        "A push or land call whose target ref, repository id or commit is not the one recorded in the approved plan or receipt.",
        "Force pushes, deletes or ref updates outside refs/smithers/workspaces/<workspaceId>/.",
        "A landing that proceeds when checks or the completion receipt are missing or failed.",
        "vibe-cleanup deleting refs or files it did not create."
      ],
      paths: [
        "coding/landing.ts",
        "coding/vibe-*.ts",
        "coding/source-*.ts"
      ]
    },
    {
      id: "release-secret-redaction",
      title: "Release and publishing steps never leak registry or social credentials",
      threat:
        "A release failure prints NPM or X tokens into logs, run outputs or public release notes that anyone can read.",
      lookFor: [
        "Diagnostics that redact only env keys matching token|secret|password|api.?key, missing names like *_AUTH, *_PAT or CREDENTIAL.",
        "Output truncated before redaction so a partial secret survives the split/join.",
        "Release notes or tweets built from model output without review before publishing.",
        "npm publish, tag push or X post reachable without the release approval step."
      ],
      paths: ["release/**", "release-support/**", "release-content/**", "release-notes/**", "rollout/**"]
    },
    {
      id: "triage-untrusted-report",
      title: "Issue and PR triage publishes only validated output to the repository the event named",
      threat:
        "An issue or PR author steers the triage model or code it runs into labeling, commenting on, or redirecting writes to issues the GitHub token can reach.",
      lookFor: [
        "apply() reading repository and number from .triage/context.json, a file the model step or the `pnpm test` it may spawn can rewrite before apply runs.",
        "A report comment posted with a live @mention: any `@` after a non-alphanumeric character, inside emphasis, or spelled as an HTML entity (&#64;, &#x40;, &commat;) that neutralizeMentions leaves unbroken.",
        "apply() writing without the issue or PR number passed on its command line, or without refusing an event file that names a different number.",
        "A label, comment or PATCH target not checked against LABELS, the event's own number, or a comment authored by the triage bot itself.",
        "GH_TOKEN or GitHub error bodies echoed into the fallback comment or stdout."
      ],
      paths: ["triage-publish/**"]
    },
    {
      id: "land-subprocess-args",
      title: "The landing helper spawns processes with argument vectors, never shell strings built from inputs",
      threat:
        "A crafted CLI flag, environment value, commit message or git ref makes the landing helper run arbitrary shell commands on a maintainer or CI host.",
      lookFor: [
        "exec, execSync or spawn with shell:true, or sh -c, interpolating argv, environment variables, file contents or git output.",
        "A string option split on spaces and executed."
      ],
      paths: ["land/commit.mjs"]
    },
    {
      id: "bench-subprocess-args",
      title: "Benchmarks and campaigns spawn processes with argument vectors, never shell strings built from inputs",
      threat:
        "A crafted CLI flag, environment value, commit message or git ref makes a benchmark or campaign run arbitrary shell commands on a maintainer or CI host.",
      lookFor: [
        "exec, execSync or spawn with shell:true, or sh -c, interpolating argv, environment variables, file contents or git output.",
        "A string option split on spaces and executed, like rebase-cache --install."
      ],
      paths: ["bench/**"]
    },
    {
      id: "bench-check-cache-poisoning",
      title: "The rebase cache benchmark cannot carry forged verdicts or escape its scratch root",
      threat:
        "Code under check in one revision plants passing target results or links that a later revision's check replays as green, or that overwrite host files.",
      lookFor: [
        "copyMissing following a symlink or special file, or writing outside the partition or the export's .flows/cache.",
        "An existing valid entry replaced by a check's own output.",
        "SMITHERS_CHECK_CACHE_DIR or the partition marker accepted when relative or pointing outside the cache root."
      ],
      paths: ["bench/rebase-cache/**"]
    },
    {
      id: "bench-credential-scrubbing",
      title: "Cache and registry tokens never reach benchmark child processes that do not need them",
      threat:
        "A benchmark subprocess inherits SMITHERS_CACHE_* or registry tokens and leaks them into logs or untrusted package code.",
      lookFor: [
        "A spawn passing { ...process.env } to package installs or repository code without deleting SMITHERS_CACHE_TOKEN, SMITHERS_CACHE_READ_TOKEN, SMITHERS_CACHE_WRITE_TOKEN, NPM_TOKEN or GH_TOKEN.",
        "Environment dumps or error messages that print token-bearing variables."
      ],
      paths: ["bench/**"]
    },
    {
      id: "ci-bootstrap-downloads",
      title: "Every tool the Cloud CI bootstrap downloads and executes is pinned by version and digest",
      threat:
        "A compromised or spoofed release host swaps a jj, ripgrep, Foundry, rustup or Node binary that then runs with the CI task's repository access.",
      lookFor: [
        "A download() or curl that reaches tar/chmod/exec without download_verified, which checks node_digest or tool_digest with sha256sum -c and exits on a mismatch.",
        "A version read from a repository file used unvalidated in a URL or shell word.",
        "apt or npm installs that run lifecycle scripts or use sudo in a Cloud task."
      ],
      paths: ["checks/coding-check.sh"]
    },
    {
      id: "check-cache-poisoning",
      title: "The host check cache cannot carry forged verdicts or escape its root",
      threat:
        "Code under check in one revision plants passing target results or links that a later revision's check replays as green, or that overwrite host files.",
      lookFor: [
        "copyMissing following a symlink or special file, or writing outside the partition or the export's .flows/cache.",
        "An existing valid entry replaced by a check's own output.",
        "SMITHERS_CHECK_CACHE_DIR or the partition marker accepted when relative or pointing outside the cache root."
      ],
      paths: ["checks/check-cache.mjs"]
    },
    {
      id: "release-publish-integrity",
      title: "npm publishes only the exact tarballs that passed smoke testing at the tagged commit",
      threat:
        "A tampered pack directory, stale evidence or a mismatched tag lets a CI writer publish unreviewed bytes under the @smthrs scope to every consumer.",
      lookFor: [
        "A publish path that skips verifyLocalCandidate, the source sha/tag match, or the smoke-evidence candidateIntegrity comparison.",
        "A manifest filename that can contain a path separator or '../..' and escape the pack directory.",
        "Retry or recovery logic that treats a registry integrity mismatch or a missing version as success.",
        "A dist-tag choice that can publish a prerelease as latest."
      ],
      paths: [
        "release/publish-release.mjs",
        "release/cut-release.mjs",
        "release/set-release-version.mjs",
        "release/release-process.mjs"
      ]
    },
    {
      id: "release-archive-restore",
      title:
        "A restored release archive comes only from this repository's Release run and cannot write outside staging",
      threat:
        "A fork, another workflow, or a crafted zip substitutes release tarballs or writes files outside the restore directory on the release runner.",
      lookFor: [
        "verifyArchiveIdentity accepting a run whose repository, head_repository, path, event or artifact workflow_run fields differ from this repository's release.yml.",
        "The python extractor admitting a member name with '/', '../..', a symlink mode, or a duplicate, or exceeding the byte and count budgets.",
        "A downloaded archive used before its sha256 digest equals the artifact's recorded digest.",
        "The restore writing into an existing destination instead of a fresh mkdtemp staging directory."
      ],
      paths: ["release/restore-release.mjs"]
    },
    {
      id: "packed-tarball-contents",
      title: "Published tarballs contain only authored package files and no local credentials or caches",
      threat:
        "A maintainer's local .env, .npmrc, .smithers database or credential under a package directory ships publicly inside an npm tarball.",
      lookFor: [
        "copyFilter admitting dotfiles, .smithers state beyond WORKSPACE.ts/agents.ts/sandbox.ts, or files a manifest `files` list does not name.",
        "pnpm pack run without --config.ignore-scripts=true, letting a package lifecycle script execute during packing.",
        "Native helper binaries copied from SMITHERS_NATIVE_HELPERS_DIR without a digest or provenance check."
      ],
      paths: [
        "release/pack-release.mjs",
        "release/release-native-helpers.mjs",
        "release/build-release.mjs",
        "release/packed-export-targets.mjs"
      ]
    },
    {
      id: "consumer-install-isolation",
      title: "Smoke installs resolve first-party packages only from the loopback registry and run no install scripts",
      threat:
        "A public-registry package squatting an @smthrs name, or a dependency's install script, runs code on the release runner that holds publish credentials.",
      lookFor: [
        "An npm, pnpm or bun install in a smoke or consumer probe without --ignore-scripts.",
        "A scratch .npmrc that leaves any first-party scope resolving from the public registry.",
        "The loopback registry binding to a non-loopback address or serving a path outside its tarball map."
      ],
      paths: [
        "release/smoke-release.mjs",
        "release/release-registry.mjs",
        "release/release-consumers.mjs",
        "release/check-npm-dedupe.mjs",
        "release/fixtures/installed-consumer/**"
      ]
    },
    {
      id: "script-subprocess-args",
      title: "Scripts spawn processes with argument vectors, never shell strings built from inputs",
      threat:
        "A crafted CLI flag, environment value, commit message or git ref makes an operator script run arbitrary shell commands on a maintainer or CI host.",
      lookFor: [
        "exec, execSync or spawn with shell:true, or sh -c, interpolating argv, environment variables, file contents or git output.",
        "A string option split on spaces and executed, like rebase-cache --install.",
        "An unvalidated positional argument placed into go build -ldflags or a similar command-line flag string."
      ],
      paths: ["release/generate-changelog.mjs"]
    },
    {
      id: "credential-scrubbing",
      title: "Cache and registry tokens never reach child processes that do not need them",
      threat:
        "A planner, benchmark or consumer probe subprocess inherits SMITHERS_CACHE_* or registry tokens and leaks them into logs or untrusted package code.",
      lookFor: [
        "A spawn passing { ...process.env } to package installs or repository code without deleting SMITHERS_CACHE_TOKEN, SMITHERS_CACHE_READ_TOKEN, SMITHERS_CACHE_WRITE_TOKEN, NPM_TOKEN or GH_TOKEN.",
        "Environment dumps or error messages that print token-bearing variables."
      ],
      paths: ["release/release-consumers.mjs", "release/smoke-release.mjs"]
    }
  ]
})

/**
 * The shared issue-claim convention and the machine's GitHub proxy it calls
 * GitHub through. The
 * issue-claim suite fakes the proxy and proves that a live claim blocks other
 * agents, a stale one can be taken over, racing claimants agree on the first,
 * retries never re-post, a receipt carries the release, a command asks the
 * proxy for all its writes before the first, and every rate limit exits 75
 * with its retry instant. End to end, with the real `gh`, the real proxy
 * daemon and a fake GitHub, it proves concurrent processes' writes are spaced
 * by the one proxy, a secondary limit defers every caller without reaching
 * GitHub, and the operator's token never leaves the proxy. The proxy suite
 * proves `--ensure` starts one daemon, a capability gates every caller beyond
 * loopback, and a missing credential is a typed 502. The App suite proves
 * installation tokens are minted with an App JWT, cached 0600, and refreshed
 * before expiry.
 *
 * @since 1.0.0
 * @category test
 */
const issueClaim = Smithers.NodeTest({
  summary:
    "Agents claim an issue before work and release it after, through the machine's GitHub proxy; a live claim blocks others and a stale one can be taken over.",
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/issue-claim/issue-claim.test.mjs"),
    Smithers.file("//.smithers/flows/evidence/check-receipts.test.mjs"),
    Smithers.file("//.smithers/flows/issue-claim/github-proxy.test.mjs"),
    Smithers.file("//.smithers/flows/issue-claim/github-app-auth.test.mjs"),
    Smithers.file("//.smithers/flows/issue-claim/flow.test.ts")
  ]),
  srcs: [
    sources,
    Smithers.glob("//.smithers/flows/issue-claim/*.mjs"),
    Smithers.glob("//.smithers/flows/evidence/*.mjs"),
    Smithers.file("//.smithers/flows/evidence/check-commands.json"),
    Smithers.file("//packages/smithers/test/support/reference-hosts.json"),
    Smithers.file("//packages/smithers/scripts/host-process-sampler.mjs"),
    // The proxy imports `@smthrs/integrations` through this export map.
    Smithers.file("//packages/smithers/agent/integrations/package.json")
  ],
  cwd
}).provide(
  Smithers.Filegroup({ cwd: ".specs/engineering", srcs: [Smithers.glob("checks/*.md")] }),
  Smithers.Filegroup({ cwd: "packages/smithers/agent/integrations", srcs: [Smithers.glob("src/**/*.ts")] })
)

/**
 * Every check in `evidence/check-commands.json` binds to files and test
 * declarations that exist in the checkout.
 *
 * @since 1.0.0
 * @category test
 */
const evidenceBindings = Smithers.NodeTest({
  // Bindings name argv files relative to the checkout root, so the suite runs there.
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/evidence/check-bindings.test.mjs"),
    Smithers.file("//.smithers/flows/evidence/state/state.test.mjs"),
    Smithers.file("//.smithers/flows/evidence/state/cli.test.mjs")
  ]),
  srcs: [
    Smithers.glob("//.smithers/flows/evidence/state/*.{mjs,ts}"),
    Smithers.glob("//.smithers/flows/evidence/*.mjs"),
    Smithers.file("//.smithers/flows/evidence/check-commands.json")
  ]
}).provide(repoTargetsPackage.repositoryInputs)

/**
 * Checks the release workflow's rehearsal driver, the gate inventory and the
 * release graph, and that the dry-run path skips publication while a tag push
 * does not. The assertions read `release.yml` itself, so an edit that breaks
 * either half fails here instead of at the next release.
 *
 * @since 0.1.0
 * @category test
 */
const releaseRehearsal = Smithers.NodeTest({
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/release/release-rehearsal.test.mjs"),
    Smithers.file("//.smithers/flows/release/release-graph.test.mjs"),
    Smithers.file("//.smithers/flows/release/release-gates.test.mjs")
  ]),
  srcs: [
    Smithers.glob("//.smithers/flows/release/*.mjs"),
    Smithers.file("//packages/repo-targets/scripts/workspace-packages.mjs"),
    Smithers.file("//apps/mvp/package.json"),
    Smithers.file("//apps/sh/package.json"),
    Smithers.file("//packages/ci/package.json"),
    Smithers.file("//.pnpmfile.mjs"),
    Smithers.file("//.github/workflows/release.yml"),
    Smithers.file("//.github/workflows/platform.yml"),
    Smithers.file("//.github/workflows/ci.yml")
  ],
  cwd
})

/**
 * Checks that publishing at a new version retargets the exact internal ranges
 * too, and that the tree is coherent at whatever version it currently carries.
 *
 * @since 0.1.0
 * @category test
 */
const releaseVersion = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//.smithers/flows/release/set-release-version.test.mjs")]),
  srcs: [
    Smithers.file("//.smithers/flows/release/set-release-version.mjs"),
    Smithers.file("//.smithers/flows/release/set-release-version.test.mjs"),
    Smithers.file("//packages/repo-targets/scripts/workspace-packages.mjs")
  ],
  cwd
})

/**
 * Lints the repository automation modules: every `.mjs` under this directory,
 * against the root config's operator-script block (statement style only, no
 * semicolons). `lint` covers the TypeScript flows with this directory's own
 * config.
 *
 * @since 1.0.0
 * @category lint
 */
const moduleLint = Smithers.EsLint({
  sources: [Smithers.glob("//.smithers/flows/**/*.mjs")],
  configs: [
    Smithers.file("//eslint.config.js"),
    Smithers.file("//eslint.jsdoc.js"),
    Smithers.file("//eslint.invariants.js")
  ],
  maxWarnings: 0,
  fix: false
})

const bench = Smithers.NodeBench({
  entry: Smithers.file("bench/run.mjs"),
  srcs: [
    Smithers.file("bench/run.mjs"),
    Smithers.file("release/generate-changelog.mjs"),
    Smithers.file("release/release-peer-ranges.mjs")
  ],
  cache: true,
  cwd
})

/**
 * Dogfooded Smithers workflow fanning out 10-repo Customer-Persona Onboarding
 * Eval Waves with durable checkpoints, scorecard validation, False Cache Miss
 * aggregation, and eliza/Latitude security guardrails.
 *
 * @since 1.0.0
 * @category test
 */
const customerOnboardingEval = Smithers.NodeTest({
  summary:
    "Dogfooded Smithers workflow runs 10-repo customer-onboarding eval waves with durable checkpoints, scorecard validation, False Cache Miss aggregation, and eliza/Latitude guardrails.",
  runner: Smithers.testRunner([
    Smithers.file("//.smithers/flows/evals/customer-onboarding/flow.test.ts")
  ]),
  srcs: [sources, ...customerOnboardingEvalFiles],
  cwd
})

export const Package = Smithers.Package({
  targets: {
    ...workspaceSources,
    bench,
    customerOnboardingEval,
    vibelangFuzzSources,
    issueClaim,
    evidenceBindings,
    releaseRehearsal,
    releaseVersion,
    moduleLint,
    automationModules,
    codingHostInputs,
    coding,
    codingPolicy,
    codingRuntime,
    memory,
    codingConfigBun,
    codingNative,
    testCoverage,
    coverageSnapshotFormat,
    codingNativeBun,
    codingBundle,
    codingBundleBun,
    codingHostBundle,
    codingHostSize,
    egress,
    fixtures,
    pack,
    check,
    lint,
    fmt,
    repository,
    suite,
    customerJourneyCli,
    recording,
    issueSweep,
    issueSweepRunner,
    issueSweepVm,
    packageDocs,
    provider,
    wiki,
    triagePublish,
    issuesFileTree,
    automation,
    exampleVerify,
    packManifest,
    changelog,
    releaseCut,
    releaseSuite,
    apiBaseline,
    releasePack,
    releaseSmoke,
    npmDedupe,
    npmDedupeUnit,
    releaseIntegrity,
    releaseTools,
    releaseSteps,
    land,
    landFarm,
    landCommit,
    mutationGate,
    benchmarkGate,
    signalCampaign,
    campaignVerifiers,
    quality,
    checkRunner,
    ...securityReview
  }
})
