/** Standard package targets for the published build CLI. */
import {
  CircularImports,
  ImportRules,
  ReviewDocsAgainstCode,
  ReviewJsdocAgainstCode,
  WorkspaceSources
} from "@smthrs/repo-targets"
import { Smithers } from "@smthrs/targets"
import { rootInvariantsConfig, rootJSDocConfig } from "../../../../PACKAGE.ts"
import { sourceFiles, testHelpers } from "./SourceInputs.ts"
import { observerSuites } from "./TestPolicy.ts"

const cwd = "packages/smithers/build/build-cli"
const workspaceSources = WorkspaceSources({ cwd })
const sources = Smithers.glob("src/**/*.ts")
const javascript = Smithers.glob("src/**/*.js")
const tests = Smithers.glob("test/**/*.test.ts")
// The glob stops at this fixture's package boundary, but Vitest's discovery includes its test.
const fixtureTest = Smithers.file("test/fixtures/target-body/test/value.test.ts")
const testSetup = [
  // Vitest loads these hooks before every unit. A helper glob alone does not identify a setup file.
  Smithers.file("test/helpers/HostSdkEnvironment.ts"),
  Smithers.file("//packages/repo-targets/test-utils/coverage-teardown.mjs"),
  Smithers.file("//packages/repo-targets/test-utils/test-process-environment.mjs"),
  Smithers.file("//packages/repo-targets/test-utils/vitest-root-temp.mjs")
]
const helpers = Smithers.glob("test/helpers/**/*.ts")
/** Runnable examples; `test/examples.test.ts` imports and runs each one. */
const examples = Smithers.glob("examples/**/*.ts")

/** Tests use real dependencies; faults enter through Effect services. */
const importRules = ImportRules({
  cwd: "packages/smithers/build/build-cli",
  rules: [{
    kind: "forbidCalls",
    files: ["test/**"],
    callees: [
      "vi.mock",
      "vi.doMock",
      "vi.spyOn",
      "vi.stubGlobal",
      "jest.mock"
    ],
    because: "TEST-2/TEST-7: tests use real dependencies and inject faults through Effect services."
  }, {
    kind: "forbidCalls",
    files: ["test/FilegroupCache.test.ts", "test/ValueTargetsCli.test.ts"],
    callees: ["setTimeout", "*.sleep", "*.waitForTimeout"],
    because: "TEST-2/TEST-7: cache regressions use execution receipts, never fixed sleeps."
  }]
})

/**
 * The workspace trees the suites load: PACKAGE.ts and WORKSPACE.ts fixtures,
 * their goldens, and the checked-in files the render suites compare against.
 *
 * They are behavioural input to `PackageExecution`, `MultiRepo`, and the
 * CI-render suites, so they belong in the test target's key. Without them,
 * editing a fixture left the key unchanged and the run reported a cache hit
 * on a result that predated the edit.
 */
const fixtures = Smithers.glob("test/fixtures/**/*")
// Globs stop at nested packages. These fixtures are copied or queried as
// workspaces. ci-inventory checks the list against an unscoped scan. The
// nested test itself is already an explicit input through fixtureTest.
const nestedFixtures = [
  "chain-exec/Dockerfile",
  "chain-exec/PACKAGE.ts",
  "chain-exec/WORKSPACE.ts",
  "chain-exec/docker-bake.hcl",
  "chain-exec/foundry.toml",
  "chain-exec/hello.txt",
  "chain-exec/mise.toml",
  "chain-exec/package.json",
  "chain-exec/src/Counter.sol",
  "chain-exec/test/Counter.t.sol",
  "chain-exec/yarn.lock",
  "force-spec/.github/PACKAGE.ts",
  "force-spec/.smithers/WORKSPACE.ts",
  "force-spec/.smithers/agents.ts",
  "force-spec/.smithers/sandbox.ts",
  "force-spec/.storybook/PACKAGE.ts",
  "force-spec/PACKAGE.ts",
  "force-spec/data/PACKAGE.ts",
  "force-spec/package.json",
  "force-spec/patches/PACKAGE.ts",
  "force-spec/playwright/PACKAGE.ts",
  "force-spec/smithers.d.ts",
  "force-spec/src/Apps/Auction/PACKAGE.ts",
  "force-spec/src/Apps/Order2/PACKAGE.ts",
  "force-spec/src/Apps/Settings/PACKAGE.ts",
  "force-spec/src/PACKAGE.ts",
  "force-spec/src/Server/PACKAGE.ts",
  "force-spec/workflows/adding-a-new-app-route/PACKAGE.ts",
  "force-spec/workflows/beep/PACKAGE.ts",
  "force-spec/workflows/fix-sentry-issue/PACKAGE.ts",
  "multi-repo-credentials/PACKAGE.ts",
  "multi-repo-credentials/WORKSPACE.ts",
  "multi-repo-credentials/child/PACKAGE.ts",
  "multi-repo-credentials/child/WORKSPACE.ts",
  "multi-repo/PACKAGE.ts",
  "multi-repo/README.md",
  "multi-repo/WORKSPACE.ts",
  "multi-repo/broken/PACKAGE.ts",
  "multi-repo/broken/WORKSPACE.ts",
  "multi-repo/child/.gitignore",
  "multi-repo/child/PACKAGE.ts",
  "multi-repo/child/README.md",
  "multi-repo/child/WORKSPACE.ts",
  "steps-form/.github/PACKAGE.ts",
  "steps-form/Cargo.toml",
  "steps-form/PACKAGE.ts",
  "steps-form/WORKSPACE.ts",
  "steps-form/package.json",
  "target-body/.gitignore",
  "target-body/PACKAGE.ts",
  "target-body/README.md",
  "target-body/WORKSPACE.ts",
  "target-body/dep/package.json",
  "target-body/dprint.json",
  "target-body/eslint.config.js",
  "target-body/package.json",
  "target-body/pnpm-lock.yaml",
  "target-body/src/value.ts",
  "target-body/test/node.test.mjs",
  "target-body/tsconfig.build.json",
  "target-body/tsconfig.json",
  "target-body/vitest.config.ts",
  "viem-node-spec/WORKSPACE.ts",
  "viem-node-spec/environments/PACKAGE.ts",
  "viem-node-spec/examples/PACKAGE.ts",
  "viem-node-spec/package.json",
  "viem-node-spec/pnpm-lock.yaml",
  "viem-node-spec/pnpm-workspace.yaml",
  "viem-node-spec/site/PACKAGE.ts",
  "viem-node-spec/smithers.d.ts",
  "viem-node-spec/src/PACKAGE.ts",
  "viem-node-spec/src/package.json",
  "viem-node-spec/vectors/PACKAGE.ts"
].map((path) => Smithers.file(`test/fixtures/${path}`))

/** `Docs.test.ts` reads the package documentation, so it is key material. */
const prose = Smithers.glob("docs/**/*.md")
const readme = Smithers.file("README.md")

/**
 * The W4 package-API sweep harness. `SweepHarness.test.ts` imports its
 * classifiers and reads its expectations fixture, so the module is key
 * material for the suite.
 */
const sweep = Smithers.glob("scripts/package-api-sweep.*")

const lib = Smithers.TsBuild({
  srcs: [
    sources,
    javascript,
    Smithers.file("//packages/repo-targets/scripts/build-library.mjs"),
    Smithers.file("//packages/repo-targets/scripts/private-effect-adapters.mjs"),
    Smithers.file("//packages/repo-targets/package.json"),
    Smithers.file("//packages/smithers/scripts/compile-commonjs.mjs"),
    Smithers.file("//packages/repo-targets/contracts/check-single-effect-version.mjs"),
    // scripts/build.mjs imports the native recorder's build, which it runs only when asked.
    Smithers.file("scripts/build-observe.mjs")
  ],
  entries: [Smithers.file("src/index.ts")],
  // The compiler reads the types of every workspace package the sources import.
  tsconfig: Smithers.file("tsconfig.json"),
  tool: { name: "program", entry: Smithers.file("scripts/build.mjs"), extraDirs: ["vendor"] },
  format: "dual",
  outDir: "dist",
  cwd
}).provide(...Object.values(workspaceSources))

/**
 * `smthrs-observe`, the recorder of what an observed step reads, for x86_64
 * and aarch64 Linux: `native/observe.c` built by `scripts/build-observe.mjs`
 * with the zig release it pins, fetched from zig's own archive where it is not
 * installed. Where neither works the build says so, builds nothing, and steps
 * are recorded with strace. Its table of calls is `src/internal/RecordedCalls.ts`.
 */
const observe = Smithers.Shell.Build({
  shell: "node packages/smithers/build/build-cli/scripts/build-observe.mjs",
  outDirs: ["native/out"],
  data: [
    Smithers.file("native/observe.c"),
    Smithers.file("src/internal/RecordedCalls.ts"),
    Smithers.file("scripts/build-observe.mjs"),
    Smithers.file("scripts/fetch-zig.mjs")
  ],
  sandbox: "none"
})

const check = Smithers.Typecheck({
  // tsconfig.test.json extends tsconfig.json.
  srcs: [sources, javascript, examples, Smithers.glob("test/**/*.ts"), Smithers.file("tsconfig.json")],
  tsconfig: Smithers.file("tsconfig.test.json"),
  buildMode: false,
  incremental: false,
  cwd
}).provide(lib, ...Object.values(workspaceSources))

const test = Smithers.Vitest({
  tests: [tests, fixtureTest],
  // Integration fixtures create repositories and resolve the standalone Cargo toolchain.
  tools: [Smithers.Host.bin("git"), Smithers.Host.bin("jj"), Smithers.Host.bin("cargo")],
  sources: [
    sources,
    javascript,
    examples,
    helpers,
    fixtures,
    ...nestedFixtures,
    // Cli.ts imports its own manifest when the local registry fixtures start.
    Smithers.file("package.json"),
    // Vitest reads these expectations by convention, outside the import graph.
    Smithers.file("test/__snapshots__/FetchRuleEquivalence.test.ts.snap"),
    // GuidePackageExamples runs code from the parent build package’s documentation.
    Smithers.file("//packages/smithers/build/docs/concepts/labels.md"),
    Smithers.file("//packages/smithers/build/docs/concepts/inputs.md"),
    Smithers.file("//packages/smithers/build/docs/concepts/dependencies.md"),
    Smithers.file("//packages/smithers/build/docs/reference/targets/standard-package.md"),
    Smithers.file("//packages/smithers/build/docs/workspace/structure.md"),
    // LintProgram runs the real ESLint and TypeScript configuration.
    Smithers.file("eslint.config.js"),
    Smithers.file("tsconfig.lint.json"),
    Smithers.file("tsconfig.json"),
    rootJSDocConfig,
    rootInvariantsConfig,
    // Lifecycle and remote CAS tests launch the build CLI from a source checkout.
    Smithers.file("//pnpm-workspace.yaml"),
    Smithers.file("//packages/smithers/package.json"),
    Smithers.file("//packages/smithers/bin/smithers.mjs"),
    Smithers.file("//packages/smithers/bin/launcher.mjs"),
    Smithers.file("//packages/smithers/bin/apart.mjs"),
    Smithers.file("//packages/smithers/bin/dangling-workspace-links.mjs"),
    Smithers.file("//packages/smithers/bin/bundle-origin.mjs"),
    Smithers.file("//packages/smithers/src/cli/Argv.ts"),
    Smithers.file("//packages/smithers/src/internal/NodeVersion.ts"),
    Smithers.file("//packages/smithers/src/internal/Failure.ts"),
    Smithers.file("//packages/smithers/src/Version.ts"),
    // EffectResolutionRuntime invokes the release compiler and both of its local imports.
    Smithers.file("//packages/smithers/scripts/compile-commonjs.mjs"),
    Smithers.file("//packages/repo-targets/scripts/build-library.mjs"),
    Smithers.file("//packages/repo-targets/scripts/private-effect-adapters.mjs"),
    // RecordedCalls and BuildObserve import the builder. FetchZig also runs the downloader.
    Smithers.file("scripts/build-observe.mjs"),
    Smithers.file("scripts/fetch-zig.mjs"),
    Smithers.file("//packages/testing/src/ProcessTable.ts"),
    // The Lean differential test runs check.mjs and checks a digest of these files.
    Smithers.glob("spec/lean/remote_cache/*.lean"),
    Smithers.file("spec/lean/remote_cache/check.mjs"),
    Smithers.file("spec/lean/remote_cache/lakefile.toml"),
    Smithers.file("spec/lean/remote_cache/lean-toolchain"),
    ...testSetup,
    prose,
    readme,
    sweep,
    Smithers.file("TestPolicy.ts"),
    Smithers.file("//rust-toolchain.toml"),
    Smithers.file("//packages/smithers/flows/jj-wasm/PACKAGE.ts"),
    Smithers.file("//packages/smithers/flows/jj-wasm/src/abi.rs"),
    // Shards.test.ts checks --shard against the pairs smithers-ci tests its Shard contract with.
    Smithers.file("//packages/ci/test/fixtures/shard-labels.json")
  ],
  config: Smithers.file("vitest.config.ts"),
  environment: "node",
  // Recorded steps record with strace here, as on a host where smthrs-observe cannot run; `testObserve` runs the
  // suites that record steps end to end with smthrs-observe.
  env: { SMTHRS_OBSERVE_WITH: "strace" },
  passWithNoTests: false,
  // A failure attributed to installed-tree protection can trigger a retry.
  // Stop a failing suite early on either attempt. A pass still needs every file.
  bail: 1,
  // One unit per test file: `smithers-build units` reruns only the files a
  // change reaches. See docs/concepts/test-units.md in @smthrs/build.
  units: "file",
  // The serial suite reached 93 completed files before the default 20 minute
  // target bound on the release runner. On a loaded 16-core macOS host
  // (2026-09-30, #2593) it took 1304 s without coverage and 2063 s with this
  // configuration's coverage, so 30 minutes could not finish; an hour keeps
  // the run finite with 1.7x headroom.
  timeoutMs: 3_600_000,
  cwd
}).provide(lib, observe, ...Object.values(workspaceSources))

const lint = Smithers.EsLint({
  sources: [sources, javascript, examples],
  configs: [
    Smithers.file("eslint.config.js"),
    Smithers.file("tsconfig.lint.json"),
    rootJSDocConfig,
    rootInvariantsConfig
  ],
  data: [
    Smithers.glob("test/**/*.ts"),
    Smithers.file("tsconfig.json"),
    Smithers.file("tsconfig.test.json"),
    Smithers.file("//tsconfig.base.json")
  ],
  maxWarnings: 0,
  fix: false,
  cwd
}).provide(...Object.values(workspaceSources))

const fmt = Smithers.Dprint({
  sources: [sources, javascript, examples, Smithers.glob("test/**/*.ts")],
  config: Smithers.file("dprint.json"),
  fix: false,
  cwd
})

const docs = Smithers.DocsParity({
  readme: Smithers.file("README.md"),
  cwd
})

/**
 * The package's documentation as a file group (`docs/**`, the README, and
 * package.json), matching the filegroup BuildAndCheckTypeScriptPackage emits. The docs-site
 * the one way an input reaches across a package boundary.
 */
const docsFiles = Smithers.Filegroup({
  srcs: [Smithers.glob("docs/**/*.md"), Smithers.file("README.md"), Smithers.file("package.json")],
  cwd
})

/**
 * The package's circular-dependency guard, run under the declared runtime.
 *
 * @since 0.1.0
 * @category test
 */
const circular = CircularImports({ sources: [sources, javascript], cwd })

/**
 * Changed public APIs against the README, every docs page (concepts, guides,
 * and reference included), and the site API reference page.
 *
 * @since 1.0.0
 * @category lint
 */
const reviewDocsAgainstCode = ReviewDocsAgainstCode({
  cwd,
  context: [
    Smithers.file("README.md"),
    Smithers.glob("docs/**/*.md"),
    Smithers.file("//apps/site/src/content/docs/docs/reference/api/build-cli.mdx")
  ]
})

/**
 * Changed exports against their own JSDoc.
 *
 * @since 1.0.0
 * @category lint
 */
const reviewJsdocAgainstCode = ReviewJsdocAgainstCode({ cwd })

/**
 * The package's security review: `security` reviews changes against
 * origin/main, and the manual `securityAudit` reviews every source file.
 * PACKAGE.ts and WORKSPACE.ts are trusted code evaluated in process
 * (`PackageLoader.ts`), so no check treats a declaration author as the
 * attacker. The boundaries are the sandboxed actions, child repositories,
 * cache entries, downloads, file names and refs, agent runs, and the
 * rendered hooks and workflows.
 */
const securityReview = Smithers.SecurityReview({
  cwd,
  include: ["src/**", "scripts/public-export-map.mjs"],
  checks: [
    {
      id: "child-process-argv",
      title: "Spawned tools never reach a shell or take a declared value as an option",
      threat:
        "Whoever controls a file name, git ref, --base value, or child-repository label changes what git or a tool does on a maintainer's machine or CI runner, for example through --output or --upload-pack.",
      lookFor: [
        "A spawn, execFile, or ScopedProcess call with shell: true or a single command string built from labels, file names, or refs.",
        "A git, go, docker, or nix argv where a file name, path, or ref can begin with '-' and is not behind '--' or '--end-of-options'.",
        "A Repo.Target label or args forwarded to the child CLI without the label grammar check."
      ],
      paths: [
        "src/RepoResolution.ts",
        "src/AgentSession.ts",
        "src/GoExec.ts",
        "src/DockerExec.ts",
        "src/NixExec.ts",
        "src/GitCommit.ts",
        "src/StampExec.ts",
        "src/PackageTree.ts",
        "src/GitSubmoduleExec.ts",
        "src/Owners.ts",
        "src/internal/PackagePlanner.ts",
        "src/internal/ContainedProcess.ts"
      ]
    },
    {
      id: "child-env-credentials",
      title: "Cache and declared credentials are withheld from every child process",
      threat:
        "A tool, agent CLI, service, or child repository run by the build reads SMITHERS_CACHE_TOKEN or a declared secret and exfiltrates it or poisons the shared cache.",
      lookFor: [
        "A child env built from { ...process.env } that does not delete SMITHERS_CACHE_URL, SMITHERS_CACHE_TOKEN, and the workspace's declared credential names.",
        "A git child that keeps GIT_* or reads global config, or any child that keeps NODE_OPTIONS or NODE_PATH.",
        "A service environment that copies host variables beyond the inherited allowlist, or receives a real secret value instead of a proxy placeholder."
      ],
      paths: [
        "src/AgentSession.ts",
        "src/RepoResolution.ts",
        "src/ServiceSupervisor.ts",
        "src/Workspace.ts",
        "src/Cli.ts"
      ]
    },
    {
      id: "remote-cache-trust",
      title: "Remote cache entries are authenticated, bound to their key, and never hide a credential",
      threat:
        "A network attacker, an untrusted CI job, or a hostile cache server serves another action's result to a trusted build, or learns the cache token.",
      lookFor: [
        "A remote GET or PUT that follows redirects, accepts plain HTTP off loopback, or puts credentials in the URL.",
        "A fetched entry used without checking keyDigest equals the requested key and without decoding through the result schema.",
        "A publication from a SMITHERS_CACHE_NAMESPACE job written under the bare trusted key.",
        "A warning, error, or degrade message that prints the read or write token unredacted.",
        "A local cache key or entry path that can contain '/' or '..' and escape the cache directory."
      ],
      paths: ["src/Cache.ts", "src/CacheAdmin.ts"]
    },
    {
      id: "fetch-integrity",
      title: "A Fetch output exists only after its sha256 matches the declaration",
      threat:
        "A compromised mirror or on-path attacker substitutes a downloaded file that a later build step executes or ships.",
      lookFor: [
        "A download renamed onto its output path before the digest comparison, or left behind after a mismatch.",
        "An out path that is absolute, contains '..', or resolves outside the package's output directory.",
        "A response body read without the byte limit or deadline, or a URL with credentials printed without redactUrl."
      ],
      paths: [
        "src/FetchExec.ts",
        "src/internal/rules/FetchExecutor.ts",
        "src/internal/rules/FetchPlan.ts",
        "src/internal/rules/FetchRule.ts"
      ]
    },
    {
      id: "generated-scripts-injection",
      title: "Generated git hooks and GitHub workflows cannot execute declared text",
      threat:
        "A pull-request author runs code with the repository's CI secrets, or on a maintainer's machine at commit time, through a rendered hook or workflow.",
      lookFor: [
        "A label, input name, env name, or event name interpolated into a hook script or run: line without the labelPattern, environmentName, or eventName check.",
        "A ${{ }} expression, including a secrets or inputs reference, placed inside a run: script instead of an env: binding.",
        "A github.event field a pull-request author controls (head_ref, title, body, branch name) interpolated into a run: line.",
        "A pull_request_target workflow that checks out and runs the pull request head.",
        "Hooks installed through a core.hooksPath that resolves outside the repository."
      ],
      paths: ["src/GitHooks.ts", "src/GithubRender.ts"]
    },
    {
      id: "workspace-path-confinement",
      title: "CLI reads and writes stay inside the workspace",
      threat:
        "A committed symlink or a known-red or overlay file path makes the CLI read a maintainer's private files or overwrite files outside the workspace.",
      lookFor: [
        "A declared path, overlay target, or output joined to the root without rejecting '..', absolute paths, and symlinks that resolve outside.",
        "A symlink inside the workspace followed by a read or write that then lands outside the root.",
        "A Workspace repos path or cache directory that resolves outside the workspace root and is still used."
      ],
      paths: [
        "src/OverlayExec.ts",
        "src/PackageDiscovery.ts",
        "src/KnownRed.ts",
        "src/RepoResolution.ts",
        "src/internal/Path.ts",
        "src/internal/Fs.ts"
      ]
    },
    {
      id: "agent-session-confinement",
      title: "Agent and model runs stay inside their declared write set and treat files as data",
      threat:
        "A contributor plants instructions in a reviewed file so an agent run edits files outside its write set, reads secrets, or suppresses a failure.",
      lookFor: [
        "A prompt that embeds file or diff bodies without marking them as untrusted data.",
        "Files changed by an agent run that are not compared against the declared write set after the run.",
        "Agent output parsed loosely enough that a planted string changes a verdict, a path, or a command.",
        "An MCP or server URL probed with fetch that a declaration can point at an internal host."
      ],
      paths: ["src/AgentSession.ts", "src/AgentFake.ts", "src/internal/PackageRunner.ts"]
    },
    {
      id: "service-secret-proxy",
      title: "Service secrets reach only their declared audiences",
      threat:
        "A service started by a test target sends a real credential to a host its declaration did not name, or another local process reads it.",
      lookFor: [
        "A placeholder substituted into a request whose host is not in the secret's audiences.",
        "A secret proxy or service port bound to a non-loopback address.",
        "A real secret value written into a service's env, argv, log, or the service spec digest."
      ],
      paths: ["src/ServiceSupervisor.ts"]
    },
    {
      id: "cache-restore-confinement",
      title: "A restored cache entry writes only inside its target's declared outputs",
      threat:
        "Whoever can write a remote or local cache entry plants files outside the output directory, such as a git hook or shell profile, on every machine that restores it.",
      lookFor: [
        "A manifest outDir or entry path materialized without decodeManifest's confinement and without binding outDir to a declared output root.",
        "A manifest symlink entry materialized before a later file entry is written through it.",
        "A restored file marked executable or overwriting a tracked source file the target did not declare as output."
      ],
      paths: ["src/PackageTree.ts", "src/internal/PackageRunner.ts", "src/Cache.ts"]
    },
    {
      id: "sandbox-grant-confinement",
      title: "An action's sandbox grants only its declared reads, writes, and network",
      threat:
        "A test, tool, or bundler body run by the build reads a maintainer's private files, writes undeclared workspace files, or reaches the network because the planner granted more than the target declared.",
      lookFor: [
        "An externalReads entry derived from repository data, such as an absolute or file:// .gitmodules url, that admits an arbitrary host directory.",
        "An executable identity whose dirname admits a broad directory such as the home directory or '/'.",
        "A write-set pattern whose static prefix is empty or '.', which makes the whole workspace writable.",
        "A sandbox policy of 'none' or network: true chosen by default instead of by the declaration."
      ],
      paths: [
        "src/GitSubmoduleExec.ts",
        "src/internal/PackagePlanner.ts",
        "src/internal/PackageRunner.ts",
        "src/internal/RulePolicy.ts"
      ]
    }
  ]
})

/**
 * The suites that run recorded steps end to end, run again with
 * `smthrs-observe` as the recorder (`test` records with strace).
 */
const testObserve = Smithers.Vitest({
  tests: observerSuites.map((file) => Smithers.file(file)),
  sources: [
    sources,
    javascript,
    helpers,
    fixtures,
    ...testSetup,
    Smithers.file("TestPolicy.ts"),
    Smithers.file("vitest.config.ts")
  ],
  config: Smithers.file("vitest.observe.config.ts"),
  environment: "node",
  env: { SMTHRS_OBSERVE_WITH: "smthrs-observe" },
  passWithNoTests: false,
  coverage: false,
  timeoutMs: 3_600_000,
  cwd
}).provide(lib, observe, ...Object.values(workspaceSources))

const bench = Smithers.VitestBench({
  benches: [Smithers.file("test/BuildCli.bench.ts")],
  sources: [
    sources,
    javascript,
    Smithers.glob("test/**/*.ts"),
    Smithers.file("tsconfig.json"),
    Smithers.file("tsconfig.test.json"),
    Smithers.file("package.json")
  ],
  config: Smithers.file("vitest.bench.config.ts"),
  environment: "node",
  passWithNoTests: false,
  cache: true,
  cwd
}).provide(...Object.values(workspaceSources))

export const Package = Smithers.Package({
  targets: {
    bench,
    check,
    observe,
    testObserve,
    circular,
    docs,
    docsFiles,
    fmt,
    importRules,
    lib,
    lint,
    reviewDocsAgainstCode,
    reviewJsdocAgainstCode,
    sourceFiles,
    testHelpers,
    test,
    ...workspaceSources,
    ...securityReview
  }
})
