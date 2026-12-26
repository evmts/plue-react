import { BuildAndCheckTypeScriptPackage, WorkspaceSources } from "@smthrs/repo-targets"
/** Standard package targets. */
import { Smithers } from "@smthrs/targets"

const cwd = "packages/ci"

// The sources of the workspace packages this one loads: the build, the type-check, the suite and the lint read them.
const sources = WorkspaceSources({ cwd })

// The customer journey tests run the checkout launcher without building a distribution.
const cliSources = Smithers.Filegroup({
  cwd,
  srcs: [
    Smithers.glob("bin/*.mjs"),
    Smithers.glob("src/**/*.{ts,vibe}"),
    Smithers.file("package.json"),
    Smithers.file("tsconfig.json")
  ]
}).provide(...Object.values(sources))

// test/cache hosts the cache from the Terraform module's migrations and service, which belong to Smithers build.
const cacheModule = Smithers.Filegroup({
  srcs: [Smithers.glob("terraform/modules/cache/**")],
  cwd: "packages/smithers/build"
})

// test/docs.test.ts checks that every page a docs page links to exists; two are Smithers build's.
const linkedDocs = Smithers.Filegroup({
  srcs: [Smithers.file("docs/README.md"), Smithers.file("docs/workspace/remote-caching.md")],
  cwd: "packages/smithers/build"
})

// The suite's tools keep their caches under `tmp` in the build's cache directory: a confined run is granted that
// directory and not its siblings (`sandboxRequest` in build-cli), so a cache kept beside `tmp` is filled by toolCaches
// and then hidden from the run it was filled for. A confined run is shown none of the host's caches, and each of these
// is addressed by the content of what it built, so it changes no verdict.
const toolCacheEnv = {
  ZIG_GLOBAL_CACHE_DIR: "{smthrs:cache-directory}/tmp/tools/zig/global",
  VIBELANG_CACHE_DIR: "{smthrs:cache-directory}/tmp/tools/vibelang",
  NODE_COMPILE_CACHE: "{smthrs:cache-directory}/tmp/tools/node-compile-cache",
  DPRINT_CACHE_DIR: "{smthrs:cache-directory}/tmp/tools/dprint"
}

// Only the CLI and Zig project tests need a compiled build runner. Starting a cold
// Zig build can cost 200 seconds under load. Native tests do not use it and replay
// only asks for the version. The probe warms Zig before it looks for build.zig,
// so a missing build file (or a host without Zig) is expected.
export const zigCacheShell =
  "if command -v zig > /dev/null; then (probe=\"$(mktemp -d)\" && trap 'rm -rf \"$probe\"' EXIT && cd \"$probe\" && zig build --print-configuration > /dev/null 2>&1) || true; fi"

const zigCache = Smithers.Shell.Build({
  shell: zigCacheShell,
  env: { ZIG_GLOBAL_CACHE_DIR: toolCacheEnv.ZIG_GLOBAL_CACHE_DIR },
  cache: false,
  sandbox: "none"
})

// All four parts start the CLIs or use the pinned dprint plugins. Prepare these
// outside test deadlines. Each required failure reports its original diagnostic
// and stops the suite before a confined test tries to fetch a plugin.
export const toolCachesShell = [
  "set -eu",
  "required() { log=\"$(mktemp)\"; if \"$@\" > \"$log\" 2>&1; then rm -f \"$log\"; else status=$?; echo \"toolCaches: $* failed ($status)\" >&2; cat \"$log\" >&2; rm -f \"$log\"; exit \"$status\"; fi; }",
  "required node packages/ci/bin/smithers-ci.mjs --help",
  "required node_modules/.bin/smthrs --help",
  "(cd packages/ci && required node_modules/.bin/dprint output-file-paths)"
].join("\n")

const toolCaches = Smithers.Shell.Build({
  shell: toolCachesShell,
  env: toolCacheEnv,
  cache: false,
  sandbox: "none"
})

// test/workflows.test.ts holds this repository's own workflows to what the generated one holds: every checkout keeps
// no credentials, every Node is the pinned one, and a release builds nothing that is not on main. Each file is named:
// a glob here would reach into the root package.
const repositoryWorkflows = Smithers.Filegroup({
  srcs: [
    ...[
      "canary",
      "ci",
      "distribution",
      "drift",
      "native-windows",
      "npm-dist-tag",
      "platform",
      "recorder",
      "release-auth",
      "release",
      "reliability",
      "windows-confinement"
    ].map((name) => Smithers.file(`//.github/workflows/${name}.yml`)),
    Smithers.file("//.node-version")
  ],
  cwd
})

const workspaceSources = Object.values(sources)

// Non-test helpers shared across the four parts (test/cli/repo.ts, test/native/own.ts, test/replay/place.ts, etc.).
// Excluding *.test.* and *.bench.* keeps each part from being invalidated by another part's test cases.
const sharedTestHelpers = Smithers.glob("test/{cli,native,replay}/**/*.{ts,vibe}", {
  exclude: ["test/**/*.test.{ts,vibe}", "test/**/*.bench.{ts,vibe}"]
})

// Shared runtime entrypoints and Vitest base configuration read by every part.
// The shared configuration names the replay hook. Declare it explicitly so the planner can
// trace setup dependencies and preserve per-file reuse, even in the part that only imports the config.
const sharedPartData = [
  "bin/*.mjs",
  "vitest.config.ts",
  "vitest.shortfall.ts",
  Smithers.file("test/cli/replayHome.ts")
] as const

const { bench, check, circular, docs, docsFiles, fmt, lib, lint, test, testParts } = BuildAndCheckTypeScriptPackage({
  reads: [...workspaceSources, cacheModule],
  buildExtraDirs: ["bundle", "vendor"],
  // Full union of package test data kept at the package level for bunTest and default fallback.
  // Each part below narrows to only the tests, helpers, fixtures, reads, and deps it actually uses.
  testData: [
    "benchmarks/predictive-repos.json",
    "benchmarks/gh-runs/*.jsonl.gz",
    "docs/**/*.md",
    "docs/splash/index.html",
    "bin/*.mjs",
    "scripts/box-replay.mjs",
    "scripts/box-replay.sh",
    "scripts/npm-readme.md",
    "scripts/site/onboarding-prompt.md",
    "spec/lean/lifecycle/*",
    "test/**/*.mjs",
    Smithers.file("//packages/smithers/scripts/build-bundle.mjs"),
    "test/fixtures/*.json",
    "test/fixtures/closure-zig/**",
    // test/replay runs keyring.py in the jail and smithers.sh as the replay's smthrs.
    "test/**/*.py",
    "test/**/*.sh",
    // test/tools formats with this package's own dprint configuration.
    "dprint.json",
    // docs/README.md links this package's README, and test/docs.test.ts checks that it exists.
    "README.md",
    // Each part's configuration builds on the whole suite's, and test/coverageParts.test.ts reads all four.
    "vitest.config.ts",
    "vitest.part-*.config.ts",
    // What a part says of a source it falls short on.
    "vitest.shortfall.ts",
    // test/toolCaches.test.ts runs the preparation this file declares.
    "PACKAGE.ts"
  ],
  // Together the cases run past a CI job's hour on a GitHub runner (over 48 minutes on ubuntu and macOS, run
  // 44901780543), so the suite runs as four parts, each in a job of its own. `test` names all four.
  // Each part declares only its own test files, shared helpers, private fixtures, workspace reads, and deps so
  // editing one part's tests or private fixtures never invalidates the other three parts.
  testParts: {
    testCli: {
      config: Smithers.file("vitest.part-cli.config.ts"),
      tests: [Smithers.glob("test/{cli,apply}/**/*.test.{ts,vibe}", { exclude: ["test/**/*.benchmark.test.ts"] })],
      testSources: [
        Smithers.glob("test/{cli,apply}/**/*.{ts,vibe}", { exclude: ["test/**/*.benchmark.test.ts"] }),
        Smithers.file("test/fixtures/lifecycle.ts"),
        sharedTestHelpers
      ],
      testData: [
        ...sharedPartData,
        "vitest.part-cli.config.ts",
        "test/cli/*.mjs",
        "test/cli/*.sh",
        "test/fixtures/*.json"
      ],
      reads: workspaceSources,
      deps: [toolCaches, zigCache],
      units: "file"
    },
    testReplay: {
      config: Smithers.file("vitest.part-replay.config.ts"),
      tests: [Smithers.glob("test/replay/**/*.test.{ts,vibe}", { exclude: ["test/**/*.benchmark.test.ts"] })],
      testSources: [
        Smithers.glob("test/replay/**/*.{ts,vibe}", { exclude: ["test/**/*.benchmark.test.ts"] }),
        Smithers.file("test/fixtures/lifecycle.ts"),
        sharedTestHelpers
      ],
      testData: [
        ...sharedPartData,
        "vitest.part-replay.config.ts",
        "docs/getting-started/quickstart.md",
        "test/replay/*.py",
        "test/replay/*.sh",
        "test/replay/*.mjs",
        "test/fixtures/lifecycle.json",
        "test/fixtures/failed-steps.json",
        "test/fixtures/replay-report.example.json",
        "scripts/box-replay.mjs"
      ],
      reads: workspaceSources,
      deps: [toolCaches],
      units: "file"
    },
    testNative: {
      config: Smithers.file("vitest.part-native.config.ts"),
      tests: [Smithers.glob("test/native/**/*.test.{ts,vibe}", { exclude: ["test/**/*.benchmark.test.ts"] })],
      testSources: [
        Smithers.glob("test/native/**/*.{ts,vibe}", { exclude: ["test/**/*.benchmark.test.ts"] }),
        sharedTestHelpers
      ],
      testData: [
        ...sharedPartData,
        "vitest.part-native.config.ts",
        "test/native/stageBuildCli.mjs",
        Smithers.file("//packages/smithers/scripts/build-bundle.mjs")
      ],
      reads: workspaceSources,
      deps: [toolCaches],
      units: "file"
    },
    testRest: {
      config: Smithers.file("vitest.part-rest.config.ts"),
      // Vitest also discovers JavaScript tests outside test/. In file mode only the declared tests run.
      tests: [
        Smithers.glob("{benchmarks,scripts}/**/*.test.mjs"),
        Smithers.glob("test/**/*.test.{ts,vibe}", {
          exclude: ["test/cli/**", "test/apply/**", "test/replay/**", "test/native/**", "test/**/*.benchmark.test.ts"]
        })
      ],
      testSources: [
        Smithers.glob("test/**/*.{ts,vibe}", {
          exclude: [
            "test/cli/**/*.test.{ts,vibe}",
            "test/apply/**/*.test.{ts,vibe}",
            "test/replay/**/*.test.{ts,vibe}",
            "test/native/**/*.test.{ts,vibe}",
            "test/**/*.benchmark.test.ts"
          ]
        })
      ],
      testData: [
        ...sharedPartData,
        "vitest.part-*.config.ts",
        // The onboarding tests import the evaluators, read the corpus and spawn the sandbox script.
        "evals/customer-onboarding/aggregate.ts",
        "evals/customer-onboarding/corpus-100.json",
        "evals/customer-onboarding/prompt.ts",
        "evals/customer-onboarding/runner.ts",
        "evals/customer-onboarding/sandbox.mjs",
        "evals/customer-onboarding/schema.ts",
        "spec/lean/lifecycle/*",
        "benchmarks/predictive-repos.json",
        "benchmarks/gh-runs/*.jsonl.gz",
        "docs/**/*.md",
        "docs/splash/index.html",
        "scripts/box-replay.mjs",
        "scripts/box-replay.sh",
        "scripts/npm-readme.md",
        "scripts/build.mjs",
        "scripts/build-native.mjs",
        "benchmarks/wevm/replay.mjs",
        // The offer and theme tests render the site, including the bundled viewer and benchmark tables.
        "scripts/site/**",
        "benchmarks/results/2026-12-15/*.json",
        ...[
          "apps/ci-site/checks.ts",
          "apps/ci-site/status.ts",
          "apps/site/src/data/project.json",
          "apps/sh/test/ci/example.ts",
          "apps/sh/src/protocol/CiRun.ts",
          "apps/sh/src/protocol/CloudAccess.ts",
          "apps/sh/src/repoAdvice.ts",
          "apps/sh/src/ui/CiPage.ts",
          "apps/sh/src/ui/CiFiles.ts",
          "apps/sh/src/ui/CiLayout.ts",
          "apps/sh/src/ui/LandingView.ts",
          "apps/sh/src/ui/RepoPrompt.ts",
          "apps/sh/src/ui/ci.css",
          "apps/sh/src/ui/repoPrompt.css",
          "docs/blog/smithers-ci-launch.md",
          "nix/whatsabi/results.jsonl",
          "packages/smithers/ui/design/paper.css",
          "packages/repo-targets/scripts/build-library.mjs",
          "packages/repo-targets/scripts/private-effect-adapters.mjs"
        ].map((file) => Smithers.file(`//${file}`)),
        "test/cli/restarted.mjs",
        "test/package/*.mjs",
        "test/fixtures/*.json",
        "test/fixtures/closure-zig/**",
        "dprint.json",
        "README.md",
        "PACKAGE.ts"
      ],
      reads: [...workspaceSources, cacheModule],
      deps: [toolCaches, zigCache, linkedDocs, repositoryWorkflows],
      units: "file"
    }
  },
  // The suite starts real builds. On a build server at load 100 to 220 it passed the default 20 minutes every time,
  // and 40 minutes run as the workspace declares it. Run confined, the run whose result is stored, it is shown none of
  // the host's compile caches and twice ran past 40 minutes under quiet-run on nyc-01 (2,597 s and 2,569 s in all).
  testTimeoutMs: 3_600_000,
  // test/closure/zig builds with Zig; test/replay traces runs with strace and jails them with bubblewrap; the
  // decompose, cli and tools tests run npm; test/cache serves the cache with Bun; test/package starts bunx; the
  // generated workflow scripts that test/cli and test/replay run call awk.
  testTools: ["zig", "strace", "bwrap", "npm", "bun", "bunx", "awk"].map((name) => Smithers.Host.bin(name)),
  // Zig compiles a build runner into its global cache. A confined run is shown no cache of the host's, so without one
  // of its own every test that starts `zig build` compiled it again and passed its time limit under load.
  testEnv: toolCacheEnv,
  // smithers-ci runs on Linux and macOS (docs/getting-started/quickstart.md), so its suite does too: on Windows the
  // package suites leave it out, as a person on Windows cannot run the program it tests.
  testHosts: ["linux", "darwin"],
  testDeps: [toolCaches, zigCache, linkedDocs, repositoryWorkflows],
  cwd
})

// The wall-time benchmarks, test/**/*.benchmark.test.ts. Each holds a time against another time of the same run, so
// the machine's load decides it as much as the code does. The target is exclusive: `smthrs ci "//..."` leaves it out,
// its label runs it, and it runs alone, after every other target of the run has ended.
const benchHeavy = Smithers.Vitest({
  tests: [Smithers.glob("test/**/*.benchmark.test.ts")],
  sources: [
    Smithers.glob("src/**/*.{ts,vibe}"),
    Smithers.glob("test/**/*.{ts,vibe}"),
    Smithers.file("tsconfig.json"),
    Smithers.file("tsconfig.test.json"),
    Smithers.file("//packages/repo-targets/test-utils/test-process-environment.mjs"),
    Smithers.glob("bin/*.mjs"),
    Smithers.glob("test/**/*.mjs"),
    Smithers.glob("test/**/*.sh"),
    Smithers.glob("test/fixtures/*.json")
  ],
  config: Smithers.file("vitest.benchmark.config.ts"),
  environment: "node",
  coverage: false,
  exclusive: true,
  passWithNoTests: false,
  timeoutMs: 2_400_000,
  tools: ["strace", "bwrap", "npm"].map((name) => Smithers.Host.bin(name)),
  cwd
}).provide(lib, ...Object.values(sources), cacheModule)

// Guard both the Node bundle and the optional native inventory package.
const launcherBuild = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//packages/ci/scripts/build-launcher.test.mjs")]),
  srcs: [
    Smithers.file("//packages/ci/scripts/build.mjs"),
    Smithers.file("//packages/ci/scripts/build-native.mjs"),
    Smithers.file("//packages/ci/package.json"),
    Smithers.file("//packages/repo-targets/scripts/build-library.mjs"),
    Smithers.file("//packages/repo-targets/scripts/private-effect-adapters.mjs")
  ]
}).provide(cliSources)

export const Package = Smithers.Package({
  targets: {
    bench,
    benchHeavy,
    cacheModule,
    check,
    circular,
    cliSources,
    docs,
    docsFiles,
    fmt,
    lib,
    lint,
    test,
    testCli: testParts["testCli"]!,
    testReplay: testParts["testReplay"]!,
    testNative: testParts["testNative"]!,
    testRest: testParts["testRest"]!,
    launcherBuild,
    linkedDocs,
    repositoryWorkflows,
    toolCaches,
    ...sources
  }
})
