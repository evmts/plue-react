/**
 * Verifies that //packages/ci's four test parts preserve all root labels,
 * declare file-unit granularity, partition every non-benchmark test case,
 * retain shared cross-part helpers, and never invalidate unrelated parts on
 * private tests, fixtures, or dependencies.
 */
import * as Input from "@smthrs/targets/Input"
import * as Target from "@smthrs/targets/Target"
import type * as Vitest from "@smthrs/targets/Vitest"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { Package as CiPackage, zigCacheShell } from "../PACKAGE.ts"

const temporaryDirectories: Array<string> = []
afterAll(async () => {
  await Promise.all(temporaryDirectories.map((directory) => Fs.rm(directory, { recursive: true, force: true })))
})

const attrsOf = (target: Target.AnyTarget): Vitest.Attrs => Target.metadata(target).attrs as Vitest.Attrs

const expandUnder = async (
  root: string,
  declarations: ReadonlyArray<Input.Declared>
): Promise<ReadonlySet<string>> => {
  const matched = new Set<string>()
  for (const declaration of declarations) {
    if (declaration._tag === "File") {
      if (!declaration.path.startsWith("//")) matched.add(`packages/ci/${declaration.path}`)
    } else if (declaration._tag === "Glob") {
      for (const file of await Input.expandGlob(root, "packages/ci", declaration)) matched.add(file)
    }
  }
  return matched
}

describe("//packages/ci testParts isolation and root labels", () => {
  it("preserves every root label, declares units: 'file', and scopes dependencies per part", () => {
    for (
      const name of [
        "bench",
        "benchHeavy",
        "cacheModule",
        "check",
        "circular",
        "docs",
        "docsFiles",
        "fmt",
        "lib",
        "lint",
        "test",
        "testCli",
        "testReplay",
        "testNative",
        "testRest",
        "launcherBuild",
        "linkedDocs",
        "repositoryWorkflows",
        "toolCaches"
      ] as const
    ) {
      expect(CiPackage[name], name).toBeDefined()
    }

    const cli = attrsOf(CiPackage.testCli)
    const replay = attrsOf(CiPackage.testReplay)
    const native = attrsOf(CiPackage.testNative)
    const rest = attrsOf(CiPackage.testRest)

    for (const part of [cli, replay, native, rest]) {
      expect(part.units).toBe("file")
      expect(part.deps).toContain(CiPackage.lib)
      expect(part.deps).toContain(CiPackage.toolCaches)
    }

    const warmsZig = (part: Vitest.Attrs) =>
      part.deps?.some((dep) => (Target.metadata(dep).attrs as { readonly shell?: string }).shell === zigCacheShell)
    expect([cli, replay, native, rest].map(warmsZig)).toEqual([true, false, false, true])

    // cacheModule, linkedDocs, and repositoryWorkflows belong ONLY to testRest.
    for (const part of [cli, replay, native]) {
      expect(part.deps).not.toContain(CiPackage.cacheModule)
      expect(part.deps).not.toContain(CiPackage.linkedDocs)
      expect(part.deps).not.toContain(CiPackage.repositoryWorkflows)
    }
    expect(rest.deps).toContain(CiPackage.cacheModule)
    expect(rest.deps).toContain(CiPackage.linkedDocs)
    expect(rest.deps).toContain(CiPackage.repositoryWorkflows)
  })

  it("keeps every warmed tool cache where a confined part can read and write it", () => {
    // Of the build's cache directory, a confined run is granted `tmp`. The caches were once kept in its sibling
    // `tools`, so toolCaches warmed them and each confined part compiled everything again.
    const granted = "{smthrs:cache-directory}/tmp/"
    const envOf = (target: Target.AnyTarget) =>
      (Target.metadata(target).attrs as { readonly env?: Readonly<Record<string, string>> }).env ?? {}
    const names = ["DPRINT_CACHE_DIR", "NODE_COMPILE_CACHE", "VIBELANG_CACHE_DIR", "ZIG_GLOBAL_CACHE_DIR"]
    const warmed = envOf(CiPackage.toolCaches)
    expect(Object.keys(warmed).sort()).toEqual(names)
    for (const name of names) expect(warmed[name]?.startsWith(granted), `${name}=${warmed[name]}`).toBe(true)

    const zigWarmers: Array<string | undefined> = []
    for (const part of [CiPackage.testCli, CiPackage.testReplay, CiPackage.testNative, CiPackage.testRest]) {
      // What the preparation fills is what the part reads.
      expect(envOf(part)).toMatchObject(warmed)
      for (const dep of attrsOf(part).deps ?? []) {
        if ((Target.metadata(dep).attrs as { readonly shell?: string }).shell === zigCacheShell) {
          zigWarmers.push(envOf(dep)["ZIG_GLOBAL_CACHE_DIR"])
        }
      }
    }
    expect(zigWarmers).toEqual([warmed["ZIG_GLOBAL_CACHE_DIR"], warmed["ZIG_GLOBAL_CACHE_DIR"]])
  })

  it("isolates private tests and fixtures across the four parts while retaining shared helpers", async () => {
    const root = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-ci-parts-")))
    temporaryDirectories.push(root)

    const onboarding = [
      "packages/ci/evals/customer-onboarding/aggregate.ts",
      "packages/ci/evals/customer-onboarding/corpus-100.json",
      "packages/ci/evals/customer-onboarding/prompt.ts",
      "packages/ci/evals/customer-onboarding/runner.ts",
      "packages/ci/evals/customer-onboarding/sandbox.mjs",
      "packages/ci/evals/customer-onboarding/schema.ts"
    ]
    const sampleFiles = [
      ...onboarding,
      "packages/ci/src/index.ts",
      "packages/ci/bin/smithers-ci.mjs",
      "packages/ci/vitest.config.ts",
      "packages/ci/vitest.shortfall.ts",
      "packages/ci/vitest.part-cli.config.ts",
      "packages/ci/vitest.part-replay.config.ts",
      "packages/ci/vitest.part-native.config.ts",
      "packages/ci/vitest.part-rest.config.ts",
      "packages/ci/tsconfig.json",
      "packages/ci/tsconfig.test.json",
      "packages/ci/dprint.json",
      "packages/ci/README.md",
      "packages/ci/PACKAGE.ts",
      "packages/ci/docs/getting-started/quickstart.md",
      "packages/ci/docs/reference/cli.md",
      "packages/ci/docs/splash/index.html",
      "packages/ci/docs/reference/typescript-tools.md",
      "packages/ci/test/fixtures/typescript-tools.ts",
      "packages/ci/test/docFiles.ts",
      "packages/ci/benchmarks/predictive-repos.json",
      "packages/ci/benchmarks/gh-runs/sample.jsonl.gz",
      "packages/ci/scripts/box-replay.mjs",
      "packages/ci/scripts/box-replay.sh",
      "packages/ci/scripts/npm-readme.md",
      // Shared non-test helpers imported across parts
      "packages/ci/test/cli/repo.ts",
      "packages/ci/test/cli/inProcess.vibe",
      "packages/ci/test/native/own.ts",
      "packages/ci/test/native/repo.ts",
      "packages/ci/test/replay/fixture.ts",
      "packages/ci/test/replay/place.ts",
      "packages/ci/test/replay/TestParts.vibe",
      // Part-private test files
      "packages/ci/test/cli/cli.test.ts",
      "packages/ci/test/apply/Apply.fuzz.test.vibe",
      "packages/ci/test/replay/Reach.test.ts",
      "packages/ci/test/replay/Replay.fuzz.test.vibe",
      "packages/ci/test/replay/FirstRun.benchmark.test.ts",
      "packages/ci/test/native/Replay.test.ts",
      "packages/ci/test/docs.test.ts",
      "packages/ci/scripts/build-launcher.test.mjs",
      "packages/ci/scripts/cloud-offer.test.mjs",
      "packages/ci/scripts/site-theme.test.mjs",
      "packages/ci/benchmarks/wevm/replay.test.mjs",
      "packages/ci/test/typescript-tools.test.ts",
      "packages/ci/test/cache/SelfHosted.test.ts",
      "packages/ci/test/closure/zig/Graph.test.ts",
      // Part-private fixtures & helper scripts
      "packages/ci/test/native/stageBuildCli.mjs",
      "packages/ci/test/cli/stopped.mjs",
      "packages/ci/test/cli/restarted.mjs",
      "packages/ci/test/cli/smthrs-left.sh",
      "packages/ci/test/replay/keyring.py",
      "packages/ci/test/replay/smithers.sh",
      "packages/ci/test/replay/token-seen.mjs",
      "packages/ci/test/package/tarball.e2e.mjs",
      "packages/ci/test/fixtures/failed-steps.json",
      "packages/ci/test/fixtures/replay-report.example.json",
      "packages/ci/test/fixtures/inventory.justfile-zig.json",
      "packages/ci/test/fixtures/closure-zig/project/build.zig"
    ]
    for (const file of sampleFiles) {
      const full = NodePath.join(root, file)
      await Fs.mkdir(NodePath.dirname(full), { recursive: true })
      await Fs.writeFile(full, "// fixture\n", "utf8")
    }

    const parts = {
      testCli: attrsOf(CiPackage.testCli),
      testReplay: attrsOf(CiPackage.testReplay),
      testNative: attrsOf(CiPackage.testNative),
      testRest: attrsOf(CiPackage.testRest)
    } as const

    // A glob can make a setup file readable but still force the planner to run the whole suite.
    for (const part of Object.values(parts)) {
      expect(part.sources).toContainEqual(Input.file("test/cli/replayHome.ts"))
    }

    const testSets = {
      testCli: await expandUnder(root, parts.testCli.tests),
      testReplay: await expandUnder(root, parts.testReplay.tests),
      testNative: await expandUnder(root, parts.testNative.tests),
      testRest: await expandUnder(root, parts.testRest.tests)
    }
    const allInputSets = {
      testCli: await expandUnder(root, [...parts.testCli.tests, ...parts.testCli.sources]),
      testReplay: await expandUnder(root, [...parts.testReplay.tests, ...parts.testReplay.sources]),
      testNative: await expandUnder(root, [...parts.testNative.tests, ...parts.testNative.sources]),
      testRest: await expandUnder(root, [...parts.testRest.tests, ...parts.testRest.sources])
    }

    // Every non-benchmark test belongs to exactly one part's tests AND inputs.
    const ownership: ReadonlyArray<readonly [string, keyof typeof parts]> = [
      ["packages/ci/test/cli/cli.test.ts", "testCli"],
      ["packages/ci/test/apply/Apply.fuzz.test.vibe", "testCli"],
      ["packages/ci/test/replay/Reach.test.ts", "testReplay"],
      ["packages/ci/test/replay/Replay.fuzz.test.vibe", "testReplay"],
      ["packages/ci/test/native/Replay.test.ts", "testNative"],
      ["packages/ci/test/docs.test.ts", "testRest"],
      ["packages/ci/scripts/build-launcher.test.mjs", "testRest"],
      ["packages/ci/scripts/cloud-offer.test.mjs", "testRest"],
      ["packages/ci/scripts/site-theme.test.mjs", "testRest"],
      ["packages/ci/benchmarks/wevm/replay.test.mjs", "testRest"],
      ["packages/ci/test/typescript-tools.test.ts", "testRest"],
      ["packages/ci/test/cache/SelfHosted.test.ts", "testRest"],
      ["packages/ci/test/closure/zig/Graph.test.ts", "testRest"]
    ]
    for (const [file, owner] of ownership) {
      for (const name of Object.keys(parts) as Array<keyof typeof parts>) {
        expect(testSets[name].has(file), `${name}.tests vs ${file}`).toBe(name === owner)
        expect(allInputSets[name].has(file), `${name}.inputs vs ${file}`).toBe(name === owner)
      }
    }

    // Benchmark tests are excluded from all four parts.
    for (const name of Object.keys(parts) as Array<keyof typeof parts>) {
      expect(testSets[name].has("packages/ci/test/replay/FirstRun.benchmark.test.ts"), name).toBe(false)
      expect(allInputSets[name].has("packages/ci/test/replay/FirstRun.benchmark.test.ts"), name).toBe(false)
    }

    // Shared helpers remain available in every part.
    for (
      const helper of [
        "packages/ci/test/cli/repo.ts",
        "packages/ci/test/cli/inProcess.vibe",
        "packages/ci/test/native/own.ts",
        "packages/ci/test/native/repo.ts",
        "packages/ci/test/replay/fixture.ts",
        "packages/ci/test/replay/place.ts",
        "packages/ci/test/replay/TestParts.vibe"
      ]
    ) {
      for (const name of Object.keys(parts) as Array<keyof typeof parts>) {
        expect(allInputSets[name].has(helper), `${name} helper ${helper}`).toBe(true)
      }
    }

    // Private fixtures never cross-invalidate unrelated parts.
    // A bundle-builder edit must invalidate native replay even when the helper itself is unchanged.
    const builder = Input.file("//packages/smithers/scripts/build-bundle.mjs")
    expect(parts.testNative.sources).toContainEqual(builder)
    const stage = "packages/ci/test/native/stageBuildCli.mjs"
    expect(allInputSets.testNative.has(stage)).toBe(true)
    for (const key of ["testCli", "testReplay", "testRest"] as const) {
      expect(parts[key].sources).not.toContainEqual(builder)
      expect(allInputSets[key].has(stage)).toBe(false)
    }

    expect(allInputSets.testCli.has("packages/ci/test/cli/stopped.mjs")).toBe(true)
    expect(allInputSets.testCli.has("packages/ci/test/cli/smthrs-left.sh")).toBe(true)
    expect(allInputSets.testReplay.has("packages/ci/test/cli/stopped.mjs")).toBe(false)
    expect(allInputSets.testNative.has("packages/ci/test/cli/stopped.mjs")).toBe(false)
    expect(allInputSets.testRest.has("packages/ci/test/cli/stopped.mjs")).toBe(false)

    expect(allInputSets.testReplay.has("packages/ci/test/replay/keyring.py")).toBe(true)
    expect(allInputSets.testReplay.has("packages/ci/test/replay/token-seen.mjs")).toBe(true)
    expect(allInputSets.testCli.has("packages/ci/test/replay/keyring.py")).toBe(false)
    expect(allInputSets.testNative.has("packages/ci/test/replay/keyring.py")).toBe(false)
    expect(allInputSets.testRest.has("packages/ci/test/replay/keyring.py")).toBe(false)

    for (
      const restOnly of [
        ...onboarding,
        "packages/ci/test/fixtures/closure-zig/project/build.zig",
        "packages/ci/docs/reference/cli.md",
        "packages/ci/docs/splash/index.html",
        "packages/ci/docs/reference/typescript-tools.md",
        "packages/ci/test/fixtures/typescript-tools.ts",
        "packages/ci/test/docFiles.ts",
        "packages/ci/README.md",
        "packages/ci/dprint.json",
        "packages/ci/PACKAGE.ts",
        "packages/ci/benchmarks/predictive-repos.json",
        "packages/ci/scripts/box-replay.sh",
        "packages/ci/scripts/npm-readme.md"
      ]
    ) {
      expect(allInputSets.testRest.has(restOnly), `testRest has ${restOnly}`).toBe(true)
      expect(allInputSets.testCli.has(restOnly), `testCli omits ${restOnly}`).toBe(false)
      expect(allInputSets.testReplay.has(restOnly), `testReplay omits ${restOnly}`).toBe(false)
      expect(allInputSets.testNative.has(restOnly), `testNative omits ${restOnly}`).toBe(false)
    }

    // History.test.ts verifies the quickstart against a real merge. Replay
    // needs this guide, but the remaining docs and docFiles.ts stay private.
    const quickstart = "packages/ci/docs/getting-started/quickstart.md"
    expect(allInputSets.testReplay.has(quickstart)).toBe(true)
    expect(allInputSets.testRest.has(quickstart)).toBe(true)
    expect(allInputSets.testCli.has(quickstart)).toBe(false)
    expect(allInputSets.testNative.has(quickstart)).toBe(false)

    // Runtime-shared scripts/fixtures needed by specific parts remain present.
    expect(allInputSets.testReplay.has("packages/ci/scripts/box-replay.mjs")).toBe(true)
    expect(allInputSets.testRest.has("packages/ci/scripts/box-replay.mjs")).toBe(true)
    expect(allInputSets.testCli.has("packages/ci/scripts/box-replay.mjs")).toBe(false)
    expect(allInputSets.testNative.has("packages/ci/scripts/box-replay.mjs")).toBe(false)

    expect(allInputSets.testRest.has("packages/ci/test/cli/restarted.mjs")).toBe(true)
    expect(allInputSets.testCli.has("packages/ci/test/cli/restarted.mjs")).toBe(true)
    expect(allInputSets.testReplay.has("packages/ci/test/cli/restarted.mjs")).toBe(false)
    expect(allInputSets.testNative.has("packages/ci/test/cli/restarted.mjs")).toBe(false)
  })
})
