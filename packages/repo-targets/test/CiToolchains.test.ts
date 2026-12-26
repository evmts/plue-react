import * as CiToolchain from "@smthrs/targets/CiToolchain"
import { type Attrs as GithubCiAttrs, render } from "@smthrs/targets/GithubCiGen"
import * as Target from "@smthrs/targets/Target"
import * as Verb from "@smthrs/targets/Verb"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import * as Yaml from "yaml"
import { packageShards, shardJobId, shardStep, workspaceStep } from "../ci/shards.ts"
import {
  buildCiToolchain,
  CONSERVATIVE_CAPABILITIES,
  deriveJobToolchain,
  resolveToolchainRequirements,
  type TargetIndexRow,
  type ToolchainCatalog,
  type ToolchainStep
} from "../ci/toolchains.ts"
import { packageManager } from "./toolchain.ts"

const sampleTools: ToolchainCatalog = {
  node: CiToolchain.Node({ versionFile: ".node-version", npmRelease: "11.16.0" }),
  bun: CiToolchain.Bun({ release: "1.4.1" }),
  jj: CiToolchain.Jj({ release: "0.39.0" }),
  ripgrep: CiToolchain.Ripgrep({ release: "14.1.1" }),
  go: CiToolchain.Go({ release: "1.26.8" }),
  zig: CiToolchain.Zig({ release: "0.17.1" }),
  foundry: CiToolchain.Foundry({ release: "v1.8.1" }),
  postgres: CiToolchain.Postgres({ release: "18" }),
  docker: CiToolchain.Docker({ imageStore: "containerd", registryMirrors: ["https://mirror.gcr.io"] }),
  nativeFilesystem: [{
    package: "smithers-ffi",
    binary: "smithers-jj-export",
    toolchain: "1.98.0",
    environment: "SMITHERS_WORKSPACE_JJ_EXPORT_BINARY",
    platforms: ["linux", "darwin", "win32"]
  }],
  playwrightCwd: "packages/smithers/ui"
}

interface RenderedStep {
  readonly name?: string
  readonly uses?: string
  readonly run?: string
  readonly with?: Readonly<Record<string, unknown>>
}

interface RenderedJob {
  readonly "runs-on"?: string
  readonly "timeout-minutes"?: number
  readonly "continue-on-error"?: unknown
  readonly strategy?: {
    readonly "fail-fast"?: boolean
    readonly matrix?: {
      readonly os?: ReadonlyArray<string>
      readonly include?: ReadonlyArray<{ readonly os: string; readonly advisory: boolean }>
      readonly shard?: ReadonlyArray<number>
    }
  }
  readonly steps: ReadonlyArray<RenderedStep>
}

const hasStep = (job: RenderedJob, name: string): boolean => job.steps.some((step) => step.name === name)
const stepRun = (job: RenderedJob, name: string): string => job.steps.find((step) => step.name === name)?.run ?? ""
const hasAction = (job: RenderedJob, prefix: string): boolean =>
  job.steps.some((step) => step.uses?.startsWith(prefix) === true)

describe("resolveToolchainRequirements pattern and structural derivation", () => {
  const syntheticRows: ReadonlyArray<TargetIndexRow> = [
    {
      label: "//packages/errors:lib",
      package: "packages/errors",
      name: "lib",
      rule: "TsBuild",
      kinds: ["build"],
      inputs: [{ kind: "file", path: "packages/errors/src/index.ts" }],
      dependencies: []
    },
    {
      label: "//packages/errors:test",
      package: "packages/errors",
      name: "test",
      rule: "Vitest",
      kinds: ["test"],
      inputs: [{ kind: "file", path: "packages/errors/test/index.test.ts" }],
      dependencies: ["//packages/errors:lib"]
    },
    {
      label: "//packages/errors:exclusiveCheck",
      package: "packages/errors",
      name: "exclusiveCheck",
      rule: "NodeTest",
      kinds: ["test"],
      exclusive: true,
      inputs: [{ kind: "file", path: "packages/smithers/flows/database/scripts/test-matrix.mjs" }],
      dependencies: []
    },
    {
      label: "//packages/errors:fmt",
      package: "packages/errors",
      name: "fmt",
      rule: "Dprint",
      kinds: ["lint"],
      inputs: [{ kind: "git-diff" }]
    },
    {
      label: "//packages/rpc:test",
      package: "packages/rpc",
      name: "test",
      rule: "BunSuite",
      kinds: ["test"],
      inputs: [
        { kind: "git-diff" },
        { kind: "glob", pattern: "packages/rpc/test/**/*.browser.test.tsx" },
        { kind: "file", path: "packages/smithers/build/build-cli/scripts/fetch-zig.mjs" }
      ],
      dependencies: ["//packages/errors:lib", "//packages/rpc:service"]
    },
    {
      label: "//packages/rpc:service",
      package: "packages/rpc",
      name: "service",
      rule: "Docker.Service",
      kinds: ["run"],
      dependencies: ["//packages/errors:lib"]
    },
    {
      label: "//packages/rpc:bunTest",
      package: "packages/rpc",
      name: "bunTest",
      rule: "NodeTest",
      kinds: ["test"],
      inputs: [{ kind: "file", path: "packages/rpc/scripts/run-bun-tests.mjs" }]
    },
    {
      label: "//packages/rpc:bunCoverageHelper",
      package: "packages/rpc",
      name: "bunCoverageHelper",
      rule: "NodeTest",
      kinds: ["test"],
      inputs: [{ kind: "file", path: "packages/repo-targets/bun-coverage/run.mjs" }]
    },
    {
      label: "//packages/rpc:browserConfigTest",
      package: "packages/rpc",
      name: "browserConfigTest",
      rule: "Vitest",
      kinds: ["test"],
      inputs: [{ kind: "file", path: "packages/rpc/vitest.browser.config.ts" }]
    },
    {
      label: "//packages/rpc:zigFixtureTest",
      package: "packages/rpc",
      name: "zigFixtureTest",
      rule: "Vitest",
      kinds: ["test"],
      inputs: [{ kind: "glob", pattern: "packages/ci/test/fixtures/closure-zig/**" }]
    },
    {
      label: "//packages/rpc:observeBuild",
      package: "packages/rpc",
      name: "observeBuild",
      rule: "Shell.Build",
      kinds: ["build"],
      inputs: [{ kind: "file", path: "packages/smithers/build/build-cli/scripts/build-observe.mjs" }]
    },
    {
      label: "//packages/rpc/sub:cargoTest",
      package: "packages/rpc/sub",
      name: "cargoTest",
      rule: "Cargo.Test",
      kinds: ["test"]
    },
    {
      label: "//packages/rpc-other:test",
      package: "packages/rpc-other",
      name: "test",
      rule: "NodeTest",
      kinds: ["test"]
    },
    {
      label: "//packages/rpc:minimalTest",
      package: "packages/rpc",
      name: "minimalTest",
      rule: "NodeTest",
      kinds: ["test"]
    }
  ]

  it("resolves exact, package, bare-package, recursive, and recursive-target patterns with transitive closure", () => {
    const bare = resolveToolchainRequirements(
      [{ verb: Verb.Test, pattern: "//packages/errors" }],
      { rows: syntheticRows, linuxConfinement: false }
    )
    expect(bare.fallbackReasons).toEqual([])
    expect(bare.selectedLabels).toEqual(["//packages/errors:test"])
    expect(bare.closedLabels).toEqual(["//packages/errors:lib", "//packages/errors:test"])
    expect(bare.capabilities).toEqual({
      bun: false,
      nativeFilesystem: false,
      jj: false,
      ripgrep: false,
      go: false,
      zig: false,
      foundry: false,
      postgres: false,
      docker: false,
      rust: false,
      playwright: [],
      apt: []
    })

    // Exact label selects exclusive target and inspects its test-matrix.mjs input.
    const exactExclusive = resolveToolchainRequirements(
      [{ verb: Verb.Test, pattern: "//packages/errors:exclusiveCheck" }],
      { rows: syntheticRows, linuxConfinement: false }
    )
    expect(exactExclusive.fallbackReasons).toEqual([])
    expect(exactExclusive.selectedLabels).toEqual(["//packages/errors:exclusiveCheck"])
    expect(exactExclusive.capabilities.postgres).toBe(true)

    // Recursive-target (`//...:fmt` and `//packages/errors/...:exclusiveCheck`) selects across packages without matching prefix siblings.
    const recursiveNamed = resolveToolchainRequirements(
      [
        { verb: Verb.Lint, pattern: "//...:fmt" },
        { verb: Verb.Test, pattern: "//packages/errors/...:exclusiveCheck" }
      ],
      { rows: syntheticRows, linuxConfinement: false }
    )
    expect(recursiveNamed.fallbackReasons).toEqual([])
    expect(recursiveNamed.selectedLabels).toEqual(["//packages/errors:exclusiveCheck", "//packages/errors:fmt"])

    // Recursive-all over `//packages/errors/...` excludes `exclusive: true` targets.
    const recursiveExclusiveSkipped = resolveToolchainRequirements(
      [{ verb: Verb.Test, pattern: "//packages/errors/..." }],
      { rows: syntheticRows, linuxConfinement: false }
    )
    expect(recursiveExclusiveSkipped.fallbackReasons).toEqual([])
    expect(recursiveExclusiveSkipped.selectedLabels).toEqual(["//packages/errors:test"])
    expect(recursiveExclusiveSkipped.capabilities.postgres).toBe(false)

    // Recursive-all over `//packages/rpc/...` includes `packages/rpc` and `packages/rpc/sub` but NOT `packages/rpc-other`.
    const recursiveSubtree = resolveToolchainRequirements(
      [{ verb: Verb.Test, pattern: "//packages/rpc/..." }],
      { rows: syntheticRows, linuxConfinement: false }
    )
    expect(recursiveSubtree.fallbackReasons).toEqual([])
    expect(recursiveSubtree.selectedLabels).not.toContain("//packages/rpc-other:test")
    expect(recursiveSubtree.selectedLabels).toContain("//packages/rpc/sub:cargoTest")
    expect(recursiveSubtree.capabilities).toEqual({
      bun: true,
      nativeFilesystem: false,
      jj: false,
      ripgrep: false,
      go: false,
      zig: true,
      foundry: false,
      postgres: false,
      docker: true,
      rust: true,
      playwright: ["chromium"],
      apt: []
    })

    // Global `//...` with `build` verb picks up build-observe.mjs input and structural TsBuild.
    const allBuild = resolveToolchainRequirements(
      [{ verb: Verb.Build, pattern: "//..." }],
      { rows: syntheticRows, linuxConfinement: false }
    )
    expect(allBuild.fallbackReasons).toEqual([])
    expect(allBuild.capabilities.zig).toBe(true)
    expect(allBuild.capabilities.bun).toBe(false)

    // Individual input signals: bunTest name, bun-coverage input, vitest.browser.config.ts, closure-zig, omitted inputs.
    const bunByName = resolveToolchainRequirements(
      [{
        verb: Verb.Test,
        pattern: "//packages/rpc:bunTest",
        additionalPatterns: ["//packages/rpc:bunCoverageHelper"]
      }],
      { rows: syntheticRows, linuxConfinement: false }
    )
    expect(bunByName.capabilities.bun).toBe(true)

    const browserByConfig = resolveToolchainRequirements(
      [{
        verb: Verb.Test,
        pattern: "//packages/rpc:browserConfigTest",
        additionalPatterns: ["//packages/rpc:zigFixtureTest"]
      }],
      { rows: syntheticRows, linuxConfinement: false }
    )
    expect(browserByConfig.capabilities.playwright).toEqual(["chromium"])
    expect(browserByConfig.capabilities.zig).toBe(true)

    const minimal = resolveToolchainRequirements(
      [{ verb: Verb.Test, pattern: "//packages/rpc:minimalTest" }],
      { rows: syntheticRows, linuxConfinement: true }
    )
    expect(minimal.capabilities.apt).toEqual(["bubblewrap", "strace"])
  })

  it("falls back conservatively on empty steps, unsupported verbs/patterns, unmatched patterns, missing deps, unknown rules, or unaudited targets", () => {
    const cases: ReadonlyArray<{
      readonly label: string
      readonly steps: ReadonlyArray<ToolchainStep>
      readonly rows: ReadonlyArray<TargetIndexRow>
      readonly expectedReason: string
    }> = [
      { label: "empty steps", steps: [], rows: syntheticRows, expectedReason: "empty_steps" },
      {
        label: "unsupported verb",
        steps: [{ verb: { name: "run" }, pattern: "//packages/errors:test" }],
        rows: syntheticRows,
        expectedReason: "unsupported_verb:run"
      },
      {
        label: "missing leading //",
        steps: [{ verb: Verb.Test, pattern: "packages/errors:*" }],
        rows: syntheticRows,
        expectedReason: "unsupported_pattern:packages/errors:*"
      },
      {
        label: "whitespace in pattern",
        steps: [{ verb: Verb.Test, pattern: "//packages/errors :*" }],
        rows: syntheticRows,
        expectedReason: "unsupported_pattern://packages/errors :*"
      },
      {
        label: "empty target after colon",
        steps: [{ verb: Verb.Test, pattern: "//packages/errors:" }],
        rows: syntheticRows,
        expectedReason: "unsupported_pattern://packages/errors:"
      },
      {
        label: "multiple colons",
        steps: [{ verb: Verb.Test, pattern: "//packages/errors:a:b" }],
        rows: syntheticRows,
        expectedReason: "unsupported_pattern://packages/errors:a:b"
      },
      {
        label: "recursive root star",
        steps: [{ verb: Verb.Test, pattern: "//...:*" }],
        rows: syntheticRows,
        expectedReason: "unsupported_pattern://...:*"
      },
      {
        label: "recursive prefix star",
        steps: [{ verb: Verb.Test, pattern: "//packages/...:*" }],
        rows: syntheticRows,
        expectedReason: "unsupported_pattern://packages/...:*"
      },
      {
        label: "recursive empty prefix with target",
        steps: [{ verb: Verb.Test, pattern: "///...:test" }],
        rows: syntheticRows,
        expectedReason: "unsupported_pattern:///...:test"
      },
      {
        label: "recursive nested ellipsis with target",
        steps: [{ verb: Verb.Test, pattern: "//a/.../b/...:test" }],
        rows: syntheticRows,
        expectedReason: "unsupported_pattern://a/.../b/...:test"
      },
      {
        label: "inline ellipsis before colon",
        steps: [{ verb: Verb.Test, pattern: "//packages/a...b:test" }],
        rows: syntheticRows,
        expectedReason: "unsupported_pattern://packages/a...b:test"
      },
      {
        label: "recursive empty prefix without colon",
        steps: [{ verb: Verb.Test, pattern: "///..." }],
        rows: syntheticRows,
        expectedReason: "unsupported_pattern:///..."
      },
      {
        label: "recursive nested ellipsis without colon",
        steps: [{ verb: Verb.Test, pattern: "//a/.../b/..." }],
        rows: syntheticRows,
        expectedReason: "unsupported_pattern://a/.../b/..."
      },
      {
        label: "empty body",
        steps: [{ verb: Verb.Test, pattern: "//" }],
        rows: syntheticRows,
        expectedReason: "unsupported_pattern://"
      },
      {
        label: "inline ellipsis without colon",
        steps: [{ verb: Verb.Test, pattern: "//packages/a...b" }],
        rows: syntheticRows,
        expectedReason: "unsupported_pattern://packages/a...b"
      },
      {
        label: "unmatched pattern",
        steps: [{ verb: Verb.Test, pattern: "//packages/does-not-exist:*" }],
        rows: syntheticRows,
        expectedReason: "unmatched_pattern://packages/does-not-exist:*"
      },
      {
        label: "missing transitive dependency",
        steps: [{ verb: Verb.Test, pattern: "//packages/errors:test" }],
        rows: [{
          label: "//packages/errors:test",
          package: "packages/errors",
          name: "test",
          rule: "Vitest",
          kinds: ["test"],
          dependencies: ["//packages/missing:lib"]
        }],
        expectedReason: "missing_dependency://packages/missing:lib"
      },
      {
        label: "unknown rule",
        steps: [{ verb: Verb.Test, pattern: "//packages/errors:test" }],
        rows: [{
          label: "//packages/errors:test",
          package: "packages/errors",
          name: "test",
          rule: "Swift.Test",
          kinds: ["test"]
        }],
        expectedReason: "unknown_rule:Swift.Test://packages/errors:test"
      },
      {
        label: "unaudited brand-new package",
        steps: [{ verb: Verb.Test, pattern: "//packages/brand-new-package:*" }],
        rows: [{
          label: "//packages/brand-new-package:test",
          package: "packages/brand-new-package",
          name: "test",
          rule: "Vitest",
          kinds: ["test"]
        }],
        expectedReason: "uncatalogued_target://packages/brand-new-package:test"
      }
    ]

    for (const testCase of cases) {
      const resolved = resolveToolchainRequirements(testCase.steps, { rows: testCase.rows })
      expect(resolved.fallbackReasons, testCase.label).toContain(testCase.expectedReason)
      expect(resolved.capabilities, testCase.label).toEqual(CONSERVATIVE_CAPABILITIES)
    }
  })

  it("builds CiToolchain.Needs for minimal, rust-only, rust-uncached, and full capability profiles", () => {
    const minimal = buildCiToolchain({
      bun: false,
      nativeFilesystem: false,
      jj: false,
      ripgrep: false,
      go: false,
      zig: false,
      foundry: false,
      postgres: false,
      docker: false,
      rust: false,
      playwright: [],
      apt: []
    }, sampleTools)
    expect(minimal.runtimes).toEqual([sampleTools.node])
    expect(minimal.rust).toBeUndefined()
    expect(minimal.cargoBinaries).toBeUndefined()
    expect(minimal.apt).toBeUndefined()
    expect(minimal.playwright).toBeUndefined()

    const rustCached = buildCiToolchain({
      ...CONSERVATIVE_CAPABILITIES,
      bun: false,
      nativeFilesystem: false,
      jj: false,
      ripgrep: false,
      go: false,
      zig: false,
      foundry: false,
      postgres: false,
      docker: false,
      rust: true,
      playwright: [],
      apt: []
    }, sampleTools)
    expect(rustCached.rust?.cache).toBe(true)

    const rustUncached = buildCiToolchain(
      {
        ...CONSERVATIVE_CAPABILITIES,
        nativeFilesystem: false,
        rust: true,
        playwright: ["chromium"],
        apt: ["bubblewrap"]
      },
      sampleTools,
      { rustCache: false }
    )
    expect(rustUncached.rust?.cache).toBe(false)
    expect(rustUncached.playwright?.browsers).toEqual(["chromium"])

    // When nativeFilesystem is present, cargoBinaries already installs Rust 1.98.0 + rust-cache.
    const bothRustAndNative = buildCiToolchain({
      ...CONSERVATIVE_CAPABILITIES,
      rust: true
    }, sampleTools)
    expect(bothRustAndNative.rust).toBeUndefined()
    expect(bothRustAndNative.cargoBinaries).toEqual(sampleTools.nativeFilesystem)

    const derivedDefault = deriveJobToolchain([{ verb: Verb.Test, pattern: "//packages/errors:*" }], sampleTools)
    expect(derivedDefault.runtimes).toEqual([sampleTools.node])
    expect(derivedDefault.apt?.packages).toEqual(["bubblewrap", "strace"])
    expect(derivedDefault.playwright).toBeUndefined()

    const derivedUnconfined = deriveJobToolchain(
      [{ verb: Verb.Test, pattern: "//packages/errors:*" }],
      sampleTools,
      { linuxConfinement: false }
    )
    expect(derivedUnconfined.apt).toBeUndefined()
  })
})

describe("real repository CI graph tool derivation", () => {
  it("provisions jj for the harness calibration tests in isolation", () => {
    const pattern = "//packages/smithers/agent/harness:test"
    const harness = resolveToolchainRequirements([{ verb: Verb.Test, pattern }])
    expect(harness.selectedLabels).toEqual([pattern])
    expect(harness.fallbackReasons).toEqual([])
    expect(harness.capabilities.jj).toBe(true)
    expect(buildCiToolchain(harness.capabilities, sampleTools).jj).toEqual(sampleTools.jj)
  })

  it("omits jj when only the harness circular and import checks run", () => {
    const checks = resolveToolchainRequirements([{
      verb: Verb.Test,
      pattern: "//packages/smithers/agent/harness:circular",
      additionalPatterns: ["//packages/smithers/agent/harness:importRules"]
    }])
    expect(checks.fallbackReasons).toEqual([])
    expect(checks.capabilities.jj).toBe(false)
  })

  it("provisions native PostgreSQL for the agent suite even on hosts without Docker", () => {
    const agent = resolveToolchainRequirements([{ verb: Verb.Test, pattern: "//packages/smithers/agent:test" }])
    expect(agent.fallbackReasons).toEqual([])
    expect(agent.capabilities.postgres).toBe(true)
    expect(agent.capabilities.docker).toBe(false)
  })

  it("resolves every workspace and package shard without fallback and renders pruned per-job workflows", async () => {
    // Verify real workspace shard resolutions directly against .smithers/target-index.json.
    const workspaceResolution = resolveToolchainRequirements([{ verb: Verb.Ci, ...workspaceStep }])
    expect(workspaceResolution.fallbackReasons).toEqual([])
    expect(workspaceResolution.capabilities.apt).toEqual([
      "bubblewrap",
      "dbus",
      "ffmpeg",
      "gnome-keyring",
      "libsecret-tools",
      "openssh-server",
      "strace"
    ])
    expect(workspaceResolution.capabilities.playwright).toEqual(["chromium", "webkit"])

    for (let index = 0; index < packageShards.length; index += 1) {
      const shardResolution = resolveToolchainRequirements([{ verb: Verb.Test, ...shardStep(index) }])
      expect(shardResolution.fallbackReasons, shardJobId("packages", index)).toEqual([])
    }

    // Load the real root PACKAGE.ts CI declaration and render it through GithubCiGen.render.
    const { Package: RootPackage } = await import(new URL("../../../PACKAGE.ts", import.meta.url).href)
    const workflows = [RootPackage.ci, RootPackage.platformCi].map((target) => Target.metadata(target).attrs as GithubCiAttrs)
    const declaredJobs = workflows.flatMap((workflow) => workflow.jobs)
    for (const job of declaredJobs) {
      const resolved = resolveToolchainRequirements(job.steps)
      expect(resolved.fallbackReasons, `root PACKAGE.ts job ${job.id} fell back unexpectedly`).toEqual([])
    }

    const jobs: Record<string, RenderedJob> = {}
    for (const attrs of workflows) {
      const rendered = render({ ...attrs, packageManager, mode: "write" })
      Object.assign(jobs, Yaml.parse(rendered).jobs)
    }
    expect(Object.keys(jobs)).toHaveLength(declaredJobs.length)

    const workspace = jobs["test"]!.steps
    const prepared = workspace.findIndex((step) => step.name === "Prepare dprint executable")
    expect(prepared).toBeGreaterThan(0)
    expect(workspace[prepared - 1]!.run).toBe("pnpm install --frozen-lockfile --ignore-scripts")
    expect(workspace[prepared]!.run).toBe("cd 'packages/ci' && ./node_modules/.bin/dprint --version")
    expect(prepared).toBeLessThan(workspace.findIndex((step) => step.name === "Workspace targets"))

    // The two advisory hosts are preserved on all 9 package shards.
    for (let index = 0; index < packageShards.length; index += 1) {
      const id = shardJobId("packages", index)
      const job = jobs[id]!
      expect(job, id).toBeDefined()
      expect(job["runs-on"]).toBe("${{ matrix.os }}")
      expect(job["timeout-minutes"]).toBe(declaredJobs.find((declared) => declared.id === id)!.timeoutMinutes)
      expect(job["continue-on-error"]).toBe("${{ matrix.advisory }}")
      expect(job.strategy).toEqual({
        "fail-fast": false,
        matrix: {
          os: ["macos-latest", "windows-latest"],
          include: [
            { os: "macos-latest", advisory: true },
            { os: "windows-latest", advisory: true }
          ]
        }
      })
    }

    // Playwright: installed ONLY on jobs that run browser probes or platform-browser; WebKit ONLY on test and packages-platform-7.
    const playwrightJobs = Object.entries(jobs)
      .filter(([, job]) => hasStep(job, "Install Playwright browsers"))
      .map(([id]) => id)
      .sort()
    expect(playwrightJobs).toEqual([
      "packages-platform-4",
      "packages-platform-5",
      "packages-platform-6",
      "packages-platform-7",
      "packages-platform-8",
      "repository",
      "test"
    ])
    // ui-styleguide:unitTests launches Chromium to verify the CSS cascade.
    expect(stepRun(jobs["packages-platform-6"]!, "Install Playwright browsers")).toContain("'chromium'")
    const webkitJobs = playwrightJobs.filter((id) =>
      stepRun(jobs[id]!, "Install Playwright browsers").includes("'webkit'")
    )
    expect(webkitJobs).toEqual(["packages-platform-7", "test"])

    // Zig: installed ONLY on jobs selecting packages/ci test parts, build-cli:observe consumers, or releasePack.
    const zigJobs = Object.entries(jobs)
      .filter(([, job]) => hasStep(job, "Install Zig"))
      .map(([id]) => id)
      .sort()
    expect(zigJobs).toEqual(["packages-platform-2", "packages-platform-3", "packages-platform-4", "packages-platform-5", "packages-platform-9", "scripts", "test"])

    // Go and Foundry: installed ONLY where Go/Foundry suites run.
    const goJobs = Object.entries(jobs)
      .filter(([, job]) => hasStep(job, "Install Go"))
      .map(([id]) => id)
      .sort()
    expect(goJobs).toEqual(["packages-platform-4", "packages-platform-9", "test"])
    const foundryJobs = Object.entries(jobs)
      .filter(([, job]) => hasStep(job, "Install Foundry"))
      .map(([id]) => id)
      .sort()
    expect(foundryJobs).toEqual(["packages-platform-4", "test"])

    // Native smithers-jj-export helper: omitted on docs, rust, rust-ffi, wasm-repro, browser.
    const nativeHelperJobs = Object.entries(jobs)
      .filter(([, job]) => hasStep(job, "Install native smithers-jj-export"))
      .map(([id]) => id)
      .sort()
    for (let index = 0; index < packageShards.length; index += 1) {
      const id = shardJobId("packages", index)
      expect(nativeHelperJobs).toContain(id)
      expect(stepRun(jobs[id]!, "Install native smithers-jj-export")).toContain("SMITHERS_WORKSPACE_JJ_EXPORT_BINARY")
    }
    expect(nativeHelperJobs).not.toContain("docs")
    expect(nativeHelperJobs).not.toContain("rust")
    expect(nativeHelperJobs).not.toContain("rust-ffi")
    expect(nativeHelperJobs).not.toContain("wasm-repro")
    expect(nativeHelperJobs).not.toContain("browser")
    expect(nativeHelperJobs).toContain("test")
    expect(nativeHelperJobs).toContain("packages-platform")

    // The cache, storage matrix and agent ModelStep tests start native PostgreSQL.
    const postgresJobs = Object.entries(jobs)
      .filter(([, job]) => hasStep(job, "Install PostgreSQL"))
      .map(([id]) => id)
      .sort()
    expect(postgresJobs).toEqual([
      "packages-platform-3",
      "packages-platform-4",
      "packages-platform-5",
      "packages-platform-6",
      "packages-platform-7",
      "packages-platform-8",
      "packages-platform-9",
      "test"
    ])

    // Docker containerd store: installed ONLY on jobs with Docker services or Docker integration suites.
    const dockerJobs = Object.entries(jobs)
      .filter(([, job]) => hasStep(job, "Enable the containerd image store"))
      .map(([id]) => id)
      .sort()
    expect(dockerJobs).toEqual([
      "packages-platform",
      "packages-platform-2",
      "packages-platform-4",
      "packages-platform-5",
      "packages-platform-8",
      "packages-platform-9",
      "test"
    ])

    // Ripgrep: installed ONLY on test, apps-e2e, and packages-platform-9 (where @smthrs/std runs).
    const ripgrepJobs = Object.entries(jobs)
      .filter(([, job]) => hasStep(job, "Install ripgrep"))
      .map(([id]) => id)
      .sort()
    expect(ripgrepJobs).toEqual(["apps-e2e", "packages-platform-9", "test"])

    // jj: omitted on packages-platform-2, docs, rust, wasm-repro, browser.
    const jjJobs = Object.entries(jobs)
      .filter(([, job]) => hasStep(job, "Install jj"))
      .map(([id]) => id)
      .sort()
    expect(jjJobs).not.toContain("packages-platform-2")
    expect(jjJobs).not.toContain("docs")
    expect(jjJobs).not.toContain("rust")
    expect(jjJobs).not.toContain("wasm-repro")
    expect(jjJobs).not.toContain("browser")
    expect(jjJobs).toContain("rust-ffi")

    // Bun: omitted on docs, rust, rust-ffi, wasm-repro, browser; present on test and all 9 package shards.
    expect(hasAction(jobs["docs"]!, "oven-sh/setup-bun@")).toBe(false)
    expect(hasAction(jobs["rust"]!, "oven-sh/setup-bun@")).toBe(false)
    expect(hasAction(jobs["rust-ffi"]!, "oven-sh/setup-bun@")).toBe(false)
    expect(hasAction(jobs["wasm-repro"]!, "oven-sh/setup-bun@")).toBe(false)
    expect(hasAction(jobs["browser"]!, "oven-sh/setup-bun@")).toBe(false)
    expect(hasAction(jobs["test"]!, "oven-sh/setup-bun@")).toBe(true)

    // Every timing shard can receive the CLI suite. Require the full workspace union.
    const workspaceInstall = stepRun(jobs["test"]!, "Install system packages")
    for (const pkg of workspaceResolution.capabilities.apt) expect(workspaceInstall).toContain(`'${pkg}'`)
    expect(workspaceInstall).toContain("sudo install -d -m 0755 /run/sshd")
    // The static CLI shard also needs the isolated keyring, SSH and recording fixtures.
    expect(stepRun(jobs["packages-platform"]!, "Install system packages")).toContain(
      "'bubblewrap' 'dbus' 'ffmpeg' 'gnome-keyring' 'libsecret-tools' 'openssh-server' 'strace'"
    )
    expect(stepRun(jobs["packages-platform-3"]!, "Install system packages")).toContain("'bubblewrap' 'ffmpeg' 'strace'")
    expect(stepRun(jobs["packages-platform-3"]!, "Install system packages")).not.toContain("'openssh-server'")
    expect(stepRun(jobs["packages-platform-2"]!, "Install system packages")).toContain("'bubblewrap' 'strace'")
    expect(stepRun(jobs["packages-platform-2"]!, "Install system packages")).not.toContain("'ffmpeg'")
    expect(stepRun(jobs["packages-platform-2"]!, "Install system packages")).not.toContain("'openssh-server'")
    expect(stepRun(jobs["apps-e2e"]!, "Install system packages")).toContain("'bubblewrap' 'ffmpeg' 'strace' 'tmux'")
    expect(hasStep(jobs["rust"]!, "Install system packages")).toBe(false)
    expect(hasStep(jobs["wasm-repro"]!, "Install system packages")).toBe(false)
    expect(hasStep(jobs["browser"]!, "Install system packages")).toBe(false)

    // Parity with `.github/scripts/ci/cloud.sh`: every non-wasmReproducibility smthrs command stays unchanged.
    const cloudSh = readFileSync(new URL("../../../.github/scripts/ci/cloud.sh", import.meta.url), "utf8")
    const renderedCommands = Object.values(jobs).flatMap((job) =>
      (job.strategy?.matrix?.shard ?? [undefined]).flatMap((shard) =>
        job.steps.flatMap((step) =>
          step.run?.startsWith("pnpm exec smthrs ")
            ? [step.run.replace(/ --results-file "[^"]+"/g, "").replaceAll("${{ matrix.shard }}", String(shard))]
            : []
        )
      )
    )
    const excludedFromCloud = new Set([
      "pnpm exec smthrs test '//packages/smithers/flows/jj-wasm:wasmReproducibility' --known-red '.github/ci-known-red.json' --verbose"
    ])
    expect(renderedCommands.length).toBeGreaterThan(20)
    for (const command of new Set(renderedCommands)) {
      if (!excludedFromCloud.has(command)) {
        expect(cloudSh, `cloud.sh missing rendered command: ${command}`).toContain(command)
      }
    }
  }, 60_000)
})
