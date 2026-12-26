import { openPackageIndex } from "@smthrs/build-cli/Cli"
import * as PackageExec from "@smthrs/build-cli/PackageExec"
import * as RepoResolution from "@smthrs/build-cli/RepoResolution"
import * as Exec from "@smthrs/targets/Exec"
import * as Input from "@smthrs/targets/Input"
import * as Target from "@smthrs/targets/Target"
import assert from "node:assert/strict"
import { fork, spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, posix, sep, win32 } from "node:path"
import { test } from "node:test"
import { parseWorkflow } from "../../../.smithers/flows/release/release-rehearsal.mjs"
import { planned, plannedInProcess, resolveInventory, root, runnerFor, runnerHost, targetInvocation } from "./ci-inventory.mjs"
import { createPlanner, plannerEnvironment, requestPlan } from "./ci-planner.mjs"

// Every case reads the same declarations, so they share one index instead of
// loading every PACKAGE.ts again per case.
let opened
const packageIndex = () => opened ??= openPackageIndex({ workspace: root })

const durableBrowser = "//packages/smithers/flows/platform-browser:browserTest"
const browserProbes = new Map([
  ["//packages/smithers/ui:browserProbes", "generated-view.browser.test.ts"],
  ["//packages/smithers/ui/repo-view:browserProbes", "html-preview.browser.test.tsx"],
  ["//packages/smithers/ui/terminal-frame:browserProbes", "terminal-frame.browser.test.ts"]
])

test("the main CLI stops on failure and keeps the full coverage gate", async () => {
  const index = await packageIndex()
  const target = index.targets().find((entry) => entry.label === "//packages/smithers:test")
  assert.ok(target)
  const [shell, flag, script] = runnerFor(Target.metadata(target.target), index.workspace, "test")
  assert.deepEqual([shell, flag], ["/bin/sh", "-c"])
  const args = script.slice(script.indexOf("pnpm exec vitest run")).split(/\s+/)
  assert.ok(args.includes("--bail=1"))
  assert.ok(args.includes("--coverage.enabled=true"))
  assert.ok(!args.includes("--coverage.enabled=false"))
})

test("CLI tests keep fixtures without depending on the homepage or release log", async () => {
  const index = await packageIndex()
  const targets = new Map(index.targets().map(({ label, target }) => [label, target]))
  const files = new Set()
  const seen = new Set()
  const visit = async (target) => {
    if (seen.has(target)) return
    seen.add(target)
    const { attrs, dependencies, inputs } = Target.metadata(target)
    const cwd = attrs.cwd ?? ""
    for (const input of inputs) {
      if (input._tag === "File") files.add(Input.resolvePath(cwd, input.path))
      if (input._tag === "Glob" && (cwd === "./" || cwd.startsWith("apps/"))) {
        for (const file of await Input.expandGlob(root, cwd, input)) files.add(file)
      }
    }
    for (const dependency of dependencies) await visit(dependency)
  }
  await visit(targets.get("//packages/smithers:test"))
  for (const path of [
    "README.md",
    ".smithers/WORKSPACE.ts",
    "apps/tui/test/fixtures/pong.jsonl",
    "apps/mvp/infra/WorkerBuild.ts",
    "apps/site/scripts/generate-project-copy.mjs",
    "apps/site/scripts/gen-cli-data.mjs",
    "apps/site/scripts/migration-guide.mjs",
    "apps/site/src/data/help/api.txt",
    "apps/site/src/pages/migration/1.0.md"
  ]) assert.ok(files.has(path), path)
  assert.ok(!files.has("CHANGELOG.md"))
  assert.ok(!files.has("apps/site/src/pages/index.astro"))
  assert.ok(!seen.has(targets.get("//packages/repo-targets:repositoryInputs")))
})

test("build CLI stops at the first failure without disabling coverage or changing the observer suite", async () => {
  const index = await packageIndex()
  const args = (name) => {
    const label = "//packages/smithers/build/build-cli:" + name
    const declaration = index.targets().find((target) => target.label === label)
    assert.ok(declaration, label)
    const runner = runnerFor(Target.metadata(declaration.target), index.workspace, "test")
    return runner.slice(runner.indexOf("vitest"))
  }
  assert.deepEqual(args("test"), [
    "vitest", "run", "--config", "vitest.config.ts", "--environment", "node", "--bail=1"
  ])
  assert.deepEqual(args("testObserve"), [
    "vitest", "run", "--config", "vitest.observe.config.ts", "--environment", "node", "--coverage.enabled=false"
  ])
})

test("Build CLI file units include the nested fixture and share the observer suite’s setup inputs", async () => {
  const index = await packageIndex()
  const targets = new Map(index.targets().map(({ label, target }) => [label, target]))
  const dir = "//packages/smithers/build/build-cli:"
  const suite = Target.metadata(targets.get(dir + "test"))
  const observer = Target.metadata(targets.get(dir + "testObserve"))
  // Preserve every recorder case when the long execution suite is scheduled across files.
  assert.deepEqual(observer.attrs.tests.map((input) => input.path).sort(), [
    "test/MachineExecution.test.ts",
    "test/ObserveSupervisor.test.ts",
    "test/ObservedJobExecution.test.ts",
    "test/ObservedReadsExecution.test.ts",
    "test/TraceRecords.test.ts"
  ])
  assert.equal(suite.attrs.units, "file")
  assert.ok(suite.attrs.tests.some((input) =>
    input._tag === "File" && input.path === "test/fixtures/target-body/test/value.test.ts"
  ))
  for (const target of [suite, observer]) {
    for (const path of [
      "test/helpers/HostSdkEnvironment.ts",
      "//packages/repo-targets/test-utils/coverage-teardown.mjs",
      "//packages/repo-targets/test-utils/test-process-environment.mjs",
      "//packages/repo-targets/test-utils/vitest-root-temp.mjs"
    ]) assert.ok(target.inputs.some((input) => input._tag === "File" && input.path === path), path)
  }
})

test("Build CLI confined units can read nested packages, reference models and test helpers", async () => {
  const index = await packageIndex()
  const cwd = "packages/smithers/build/build-cli"
  const suite = index.targets().find(({ label }) => label === `//${cwd}:test`)
  assert.ok(suite)
  const meta = Target.metadata(suite.target)
  for (const tool of ["git", "jj", "cargo"]) {
    assert.ok(meta.attrs.tools?.some(bin => bin.name === tool), `Build CLI tests start ${tool}`)
  }
  const files = new Set()
  for (const input of meta.inputs) {
    if (input._tag === "File") files.add(Input.resolvePath(cwd, input.path))
    if (input._tag === "Glob" && input.pattern.startsWith("spec/lean/")) {
      for (const file of await Input.expandGlob(root, cwd, input)) files.add(file)
    }
  }
  // Discover every frozen workspace independently of the suite's package boundaries.
  const fixtureGlob = "test/fixtures/**/*"
  const all = await Input.expandGlob(root, cwd, fixtureGlob, { packageScoped: false })
  // Include workspace roots even when only their children have a PACKAGE.ts.
  const roots = all.filter(path => /\/(?:PACKAGE|WORKSPACE)\.ts$/.test(path))
    .map(path => path.slice(0, path.lastIndexOf("/") + 1))
  const nested = all.filter(path => roots.some(dir => path.startsWith(dir)))
  assert.ok(nested.includes(`${cwd}/test/fixtures/force-spec/.smithers/WORKSPACE.ts`))
  assert.ok(nested.includes(`${cwd}/test/fixtures/target-body/package.json`))
  assert.ok(nested.includes(`${cwd}/test/fixtures/viem-node-spec/src/PACKAGE.ts`))
  assert.ok(nested.includes(`${cwd}/test/fixtures/viem-node-spec/WORKSPACE.ts`))
  const required = [
    ...nested,
    "packages/smithers/build/docs/concepts/labels.md",
    "packages/smithers/build/docs/concepts/inputs.md",
    "packages/smithers/build/docs/concepts/dependencies.md",
    "packages/smithers/build/docs/reference/targets/standard-package.md",
    "packages/smithers/build/docs/workspace/structure.md",
    "eslint.jsdoc.js",
    "eslint.invariants.js",
    `${cwd}/eslint.config.js`,
    `${cwd}/tsconfig.lint.json`,
    `${cwd}/tsconfig.json`,
    `${cwd}/scripts/build-observe.mjs`,
    `${cwd}/scripts/fetch-zig.mjs`,
    "pnpm-workspace.yaml",
    "packages/smithers/package.json",
    "packages/smithers/bin/smithers.mjs",
    "packages/smithers/bin/launcher.mjs",
    "packages/smithers/bin/apart.mjs",
    "packages/smithers/bin/dangling-workspace-links.mjs",
    "packages/smithers/bin/bundle-origin.mjs",
    "packages/smithers/src/cli/Argv.ts",
    "packages/smithers/src/internal/NodeVersion.ts",
    "packages/smithers/src/internal/Failure.ts",
    "packages/smithers/src/Version.ts",
    "packages/smithers/scripts/compile-commonjs.mjs",
    "packages/repo-targets/scripts/build-library.mjs",
    "packages/repo-targets/scripts/private-effect-adapters.mjs",
    "packages/testing/src/ProcessTable.ts",
    ...["check.mjs", "Main.lean", "OperationGroup.lean", "RemoteCircuit.lean", "lakefile.toml", "lean-toolchain"]
      .map((name) => `${cwd}/spec/lean/remote_cache/${name}`)
  ]
  assert.deepEqual(required.filter((path) => !files.has(path)), [])
})

test("terminal unit tests select their directory rather than matching browser test filenames", async () => {
  const index = await packageIndex()
  const declaration = index.targets().find((target) =>
    target.label === "//packages/smithers/ui/terminal-frame:unitTests"
  )
  assert.ok(declaration)
  assert.deepEqual(runnerFor(Target.metadata(declaration.target), index.workspace, "test"), [
    "bun",
    "test",
    "--isolate",
    "./test"
  ])
})

const allCiJobs = () => ({
  ...workflowJobs(".github/workflows/ci.yml"),
  ...workflowJobs(".github/workflows/platform.yml")
})

test("jobs selecting UI browser probes install the packages' pinned Chromium", () => {
  const ciJobs = allCiJobs()
  const jobs = {
    ...ciJobs,
    release: workflowJobs(".github/workflows/release.yml").publish
  }
  const chromiumSelectors = [
    /\/\/packages\/smithers\/ui(?:\/repo-view|\/terminal-frame)?:(?:\*|browserProbes)(?=['"\s]|$)/,
    /\/\/packages\/smithers\/flows\/platform-browser:(?:\*|browserTest)(?=['"\s]|$)/,
    /\/\/\.smithers\/flows\/review\/\.\.\.(?=['"\s]|$)/
  ]
  const webkitSelector = /\/\/packages\/smithers\/flows\/platform-browser:(?:\*|browserTest)(?=['"\s]|$)/
  const browserJobs = Object.entries(ciJobs)
    .filter(([, definition]) =>
      definition.steps.some((step) => chromiumSelectors.some((pattern) => pattern.test(step.run ?? "")))
    )
    .map(([id]) => id)
  assert.ok(browserJobs.includes("test"), "the workspace graph job must select browser probes")
  assert.ok(browserJobs.some((id) => /^packages-platform(?:-\d+)?$/.test(id)), "package shards must select browser probes")
  for (const job of [...browserJobs, "release"]) {
    const steps = jobs[job].steps
    const install = steps.findIndex((step) => step.name === "Install Playwright browsers")
    assert.ok(install >= 0, `${job}: install Playwright's browser before running probes`)
    assert.match(steps[install].run, /cd 'packages\/smithers\/ui'\npnpm exec playwright install --with-deps 'chromium'/)
    if (job === "release" || steps.some((step) => webkitSelector.test(step.run ?? ""))) {
      assert.match(steps[install].run, /'webkit'/, `${job}: platform-browser requires WebKit alongside Chromium`)
    }
    // The release runs its gates through one release/gates flow step.
    const firstGate = job === "release"
      ? steps.findIndex((step) => step.name === "Release gates")
      : steps.findIndex((step) => targetInvocation(step.run))
    assert.ok(firstGate >= 0 && install < firstGate, `${job}: install Playwright's browser before the first gate`)
  }
  const version = (cwd) => JSON.parse(readFileSync(join(root, cwd, "package.json"), "utf8")).devDependencies.playwright
  assert.equal(version("packages/smithers/ui"), version("packages/smithers/ui/terminal-frame"))
  assert.equal(version("packages/smithers/ui"), version("packages/smithers/ui/repo-view"))
  assert.match(jobs["apps-e2e"].steps.find((step) => step.name === "Install system packages").run, /'tmux'/)
})

test("CI collects packaged terminal failure artifacts even when a test fails", () => {
  const steps = allCiJobs()["apps-e2e"].steps
  const collect = steps.find((step) => step.name === "Collect apps-e2e-artifacts")
  const upload = steps.find((step) => step.name === "Upload apps-e2e-artifacts")
  assert.equal(collect?.if, "always()")
  assert.equal(upload?.if, "always()")
  assert.equal(upload.with.path, "${{ runner.temp }}/apps-e2e-artifacts")
  const lines = collect.run.split("\n")
  const copy = lines.find((line) => line.includes("'apps/tui/test-results'"))
  assert.ok(copy, "collect the packaged runtime's failure directory")
  const directory = mkdtempSync(join(tmpdir(), "ci-tui-artifacts-"))
  const destination = join(directory, "collected")
  const files = new Map([
    ["terminal.log", Buffer.from("retained PTY diagnostic")],
    ["timings.json", Buffer.from("{\"drawn\":17}")],
    ["project/.flows/engine.db", Buffer.from([0, 1, 2, 255])]
  ])
  try {
    for (const [file, content] of files) {
      const source = join(directory, "apps/tui/test-results/packaged-node", file)
      mkdirSync(dirname(source), { recursive: true })
      writeFileSync(source, content)
    }
    // Other sources can belong to concurrent runs; execute this private source's emitted clause.
    // Prefer Git for Windows over the WSL shim. Keep the output path absolute for the emitted shell clause.
    const gitShell = join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "sh.exe")
    const shell = process.platform === "win32" ? (existsSync(gitShell) ? gitShell : "sh") : "/bin/sh"
    const result = spawnSync(shell, [
      "-eu",
      "-c",
      [lines.find((line) => line.startsWith("mkdir -p")), copy].join("\n")
    ], {
      cwd: directory,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", RUNNER_TEMP: destination.split(sep).join("/") },
      encoding: "utf8"
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    for (const [file, content] of files) {
      assert.deepEqual(readFileSync(join(destination, "apps-e2e-artifacts/tui/packaged-node", file)), content)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

const assertE2eRunner = (row, plannerHost) => {
  const { label } = row
  const name = label.split(":").at(-1)
  if (/^browser|^e2e|faults$/i.test(name)) {
    assert.ok(
      name === "faults" || label === "//apps/tui:e2eTests" || label === durableBrowser || browserProbes.has(label),
      `${label}: classify and verify this suite's E2E runner`
    )
  }
  if (label === durableBrowser) {
    assert.equal(row.rule, "Shell.Test")
    // Inventory falls back to the declared /bin/sh when a plan omits
    // argv. A Windows plan can also carry the resolved host executable.
    const [shell, ...args] = row.runner
    if (plannerHost === "win32" && shell !== "/bin/sh") {
      assert.ok(win32.isAbsolute(shell))
      assert.equal(win32.basename(shell).toLowerCase(), "sh.exe")
    } else {
      assert.equal(shell, "/bin/sh")
    }
    assert.deepEqual(args, [
      "-c",
      "cd packages/smithers/flows/platform-browser && node ./node_modules/vitest/vitest.mjs run --config vitest.browser.config.ts"
    ])
    assert.ok(
      row.inputs.some((input) => input.path === "vitest.browser.config.ts"),
      "the browser config must be a declared input"
    )
    const config = readFileSync(join(root, "packages/smithers/flows/platform-browser/vitest.browser.config.ts"), "utf8")
    assert.match(config, /include: \["test\/browser\/\*\*\/\*\.test\.\{ts,vibe\}"\]/)
    const harness = readFileSync(join(root, "packages/smithers/flows/platform-browser/test/browser/Harness.ts"), "utf8")
    assert.match(harness, /import \{[^}]*\bchromium\b[^}]*\} from "playwright"/)
    assert.match(harness, /chromium\.launchPersistentContext\(/)
  }
  if (browserProbes.has(label)) {
    const cwd = label.slice(2).split(":")[0]
    assert.equal(row.rule, "NodeTest")
    assert.equal(row.cwd, cwd)
    assert.deepEqual(row.runner, ["bun", "test", "browser"])
    assert.ok(
      row.inputs.some((input) =>
        input.pattern === `//${cwd}/browser/**/*.ts` || input.pattern === `//${cwd}/browser/**/*.tsx`
      ),
      "the browser probes must be declared inputs"
    )
    const probe = readFileSync(join(root, cwd, "browser", browserProbes.get(label)), "utf8")
    assert.match(probe, /import \{[^}]*\bchromium\b[^}]*\} from "playwright"/)
    assert.match(probe, /chromium\.launch\(/)
  }
}

test("the durable browser suite has a classified real Chromium runner", async () => {
  const index = await packageIndex()
  const label = durableBrowser
  const declaration = index.targets().find((target) => target.label === label)
  assert.ok(declaration, "the browser durability suite must remain declared")
  const metadata = Target.metadata(declaration.target)
  const row = {
    label,
    rule: metadata.target,
    runner: runnerFor(metadata, index.workspace, "test"),
    inputs: metadata.attrs.data
  }
  assertE2eRunner(row)
  assertE2eRunner(row, "win32")
  const withShell = (shell) => ({ ...row, runner: [shell, ...row.runner.slice(1)] })
  const gitShell = String.raw`C:\Program Files\Git\usr\bin\sh.exe`
  assertE2eRunner(withShell(gitShell), "win32")
  assert.throws(() => assertE2eRunner(withShell(gitShell), "linux"))
  assert.throws(() => assertE2eRunner(withShell("sh.exe"), "win32"))
  assert.throws(() => assertE2eRunner(withShell("sh"), "win32"))
  assert.throws(() => assertE2eRunner(withShell("/usr/bin/sh"), "win32"))
  assert.throws(() => assertE2eRunner(withShell("/bin/bash"), "win32"))
  assert.throws(() => assertE2eRunner(withShell(gitShell.replace("sh.exe", "bash.exe")), "win32"))
  assert.throws(() => assertE2eRunner({ label: "//packages/unknown:browserTest" }), /classify and verify/)
})

for (const label of browserProbes.keys()) {
  test(`${label} has a classified real Chromium runner`, async () => {
    const index = await packageIndex()
    const declaration = index.targets().find((target) => target.label === label)
    assert.ok(declaration, "the browser probe suite must remain declared")
    const metadata = Target.metadata(declaration.target)
    assertE2eRunner({
      label,
      rule: metadata.target,
      cwd: metadata.attrs.cwd,
      runner: runnerFor(metadata, index.workspace, "test"),
      inputs: metadata.attrs.srcs
    })
  })
}

test("TUI checks and both Bun suites track the workspace sources used by typed lint", async () => {
  const index = await packageIndex()
  const targets = new Map(index.targets().map(({ label, target }) => [label, target]))
  const terminal = (name) => Target.metadata(targets.get(`//apps/tui:${name}`))
  const linked = terminal("lint").dependencies.filter((dep) => Target.metadata(dep).target === "Filegroup")
  const roots = linked.map((dep) => Target.metadata(dep).attrs.cwd)
  // Direct, transitive and test-only imports all affect the program.
  for (const cwd of ["packages/smithers", "packages/smithers/ui", "packages/smithers/flows/crypto", "packages/fuzz"]) {
    assert.ok(roots.includes(cwd), cwd)
  }
  for (const name of ["check", "unitTests", "e2eTests"]) {
    const suite = terminal(name)
    for (const dep of linked) {
      assert.ok(suite.dependencies.includes(dep), `${name} must read ${Target.metadata(dep).attrs.cwd}`)
    }
  }
})

test("TUI unit tests declare their workspace fixtures and keep reuse conditional on confinement", async () => {
  const index = await packageIndex()
  const targets = new Map(index.targets().map(({ label, target }) => [label, target]))
  const suite = Target.metadata(targets.get("//apps/tui:unitTests"))
  assert.equal(suite.attrs.cache, undefined)
  for (const path of [
    "//package.json",
    "//bun.lock",
    "//apps/tui/dprint.json",
    "//apps/tui/coverage-roster.json",
    "//apps/tui/package.json",
    "//packages/smithers/scripts/tui-native-helper.mjs",
    "//packages/smithers/test/fixtures/module-layer/flows/fixture/flow.ts",
    "//packages/smithers/agent/src/internal/memory/repo.ts"
  ]) {
    assert.ok(suite.inputs.some((input) => input._tag === "File" && input.path === path), path)
  }
  for (const label of ["//packages/smithers:nativeSources", "//.smithers/flows/review:reviewSources"]) {
    assert.ok(suite.dependencies.includes(targets.get(label)), label)
  }
})

test("the terminal suite runs isolated files and keys both bundle builders and their helper modules", async () => {
  const index = await packageIndex()
  const targets = new Map(index.targets().map(({ label, target }) => [label, target]))
  const suite = Target.metadata(targets.get("//apps/tui:e2eTests"))
  assert.equal(suite.attrs.exclusive, true)
  assert.equal(suite.attrs.cache, undefined)
  assert.deepEqual(runnerFor(suite, index.workspace, "test"), ["bun", "test", "--parallel=4", "./e2e"])
  for (const path of [
    "//apps/tui/package.json",
    "//packages/smithers/package.json",
    "//packages/smithers/LICENSE",
    "//packages/repo-targets/scripts/private-effect-adapters.mjs",
    "//packages/smithers/scripts/build-tui.mjs",
    "//packages/smithers/scripts/build-tui-binaries.mjs",
    "//packages/smithers/scripts/compiled-effect-runtime.mjs",
    "//packages/smithers/scripts/tui-native-editor.mjs",
    "//packages/smithers/scripts/tui-native-helper.mjs",
    "//packages/smithers/scripts/tui-zembed-wasm.mjs"
  ]) {
    assert.ok(suite.inputs.some((input) => input._tag === "File" && input.path === path), path)
  }
  assert.ok(suite.dependencies.includes(targets.get("//packages/smithers:nativeSources")))
})

test("confined suites declare the fixtures, manifests and documentation their cases read", async () => {
  // These paths were denied in Linux CI, forcing a second run without a reusable result.
  const index = await packageIndex()
  const targets = new Map(index.targets().map(({ label, target }) => [label, target]))
  for (const name of ["flows", "flows/engine-store"]) {
    const suite = Target.metadata(targets.get(`//packages/smithers/${name}:test`))
    assert.ok(suite.inputs.some(input => input._tag === "PnpmWorkspace" && input.path === "//pnpm-workspace.yaml"),
      `${name} reads workspace manifests`)
  }
  for (const [name, ...tools] of [["flows/jj", "jj"], ["migrate", "git", "jj"]]) {
    const suite = Target.metadata(targets.get(`//packages/smithers/${name}:test`))
    for (const tool of tools) assert.ok(suite.attrs.tools?.some(bin => bin.name === tool), `${name} starts ${tool}`)
  }
  const harness = Target.metadata(targets.get("//packages/smithers/agent/harness:test"))
  assert.ok(harness.attrs.tools?.some(tool => tool.name === "jj"), "calibration starts jj in a real repository")
  for (const [name, ...files] of [
    ...["lib", "check", "lint", "test"].map((name) => [
      "smithers:" + name, "src/internal/backend/catalog.mvp.json", "src/node/McpClient.vibe", "src/node/NodeDaemon.vibe"
    ]),
    ["smthrs-deprecation:test", "README.md", "docs/notice.md"],
    ["smithers/build:check", "PACKAGE.ts", "infra/PACKAGE.ts", "build-cli/SourceInputs.ts", "//packages/ci/PACKAGE.ts"],
    ["smithers/build:test", "PACKAGE.ts", "infra/PACKAGE.ts", "build-cli/SourceInputs.ts", "//packages/ci/PACKAGE.ts"],
    ["smithers/build/infra:check", "//packages/ci/PACKAGE.ts", "//packages/smithers/build/build-cli/SourceInputs.ts"],
    [
      "smithers/build/infra:suite", "dprint.json", "README.md", "CACHE-TRUST.md",
      "worker/test/fixtures/cas-cobuild.json", "spec/lean/cas_cobuild/check.mjs",
      "spec/lean/cas_cobuild/CasStore.lean", "//packages/ci/bin/smithers-ci.mjs"
    ],
    ["smithers/ui/views:test", "test/fixtures/vibelang-llms.txt"],
    [
      "smithers/agent/harness:test", "README.md", "package.json", "test/calibration/completionClaimCorpus.json",
      "test/fixtures/completionJournals.json", "test/fixtures/narrowingJournals.json", "test/fixtures/r97Journals.json",
      "test/fixtures/wave10Journals.json"
    ],
    [
      "smithers/flows/sandbox:test", "docs/limits.md", "eslint.config.js", "//eslint.invariants.js",
      "//eslint.jsdoc.js", "test/fixtures/retained-job-child.mjs", "//packages/testing/src/ProcessTable.ts"
    ],
    [
      "smithers/migrate:test", "package.json", "//packages/repo-targets/scripts/private-effect-adapters.mjs",
      "//packages/repo-targets/contracts/check-single-effect-version.mjs", "//.smithers/flows/release/pack-release.mjs"
    ],
    ["smithers/flows:test", "//packages/repo-targets/conformance/readWorkspaceInventory.ts"],
    ["smithers/flows/jj:test", "docs/quickstart.md", "//packages/testing/src/ProcessTable.ts"],
    [
      "smithers/flows/engine-store:test", "//packages/repo-targets/contracts/check-test-pins.mjs",
      "//packages/repo-targets/scripts/workspace-packages.mjs", "//packages/smithers/build/targets/test-support/plan.ts",
      "//packages/repo-targets/src/BuildAndCheckTypeScriptPackage.ts"
    ],
    ["smithers/flows/run-store:test", "test/fixtures/artifact-esm.mjs", "test/fixtures/artifact-cjs.cjs"],
    ["smithers/agent/registry:test", "docs/api.md", "eslint.config.js", "//eslint.invariants.js", "//eslint.jsdoc.js"],
    ["smithers/flows/kernel:test", "//packages/smithers/flows/flow/src/Fault.ts"],
    [
      "smithers/agent/std:test", "test/fixtures/webfetch/article.html", "test/fixtures/websearch/exa-success.json",
      "//packages/smithers/flows/test/SpawnSpecifiers.ts"
    ],
    ["smithers/flows/plan-store:test", "//packages/smithers/flows/core/package.json"],
    ["smithers/flows/sync:test", "//.node-version"],
    ["smithers/flows/flow:test", "docs/concepts/suspension-and-replay.md"],
    ["smithers/flows/flow:bunTest", "docs/concepts/suspension-and-replay.md"],
    ["smithers/flows/observability:test", "//packages/smithers/agent/harness/src/internal/cellPrompt.ts"]
  ]) {
    const label = "//packages/" + name
    const target = targets.get(label)
    assert.ok(target, label)
    const suite = Target.metadata(target)
    // Shell.Test has no cwd attribute. Its inputs are relative to the declaring package.
    const cwd = suite.attrs.cwd ?? label.slice(2, label.indexOf(":"))
    const groups = suite.dependencies.map((dep) => Target.metadata(dep)).filter((dep) => dep.target === "Filegroup")
    for (const file of files) {
      const path = file.startsWith("//") ? file.slice(2) : posix.join(cwd, file)
      const declared = [suite, ...groups].some(({ attrs, inputs }) =>
        inputs.some((input) => {
          const local = posix.relative(attrs.cwd ?? cwd, path)
          if (input._tag === "File") return input.path === "//" + path || input.path === local
          return input._tag === "Glob" && !local.startsWith("../") && posix.matchesGlob(local, input.pattern) &&
            !input.exclude.some((exclude) => posix.matchesGlob(local, exclude))
        })
      )
      assert.ok(declared, `${label} must declare ${path}`)
    }
  }
})

test("the CI host-size suite always plans a fresh bundle", async () => {
  const index = await packageIndex()
  const label = "//.smithers/flows:codingHostSize"
  const plan = await PackageExec.plan({
    index,
    verb: "test",
    patterns: [label],
    cacheDirectory: index.workspace.cache.directory
  })
  assert.deepEqual(plan.roots, [label])
  assert.equal(plan.nodes.get(label).cacheable, false, "the host bundle must be measured by a fresh execution")
})

test("inventory distinguishes host eligibility from the machine inspecting CI", () => {
  assert.equal(runnerHost("ubuntu-latest"), "linux")
  assert.equal(runnerHost("macos-15"), "darwin")
  assert.equal(runnerHost("windows-latest"), "win32")
  assert.throws(() => runnerHost("unrecognized"), /Unknown CI runner/)
  assert.equal(targetInvocation("pnpm exec smthrs test '//packages/a:*' --skip-other-hosts").skipOtherHosts, true)
})

test("CI command discovery retains diagnostic options and refuses unknown selection syntax", () => {
  for (const options of ["--jobs 2 --verbose", "--verbose --jobs 2"]) {
    assert.deepEqual(targetInvocation(`pnpm exec smthrs ci '//packages/...' ${options}`), {
      verb: "ci",
      pattern: "//packages/...",
      jobs: 2,
      verbose: true
    })
  }
  assert.deepEqual(targetInvocation("pnpm exec smthrs build '//apps/tui:check' --verbose"), {
    verb: "build",
    pattern: "//apps/tui:check",
    jobs: undefined,
    verbose: true
  })
  assert.deepEqual(
    targetInvocation("pnpm exec smthrs ci '//apps/...' --known-red '.github/ci-known-red.json' --verbose"),
    {
      verb: "ci",
      pattern: "//apps/...",
      jobs: undefined,
      knownRed: ".github/ci-known-red.json",
      verbose: true
    }
  )
  assert.deepEqual(targetInvocation("pnpm exec smthrs test '//a' '//b' --jobs 2 --verbose"), {
    verb: "test",
    pattern: "//a",
    additionalPatterns: ["//b"],
    jobs: 2,
    verbose: true
  })
  assert.deepEqual(
    targetInvocation("pnpm exec smthrs ci '//a' '//b' --jobs 2 --shard ${{ matrix.shard }}/9 --verbose"),
    {
      verb: "ci",
      pattern: "//a",
      additionalPatterns: ["//b"],
      jobs: 2,
      shards: 9,
      verbose: true
    }
  )
  assert.deepEqual(
    targetInvocation(
      "pnpm exec smthrs ci '//a' '//b' --jobs 2 --shard ${{ matrix.shard }}/9 --timings 'packages/repo-targets/ci/timings.json' --verbose"
    ),
    {
      verb: "ci",
      pattern: "//a",
      additionalPatterns: ["//b"],
      jobs: 2,
      shards: 9,
      timings: "packages/repo-targets/ci/timings.json",
      verbose: true
    }
  )
  assert.equal(targetInvocation("node scripts/generate-ci.mjs"), undefined)
  for (
    const options of [
      "--include-exclusive",
      "--jobs",
      "--jobs 0",
      "--jobs 2 --jobs 3",
      "--plan",
      "--known-red",
      "--known-red list.json",
      "--shard 1/9",
      "--shard ${{ matrix.shard }}/0",
      "--shard ${{ matrix.os }}/9",
      "--timings 'packages/repo-targets/ci/timings.json'",
      "--shard ${{ matrix.shard }}/9 --timings 'packages/repo-targets/ci/timings.json'"
    ]
  ) {
    assert.throws(() => targetInvocation(`pnpm exec smthrs test '//packages/...' ${options}`), /Unrecognized CI target/)
  }
  for (
    const options of [
      "--timings 'packages/repo-targets/ci/timings.json'",
      "--shard ${{ matrix.shard }}/9 --timings",
      "--shard ${{ matrix.shard }}/9 --timings timings.json",
      "--shard ${{ matrix.shard }}/9 --timings '../timings.json'",
      "--shard ${{ matrix.shard }}/9 --timings 'a.json' --timings 'b.json'"
    ]
  ) {
    assert.throws(() => targetInvocation(`pnpm exec smthrs ci '//packages/...' ${options}`), /Unrecognized CI target/)
  }
  assert.throws(() => targetInvocation("pnpm exec smthrs test //packages/..."), /Unrecognized CI target/)
})

test("CI inventory plans without building packages or the site", async () => {
  const plan = planned("test", "//packages/repo-targets:ciInventory")
  assert.deepEqual(plan.roots, ["//packages/repo-targets:ciInventory"])
  assert.deepEqual(plan.targets.map((target) => target.label), plan.roots)
  assert.equal(plan.targets[0].cacheable, false, "inventory always executes fresh planner checks")
  assert.deepEqual(
    await plannedInProcess("test", "//packages/repo-targets:ciInventory"),
    plan,
    "the serial CLI host emits the same complete plan as the source executable"
  )
  const planner = createPlanner({ inventoryRoot: root })
  try {
    const enriched = await planner.inventoryPlan("test", plan.roots, root)
    assert.deepEqual(enriched.roots, plan.roots)
    const { attrs, kinds, declaredInputs, target, ...reported } = enriched.targets[0]
    assert.equal(target, "NodeTest")
    assert.deepEqual(kinds, ["test"])
    assert.equal(attrs.cache, false)
    assert.ok(declaredInputs.length > 0)
    assert.deepEqual(reported, plan.targets[0], "the observer cannot change the public plan")
    assert.equal(enriched.targets.length, plan.targets.length)
    assert.deepEqual(await planner.inventoryPlan("test", plan.roots, root), enriched)
    assert.equal(await planner.verifyInventory(), true)
    assert.deepEqual(
      await planner.plan("test", "//packages/repo-targets:ciInventory", root),
      plan,
      "a later request in the same child has no observer metadata"
    )
  } finally {
    await planner.close()
  }
})

test("planning loads workspace declarations in a child without cache or registry credentials", async (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "planner-credentials-")))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const keys = [
    "SMITHERS_CACHE_URL",
    "SMITHERS_CACHE_TOKEN",
    "SMITHERS_CACHE_READ_TOKEN",
    "SMITHERS_CACHE_WRITE_TOKEN",
    "NPM_TOKEN",
    "NODE_AUTH_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN"
  ]
  for (const key of keys) {
    const previous = process.env[key]
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
    process.env[key] = "fixture-credential"
  }
  symlinkSync(join(root, "node_modules"), join(directory, "node_modules"), "dir")
  writeFileSync(join(directory, "package.json"), "{\"name\":\"credential-probe\",\"private\":true}")
  writeFileSync(
    join(directory, "WORKSPACE.ts"),
    `
    import { Smithers as S } from "@smthrs/targets"
    for (const key of ${JSON.stringify(keys)}) {
      if (process.env[key] !== undefined) throw new Error("unexpected credential " + key)
    }
    const packageJson = S.file("//package.json")
    export const Workspace = S.Workspace("credential-probe", {
      repository: "git+https://example.invalid/credential-probe.git",
      cache: S.Cache({ directory: ".flows" }),
      runtime: S.Runtime.Node({ version: "26" }),
      packageManager: S.PackageManager.Yarn({ manifest: packageJson, lockfile: S.file("//yarn.lock") }),
      nodeModules: S.Npm.NodeModules({ packageJson })
    })
  `
  )
  writeFileSync(join(directory, "yarn.lock"), "")
  writeFileSync(
    join(directory, "PACKAGE.ts"),
    `
    import { Smithers as S } from "@smthrs/targets"
    export const Package = S.Package({ targets: { check: S.Shell.Test({ shell: "true", data: [S.file("note.txt")] }) } })
  `
  )
  const input = join(directory, "note.txt")
  writeFileSync(input, "initial")
  assert.deepEqual(planned("test", "//:check", directory).roots, ["//:check"])
  assert.deepEqual((await plannedInProcess("test", "//:check", directory)).roots, ["//:check"])

  const batch = createPlanner({ inventoryRoot: directory })
  t.after(() => batch.close())
  const full = await batch.plan("ci", ["//:check"], directory)
  const compact = await batch.inventoryPlan("ci", ["//:check"], directory)
  assert.deepEqual(compact.roots, full.roots)
  assert.equal(full.targets.length, 1)
  const originalTarget = full.targets[0]
  assert.ok(originalTarget.keyMaterial && originalTarget.declaredInputs.some((input) => input.files.length))
  assert.deepEqual(
    compact.targets,
    full.targets.map(({ label, target, kinds, attrs, keyPreview, cacheable, declaredInputs }) => ({
      label,
      target,
      kinds,
      attrs,
      keyPreview,
      cacheable,
      declaredInputs: declaredInputs.map(({ declaration }) => ({ declaration }))
    }))
  )
  assert.equal(await batch.verifyInventory(), true)
  const plan = () => batch.inventoryPlan("test", ["//:check"], directory)
  assert.deepEqual((await plan()).roots, ["//:check"])
  assert.equal(await batch.verifyInventory(), true)
  // Alternate spellings of the same root must also keep one declaration
  // snapshot. Use a dot segment so every platform exercises this case.
  const alias = directory + sep + "."
  const viaAlias = createPlanner({ inventoryRoot: alias })
  t.after(() => viaAlias.close())
  const aliasPlan = () => viaAlias.inventoryPlan("test", ["//:check"], alias)
  const original = await plan()
  assert.deepEqual(await aliasPlan(), original)
  writeFileSync(input, "changed")
  assert.notEqual((await plan()).targets[0].key, original.targets[0].key, "each selection hashes current input bytes")
  writeFileSync(input, "initial")
  const declaration = join(directory, "PACKAGE.ts")
  writeFileSync(declaration, readFileSync(declaration, "utf8").replace('shell: "true"', 'shell: "false"'))
  assert.deepEqual(await plan(), original, "the batch must keep its original declarations")
  assert.deepEqual(await aliasPlan(), original, "the canonical root must keep the same batch snapshot")
  await assert.rejects(viaAlias.verifyInventory(), /declarations changed during CI inventory/)
  await assert.rejects(batch.verifyInventory(), /declarations changed during CI inventory/)
  assert.notDeepEqual(await plan(), original, "the next worker must open the new declarations")
})

// Windows ends a process on SIGTERM without running its handler. Exercise
// that exit path on every host, plus real catchable signals where supported.
const catchable = process.platform !== "win32"
for (const blockFirst of catchable ? [true, false] : [true]) {
  const name = blockFirst
    ? "CI planning releases the grace timer when SIGTERM ends a blocked child"
    : "CI planning hard-kills a child that ignores SIGTERM and blocks synchronously"
  test(name, { timeout: 30_000 }, async (t) => {
    const child = spawn(process.execPath, [
      "--input-type=module",
      "--eval",
      `
      const block = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
      const blockFirst = process.argv[1] === "block"
      if (!blockFirst) process.on("SIGTERM", () => process.send("ignored", block))
      process.on("message", () => {
        process.send("planning", blockFirst ? block : undefined)
      })
      process.send("ready")
    `,
      blockFirst ? "block" : "ignore"
    ], { env: plannerEnvironment(), stdio: ["ignore", "ignore", "inherit", "ipc"] })
    t.after(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const exited = once(child, "exit")
      child.kill("SIGKILL")
      await exited
    })
    assert.equal((await once(child, "message"))[0], "ready")
    const timers = new Map()
    const result = requestPlan(child, { verb: "test", pattern: "//:stubborn" }, {
      setTimer: (callback, ms) => {
        timers.set(ms, callback)
        return ms
      },
      clearTimer: (timer) => {
        timers.delete(timer)
      }
    })
    const rejected = assert.rejects(result, /Planning test \/\/:stubborn timed out after 120000ms/)
    assert.equal((await once(child, "message"))[0], "planning")
    const exited = once(child, "exit")
    const ignored = blockFirst ? undefined : once(child, "message")
    timers.get(120_000)()
    assert.ok(timers.has(1_000), "a separate grace timer must enforce SIGKILL")
    if (ignored) {
      assert.equal((await ignored)[0], "ignored", "SIGTERM reaches the real child first")
      timers.get(1_000)()
      assert.deepEqual(await exited, [null, "SIGKILL"])
    } else {
      assert.deepEqual(await exited, [null, "SIGTERM"])
    }
    await rejected
    assert.equal(timers.size, 0, "completion releases both timers")
  })
}

test("CI planning cancels the hard deadline after SIGTERM completion", { timeout: 30_000 }, async (t) => {
  const child = spawn(process.execPath, [
    "--input-type=module",
    "--eval",
    `
    process.on("SIGTERM", () => process.send({ type: "plan", value: null }))
    process.on("message", () => process.send("planning"))
    process.send("ready")
  `
  ], { env: plannerEnvironment(), stdio: ["ignore", "ignore", "inherit", "ipc"] })
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, "exit")
    child.kill("SIGKILL")
    await exited
  })
  assert.equal((await once(child, "message"))[0], "ready")
  const timers = new Map()
  const result = requestPlan(child, { verb: "lint", pattern: "//:cooperative" }, {
    setTimer: (callback, ms) => {
      timers.set(ms, callback)
      return ms
    },
    clearTimer: (timer) => {
      timers.delete(timer)
    }
  })
  const rejected = assert.rejects(result, /timed out after 120000ms/)
  assert.equal((await once(child, "message"))[0], "planning")
  timers.get(120_000)()
  await rejected
  assert.equal(timers.size, 0, "completion clears the grace timer")
  if (catchable) {
    assert.equal(child.signalCode, null, "cooperative completion does not need SIGKILL")
    assert.equal(child.exitCode, null, "the child replied without exiting")
  } else {
    assert.equal(child.signalCode, "SIGTERM", "Windows terminates the child before it can reply")
  }
})

test("release smoke retains packing, fresh execution and its measured Exec deadline", async () => {
  const index = await packageIndex()
  const plan = await PackageExec.plan({
    index,
    verb: "test",
    patterns: ["//.smithers/flows:releaseSmoke"],
    cacheDirectory: index.workspace.cache.directory
  })
  const smoke = plan.nodes.get("//.smithers/flows:releaseSmoke")
  assert.ok(smoke)
  const declaration = index.targets().find((target) => target.label === smoke.label)
  assert.ok(declaration)
  const call = Target.plan(declaration.target, smoke.attrs).ast
  assert.equal(call._tag, "ActionCall", "the smoke plans its actual Exec invocation")
  assert.equal(call.action, "smithers-build/exec")
  assert.equal(
    Exec.Payload.make(call.payload).timeoutMs,
    1_800_000,
    "the inner Exec must receive the declared 30m bound, not its 10m default"
  )
  assert.equal(smoke.timeoutMs, 1_800_000, "the outer executor must honor the 30m deadline too")
  assert.equal(smoke.cacheable, false, "a successful receipt never substitutes for a fresh smoke")
  assert.ok(
    smoke.dependencies.includes("//.smithers/flows:releasePack"),
    "source qualification still rebuilds candidate bytes"
  )
})

/**
 * Where the resolved inventory is written: the operator's SMITHERS_CI_INVENTORY,
 * else a file in a fresh private directory. A predictable name under a shared
 * tmpdir() lets another local user pre-plant a symlink the write follows.
 * The default directory is removed once every assertion passes and kept on a
 * failure, so the logged path is there to read when it matters.
 */
const inventoryArtifact = (environment = process.env) =>
  environment.SMITHERS_CI_INVENTORY ?? join(mkdtempSync(join(tmpdir(), "smithers-ci-inventory-")), "inventory.json")

test("the default inventory artifact lives in a fresh private directory", () => {
  const first = inventoryArtifact({})
  const second = inventoryArtifact({})
  try {
    assert.notEqual(dirname(first), dirname(second))
    assert.ok(!existsSync(first), "the artifact path is new, so nothing pre-planted sits there")
    if (process.platform !== "win32") assert.equal(statSync(dirname(first)).mode & 0o777, 0o700)
    assert.equal(inventoryArtifact({ SMITHERS_CI_INVENTORY: "chosen.json" }), "chosen.json")
  } finally {
    rmSync(dirname(first), { recursive: true, force: true })
    rmSync(dirname(second), { recursive: true, force: true })
  }
})

test("required CI resolves package, app, script and evaluation suites to real runners", async () => {
  const inventory = await resolveInventory()
  const artifact = inventoryArtifact()
  writeFileSync(artifact, `${JSON.stringify(inventory, null, 2)}\n`)
  console.log(`Resolved CI inventory: ${artifact}`)
  assert.deepEqual(inventory.selectionErrors, [], "every required command must successfully plan")
  // Every emitted command above went through the public CLI. Enumerate the
  // eligible declarations independently: ownership needs roots, not another
  // full graph's executable identities and input hashes.
  const shardIndex = await packageIndex()
  const resolver = RepoResolution.resolver(shardIndex, process.env)
  const declarations = await Promise.all(
    shardIndex.resolve("//packages/...").map(async (row) => ({
      row,
      kinds: await RepoResolution.effectiveKinds(resolver, row.target)
    }))
  )
  for (const [lane, platform, required, kinds] of [
    ["test", "ubuntu-latest", true, ["lint", "build", "test", "docs"]],
    ["packages-platform", "macos-latest", false, ["test"]],
    ["packages-platform", "windows-latest", false, ["test"]]
  ]) {
    const aggregateRoots = declarations.filter(({ row, kinds: declaredKinds }) =>
      kinds.some((verb) =>
        declaredKinds.includes(verb) &&
        !PackageExec.wildcardOmits(row.target, {
          verb,
          unattended: lane === "test",
          platform: runnerHost(platform),
          artifactRun: shardIndex.factory?.factory.lifecycle?.tests.artifact.run
        })
      )
    ).map(({ row }) => row.label)
    const owners = new Map()
    for (
      const row of inventory.rows.filter((row) =>
        row.required === required && row.selectedRoot && row.platform === platform &&
        (row.job === lane || row.job.startsWith(`${lane}-`))
      )
    ) {
      if (!owners.has(row.label)) owners.set(row.label, new Set())
      owners.get(row.label).add(row.job)
    }
    assert.deepEqual(
      [...owners.keys()].sort(),
      aggregateRoots.sort(),
      `${lane} shards must cover every eligible declaration`
    )
    for (const [label, jobs] of owners) assert.equal(jobs.size, 1, `${label} is selected by multiple ${lane} shards`)
  }
  const selected = (label, job) =>
    inventory.rows.filter((row) =>
      row.label === label &&
      (row.job === job || (job === "test" && row.job.startsWith("test-"))) && row.required &&
      row.selectedRoot
    )
  for (
    const [label, job] of [
      ["//apps/tui:check", "apps-e2e"],
      ["//apps/tui:unitTests", "apps-e2e"],
      ["//apps/tui:e2eTests", "apps-e2e"],
      ["//.smithers/flows/review:unitTests", "repository"],
      ["//apps/bug-worker:unitTests", "repository"],
      ["//.smithers/flows/review:check", "repository"],
      ["//.smithers/flows/review:checkTests", "repository"],
      ["//apps/bug-worker:check", "repository"],
      ["//packages/smithers/agent/regression:test", "repository"],
      ["//evals/authoring:test", "repository"],
      ["//packages/smithers/agent/regression:check", "repository"],
      ["//evals/authoring:check", "repository"],
      ["//packages/smithers/agent/harness/benchmarks/swebench:check", "repository"],
      ["//.smithers/flows/review/seeded-bugs:suite", "repository"],
      ["//.smithers/flows/review/seeded-bugs:test", "repository"],
      ["//.smithers/flows/review/seeded-bugs:check", "repository"],
      ["//packages/repo-targets:ciInventory", "test"],
      ["//.smithers/flows:mutationGate", "scripts"],
      ["//.smithers/flows:benchmarkGate", "scripts"],
      ["//.smithers/flows:campaignVerifiers", "scripts"],
      ["//.smithers/flows:signalCampaign", "scripts"],
      ["//.smithers/flows:checkRunner", "scripts"],
      ["//packages/repo-targets:webBundleContract", "browser"],
      [durableBrowser, "test"],
      ...[...browserProbes.keys()].map((label) => [label, "test"]),
      ["//packages/smithers/gateway:test", "test"],
      ["//packages/smithers/flows/jj:test", "test"]
    ]
  ) assert.ok(selected(label, job).length, `${label} must be a required root of ${job}`)
  const inventoryRunner = selected("//packages/repo-targets:ciInventory", "test")[0].runner
  assert.equal(basename(inventoryRunner[0]), "node")
  assert.deepEqual(inventoryRunner.slice(1), [
    "--import=vibelang/register",
    "--test",
    "packages/repo-targets/contracts/ci-inventory.test.mjs",
    "packages/repo-targets/contracts/ci-terminal-media.test.mjs"
  ])
  // Host eligibility follows each runner. Compare action keys on the same
  // inspecting machine and checkout, never as remote cache receipts.
  // A matching label alone could hide a different runner or different inputs.
  const packageTests = inventory.rows.filter((row) =>
    /^packages-platform(?:-\d+)?$/.test(row.job) && row.selectedRoot
  )
  assert.ok(new Set(packageTests.map((row) => row.label)).size > 100, "the complete package test graph must resolve")
  for (const row of packageTests) {
    assert.ok(!row.required && ["macos-latest", "windows-latest"].includes(row.platform))
    const owners = selected(row.label, "test")
    assert.equal(owners.length, 1, `${row.label} must have one required workspace owner`)
    assert.ok(row.actionKey, `${row.label} has no action key`)
    assert.equal(owners[0].actionKey, row.actionKey, `${row.label} would execute a different action`)
  }
  assert.deepEqual(
    inventory.rows.filter((row) => row.job === "e2e-faults"),
    [],
    "ordinary CI must not run the nightly fault matrix"
  )
  const native = selected("//packages/smithers/flows/jj-wasm:cargoTest", "rust")
  assert.equal(native.length, 1)
  // The planner records the resolved host executable even for a Linux workflow.
  assert.equal(basename(native[0].runner[0]), process.platform === "win32" ? "cargo.exe" : "cargo")
  assert.deepEqual(native[0].runner.slice(1), ["test", "-p", "flows-jj", "--locked"])
  assert.equal(native[0].cwd, ".")
  assert.ok(native[0].inputs.some((input) => input.path === "//Cargo.lock"))
  const nodeRelease = readFileSync(join(root, ".node-version"), "utf8").trim()
  const jobs = allCiJobs()
  for (const row of inventory.rows) {
    if (jobs[row.job].steps.some((step) => step.with?.["node-version-file"] === ".node-version")) {
      assert.ok(row.runtimes.includes(`Node ${nodeRelease}`), row.job + " must report the pinned Node release")
    }
    assertE2eRunner(row, process.platform)
    if (/unitTests$/.test(row.label)) {
      // Each unit step must name and execute a unit runner, never claim
      // browser coverage.
      assert.doesNotMatch(row.step, /e2e|end.to.end/i)
      if (row.job === "apps-e2e") assert.equal(row.label, "//apps/tui:unitTests")
    }
    if (row.label === "//apps/tui:e2eTests") {
      // The terminal tier types raw keys into the production entry inside a private tmux server.
      assert.equal(row.rule, "NodeTest")
      assert.deepEqual(row.runner, ["bun", "test", "--parallel=4", "./e2e"])
      const driver = readFileSync(join(root, row.cwd, "e2e/tmux.ts"), "utf8")
      assert.match(driver, /process\.env\.TMUX_BIN \?\? "tmux"/)
      assert.match(driver, /spawnSync\(binary\(\), \["-S", this\.socket/)
      const fixture = readFileSync(join(root, row.cwd, "e2e/tui-fixture.ts"), "utf8")
      assert.match(fixture, /await Tui\.start\(options\)/)
      assert.match(fixture, /openTerminal\(\{[^}]*command: `\$\{bunCommand\} \$\{join\(app, "src", "main\.tsx"\)\}/)
      const startup = readFileSync(join(root, row.cwd, "e2e/tui.test.ts"), "utf8")
      assert.match(startup, /names no mode by default/)
    }
    // General NodeTest/Vitest runners must never opt into unverified `cache: true`.
    // On hosts with declared-input confinement (CacheEvidence), `cacheable` may be
    // true because the runner stores a result only after proving no undeclared reads.
    if (["NodeTest", "Vitest"].includes(row.rule)) {
      assert.notEqual(row.declaredCache, true, `${row.label}: review all effective inputs before enabling result reuse`)
    }
  }
  for (const app of ["bug-worker"]) {
    assert.match(readFileSync(join(root, `apps/${app}/PACKAGE.ts`), "utf8"), /Coverage policy: assertion-only/)
  }
  assert.match(readFileSync(join(root, ".smithers/flows/review/PACKAGE.ts"), "utf8"), /Coverage policy: assertion-only/)
  if (process.env.SMITHERS_CI_INVENTORY === undefined) rmSync(dirname(artifact), { recursive: true, force: true })
})

test("nightly faults resolve through the public CLI to every declared serial runner", async () => {
  const workflow = workflowJobs(".github/workflows/reliability.yml")
  const commands = workflow["e2e-faults"].steps.map((step) => step.run).filter((run) =>
    run?.includes("//packages/...:faults")
  )
  assert.equal(commands.length, 1)
  const invocation = targetInvocation(commands[0])
  assert.equal(invocation.verb, "test")
  assert.equal(invocation.pattern, "//packages/...:faults")
  assert.equal(invocation.jobs, 1)
  assert.equal(invocation.knownRed, undefined)
  const plan = planned(invocation.verb, invocation.pattern)
  assert.ok(plan.roots.length >= 3, "the complete library and production fault matrix must resolve")
  const index = await packageIndex()
  const native = await PackageExec.plan({
    index,
    verb: invocation.verb,
    patterns: [invocation.pattern, ...(invocation.additionalPatterns ?? [])],
    cacheDirectory: index.workspace.cache.directory
  })
  for (const label of plan.roots) {
    const node = native.nodes.get(label)
    assert.equal(node.target, "Vitest", label)
    assert.ok(runnerFor(node, index.workspace, invocation.verb).includes("vitest.faults.config.ts"), label)
    const inputs = [
      ...(node.attrs.srcs ?? []),
      ...(node.attrs.sources ?? []),
      ...(node.attrs.tests ?? []),
      ...(node.attrs.data ?? [])
    ]
    assert.ok(inputs.some((input) => input.pattern?.includes("test/faults/")), label)
  }
})

test("public project copy keeps the support contract out of the short description", () => {
  const description =
    "Smithers maintains your codebase. It turns issues into tested changes for you to review. Flows beside your code define how."
  const project = JSON.parse(readFileSync(join(root, "apps/site/src/data/project.json"), "utf8"))
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  assert.equal(project.description, description)
  assert.equal(manifest.description, description)
  for (const text of [project.description, manifest.description]) {
    assert.doesNotMatch(
      text,
      /\breviewed\b|ready to merge/i,
      "the public description never says a change was reviewed or is ready to merge for the user"
    )
  }
  assert.deepEqual(project.support, {
    summary: "Smithers needs Node.js 22.19 or later. The release candidate is certified on Linux with Node 26.15.1. On Node 26, use 26.15.1 or later for the JSON parser security fix."
  })
  const readme = readFileSync(join(root, "README.md"), "utf8")
  const docs = readFileSync(join(root, "apps/site/docs/installation.mdx"), "utf8")
  assert.ok(readme.includes(`\n\n${description}\n\n`))
  assert.doesNotMatch(readme, /\u2014/)
  assert.equal(
    docs.match(/generated:project-description start[^\n]*\n\n([\s\S]*?)\n\n\{\/\* generated:project-description end/)
      ?.[1],
    description
  )
  const readmeSupport = readme.match(/(?:^|\n)## Supported platforms\n\n([\s\S]*?)(?=\n## |$)/)?.[1]
  assert.equal(typeof readmeSupport, "string", "README must have a dedicated support section")
  assert.match(
    readmeSupport,
    /needs Node\.js 22\.19 or later\. The release candidate is certified on Linux with Node 26\.15\.1\./
  )
  assert.match(readmeSupport, /\[support matrix\]\(https:\/\/smithers\.sh\/docs\/reference\/support-matrix\/\)/)
})

// Read workflow semantics through the same YAML parser as release rehearsal.
// Generated CI quotes keys and values; the hand-written release workflow need not.
const workflowJobs = (workflow) => {
  const { jobs } = parseWorkflow(readFileSync(join(root, workflow), "utf8"))
  assert.ok(jobs && Object.keys(jobs).length > 0, workflow + " must declare jobs")
  return jobs
}

test("every CI job and the release publish job bound their runtime below GitHub's six-hour default", () => {
  const jobs = [...Object.entries(allCiJobs()), [
    "release.publish",
    workflowJobs(".github/workflows/release.yml").publish
  ]]
  for (const [id, job] of jobs) {
    const timeout = job["timeout-minutes"]
    assert.ok(
      Number.isInteger(timeout) && timeout > 0 && timeout < 360,
      id + " must declare a positive timeout-minutes below the six-hour default"
    )
  }
})

test("jobs that install the workspace restore the pnpm store", () => {
  for (const [id, job] of Object.entries(allCiJobs())) {
    if (job.steps.some((step) => step.run?.includes("pnpm install --frozen-lockfile"))) {
      const setup = job.steps.find((step) => step.uses?.startsWith("actions/setup-node@"))
      assert.ok(setup, id + " must set up Node before installing the workspace")
      assert.equal(setup.with?.["node-version-file"], ".node-version", id + " must use the pinned Node release")
      assert.equal(setup.with?.cache, "pnpm", id + " installs the workspace from a cold store")
    }
  }
})

test("the root TypeScript project owns declarations, not package source or fixtures", () => {
  const { include } = JSON.parse(readFileSync(join(root, "tsconfig.json"), "utf8"))
  for (
    const entry of [
      ".smithers/flows/PACKAGE.ts",
      "packages/*/PACKAGE.ts",
      "packages/*/*/PACKAGE.ts",
      "packages/*/*/*/PACKAGE.ts"
    ]
  ) {
    assert.ok(include.includes(entry), `tsconfig.json include omits ${entry}`)
  }
  assert.ok(
    include.every((entry) => !entry.includes("/src/") && !entry.includes("/test/") && !entry.includes("/examples/")),
    "package source, test fixtures, and examples must use their owning TypeScript projects"
  )
})

test("CI discovery preserves a generated results path and rejects repeated flags", () => {
  const run =
    `pnpm exec smthrs test '//.smithers/flows:packageDocs' --results-file "$RUNNER_TEMP/smthrs-results/$GITHUB_ACTION.json" --verbose`
  assert.deepEqual(targetInvocation(run), {
    verb: "test",
    pattern: "//.smithers/flows:packageDocs",
    jobs: undefined,
    verbose: true,
    resultsFile: "$RUNNER_TEMP/smthrs-results/$GITHUB_ACTION.json"
  })
  assert.throws(() => targetInvocation(`${run} --results-file "other"`), /Unrecognized CI target option/)
})

test("the published documentation gate resolves through the public CLI with matching metadata", async () => {
  const index = await packageIndex()
  const metadata = await PackageExec.plan({
    index,
    verb: "test",
    patterns: ["//.smithers/flows:packageDocs"],
    cacheDirectory: index.workspace.cache.directory
  })
  const cli = planned("test", "//.smithers/flows:packageDocs")
  const target = cli.targets.find(({ label }) => label === "//.smithers/flows:packageDocs")
  const node = metadata.nodes.get("//.smithers/flows:packageDocs")
  assert.ok(target)
  assert.ok(node)
  assert.equal(target.key ?? target.keyPreview, node.key ?? node.keyPreview)
  const runner = runnerFor(node, index.workspace)
  assert.deepEqual(runner.slice(1), [
    "--import=vibelang/register",
    "--test",
    "docs-sync/package-docs-redirect.test.mjs",
    "docs-sync/flow.test.ts"
  ])
  assert.equal(node.attrs.cache, false)
})
test("ci planner entry point through a symlink services its IPC request", async (t) => {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "planner-entry-point-")))
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  const alias = join(temporary, "symlink to contracts")
  symlinkSync(import.meta.dirname, alias, "dir")
  const child = fork(join(alias, "ci-planner.mjs"), ["--worker"], {
    execArgv: [`--import=${import.meta.resolve("vibelang/register")}`],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: plannerEnvironment()
  })
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const done = once(child, "exit")
    child.kill("SIGKILL")
    await done
  })
  await assert.rejects(
    requestPlan(child, {
      verb: "test",
      pattern: "//:nonexistent",
      workspace: join(temporary, "missing")
    }, { timeoutMs: 60_000 }),
    (error) => {
      assert.doesNotMatch(error.message, /timed out|Planner exited/)
      return true
    }
  )
})
