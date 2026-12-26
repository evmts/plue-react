/**
 * Fine-grained per-file Vitest unit planning, caching, exact merge, open-probe
 * fail-closed fallbacks, and replanner invariants.
 *
 * Uses real temporary workspaces, real file digests, real TypeScript AST
 * parsing, and real child processes (no mocks).
 */
import { Smithers as S } from "@smthrs/targets"
import * as ExecSandbox from "@smthrs/targets/ExecSandbox"
import * as Input from "@smthrs/targets/Input"
import * as SafeFs from "@smthrs/targets/SafeFs"
import * as Target from "@smthrs/targets/Target"
import { plannedArgv } from "@smthrs/targets/test-support/plan"
import { spawnSync } from "node:child_process"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { planAfterInstall, replanner } from "../src/internal/PackagePlanner.ts"
import { parseModule } from "../src/internal/ParseModule.ts"
import { classifyOpenProbeFiles, hasOpenRuntimePathProbe } from "../src/internal/VitestOpenProbes.ts"
import { expandVitestNode, type ExpansionContext, syntheticMeta } from "../src/internal/VitestUnits.ts"
import {
  blobBaseDirectory,
  unitBlobPath,
  VitestMerge,
  VitestUnitCoverage,
  VitestUnitPlain,
  VitestUnitSuite
} from "../src/internal/VitestUnitTargets.ts"
import { plan, run as runPackage } from "../src/PackageExec.ts"
import { PackageIndex } from "../src/PackageIndex.ts"
import type * as Reporter from "../src/Reporter.ts"
import { writeExecutable } from "./helpers/Executable.ts"
import { write } from "./helpers/WriteFile.ts"

const temporaryDirectories: Array<string> = []
afterAll(async () => {
  await Promise.all(temporaryDirectories.map((directory) => Fs.rm(directory, { recursive: true, force: true })))
})

const cleanPath = (): string =>
  [
    NodePath.dirname(process.execPath),
    ...(process.env["PATH"] ?? "").split(NodePath.delimiter).filter((entry) => NodePath.isAbsolute(entry))
  ].join(NodePath.delimiter)

const environment = { ...process.env, PATH: cleanPath() }
afterEach(() => {
  vi.unstubAllEnvs()
})

const provable = ExecSandbox.enforceable(
  { policy: undefined, reads: [], writes: [], scratch: true },
  ExecSandbox.host()
)
const confinedIt = it.skipIf(!provable)

/**
 * Stand-in for `pnpm` executing `vitest`. Supports `--version`, single-file
 * coverage blob runs, plain non-coverage runs, and `--merge-reports=<dir>`.
 */
const fakePnpmSource = `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
if (args[0] === "--version" || args[0] === "-v") {
  process.stdout.write("11.25.0\\n")
  process.exit(0)
}
const merge = args.find((arg) => arg.startsWith("--merge-reports="))
if (merge !== undefined) {
  const directory = merge.slice("--merge-reports=".length)
  const blobs = fs.readdirSync(directory).filter((name) => name.endsWith(".blob")).sort()
  process.stdout.write("MERGED:" + blobs.length + "\\n")
  const uncovered = blobs.some((name) => fs.readFileSync(path.join(directory, name), "utf8").includes("UNCOVERED"))
  if (uncovered) {
    process.stderr.write("ERROR: Coverage for lines does not meet threshold\\n")
    process.exit(1)
  }
  process.exit(0)
}
const outputArg = args.find((arg) => arg.startsWith("--outputFile="))
if (outputArg !== undefined) {
  const reporterIndex = args.indexOf("--reporter=default")
  const file = args[reporterIndex - 1]
  const text = fs.readFileSync(file, "utf8")
  const blob = outputArg.slice("--outputFile=".length)
  if (!text.includes("NOBLOB")) fs.writeFileSync(blob, text)
  if (text.includes("FAIL")) {
    process.stderr.write("AssertionError in " + file + "\\n")
    process.exit(1)
  }
  process.stdout.write("UNIT:" + file + "\\n")
  process.exit(0)
}
const file = args[args.length - 1]
const text = fs.readFileSync(file, "utf8")
if (text.includes("FAIL")) {
  process.stderr.write("AssertionError in " + file + "\\n")
  process.exit(1)
}
process.stdout.write("PLAIN:" + file + "\\n")
`

const mkTempDir = async (prefix: string): Promise<string> => {
  const dir = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), prefix)))
  temporaryDirectories.push(dir)
  return dir
}

interface WorkspaceFixture {
  readonly root: string
  readonly pnpm: string
  readonly index: PackageIndex
  readonly testTarget: Target.AnyTarget
  readonly libTarget: Target.AnyTarget
}

const makeFixture = async (options: {
  readonly coverage?: boolean
  readonly units?: "target" | "file"
  readonly config?: Input.File | null
  readonly cache?: false
  readonly sandbox?: "none"
  readonly bail?: number
  readonly hosts?: readonly ["linux" | "darwin" | "win32", ...Array<"linux" | "darwin" | "win32">]
  readonly omitEnv?: boolean
  readonly omitRuntime?: boolean
  readonly tests?: ReadonlyArray<Input.Declared>
  readonly extraSources?: ReadonlyArray<Input.Declared>
  readonly withNodeModules?: boolean
  readonly confinement?: "none" | "default"
  readonly withInstallDep?: boolean
  readonly extraFiles?: Readonly<Record<string, string>>
  readonly symlinks?: ReadonlyArray<readonly [string, string]>
  readonly configText?: string
  readonly tsconfigText?: string
  readonly executableOverride?: string
} = {}): Promise<WorkspaceFixture> => {
  const root = await mkTempDir("smthrs-vitest-units-ws-")
  const tools = await mkTempDir("smthrs-vitest-units-tools-")
  const pnpm = options.executableOverride ?? await writeExecutable(NodePath.join(tools, "pnpm"), fakePnpmSource)

  await write(root, "package.json", JSON.stringify({ name: "vu-fixture", private: true }) + "\n")
  await write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n")
  await write(root, "pkg/package.json", JSON.stringify({ name: "@vu/pkg", private: true }) + "\n")
  await write(
    root,
    "pkg/vitest.config.ts",
    options.configText ??
      `export default { test: { setupFiles: [new URL("./setup.ts", import.meta.url).pathname] } }\n`
  )
  await write(root, "pkg/setup.ts", "export const setup = true\n")
  if (options.tsconfigText !== undefined) {
    await write(root, "pkg/tsconfig.json", options.tsconfigText)
  }
  await write(root, "pkg/src/shared.ts", "export const shared = 1\n")
  await write(root, "pkg/src/a.ts", `import { shared } from "./shared.ts"\nexport const a = shared + 1\n`)
  await write(root, "pkg/src/b.ts", `import { shared } from "./shared.ts"\nexport const b = shared + 2\n`)
  await write(root, "pkg/src/c.ts", "export const c = 3\n")
  await write(root, "pkg/src/unreached.ts", "export const unreached = 0\n")
  await write(root, "pkg/data/private-a.json", `{"owner":"a"}\n`)
  await write(root, "pkg/data/unreached.json", `{"shared":true}\n`)
  await write(root, "pkg/lib/out.ts", "export const libOut = 1\n")
  await write(
    root,
    "pkg/test/a.test.ts",
    [
      `import { a } from "../src/a.ts"`,
      `export const ref = new URL("../data/private-a.json", import.meta.url)`,
      `export const ok = a`
    ].join("\n") + "\n"
  )
  await write(root, "pkg/test/b.test.ts", `import { b } from "../src/b.ts"\nexport const ok = b\n`)
  await write(root, "pkg/test/c.test.ts", `import { c } from "../src/c.ts"\nexport const ok = c\n`)
  if (options.withNodeModules === true) {
    await write(root, "node_modules/marker/index.js", "module.exports = 1\n")
  }
  for (const [relative, content] of Object.entries(options.extraFiles ?? {})) {
    await write(root, relative, content)
  }
  for (const [relative, target] of options.symlinks ?? []) {
    const linkPath = NodePath.join(root, relative)
    await Fs.mkdir(NodePath.dirname(linkPath), { recursive: true })
    await Fs.symlink(target, linkPath)
  }

  const runtime = S.Runtime.Node({ version: ">=26.4.0" })
  const packageManager = S.PackageManager.Pnpm({ version: "11.25.0", executable: pnpm, runtime })
  const libTarget = S.Filegroup({ srcs: [S.glob("lib/**")], cwd: "pkg" })
  const installTarget = options.withInstallDep === true
    ? S.Install({ lockfilePath: "//pnpm-lock.yaml" })
    : undefined

  const testTarget = S.Vitest({
    tests: options.tests ?? [S.glob("test/**/*.test.ts")],
    sources: [S.glob("src/**/*.ts"), S.glob("data/**"), ...(options.extraSources ?? [])],
    config: options.config === undefined ? S.file("vitest.config.ts") : options.config,
    environment: "node",
    passWithNoTests: true,
    coverage: options.coverage ?? true,
    units: options.units ?? "file",
    ...(options.cache === undefined ? {} : { cache: options.cache }),
    ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox }),
    ...(options.bail === undefined ? {} : { bail: options.bail }),
    ...(options.hosts === undefined ? {} : { hosts: options.hosts }),
    ...(options.omitRuntime === true ? {} : { runtime }),
    packageManager,
    ...(options.omitEnv === true ? {} : { env: { VU_FIXTURE: "1" } }),
    cwd: "pkg"
  }).provide(libTarget, ...(installTarget === undefined ? [] : [installTarget]))

  const workspace = S.Workspace("vu-test", {
    repository: "git+https://example.invalid/vu-test.git",
    cache: S.Cache({ directory: ".flows" }),
    ...(options.confinement === "none" ? { sandboxes: S.Sandboxes({ default: S.Sandbox.None() }) } : {})
  })

  const index = PackageIndex.make({
    root,
    workspace,
    factory: undefined,
    packages: [{
      file: "pkg/PACKAGE.ts",
      packagePath: "pkg",
      value: S.Package({
        targets: {
          lib: libTarget,
          test: testTarget,
          ...(installTarget === undefined ? {} : { install: installTarget })
        }
      })
    }]
  })

  return { root, pnpm, index, testTarget, libTarget }
}

describe("VitestUnitTargets helpers and synthetic target plans", () => {
  it("selects safe blob base directories without overlapping cacheDirectory or creating node_modules", async () => {
    const empty = await mkTempDir("smthrs-blob-empty-")
    expect(blobBaseDirectory(empty, ".flows")).toBe(".cache/smthrs-vitest-units")
    expect(blobBaseDirectory(empty, ".cache")).toBe(".smthrs-vitest-units")
    expect(blobBaseDirectory(empty, ".cache/smthrs-vitest-units")).toBe(".smthrs-vitest-units")
    expect(blobBaseDirectory(empty, ".cache/smthrs-vitest-units/nested")).toBe(".smthrs-vitest-units")

    const withDir = await mkTempDir("smthrs-blob-nm-")
    await Fs.mkdir(NodePath.join(withDir, "node_modules"))
    expect(blobBaseDirectory(withDir, ".flows")).toBe("node_modules/.cache/smthrs-vitest-units")
    expect(blobBaseDirectory(withDir, "node_modules/.cache")).toBe(".cache/smthrs-vitest-units")

    const withFile = await mkTempDir("smthrs-blob-file-")
    await Fs.writeFile(NodePath.join(withFile, "node_modules"), "not-a-dir\n")
    expect(blobBaseDirectory(withFile, ".flows")).toBe(".cache/smthrs-vitest-units")

    const withLink = await mkTempDir("smthrs-blob-link-")
    const targetDir = await mkTempDir("smthrs-blob-link-target-")
    await Fs.symlink(
      targetDir,
      NodePath.join(withLink, "node_modules"),
      process.platform === "win32" ? "junction" : "dir"
    )
    expect(blobBaseDirectory(withLink, ".flows")).toBe(".cache/smthrs-vitest-units")

    const blobA = unitBlobPath(".cache/smthrs-vitest-units", "//pkg:test", "pkg/test/a.test.ts")
    const blobB = unitBlobPath(".cache/smthrs-vitest-units", "//pkg:test", "pkg/test/b.test.ts")
    expect(blobA).not.toBe(blobB)
    expect(NodePath.posix.dirname(blobA)).not.toBe(NodePath.posix.dirname(blobB))
    expect(blobA).toMatch(/\/report\.blob$/)
  })

  it("reports non-file and missing blobs and removes the merge staging directory", async () => {
    const root = await mkTempDir("smthrs-merge-failed-")
    const runtime = S.Runtime.Node({ version: ">=26.4.0", executable: process.execPath })
    const packageManager = S.PackageManager.Pnpm({ version: "11.25.0", executable: "pnpm", runtime })
    const argv = plannedArgv(VitestMerge({
      packageManager,
      config: null,
      environment: "node",
      passWithNoTests: false,
      coverage: true,
      cwd: ".",
      timeoutMs: 60_000,
      blobPaths: ["report.blob"]
    }))
    const run = () =>
      spawnSync(argv[0]!, argv.slice(1), {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root }
      })
    await Fs.mkdir(NodePath.join(root, "report.blob"))
    const invalid = run()
    expect(invalid.status).toBe(1)
    expect(invalid.stderr).toBe("smthrs: vitest merge staging failed: Error: expected regular blob file: report.blob\n")
    expect(await Fs.readdir(root)).toEqual(["report.blob"])
    await Fs.rmdir(NodePath.join(root, "report.blob"))
    const missing = run()
    expect(missing.status).toBe(1)
    expect(missing.stderr).toContain("smthrs: vitest merge staging failed: Error: ENOENT")
    expect(await Fs.readdir(root)).toEqual([])
  })

  it("plans VitestUnitCoverage, VitestUnitPlain, VitestMerge, and VitestUnitSuite declarations cleanly", () => {
    const runtime = S.Runtime.Node({ version: ">=26.4.0", executable: "custom-node" })
    const pm = S.PackageManager.Pnpm({ version: "11.25.0", executable: "pnpm", runtime })

    const covWithRuntime = VitestUnitCoverage({
      runtime,
      packageManager: pm,
      config: S.file("vitest.config.ts"),
      environment: "node",
      passWithNoTests: false,
      coverage: true,
      cwd: "pkg",
      timeoutMs: 60_000,
      unitFile: "pkg/test/a.test.ts",
      blobPath: ".cache/smthrs-vitest-units/t/a/report.blob"
    })
    expect(Target.metadata(covWithRuntime).outputs).toEqual({
      cwd: ".",
      paths: [".cache/smthrs-vitest-units/t/a/report.blob"]
    })
    expect(Target.plan(covWithRuntime)).toBeDefined()

    const covFallbackNode = VitestUnitCoverage({
      config: null,
      environment: "node",
      passWithNoTests: false,
      coverage: true,
      cwd: "pkg",
      timeoutMs: 60_000,
      unitFile: "pkg/test/a.test.ts",
      blobPath: ".cache/smthrs-vitest-units/t/a/report.blob"
    })
    expect(() => Target.plan(covFallbackNode)).toThrow(/no package manager/)

    const covFromPmOnly = VitestUnitCoverage({
      packageManager: pm,
      config: null,
      environment: "node",
      passWithNoTests: false,
      coverage: true,
      cwd: "pkg",
      timeoutMs: 60_000,
      unitFile: "pkg/test/a.test.ts",
      blobPath: ".cache/smthrs-vitest-units/t/a/report.blob"
    })
    expect(Target.plan(covFromPmOnly)).toBeDefined()

    const plain = VitestUnitPlain({
      packageManager: pm,
      config: null,
      environment: "node",
      passWithNoTests: false,
      coverage: false,
      cwd: "pkg",
      timeoutMs: 60_000,
      unitFile: "pkg/test/a.test.ts"
    })
    expect(Target.plan(plain)).toBeDefined()

    const merge = VitestMerge({
      packageManager: pm,
      config: S.file("vitest.config.ts"),
      environment: "node",
      passWithNoTests: false,
      coverage: true,
      bail: 1,
      cwd: "pkg",
      timeoutMs: 60_000,
      blobPaths: [".cache/smthrs-vitest-units/t/a/report.blob"]
    })
    expect(Target.plan(merge)).toBeDefined()

    const suite = VitestUnitSuite({ hosts: ["linux", "darwin"] })
    expect(Target.metadata(suite).hosts).toEqual(["linux", "darwin"])
    expect(Target.plan(suite)).toBeDefined()
  })
})

describe("open runtime path probe detection", () => {
  const probe = (code: string): boolean => hasOpenRuntimePathProbe(parseModule("sample.ts", code))

  it("treats closed static URLs, import.meta.env, and non-evaluated identifier slots as closed", () => {
    expect(probe(`
      export const a = new URL("./data.json", import.meta.url)
      export const b = new URL(\`./other.json\`, import.meta.url)
      import { __dirname as localDirectory } from "./paths.ts"
      export const env = import.meta.env
      export interface Shape { readonly __dirname: string }
      export const fn = (obj: { readonly __dirname: string }) => {
        const __dirname = obj.__dirname
        return { __dirname: obj.__dirname }
      }
    `)).toBe(false)
  })

  it("detects every unmodeled runtime path probe", () => {
    expect(probe(`export const d = import.meta.dirname\nexport const after = 1\n`)).toBe(true)
    expect(probe(`export const f = import.meta.filename`)).toBe(true)
    expect(probe(`export const u = import.meta.url`)).toBe(true)
    expect(probe(`export const d = new URL(dynamicName, import.meta.url)`)).toBe(true)
    expect(probe(`export const m = import.meta["dirname"]`)).toBe(true)
    expect(probe(`export const m = import.meta`)).toBe(true)
    expect(probe(`export const c = process.cwd()`)).toBe(true)
    expect(probe(`export const c = globalThis.process.cwd()`)).toBe(true)
    expect(probe(`export const c = import.meta.resolve("lib")`)).toBe(true)
    expect(probe(`export const c = import.meta.glob("./*.ts")`)).toBe(true)
    expect(probe(`export default { "setupFiles": "./test/setup.ts" }`)).toBe(true)
    expect(probe(`export default { globalSetup: [custom] }`)).toBe(true)
    expect(
      hasOpenRuntimePathProbe(
        parseModule("config.ts", "export default { globalSetup: [\"./shared.ts\"] }"),
        (file) => file === "./shared.ts"
      )
    ).toBe(false)
    expect(probe(`export const d = __dirname`)).toBe(true)
    expect(probe(`export const f = __filename`)).toBe(true)
  })

  it("distinguishes documented tools from runtime access, even after another comment", async () => {
    const files: Record<string, string> = {
      "inventory.vibe":
        "export const name = '🛠'\r\n/** The `glob` patterns a runner reads. */\r\nexport type Row = string",
      "runner.ts": "// Deno and Bun both support this option.\nexport const enabled = true",
      "plain.ts": "export const enabled = true",
      "actual.ts": "/** Bun */\nimport { existsSync as check } from 'node:fs'\ncheck('unlisted')",
      "child.ts": "import { spawn as run } from 'node:child_process'",
      "before.ts": "Bun.file('data')\n/** Deno */\nexport const value = 1",
      "after.ts": "// Bun\nexport const a = 1\nDeno.readFile('data')\n/** Bun */\nexport const b = 2",
      "template.ts": "const source = `\n// Bun\n`",
      "paths.ts": "/** Deno */\nexport const root = import.meta.dirname",
      "runtime.ts": "const url = 'https://example.org/'\nreadFileSync('data')"
    }
    const open = await classifyOpenProbeFiles(Object.keys(files), { readText: async (name) => files[name]! })
    expect([...open].sort()).toEqual([
      "actual.ts",
      "after.ts",
      "before.ts",
      "child.ts",
      "paths.ts",
      "runtime.ts",
      "template.ts"
    ])
  })

  it("fails closed when reading or parsing a candidate source throws", async () => {
    const readFailed = await classifyOpenProbeFiles(["src/a.ts", "src/a.d.ts", "data/x.json"], {
      readText: async () => {
        throw new Error("EACCES")
      }
    })
    expect([...readFailed]).toEqual(["src/a.ts"])

    const parseFailed = await classifyOpenProbeFiles(["src/b.ts", "src/clean.ts"], {
      readText: async (file) => file === "src/b.ts" ? "export const x = import.meta.dirname\n" : "export const x = 1\n",
      parse: () => {
        throw new Error("parser crashed")
      }
    })
    expect([...parseFailed]).toEqual(["src/b.ts"])
  })
})

// Windows package managers commonly use command shims. The file runners
// need a directly executable command, so Windows retains the native suite.
it.runIf(process.platform === "win32")("keeps the native Vitest target on Windows", async () => {
  const fx = await makeFixture({ executableOverride: process.execPath })
  const result = await plan({
    environment,
    index: fx.index,
    cacheDirectory: ".flows",
    verb: "test",
    patterns: ["//pkg:test"]
  })
  expect(result.nodes.get("//pkg:test")!.rule).toBe("Vitest")
  expect([...result.nodes.keys()].some((label) => label.startsWith("//pkg:test#"))).toBe(false)
})

describe.skipIf(process.platform === "win32")("PackageExec.plan Vitest file units expansion and isolation", () => {
  it("keeps coverage blobs local to their checkout even with the same test bytes and tool", async () => {
    const first = await makeFixture({})
    const second = await makeFixture({ executableOverride: first.pnpm })
    const key = async (fx: typeof first) => {
      const planned = await plan({
        environment,
        index: fx.index,
        cacheDirectory: ".flows",
        verb: "test",
        patterns: ["//pkg:test"]
      })
      const unit = planned.nodes.get("//pkg:test#test/a.test.ts")!
      expect(unit.keyMaterial.body).toMatchObject({ vitestUnit: { coverageRoot: Input.digestText(fx.root) } })
      return unit.keyPreview
    }
    expect(await key(first)).not.toBe(await key(second))
  })

  it("retains git inputs, accepts an inherited manager and falls back if a test vanished since planning", async () => {
    const fx = await makeFixture({ units: "target" })
    const planned = await plan({
      environment,
      index: fx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })
    const root = planned.nodes.get("//pkg:test")!
    const parent = {
      ...root,
      planningKind: undefined,
      attrs: {
        ...Target.metadata(fx.testTarget).attrs as Record<string, unknown>,
        units: "file",
        packageManager: undefined
      },
      declaredInputs: [...root.declaredInputs, { declaration: Input.gitDiff("HEAD"), files: [], digest: "patch" }]
    }
    const context: ExpansionContext = {
      root: fx.root,
      cacheDirectory: ".flows",
      packageFormat: 1,
      signal: undefined,
      io: undefined,
      digests: SafeFs.makeDigestIndex(),
      walks: Input.makeWalkCache(),
      nodes: new Map(),
      store: async () => undefined
    }
    await expandVitestNode(context, parent as Parameters<typeof expandVitestNode>[1])
    const unit = context.nodes.get("//pkg:test#test/a.test.ts")!
    expect(unit.declaredInputs.some((entry) => entry.declaration._tag === "GitDiff")).toBe(true)
    const missing = { ...parent, attrs: { ...parent.attrs, tests: [S.file("test/gone.test.ts")] } }
    expect(await expandVitestNode(context, missing as Parameters<typeof expandVitestNode>[1])).toBe(missing)
  })

  it("expands Vitest({ units: 'file' }) into per-file cached units + root merge preserving the root label", async () => {
    const fx = await makeFixture({
      withNodeModules: true,
      bail: 1,
      hosts: ["linux", "darwin", "win32"],
      extraFiles: {
        // Reached by vitest.config.ts even though outside declared `sources`, exercising missingToDigest.
        "pkg/outside-helper.ts": "/** A helper for Bun and Deno. */\nexport const helper = 42\n"
      },
      configText:
        `import "./outside-helper.ts"\nexport default { test: { setupFiles: [new URL("./setup.ts", import.meta.url).pathname] } }\n`
    })

    const planned = await plan({
      environment,
      index: fx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })
    expect(planned.roots).toEqual(["//pkg:test"])

    const mergeNode = planned.nodes.get("//pkg:test")!
    const unitA = planned.nodes.get("//pkg:test#test/a.test.ts")!
    const unitB = planned.nodes.get("//pkg:test#test/b.test.ts")!
    const unitC = planned.nodes.get("//pkg:test#test/c.test.ts")!

    expect(mergeNode.rule).toBe("Vitest")
    expect(syntheticMeta(mergeNode.declaration)?.kind).toBe("merge")
    expect(syntheticMeta(unitA.declaration)?.kind).toBe("unit")
    expect(mergeNode.dependencies).toEqual([
      "//pkg:test#test/a.test.ts",
      "//pkg:test#test/b.test.ts",
      "//pkg:test#test/c.test.ts",
      "//pkg:lib"
    ])
    expect(unitA.outFiles).toHaveLength(1)
    expect(unitA.outFiles[0]).toMatch(/^node_modules\/\.cache\/smthrs-vitest-units\/.*\/report\.blob$/)
    expect(unitA.declaredOutputs).toEqual({ cwd: ".", paths: unitA.outFiles })
    expect(unitA.dependencies).toEqual(["//pkg:lib"])

    // Editing a private fixture or source reached ONLY by test/a.test.ts re-keys ONLY unit A + merge.
    await write(fx.root, "pkg/data/private-a.json", `{"owner":"a","v":2}\n`)
    const afterPrivateA = await plan({
      environment,
      index: fx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })
    expect(afterPrivateA.nodes.get("//pkg:test#test/a.test.ts")!.keyPreview).not.toBe(unitA.keyPreview)
    expect(afterPrivateA.nodes.get("//pkg:test#test/b.test.ts")!.keyPreview).toBe(unitB.keyPreview)
    expect(afterPrivateA.nodes.get("//pkg:test#test/c.test.ts")!.keyPreview).toBe(unitC.keyPreview)
    expect(afterPrivateA.nodes.get("//pkg:test")!.keyPreview).not.toBe(mergeNode.keyPreview)

    // Editing src/shared.ts re-keys units A and B, leaving unrelated unit C identical.
    const keyABeforeShared = afterPrivateA.nodes.get("//pkg:test#test/a.test.ts")!.keyPreview
    await write(fx.root, "pkg/src/shared.ts", "export const shared = 2\n")
    const afterShared = await plan({
      environment,
      index: fx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })
    expect(afterShared.nodes.get("//pkg:test#test/a.test.ts")!.keyPreview).not.toBe(keyABeforeShared)
    expect(afterShared.nodes.get("//pkg:test#test/b.test.ts")!.keyPreview).not.toBe(unitB.keyPreview)
    expect(afterShared.nodes.get("//pkg:test#test/c.test.ts")!.keyPreview).toBe(unitC.keyPreview)

    // Editing an unreached shared fixture invalidates ALL units (conservative fallback).
    const keysBeforeUnreached = [
      afterShared.nodes.get("//pkg:test#test/a.test.ts")!.keyPreview,
      afterShared.nodes.get("//pkg:test#test/b.test.ts")!.keyPreview,
      afterShared.nodes.get("//pkg:test#test/c.test.ts")!.keyPreview
    ]
    await write(fx.root, "pkg/data/unreached.json", `{"shared":"changed"}\n`)
    const afterUnreached = await plan({
      environment,
      index: fx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })
    expect(afterUnreached.nodes.get("//pkg:test#test/a.test.ts")!.keyPreview).not.toBe(keysBeforeUnreached[0])
    expect(afterUnreached.nodes.get("//pkg:test#test/b.test.ts")!.keyPreview).not.toBe(keysBeforeUnreached[1])
    expect(afterUnreached.nodes.get("//pkg:test#test/c.test.ts")!.keyPreview).not.toBe(keysBeforeUnreached[2])
  })

  it("fails closed per unit on dynamic imports, unresolved specifiers, and open runtime path probes", async () => {
    const fx = await makeFixture({
      extraFiles: {
        "pkg/dist/large.js": " ".repeat(8_388_609),
        "pkg/test/bundle.test.ts": "export const bundle = new URL(\"../dist/large.js\", import.meta.url)\n",
        "pkg/test/fs.test.ts":
          "import { existsSync as check } from \"node:fs\"\nif (check(\"src/c.ts\")) throw Error(\"present\")\n",
        "pkg/test/dyn.test.ts": `export const load = (name: string) => import(name)\n`,
        "pkg/test/probe.test.ts": `export const dir = import.meta.dirname\n`,
        "pkg/test/missing.test.ts": `import "./does-not-exist.ts"\nexport const x = 1\n`,
        "pkg/src/linked-target.txt": "link-target\n"
      },
      extraSources: [S.link("src/alias.txt")]
    })
    await Fs.symlink("linked-target.txt", NodePath.join(fx.root, "pkg/src/alias.txt"))

    const before = await plan({
      environment,
      index: fx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })
    // Complete unit still carries non-file/glob sources (S.link) verbatim.
    const unitBInputs = before.nodes.get("//pkg:test#test/b.test.ts")!.declaredInputs
    expect(unitBInputs.some((entry) => entry.declaration._tag === "Link")).toBe(true)

    // Edit pkg/src/c.ts (reached ONLY by c.test.ts):
    // - b.test.ts (complete) MUST keep its key
    // - dyn.test.ts, probe.test.ts, missing.test.ts (incomplete) MUST ALL re-key (fail closed)!
    await write(fx.root, "pkg/src/c.ts", "export const c = 999\n")
    const after = await plan({
      environment,
      index: fx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })

    expect(after.nodes.get("//pkg:test#test/b.test.ts")!.keyPreview).toBe(
      before.nodes.get("//pkg:test#test/b.test.ts")!.keyPreview
    )
    expect(after.nodes.get("//pkg:test#test/c.test.ts")!.keyPreview).not.toBe(
      before.nodes.get("//pkg:test#test/c.test.ts")!.keyPreview
    )
    expect(after.nodes.get("//pkg:test#test/bundle.test.ts")!.keyPreview).not.toBe(
      before.nodes.get("//pkg:test#test/bundle.test.ts")!.keyPreview
    )
    // A small set of files invalidated by any input still shares one invocation.
    expect(after.nodes.get("//pkg:test#test/bundle.test.ts")!.attrs).toMatchObject({
      additionalFiles: [
        "pkg/test/dyn.test.ts",
        "pkg/test/fs.test.ts",
        "pkg/test/missing.test.ts",
        "pkg/test/probe.test.ts"
      ]
    })
    expect([...after.nodes.keys()].filter((label) => label.includes("#"))).toHaveLength(4)
  })

  it("bounds coverage retries while every open file still depends on all declared inputs", async () => {
    const files = Array.from({ length: 17 }, (_, i) => `pkg/test/open-${i}.test.ts`)
    const fx = await makeFixture({
      tests: [S.glob("test/open-*.test.ts")],
      extraFiles: Object.fromEntries(files.map((file) => [file, "export const dir = process.cwd()\n"]))
    })
    const inspect = async () => {
      const graph = await plan({
        environment,
        index: fx.index,
        cacheDirectory: ".flows",
        verb: "test",
        patterns: ["//pkg:test"]
      })
      const merge = graph.nodes.get("//pkg:test")!
      const batches = merge.dependencies.filter((label) => label.includes("#")).map((label) => {
        const unit = graph.nodes.get(label)!
        const attrs = unit.attrs as { unitFile: string; additionalFiles: ReadonlyArray<string>; blobPath: string }
        return { files: [attrs.unitFile, ...attrs.additionalFiles], key: unit.keyPreview, blob: attrs.blobPath }
      })
      expect(batches).toHaveLength(3)
      expect(batches.flatMap((batch) => batch.files).sort()).toEqual([...files].sort())
      expect(Math.max(...batches.map((batch) => batch.files.length))).toBeLessThanOrEqual(8)
      expect(new Set(batches.map((batch) => batch.blob)).size).toBe(batches.length)
      expect(merge.attrs).toMatchObject({ blobPaths: expect.arrayContaining(batches.map((batch) => batch.blob)) })
      return batches
    }
    const before = await inspect()
    expect(await inspect()).toEqual(before)
    await write(fx.root, "pkg/src/c.ts", "export const c = 999\n")
    const after = await inspect()
    for (const [i, batch] of after.entries()) {
      expect(batch.files).toEqual(before[i]!.files)
      expect(batch.key).not.toBe(before[i]!.key)
    }
  })

  it("budgets each coverage command independently when all paths together exceed 16 KiB", async () => {
    const files = Array.from({ length: 96 }, (_, i) => `pkg/test/open-${"x".repeat(160)}-${i}.test.ts`)
    expect(Buffer.byteLength(JSON.stringify(files))).toBeGreaterThan(16_384)
    const fx = await makeFixture({
      tests: [S.glob("test/open-*.test.ts")],
      extraFiles: Object.fromEntries(files.map((file) => [file, "export const dir = process.cwd()\n"]))
    })
    const graph = await plan({
      environment,
      index: fx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })
    const merge = graph.nodes.get("//pkg:test")!
    const units = merge.dependencies.filter((label) => label.includes("#")).map((label) => graph.nodes.get(label)!)
    expect(units).toHaveLength(12)
    const covered = units.flatMap(({ attrs }) => {
      const { unitFile, additionalFiles } = attrs as { unitFile: string; additionalFiles: ReadonlyArray<string> }
      return [unitFile, ...additionalFiles]
    })
    expect(covered.sort()).toEqual([...files].sort())
    const blobs = units.map((unit) => (unit.attrs as { blobPath: string }).blobPath)
    expect(new Set(blobs).size).toBe(units.length)
    expect(merge.attrs).toMatchObject({ blobPaths: blobs })
  })

  it("keeps the whole suite if the merge would need an oversized list of blobs", async () => {
    const files = Array.from({ length: 200 }, (_, i) => `pkg/test/closed-${i}.test.ts`)
    const fx = await makeFixture({
      tests: [S.glob("test/closed-*.test.ts")],
      extraFiles: Object.fromEntries(files.map((file) => [file, "export const value = 42\n"]))
    })
    const graph = await plan({
      environment,
      index: fx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })
    expect(graph.nodes.get("//pkg:test")!.declaration).toBe(fx.testTarget)
    expect([...graph.nodes.keys()].some((label) => label.includes("#"))).toBe(false)
  })

  it("expands coverage: false into plain units plus a Suite root with no merge step", async () => {
    const fx = await makeFixture({
      coverage: false,
      config: null,
      omitEnv: true,
      omitRuntime: true,
      hosts: ["linux", "darwin", "win32"]
    })
    const planned = await plan({
      environment,
      index: fx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })
    const root = planned.nodes.get("//pkg:test")!
    expect(root.rule).toBe("Suite")
    expect(syntheticMeta(root.declaration)?.kind).toBe("suite")
    expect(root.members).toEqual([
      "//pkg:test#test/a.test.ts",
      "//pkg:test#test/b.test.ts",
      "//pkg:test#test/c.test.ts"
    ])
    const unitA = planned.nodes.get("//pkg:test#test/a.test.ts")!
    expect(unitA.outFiles).toEqual([])
    expect(unitA.declaredOutputs).toBeUndefined()
  })

  it("never drops a globbed setup file imported by just one sibling", async () => {
    const fx = await makeFixture({
      extraSources: [S.glob("test/*.ts")],
      configText: "export default {test: {setupFiles: [\"./test/setup.ts\"]}}",
      extraFiles: { "pkg/test/setup.ts": "export const shared = true", "pkg/test/a.test.ts": "import \"./setup.ts\"" }
    })
    const measure = async () =>
      (await plan({ environment, index: fx.index, cacheDirectory: ".flows", verb: "test", patterns: ["//pkg:test"] }))
        .nodes.get("//pkg:test")!
    const first = await measure()
    expect(syntheticMeta(first.declaration)).toBeUndefined()
    await write(fx.root, "pkg/test/setup.ts", "export const shared = false")
    expect((await measure()).keyPreview).not.toBe(first.keyPreview)
  })

  it("propagates library output changes to every unit and the merge", async () => {
    const fx = await makeFixture({
      tests: [S.glob("test/*.test.ts", { exclude: ["test/c.test.ts"] })],
      extraFiles: { "pkg/test/a.test.ts": "import { it } from \"vitest\"; it(\"a\", () => {})" }
    })
    const measure = async () =>
      (await plan({ environment, index: fx.index, cacheDirectory: ".flows", verb: "test", patterns: ["//pkg:test"] }))
        .nodes
    await Fs.symlink(
      NodePath.resolve(import.meta.dirname, "../node_modules"),
      NodePath.join(fx.root, "pkg/node_modules"),
      "dir"
    )
    const first = await measure()
    expect(first.has("//pkg:test#test/c.test.ts")).toBe(false)
    expect(first.get("//pkg:test#test/a.test.ts")!.keyMaterial.body).toMatchObject({ vitestUnit: { complete: true } })
    await write(fx.root, "pkg/lib/out.ts", "export const libOut = 2")
    const next = await measure()
    for (const label of ["//pkg:test", "//pkg:test#test/a.test.ts", "//pkg:test#test/b.test.ts"]) {
      expect(next.get(label)!.keyPreview).not.toBe(first.get(label)!.keyPreview)
    }
  })

  it("uses a single ordinary suite when all files fit one group and none can be reused independently", async () => {
    const fx = await makeFixture({
      extraFiles: {
        "pkg/src/shared.ts": "export const shared = process.cwd()\n",
        "pkg/src/c.ts": "export const c = process.cwd()\n"
      }
    })
    const planned = await plan({
      environment,
      index: fx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })
    expect(syntheticMeta(planned.nodes.get("//pkg:test")!.declaration)).toBeUndefined()
  })

  it("falls back conservatively to monolithic Vitest on every ineligible or unclosed configuration", async () => {
    const cases: Array<Parameters<typeof makeFixture>[0]> = [
      { units: "target" },
      { cache: false },
      { sandbox: "none" },
      { executableOverride: "/nonexistent/smthrs-missing-pnpm-bin" },
      { tests: [S.file("test/a.test.ts")] },
      { tests: [S.glob("test/empty/**/*.test.ts", { allowEmpty: true })] },
      { tests: [S.link("test/linked.test.ts")], symlinks: [["pkg/test/linked.test.ts", "a.test.ts"]] },
      { tsconfigText: "{ invalid json" },
      { configText: `export const dir = new URL(".", import.meta.url)\nexport default {}\n` },
      { configText: `export const dir = import.meta.dirname\nexport default {}\n` },
      { configText: `import "./missing-config-dep.ts"\nexport default {}\n` },
      { withInstallDep: true }
    ]
    for (const cfg of cases) {
      const fx = await makeFixture(cfg)
      const planned = await plan({
        environment,
        index: fx.index,
        cacheDirectory: ".flows",
        verb: "test",
        patterns: ["//pkg:test"]
      })
      expect(planned.nodes.has("//pkg:test#test/a.test.ts")).toBe(false)
      expect(syntheticMeta(planned.nodes.get("//pkg:test")!.declaration)).toBeUndefined()
      if (cfg?.withInstallDep === true) {
        const refreshed = await planAfterInstall(
          { environment, index: fx.index, cacheDirectory: ".flows", verb: "test", patterns: ["//pkg:test"] },
          new Set(["//pkg:install"]),
          planned.nodes.get("//pkg:test")!,
          planned.nodes,
          planned.installedTrees
        )
        expect(refreshed.nodes.has("//pkg:test")).toBe(true)
        expect(refreshed.nodes.has("//pkg:test#test/a.test.ts")).toBe(false)
      }
    }
  })

  it("re-plans synthetic unit, merge, and suite nodes accurately and detects mid-run edits and deletions", async () => {
    const fx = await makeFixture()
    const planned = await plan({
      environment,
      index: fx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })
    const rp = replanner(
      { environment, index: fx.index, cacheDirectory: ".flows", verb: "test", patterns: ["//pkg:test"] },
      planned.nodes,
      planned.installedTrees
    )
    try {
      const lib = planned.nodes.get("//pkg:lib")!
      const unitA = planned.nodes.get("//pkg:test#test/a.test.ts")!
      const unitB = planned.nodes.get("//pkg:test#test/b.test.ts")!
      const unitC = planned.nodes.get("//pkg:test#test/c.test.ts")!
      const merge = planned.nodes.get("//pkg:test")!

      // The first measurement already planned every sibling, but a
      // changed dependency must invalidate the whole measurement.
      await rp.plan(unitA, [lib], "afresh", fx.root)
      const shared = await rp.plan(unitB, [lib], "shared", fx.root)
      expect(await rp.plan(unitB, [lib], "shared", fx.root)).toBe(shared)
      const changedLib = { ...lib, keyPreview: "changed" }
      expect((await rp.plan(unitB, [changedLib], "shared", fx.root)).keyPreview).not.toBe(shared.keyPreview)
      // Editing sibling b.test.ts does NOT move unit A's replanned key.
      await write(fx.root, "pkg/test/b.test.ts", `import { b } from "../src/b.ts"\nexport const ok = b + 1\n`)
      const unitAAfterSibling = await rp.plan(unitA, [lib], "after", fx.root)
      expect(unitAAfterSibling.keyPreview).toBe(unitA.keyPreview)

      // Editing a.test.ts DOES move unit A's replanned key.
      await write(
        fx.root,
        "pkg/test/a.test.ts",
        `import { a } from "../src/a.ts"\nexport const ref = new URL("../data/private-a.json", import.meta.url)\nexport const ok = a + 9\n`
      )
      const unitAAfterEdit = await rp.plan(unitA, [lib], "after", fx.root)
      expect(unitAAfterEdit.keyPreview).not.toBe(unitA.keyPreview)

      // Replanning merge node honors settled unit run keys and detects newly added test files.
      const mergeWithSettled = await rp.plan(merge, [lib, unitAAfterEdit, unitB, unitC], "after", fx.root)
      expect(mergeWithSettled.keyPreview).not.toBe(merge.keyPreview)

      await write(fx.root, "pkg/test/d.test.ts", "export const ok = 4\n")
      const mergeWithNewTest = await rp.plan(merge, [lib, unitAAfterEdit, unitB, unitC], "after", fx.root)
      expect(mergeWithNewTest.dependencies).toContain("//pkg:test#test/d.test.ts")
      expect(mergeWithNewTest.keyPreview).not.toBe(mergeWithSettled.keyPreview)

      // Deleting a unit's test file mid-run fails replanning closed.
      await Fs.rm(NodePath.join(fx.root, "pkg/test/d.test.ts"))
      const unitD = mergeWithNewTest.dependencies.find((label) => label.endsWith("#test/d.test.ts"))!
      const dNode = await plan({
        environment,
        index: fx.index,
        cacheDirectory: ".flows",
        verb: "test",
        patterns: ["//pkg:test"]
      })
      expect(dNode.nodes.has(unitD)).toBe(false)
      await Fs.rm(NodePath.join(fx.root, "pkg/test/a.test.ts"))
      await expect(rp.plan(unitA, [lib], "after", fx.root)).rejects.toThrow(/no longer discovered/)
    } finally {
      await rp.close()
    }

    // Coverage-disabled Suite root replans cleanly with settled units too.
    const plainFx = await makeFixture({ coverage: false, config: null })
    const plainPlan = await plan({
      environment,
      index: plainFx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })
    const plainRp = replanner(
      { environment, index: plainFx.index, cacheDirectory: ".flows", verb: "test", patterns: ["//pkg:test"] },
      plainPlan.nodes,
      plainPlan.installedTrees
    )
    try {
      const suite = plainPlan.nodes.get("//pkg:test")!
      const settledUnits = suite.dependencies.map((label) => plainPlan.nodes.get(label)!)
      const replannedSuite = await plainRp.plan(suite, settledUnits, "after", plainFx.root)
      expect(replannedSuite.rule).toBe("Suite")
      expect(replannedSuite.keyPreview).toBe(suite.keyPreview)
    } finally {
      await plainRp.close()
    }
  })
})

const capturingReporter = (chunks: Array<string>): Reporter.Reporter => ({
  renderer: "plain",
  begin: () => undefined,
  targetStarted: () => undefined,
  targetFinished: () => undefined,
  toolOutput: (_label, _stream, text) => {
    chunks.push(text)
  },
  note: () => undefined,
  warn: () => undefined,
  summary: () => undefined,
  close: () => undefined
})

describe.skipIf(process.platform === "win32")("PackageExec.run end-to-end Vitest file units execution", () => {
  it("merges real Vitest v8 coverage and fails the suite when one branch loses coverage", async () => {
    const tools = await mkTempDir("vu-real-")
    const modules = NodePath.resolve(import.meta.dirname, "../node_modules")
    const cli = NodePath.join(modules, "vitest/vitest.mjs")
    const manager = await writeExecutable(
      NodePath.join(tools, "pnpm"),
      `#!/usr/bin/env node
if (process.argv.includes("--version")) console.log("11.25.0")
else {
  const index = process.argv.indexOf("vitest")
  if (index === -1) process.exit(2)
  process.argv = [process.execPath, ${JSON.stringify(cli)}, ...process.argv.slice(index + 1)]
  import(require("node:url").pathToFileURL(process.argv[1]).href)
}
`
    )
    const fx = await makeFixture({
      executableOverride: manager,
      confinement: "none",
      configText: `export default { test: { coverage: { enabled: true, provider: "v8", include: ["src/branch.ts"],
        thresholds: { branches: 100, lines: 100, functions: 100, statements: 100 } } } }\n`,
      extraFiles: {
        "pkg/src/branch.ts": "export const value = (flag: boolean) => flag ? 1 : 2\n",
        "pkg/test/a.test.ts":
          "import { it } from \"vitest\"; import { value } from \"../src/branch.ts\"; process.cwd(); it(\"a\", () => { value(true) })\n",
        "pkg/test/b.test.ts":
          "import { it } from \"vitest\"; import { value } from \"../src/branch.ts\"; process.cwd(); it(\"b\", () => { value(false) })\n",
        "pkg/test/c.test.ts": "import { it } from \"vitest\"; it(\"c\", () => {})\n"
      }
    })
    await Fs.symlink(modules, NodePath.join(fx.root, "pkg/node_modules"), "dir")
    const planned = await plan({
      environment,
      index: fx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })
    expect(syntheticMeta(planned.nodes.get("//pkg:test")!.declaration)?.kind).toBe("merge")
    expect(planned.nodes.get("//pkg:test#test/a.test.ts")!.attrs).toMatchObject({
      additionalFiles: ["pkg/test/b.test.ts"]
    })
    const chunks: Array<string> = []
    const run = () =>
      runPackage({
        environment,
        index: fx.index,
        cacheDirectory: ".flows",
        verb: "test",
        patterns: ["//pkg:test"],
        readCache: false,
        reporter: capturingReporter(chunks)
      })
    expect((await run()).ok, chunks.join("").slice(-3000)).toBe(true)
    // Put the two branch witnesses in different batches. Neither batch
    // reaches the threshold alone. Only the merged result can pass.
    for (let i = 0; i < 7; i++) {
      await write(
        fx.root,
        `pkg/test/aux-${i}.test.ts`,
        "import { it } from \"vitest\"; process.cwd(); it(\"aux\", () => {})\n"
      )
    }
    const split = await plan({
      environment,
      index: fx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"]
    })
    expect(split.nodes.get("//pkg:test")!.dependencies).toContain("//pkg:test#test/b.test.ts")
    chunks.length = 0
    expect((await run()).ok, chunks.join("").slice(-3000)).toBe(true)
    chunks.length = 0
    await Fs.unlink(NodePath.join(fx.root, "pkg/test/b.test.ts"))
    expect((await run()).ok).toBe(false)
    expect(chunks.join("")).toMatch(/branches.*threshold|threshold.*branches/i)
  }, 180_000)

  it("runs units, merges exact current blobs (ignoring deleted stale blobs), enforces coverage thresholds, and fails on missing blob", async () => {
    const fx = await makeFixture({ confinement: "none" })
    const outputLines: Array<string> = []
    const run = () =>
      runPackage({
        environment,
        index: fx.index,
        cacheDirectory: ".flows",
        verb: "test",
        patterns: ["//pkg:test"],
        readCache: false,
        reporter: capturingReporter(outputLines)
      })

    // 1. Clean 3-unit run writes 3 blobs and merges exactly 3 blobs.
    const first = await run()
    expect(first.ok).toBe(true)
    expect(outputLines.join("")).toContain("MERGED:3")

    // 2. Delete test/c.test.ts while leaving its old blob on disk: merge MUST stage ONLY the 2 remaining blobs!
    const staleBlob = unitBlobPath(".cache/smthrs-vitest-units", "//pkg:test", "pkg/test/c.test.ts")
    expect(NodeFs.existsSync(NodePath.join(fx.root, staleBlob))).toBe(true)
    await Fs.rm(NodePath.join(fx.root, "pkg/test/c.test.ts"))
    outputLines.length = 0
    const afterDelete = await run()
    expect(afterDelete.ok).toBe(true)
    expect(outputLines.join("")).toContain("MERGED:2")

    // 3. Coverage gate failure: unit passes, root merge node fails on threshold error.
    await write(fx.root, "pkg/test/b.test.ts", `import { b } from "../src/b.ts"\n// UNCOVERED\nexport const ok = b\n`)
    const uncovered = await run()
    expect(uncovered.ok).toBe(false)
    expect(uncovered.results.find((row) => row.label === "//pkg:test#test/b.test.ts")?.status).toBe("ran")
    expect(uncovered.results.find((row) => row.label === "//pkg:test")?.status).toBe("failed")

    // 4. Missing blob fail-closed: unit exits 0 without writing blob -> CaptureOutputs fails the unit.
    await write(fx.root, "pkg/test/b.test.ts", `import { b } from "../src/b.ts"\n// NOBLOB\nexport const ok = b\n`)
    const missingBlob = await run()
    expect(missingBlob.ok).toBe(false)
    expect(missingBlob.results.find((row) => row.label === "//pkg:test#test/b.test.ts")?.status).toBe("failed")

    // 5. coverage: false runs plain units under Suite with ZERO merge invocations.
    const plainFx = await makeFixture({ coverage: false, config: null, confinement: "none" })
    const plainOut: Array<string> = []
    const plainRun = await runPackage({
      environment,
      index: plainFx.index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//pkg:test"],
      readCache: false,
      reporter: capturingReporter(plainOut)
    })
    expect(plainRun.ok).toBe(true)
    expect(plainOut.join("")).not.toContain("MERGED:")
    expect(plainOut.join("")).toContain("PLAIN:")
  })

  confinedIt(
    "reuses cached sibling units, restores deleted blobs from CAS, and re-runs only affected units",
    async () => {
      vi.stubEnv("PATH", environment.PATH)
      const fx = await makeFixture({
        withNodeModules: true,
        extraFiles: {
          "pkg/test/probe.test.ts": `export const dir = import.meta.dirname\n`
        }
      })
      const run = () =>
        runPackage({
          environment,
          index: fx.index,
          cacheDirectory: ".flows",
          verb: "test",
          patterns: ["//pkg:test"]
        })

      // Cold run: all units and merge execute and store blobs into CAS.
      const cold = await run()
      expect(cold.ok).toBe(true)
      expect(cold.results.find((row) => row.label === "//pkg:test#test/a.test.ts")?.status).toBe("ran")
      expect(cold.results.find((row) => row.label === "//pkg:test#test/b.test.ts")?.status).toBe("ran")
      expect(cold.results.find((row) => row.label === "//pkg:test")?.status).toBe("ran")

      // Warm run with no changes: every unit and merge hit cache.
      const warm = await run()
      expect(warm.ok).toBe(true)
      expect(warm.results.find((row) => row.label === "//pkg:test#test/a.test.ts")?.status).toBe("hit")
      expect(warm.results.find((row) => row.label === "//pkg:test#test/b.test.ts")?.status).toBe("hit")
      expect(warm.results.find((row) => row.label === "//pkg:test#test/c.test.ts")?.status).toBe("hit")
      expect(warm.results.find((row) => row.label === "//pkg:test#test/probe.test.ts")?.status).toBe("hit")
      expect(warm.results.find((row) => row.label === "//pkg:test")?.status).toBe("hit")

      // Edit ONLY test/a.test.ts's private fixture and delete b's blob from disk:
      // - b and c MUST hit cache (and b's missing blob MUST be restored from CAS!)
      // - a (affected) and probe (open runtime probe -> fail closed) MUST rerun
      // - merge MUST rerun and succeed with all 4 blobs!
      const bBlob = unitBlobPath("node_modules/.cache/smthrs-vitest-units", "//pkg:test", "pkg/test/b.test.ts")
      await Fs.rm(NodePath.join(fx.root, bBlob), { force: true })
      await write(fx.root, "pkg/data/private-a.json", `{"owner":"a","v":3}\n`)

      const incremental = await run()
      expect(incremental.ok).toBe(true)
      expect(incremental.results.find((row) => row.label === "//pkg:test#test/a.test.ts")?.status).toBe("ran")
      expect(incremental.results.find((row) => row.label === "//pkg:test#test/b.test.ts")?.status).toBe("hit")
      expect(incremental.results.find((row) => row.label === "//pkg:test#test/c.test.ts")?.status).toBe("hit")
      expect(incremental.results.find((row) => row.label === "//pkg:test#test/probe.test.ts")?.status).toBe("ran")
      expect(incremental.results.find((row) => row.label === "//pkg:test")?.status).toBe("ran")
      expect(NodeFs.existsSync(NodePath.join(fx.root, bBlob))).toBe(true)
    }
  )

  confinedIt("answers coverage units on a clean runner from what another runner published", async () => {
    vi.stubEnv("PATH", environment.PATH)
    const ac = new Map<string, Buffer>()
    const cas = new Map<string, Buffer>()
    const puts: Array<string> = []
    const server = createServer(async (request, response) => {
      const chunks: Array<Buffer> = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const body = Buffer.concat(chunks)
      const url = request.url!
      if (url === "/cas/findMissing") {
        const { digests } = JSON.parse(body.toString("utf8")) as { readonly digests: ReadonlyArray<string> }
        response.writeHead(200).end(JSON.stringify({ missing: digests.filter((digest) => !cas.has(digest)) }))
        return
      }
      const store = url.startsWith("/ac/") ? ac : cas
      const name = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1))
      if (request.method === "PUT") {
        puts.push(url)
        const allowed = request.headers.authorization === "Bearer writer"
        if (allowed) store.set(name, body)
        response.writeHead(allowed ? 201 : 403).end()
        return
      }
      const found = store.get(name)
      response.writeHead(found === undefined ? 404 : 200).end(found)
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const { port } = server.address() as AddressInfo
      const fx = await makeFixture({ withNodeModules: true })
      const run = async (token: "writer" | "reader") => {
        const summary = await runPackage({
          environment,
          index: fx.index,
          cacheDirectory: ".flows",
          verb: "test",
          patterns: ["//pkg:test"],
          remoteCache: {
            endpoint: `http://127.0.0.1:${port}`,
            credentials: { _tag: "split", readTokenEnv: "VU_CACHE_READ", writeTokenEnv: "VU_CACHE_WRITE" },
            readToken: () => token,
            writeToken: () => token === "writer" ? token : undefined,
            publishNamespace: undefined,
            enabled: true
          }
        })
        expect(summary.ok).toBe(true)
        return Object.fromEntries(
          summary.results.filter((row) => row.label.startsWith("//pkg:test")).map((row) => [row.label, row.status])
        )
      }
      // A hosted runner checks out at the same path with no cache directory and no blobs.
      const cleanRunner = async () => {
        await Fs.rm(NodePath.join(fx.root, ".flows"), { recursive: true, force: true })
        await Fs.rm(NodePath.join(fx.root, "node_modules/.cache"), { recursive: true, force: true })
      }
      const all = (status: string) => ({
        "//pkg:test": status,
        "//pkg:test#test/a.test.ts": status,
        "//pkg:test#test/b.test.ts": status,
        "//pkg:test#test/c.test.ts": status
      })
      expect(await run("writer")).toEqual(all("ran"))

      await cleanRunner()
      puts.length = 0
      expect(await run("reader")).toEqual(all("hit"))
      const blob = unitBlobPath("node_modules/.cache/smthrs-vitest-units", "//pkg:test", "pkg/test/b.test.ts")
      expect(await Fs.readFile(NodePath.join(fx.root, blob), "utf8")).toContain("../src/b.ts")

      // A change on the clean runner reruns the unit that reads it and the merge, and publishes nothing.
      await cleanRunner()
      await write(fx.root, "pkg/data/private-a.json", `{"owner":"a","v":2}\n`)
      expect(await run("reader")).toEqual({
        ...all("hit"),
        "//pkg:test": "ran",
        "//pkg:test#test/a.test.ts": "ran"
      })
      expect(puts).toEqual([])
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
