/**
 * Test units over real workspaces: real files, a real git repository, the
 * real loader and CLI, and real child processes. The package manager a
 * fixture declares is a small program that stands in for `pnpm exec vitest`:
 * it writes the blob a unit run writes and exits as the test file says.
 */
import { Smithers as S } from "@smthrs/targets"
import * as Input from "@smthrs/targets/Input"
import * as NodeChildProcess from "node:child_process"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import * as Affected from "../src/Affected.ts"
import { makeCli, normalizeArgv, openPackageIndex } from "../src/Cli.ts"
import * as ContainedProcess from "../src/internal/ContainedProcess.ts"
import * as Facts from "../src/internal/ModuleEvidence.ts"
import * as TestUnitGraph from "../src/internal/TestUnitGraph.ts"
import * as TestUnitSchedule from "../src/internal/TestUnitSchedule.ts"
import { byCodeUnit, sha256Hex } from "../src/internal/Text.ts"
import { PackageIndex } from "../src/PackageIndex.ts"
import * as Resolver from "../src/Resolver.ts"
import * as TestUnits from "../src/TestUnits.ts"
import { writeExecutable } from "./helpers/Executable.ts"
import { write } from "./helpers/WriteFile.ts"

const temporaryDirectories: Array<string> = []
afterAll(async () => {
  await Promise.all(temporaryDirectories.map((directory) => Fs.rm(directory, { recursive: true, force: true })))
})

const git = (root: string, ...args: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync("git", ["-C", root, ...args], { encoding: "utf8" })

const commit = (root: string): void => {
  git(root, "add", "-A")
  git(root, "-c", "user.email=t@t.t", "-c", "user.name=t", "commit", "-qm", "change")
}

/**
 * Stands in for `pnpm exec vitest`. A unit run writes its blob unless the
 * test file says NOBLOB, and fails when it says FAIL. A merge fails when a
 * blob says UNCOVERED. Every invocation is appended to `UNITS_LOG`.
 */
const manager = `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
fs.appendFileSync(process.env.UNITS_LOG, JSON.stringify(args) + "\\n")
const merge = args.find((arg) => arg.startsWith("--merge-reports="))
if (merge !== undefined) {
  const directory = merge.slice("--merge-reports=".length)
  const blobs = fs.readdirSync(directory).filter((name) => name.endsWith(".blob")).sort()
  console.log("merged " + blobs.length)
  const uncovered = blobs.some((name) => fs.readFileSync(path.join(directory, name), "utf8").includes("UNCOVERED"))
  if (uncovered) console.error("ERROR: Coverage for lines does not meet threshold")
  process.exit(uncovered ? 1 : 0)
}
const file = args[args.indexOf("--reporter=default") - 1]
const text = fs.readFileSync(file, "utf8")
const blob = args.find((arg) => arg.startsWith("--outputFile=")).slice("--outputFile=".length)
if (!text.includes("NOBLOB")) fs.writeFileSync(blob, text)
if (text.includes("FAIL")) {
  console.error("AssertionError: expected 1 to be 2 in " + file)
  process.exit(1)
}
`

interface Fixture {
  readonly root: string
  readonly log: string
  readonly index: () => Promise<PackageIndex>
  readonly invocations: () => Promise<ReadonlyArray<ReadonlyArray<string>>>
}

const target = "//pkg:test"

/**
 * A committed workspace. `pkg` holds a Vitest target split by file: `a` and
 * `b` reach `shared`, `c` reaches only its own source, `lib` reads the
 * dependency's files. `notes` belongs to another target.
 */
const fixture = async (options: { readonly tests?: string; readonly extra?: string } = {}): Promise<Fixture> => {
  const root = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-test-units-")))
  temporaryDirectories.push(root)
  const tools = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-test-units-tools-")))
  temporaryDirectories.push(tools)
  const pnpm = await writeExecutable(NodePath.join(tools, "pnpm"), manager)
  const log = NodePath.join(tools, "invocations.log")
  await write(
    root,
    "WORKSPACE.ts",
    `import { Smithers as S } from "@smthrs/targets"
export const Workspace = S.Workspace("units", {
  repository: "git+https://example.invalid/units.git",
  cache: S.Cache({ directory: ".flows" })
})
`
  )
  await write(
    root,
    "PACKAGE.ts",
    `import { Smithers as S } from "@smthrs/targets"
const notes = S.Filegroup({ srcs: [S.glob("notes/**")] })
export const Package = S.Package({ targets: { notes } })
`
  )
  await write(
    root,
    "pkg/PACKAGE.ts",
    `import { Smithers as S } from "@smthrs/targets"
const runtime = S.Runtime.Node({ version: ">=26.4.0" })
const lib = S.Filegroup({ srcs: [S.glob("lib/**")] })
const whole = S.Vitest({
  tests: [S.glob("test/**/*.test.ts")],
  sources: [],
  config: null,
  environment: "node",
  passWithNoTests: false
})
const test = S.Vitest({
  tests: [${options.tests ?? `S.glob("test/**/*.test.ts", { exclude: ["test/skipped/**"] })`}],
  sources: [S.glob("src/**/*.ts"), S.glob("data/**")],
  config: S.file("vitest.config.ts"),
  environment: "node",
  passWithNoTests: false,
  units: "file",
  packageManager: S.PackageManager.Pnpm({ version: "11.25.0", executable: ${JSON.stringify(pnpm)}, runtime }),
  env: { UNITS_LOG: ${JSON.stringify(log)}, UNITS_FIXTURE: "1" },
  cwd: "pkg"
}).provide(lib)
${options.extra ?? ""}
export const Package = S.Package({ targets: { lib, test, whole${options.extra === undefined ? "" : ", extra"} } })
`
  )
  await write(root, "package.json", `${JSON.stringify({ name: "units", private: true })}\n`)
  await write(root, ".gitignore", ".flows\n")
  await write(root, "notes/readme.txt", "notes\n")
  await write(
    root,
    "pkg/vitest.config.ts",
    `export default { test: { setupFiles: [new URL("./setup.ts", import.meta.url).pathname] } }\n`
  )
  await write(root, "pkg/setup.ts", "export {}\n")
  await write(root, "pkg/src/shared.ts", "export const shared = 1\n")
  await write(root, "pkg/src/a.ts", `import { shared } from "./shared.ts"\nexport const a = shared\n`)
  await write(root, "pkg/src/b.ts", `import { shared } from "./shared.ts"\nexport const b = shared\n`)
  await write(root, "pkg/src/c.ts", "export const c = 3\n")
  await write(root, "pkg/src/unreached.ts", "export const unreached = 0\n")
  await write(root, "pkg/data/fixture.json", "{}\n")
  await write(root, "pkg/lib/out.js", "export const out = 1\n")
  await write(root, "pkg/lib/other.js", "export const other = 1\n")
  // `shared` is reached twice from this file: directly, and through `a`.
  await write(
    root,
    "pkg/test/a.test.ts",
    `import { a } from "../src/a.ts"\nimport "../src/shared.ts"\nexport const test = a\n`
  )
  await write(root, "pkg/test/b.test.ts", `import { b } from "../src/b.ts"\nexport const test = b\n`)
  await write(root, "pkg/test/c.test.ts", `import { c } from "../src/c.ts"\nexport const test = c\n`)
  await write(root, "pkg/test/lib.test.ts", `import { out } from "../lib/out.js"\nexport const test = out\n`)
  await write(root, "pkg/test/skipped/never.test.ts", "export {}\n")
  git(root, "init", "-q")
  commit(root)
  return {
    root,
    log,
    index: () => openPackageIndex({ workspace: root }),
    invocations: async () =>
      (await Fs.readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) =>
        JSON.parse(line) as ReadonlyArray<string>
      )
  }
}

const unitsOf = async (workspace: Fixture): Promise<TestUnits.Units> =>
  TestUnits.discover({ index: await workspace.index(), target, cacheDirectory: ".flows" })

/** The unit labels a set of changed files selects, each with its reason kinds. */
const selected = async (
  workspace: Fixture,
  files: ReadonlyArray<string>
): Promise<Record<string, ReadonlyArray<string>>> => {
  const index = await workspace.index()
  const units = await TestUnits.discover({ index, target, cacheDirectory: ".flows" })
  const change = TestUnits.changeOf(index, units, files, { cacheDirectory: ".flows" })
  return Object.fromEntries(
    TestUnits.select(units, change).map(({ reasons, unit }) => [
      unit.label.slice(target.length + 1),
      reasons.map((reason) => reason.kind)
    ])
  )
}

describe("unit labels", () => {
  it("joins a target and a test file and reads them back", () => {
    const unit = TestUnits.label("//pkg:test", "pkg", "pkg/test/a.test.ts")
    expect(unit).toBe("//pkg:test#test/a.test.ts")
    expect(TestUnits.parse(unit)).toEqual({ target: "//pkg:test", packagePath: "pkg", file: "pkg/test/a.test.ts" })
  })

  it("names a file of the root package and a file outside the package", () => {
    expect(TestUnits.label("//:test", "", "test/a.test.ts")).toBe("//:test#test/a.test.ts")
    expect(TestUnits.parse("//:test#test/a.test.ts")).toEqual({
      target: "//:test",
      packagePath: "",
      file: "test/a.test.ts"
    })
    const outside = TestUnits.label("//pkg:test", "pkg", "other/x.test.ts")
    expect(outside).toBe("//pkg:test#//other/x.test.ts")
    expect(TestUnits.parse(outside)?.file).toBe("other/x.test.ts")
  })

  it("keeps a # inside the file path", () => {
    expect(TestUnits.parse("//pkg:test#test/c#.test.ts")?.file).toBe("pkg/test/c#.test.ts")
  })

  it.each(["//pkg:test", "//pkg:test#", "pkg:test#a.ts", "//pkg#a.ts", "//pkg:test#//"])(
    "reads %s as no unit",
    (text) => {
      expect(TestUnits.parse(text)).toBeUndefined()
    }
  )
})

describe("discover", () => {
  it("limits a Vite dependency change to the test that reaches its importer", async () => {
    const workspace = await fixture()
    const index = await workspace.index()
    const plan = (to: string) =>
      TestUnits.discover({
        index,
        target,
        cacheDirectory: ".flows",
        evidence: Facts.buildModuleEvidence({
          ...Facts.emptyEvidence(),
          edges: [{ from: "pkg/src/c.ts", to, status: "resolved-file", kind: "vite-transform", verifiedClosed: true }]
        })
      })
    const before = await plan("pkg/src/a.ts")
    const after = await plan("pkg/src/b.ts")
    expect(after.evidenceDigest).not.toBe(before.evidenceDigest)
    expect(after.units.filter((unit, i) => unit.key !== before.units[i]!.key).map((unit) => unit.file))
      .toEqual(["pkg/test/c.test.ts"])
  })

  it("reads one unit per test file with what each reaches and what all share", async () => {
    const workspace = await fixture()
    const units = await unitsOf(workspace)
    expect(units.target).toBe(target)
    expect(units.packagePath).toBe("pkg")
    expect(units.dependencies).toEqual(["//pkg:lib"])
    expect(units.units.map((unit) => unit.label)).toEqual([
      "//pkg:test#test/a.test.ts",
      "//pkg:test#test/b.test.ts",
      "//pkg:test#test/c.test.ts",
      "//pkg:test#test/lib.test.ts"
    ])
    const [a, b, c, lib] = units.units as [TestUnits.Unit, TestUnits.Unit, TestUnits.Unit, TestUnits.Unit]
    expect(a.reached.map((file) => file.path)).toEqual(["pkg/src/a.ts", "pkg/src/shared.ts", "pkg/test/a.test.ts"])
    expect(c.reached.map((file) => file.path)).toEqual(["pkg/src/c.ts", "pkg/test/c.test.ts"])
    expect(a.reached[0]!.digest).toMatch(/^[0-9a-f]{64}$/)
    // The config, the setup file it references, and each declared input no test reaches.
    expect(units.shared.map((file) => file.path)).toEqual([
      "pkg/data/fixture.json",
      "pkg/setup.ts",
      "pkg/src/unreached.ts",
      "pkg/vitest.config.ts"
    ])
    // Only the unit that reads the dependency's files depends on it.
    expect([a, b, c, lib].map((unit) => unit.dependencies)).toEqual([[], [], [], ["//pkg:lib"]])
    expect(new Set(units.units.map((unit) => unit.key)).size).toBe(4)
  })

  it("gives a contract 9 closure that holds the reached and the shared files", async () => {
    const workspace = await fixture()
    const units = await unitsOf(workspace)
    const closure = TestUnits.closure(units, units.units[2]!)
    expect(closure).toEqual({
      strategy: "typescript",
      entries: ["pkg/test/c.test.ts"],
      files: [
        "pkg/data/fixture.json",
        "pkg/setup.ts",
        "pkg/src/c.ts",
        "pkg/src/unreached.ts",
        "pkg/test/c.test.ts",
        "pkg/vitest.config.ts"
      ].map((path) => ({ path, digest: expect.stringMatching(/^[0-9a-f]{64}$/) })),
      packages: [],
      unresolved: [],
      dynamic: []
    })
  })

  it("re-keys only the units that reach an edited file, and every unit for a shared one", async () => {
    const workspace = await fixture()
    const keys = async () =>
      Object.fromEntries((await unitsOf(workspace)).units.map((unit) => [unit.file.slice(9), unit.key]))
    const before = await keys()
    expect(await keys()).toEqual(before)
    await write(workspace.root, "pkg/src/shared.ts", "export const shared = 2\n")
    const edited = await keys()
    expect(edited["a.test.ts"]).not.toBe(before["a.test.ts"])
    expect(edited["b.test.ts"]).not.toBe(before["b.test.ts"])
    expect(edited["c.test.ts"]).toBe(before["c.test.ts"])
    expect(edited["lib.test.ts"]).toBe(before["lib.test.ts"])
    await write(workspace.root, "pkg/data/fixture.json", `{"changed":true}\n`)
    const shared = await keys()
    for (const name of Object.keys(before)) expect(shared[name]).not.toBe(edited[name])
  })

  it("puts an import the config cannot follow on every unit", async () => {
    const workspace = await fixture()
    await write(
      workspace.root,
      "pkg/vitest.config.ts",
      `import "./missing.ts"\nconst name = "x"\nawait import(name)\nexport default {}\n`
    )
    const units = await unitsOf(workspace)
    for (const unit of units.units) {
      expect(unit.unresolved).toEqual([{ from: "pkg/vitest.config.ts", specifier: "./missing.ts" }])
      expect(unit.dynamic).toEqual([{ from: "pkg/vitest.config.ts", specifier: "name" }])
    }
  })

  it("reads a target with no config and no package tsconfig", async () => {
    const workspace = await fixture({
      extra: `const extra = S.Vitest({
  tests: [S.file("test/a.test.ts")],
  sources: [S.gitDiff("HEAD")],
  config: null,
  environment: "node",
  passWithNoTests: false,
  units: "file"
}).provide(S.Filegroup({ srcs: [S.glob("lib/**")] }))`
    })
    // A declared input that is neither a file nor a glob names no file to share,
    // and a dependency the package does not export has no label to read by.
    const units = await TestUnits.discover({ index: await workspace.index(), target: "//pkg:extra" })
    expect(units.units.map((unit) => unit.label)).toEqual(["//pkg:extra#test/a.test.ts"])
    expect(units.shared).toEqual([])
    expect(units.dependencies).toEqual([])
  })

  it("resolves an alias through the package's own tsconfig", async () => {
    const workspace = await fixture()
    await write(
      workspace.root,
      "pkg/tsconfig.json",
      `${JSON.stringify({ compilerOptions: { paths: { "@src/*": ["./src/*"] } } })}\n`
    )
    await write(workspace.root, "pkg/test/c.test.ts", `import { c } from "@src/c.ts"\nexport const test = c\n`)
    const units = await unitsOf(workspace)
    expect(units.units[2]!.reached.map((file) => file.path)).toEqual(["pkg/src/c.ts", "pkg/test/c.test.ts"])
    expect(units.units[2]!.unresolved).toEqual([])
  })

  it("refuses a label that names no target, several targets, or a target that is one unit", async () => {
    const workspace = await fixture()
    const index = await workspace.index()
    await expect(TestUnits.discover({ index, target: "//pkg/..." })).rejects.toMatchObject({
      _tag: "smithers-build/UnitsError",
      reason: "not_one_target",
      message: "//pkg/... names 3 targets; units reads exactly one"
    })
    await expect(TestUnits.discover({ index, target: "//pkg:lib" })).rejects.toMatchObject({
      reason: "not_units",
      message: `//pkg:lib runs as one unit; a Vitest target declares units: "file" to split`
    })
    await expect(TestUnits.discover({ index, target: "//pkg:whole" })).rejects.toMatchObject({ reason: "not_units" })
    const empty = PackageIndex.make({
      root: workspace.root,
      workspace: S.Workspace("empty", {
        repository: "git+https://example.invalid/empty.git",
        cache: S.Cache({ directory: ".flows" })
      }),
      factory: undefined,
      packages: [{ file: "PACKAGE.ts", packagePath: "", value: S.Package({ targets: {} }) }]
    })
    await expect(TestUnits.discover({ index: empty, target: "//..." })).rejects.toMatchObject({
      reason: "not_one_target",
      message: "//... names 0 targets; units reads exactly one"
    })
  })

  it("refuses tests that are not files or globs", async () => {
    const workspace = await fixture({ tests: `S.gitDiff("HEAD")` })
    await expect(unitsOf(workspace)).rejects.toMatchObject({
      reason: "unsupported_input",
      message: "//pkg:test: tests must be files or globs, not GitDiff"
    })
  })
})

describe("packages a unit imports by name", () => {
  it("reads a dependency whose package the test imports by name", async () => {
    const workspace = await fixture({
      extra: `import { Package as linked } from "../linked/PACKAGE.ts"
const extra = S.Vitest({
  tests: [S.glob("named/*.test.ts")],
  sources: [],
  config: null,
  environment: "node",
  passWithNoTests: false,
  units: "file"
}).provide(linked.lib)`
    })
    await write(
      workspace.root,
      "linked/PACKAGE.ts",
      `import { Smithers as S } from "@smthrs/targets"
const lib = S.Filegroup({ srcs: [S.glob("src/**")] })
export const Package = S.Package({ targets: { lib } })
`
    )
    await write(workspace.root, "linked/package.json", `${JSON.stringify({ name: "@fx/linked" })}\n`)
    await write(workspace.root, "linked/src/index.js", "export const linked = 1\n")
    await write(workspace.root, "pkg/node_modules/registry/package.json", `${JSON.stringify({ name: "registry" })}\n`)
    await Fs.mkdir(NodePath.join(workspace.root, "pkg/node_modules/@fx"), { recursive: true })
    await Fs.symlink("../../../linked", NodePath.join(workspace.root, "pkg/node_modules/@fx/linked"))
    await Fs.symlink(Os.tmpdir(), NodePath.join(workspace.root, "pkg/node_modules/outside"))
    await write(workspace.root, "pkg/named/linked.test.ts", `import "@fx/linked"\n`)
    // A package only its importer's own directory installs is not the workspace's.
    await write(workspace.root, "elsewhere/node_modules/deep/package.json", `${JSON.stringify({ name: "deep" })}\n`)
    await write(workspace.root, "elsewhere/uses.js", `import "deep"\n`)
    await write(workspace.root, "pkg/named/deep.test.ts", `import "../../elsewhere/uses.js"\n`)
    await write(workspace.root, "pkg/named/registry.test.ts", `import "registry"\nimport "outside"\n`)
    await write(workspace.root, "pkg/named/absent.test.ts", `import "absent"\n`)
    // The manifest alone is a global input, not the dependency's output.
    await write(workspace.root, "pkg/named/manifest.test.ts", `import "@fx/linked/package.json"\n`)
    const index = await workspace.index()
    const units = await TestUnits.discover({ index, target: "//pkg:extra" })
    expect(units.units.map((unit) => [unit.label.split("#")[1], unit.packages, unit.dependencies])).toEqual([
      ["named/absent.test.ts", [], []],
      ["named/deep.test.ts", ["deep"], []],
      ["named/linked.test.ts", ["@fx/linked"], ["//linked:lib"]],
      ["named/manifest.test.ts", ["@fx/linked"], []],
      ["named/registry.test.ts", ["outside", "registry"], []]
    ])
    expect(units.units[0]!.unresolved).toEqual([{ from: "pkg/named/absent.test.ts", specifier: "absent" }])
    // A change inside the linked package reaches the unit that imports it, and no other complete unit.
    const change = TestUnits.changeOf(index, units, ["linked/src/index.js"])
    expect(change.dependencies).toEqual(new Map([["//linked:lib", ["linked/src/index.js"]]]))
    expect(TestUnits.select(units, change).map(({ reasons, unit }) => [unit.label.split("#")[1], reasons])).toEqual([
      ["named/absent.test.ts", [{ kind: "incomplete" }]],
      ["named/linked.test.ts", [{ kind: "dependency", dependency: "//linked:lib" }]]
    ])
  })
})

describe("select", () => {
  it("runs nothing for an edit outside every closure", async () => {
    const workspace = await fixture()
    expect(await selected(workspace, ["notes/readme.txt"])).toEqual({})
    expect(await selected(workspace, [])).toEqual({})
  })

  it("runs every test file that reaches an edited shared helper, and no other", async () => {
    const workspace = await fixture()
    expect(await selected(workspace, ["pkg/src/shared.ts"])).toEqual({
      "test/a.test.ts": ["closure"],
      "test/b.test.ts": ["closure"]
    })
    expect(await selected(workspace, ["pkg/src/c.ts"])).toEqual({ "test/c.test.ts": ["closure"] })
    expect(await selected(workspace, ["pkg/test/b.test.ts", "pkg/src/c.ts"])).toEqual({
      "test/b.test.ts": ["closure"],
      "test/c.test.ts": ["closure"]
    })
  })

  it("always runs a test file with a dynamic import, whatever changed", async () => {
    const workspace = await fixture()
    await write(workspace.root, "pkg/test/dynamic.test.ts", `const name = "../src/c.ts"\nawait import(name)\n`)
    await write(workspace.root, "pkg/test/unresolved.test.ts", `import "./gone.ts"\n`)
    commit(workspace.root)
    expect(await selected(workspace, ["notes/readme.txt"])).toEqual({
      "test/dynamic.test.ts": ["incomplete"],
      "test/unresolved.test.ts": ["incomplete"]
    })
    expect(await selected(workspace, ["pkg/src/c.ts"])).toEqual({
      "test/c.test.ts": ["closure"],
      "test/dynamic.test.ts": ["incomplete"],
      "test/unresolved.test.ts": ["incomplete"]
    })
    // No change at all selects nothing, an open import included.
    expect(await selected(workspace, [])).toEqual({})
  })

  it("sees an added test file and a deleted one", async () => {
    const workspace = await fixture()
    await write(workspace.root, "pkg/test/new.test.ts", `import { c } from "../src/c.ts"\nexport const test = c\n`)
    const index = await workspace.index()
    const files = await Affected.changedPaths(workspace.root, { base: "HEAD" })
    expect(files).toEqual(["pkg/test/new.test.ts"])
    expect(await selected(workspace, files)).toEqual({ "test/new.test.ts": ["closure"] })
    const added = await TestUnits.discover({ index, target })
    expect(added.units.map((unit) => unit.label)).toContain("//pkg:test#test/new.test.ts")

    commit(workspace.root)
    await Fs.rm(NodePath.join(workspace.root, "pkg/test/new.test.ts"))
    await Fs.rm(NodePath.join(workspace.root, "pkg/test/a.test.ts"))
    const deleted = await Affected.changedPaths(workspace.root, { base: "HEAD" })
    expect(deleted).toEqual(["pkg/test/a.test.ts", "pkg/test/new.test.ts"])
    // Their units are gone and no other unit read them.
    expect((await unitsOf(workspace)).units.map((unit) => unit.label)).toEqual([
      "//pkg:test#test/b.test.ts",
      "//pkg:test#test/c.test.ts",
      "//pkg:test#test/lib.test.ts"
    ])
    expect(await selected(workspace, deleted)).toEqual({})
  })

  it("runs the importers of a deleted source file, which can no longer resolve it", async () => {
    const workspace = await fixture()
    await Fs.rm(NodePath.join(workspace.root, "pkg/src/c.ts"))
    // Nothing says who read a deleted source file, so it reaches every unit.
    expect(await selected(workspace, ["pkg/src/c.ts"])).toEqual({
      "test/a.test.ts": ["unattributed"],
      "test/b.test.ts": ["unattributed"],
      "test/c.test.ts": ["incomplete", "unattributed"],
      "test/lib.test.ts": ["unattributed"]
    })
  })

  it("runs every unit for a shared input, a global input, and a file nothing attributes", async () => {
    const workspace = await fixture()
    const all = (kind: string) => ({
      "test/a.test.ts": [kind],
      "test/b.test.ts": [kind],
      "test/c.test.ts": [kind],
      "test/lib.test.ts": [kind]
    })
    expect(await selected(workspace, ["pkg/data/fixture.json"])).toEqual(all("shared"))
    expect(await selected(workspace, ["pkg/setup.ts"])).toEqual(all("shared"))
    expect(await selected(workspace, ["pkg/vitest.config.ts"])).toEqual(all("shared"))
    expect(await selected(workspace, ["pkg/src/unreached.ts"])).toEqual(all("shared"))
    expect(await selected(workspace, ["package.json"])).toEqual(all("global"))
    await write(workspace.root, "pkg/stray.txt", "stray\n")
    expect(await selected(workspace, ["pkg/stray.txt"])).toEqual(all("unattributed"))
  })

  it("runs only the units that read an affected dependency", async () => {
    const workspace = await fixture()
    expect(await selected(workspace, ["pkg/lib/other.js"])).toEqual({ "test/lib.test.ts": ["dependency"] })
    // The file the unit imports is also in its closure.
    expect(await selected(workspace, ["pkg/lib/out.js"])).toEqual({ "test/lib.test.ts": ["closure", "dependency"] })
  })
})

describe("the build tool's own sources", () => {
  // An index over this repository, so the CLI's source directory is inside it.
  // The root is named through a file in it. A reference to the directory would
  // be an open import, and this test file would then run on every change.
  const repository = NodePath.dirname(fileURLToPath(new URL("../../../../../package.json", import.meta.url)))
  const cli = "packages/smithers/build/build-cli"
  const index = () =>
    PackageIndex.make({
      root: repository,
      workspace: S.Workspace("tool", {
        repository: "git+https://example.invalid/tool.git",
        cache: S.Cache({ directory: ".flows" })
      }),
      factory: undefined,
      packages: [{
        file: `${cli}/PACKAGE.ts`,
        packagePath: cli,
        value: S.Package({
          targets: {
            other: S.Filegroup({ srcs: [S.file("src/Query.ts")] }),
            test: S.Vitest({
              tests: [S.file("test/Label.test.ts"), S.file("test/Ansi.test.ts")],
              sources: [S.file("src/Label.ts"), S.file("src/Ansi.ts")],
              config: null,
              environment: "node",
              passWithNoTests: false,
              units: "file"
            })
          }
        })
      }]
    })

  it("keeps the loader, planner and installed compiler visible to test unit discovery", async () => {
    const entries = [
      ["PackageLoader.ts", "node:module"],
      ["Planner.ts", "@smthrs/targets"],
      ["internal/ModuleEvidence.ts", "typescript-7/package.json"]
    ] as const
    for (const [file, dependency] of entries) {
      const path = NodePath.join(repository, cli, "src", file)
      const imports = Resolver.extractSpecifiers(path, await Fs.readFile(path, "utf8"))
      expect(imports.filter((site) => site.dynamic), file).toEqual([])
      expect(imports.map((site) => site.specifier), file).toContain(dependency)
    }
    // This library comes from the installed compiler, outside the fallback set.
    expect(Facts.knownTypeScriptLibs().has("es2023.array")).toBe(true)
  })

  it("selects every target unless the caller attributes tool sources itself", () => {
    const strict = Affected.select(index(), [`//${cli}:test`], [`${cli}/src/Label.ts`])
    expect(strict.conservative).toBe(true)
    expect(strict.globalInputs).toEqual([`${cli}/src/Label.ts`])
    const lenient = Affected.select(index(), [`//${cli}:test`], [`${cli}/src/Label.ts`], { toolSources: false })
    expect(lenient.conservative).toBe(false)
    expect(lenient.targets).toEqual([{ label: `//${cli}:test`, reasons: [`${cli}/src/Label.ts`] }])
  })

  it("reads a tool source a unit imports as that unit's source, and any other as global", async () => {
    const units = await TestUnits.discover({ index: index(), target: `//${cli}:test` })
    const kinds = (files: ReadonlyArray<string>) =>
      Object.fromEntries(
        TestUnits.select(units, TestUnits.changeOf(index(), units, files)).map(({ reasons, unit }) => [
          unit.label.split("#")[1],
          reasons.map((reason) => reason.kind)
        ])
      )
    expect(kinds([`${cli}/src/Label.ts`])).toEqual({ "test/Label.test.ts": ["closure"] })
    // Query.ts is no unit's file: a tool source, and an undeclared file beside the tests.
    expect(kinds([`${cli}/src/Query.ts`])).toEqual({
      "test/Ansi.test.ts": ["global", "unattributed"],
      "test/Label.test.ts": ["global", "unattributed"]
    })
    // A lockfile is global however the tool's sources are read.
    expect(kinds([`${cli}/src/Label.ts`, "pnpm-lock.yaml"])).toEqual({
      "test/Ansi.test.ts": ["global"],
      "test/Label.test.ts": ["global"]
    })
  })
})

describe("run", () => {
  const runOf = async (
    workspace: Fixture,
    files: ReadonlyArray<string> | "all",
    spawn?: typeof ContainedProcess.run
  ): Promise<TestUnits.RunRecord> => {
    const index = await workspace.index()
    const units = await TestUnits.discover({ index, target, cacheDirectory: ".flows" })
    const chosen = files === "all"
      ? units.units
      : TestUnits.select(units, TestUnits.changeOf(index, units, files)).map(({ unit }) => unit)
    const lines: Array<string> = []
    const record = await TestUnits.run({
      root: workspace.root,
      units,
      selected: chosen,
      cacheDirectory: ".flows",
      jobs: 2,
      ...(spawn === undefined ? { log: (line) => lines.push(line) } : { spawn })
    })
    if (spawn === undefined) expect(lines).toHaveLength(record.results.length)
    return record
  }
  const blobs = async (workspace: Fixture): Promise<ReadonlyArray<string>> =>
    (await Fs.readdir(NodePath.join(workspace.root, TestUnits.blobDirectory(".flows", target)))).sort()

  it("runs each selected unit as its own process and judges coverage once every unit has run", async () => {
    const workspace = await fixture()
    const first = await runOf(workspace, ["pkg/src/shared.ts"])
    expect(first.results.map((row) => [row.label, row.status])).toEqual([
      ["//pkg:test#test/a.test.ts", "ran"],
      ["//pkg:test#test/b.test.ts", "ran"]
    ])
    expect(first).toMatchObject({
      ok: true,
      counts: { hit: 0, ran: 2, failed: 0, skipped: 0 },
      verb: "units",
      pattern: target,
      jobs: 2,
      units: 4,
      coverage: "2 of 4 units have no stored run for their inputs"
    })
    const row = first.results[0]!
    expect(row.target).toBe("Vitest")
    expect(row.key).toMatch(/^[0-9a-f]{64}$/)
    expect(row.attempts).toEqual([{ passed: true, durationMs: row.durationMs }])
    expect(row).not.toHaveProperty("error")
    const calls = await workspace.invocations()
    expect(calls).toHaveLength(2)
    const blob = NodePath.join(workspace.root, TestUnits.blobDirectory(".flows", target), `${row.key}.blob`)
    expect(calls.find((call) => call.includes("test/a.test.ts"))).toEqual([
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.config.ts",
      "--environment",
      "node",
      "test/a.test.ts",
      "--reporter=default",
      "--reporter=blob",
      `--outputFile=${blob}`,
      "--coverage.thresholds=false",
      "--coverage.reporter=text-summary",
      `--coverage.reportsDirectory=${blob.replace(/\.blob$/, ".reports")}`
    ])

    // The rest run; the target's own row merges all four blobs.
    const rest = await runOf(workspace, ["pkg/src/c.ts", "pkg/lib/out.js"])
    expect(rest.results.map((row) => [row.label, row.status])).toEqual([
      ["//pkg:test#test/c.test.ts", "ran"],
      ["//pkg:test#test/lib.test.ts", "ran"],
      ["//pkg:test", "ran"]
    ])
    expect(rest).not.toHaveProperty("coverage")
    expect(rest.counts.ran).toBe(3)
    expect((await workspace.invocations()).at(-1)).toEqual([
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.config.ts",
      "--environment",
      "node",
      `--merge-reports=${NodePath.join(workspace.root, TestUnits.blobDirectory(".flows", target))}`
    ])
    expect(await blobs(workspace)).toHaveLength(4)

    // An edit reruns one unit; its old blob goes and the other three are reused.
    await write(workspace.root, "pkg/src/c.ts", "export const c = 4\n")
    const before = await blobs(workspace)
    const edited = await runOf(workspace, ["pkg/src/c.ts"])
    expect(edited.results.map((row) => row.label)).toEqual(["//pkg:test#test/c.test.ts", "//pkg:test"])
    const after = await blobs(workspace)
    expect(after).toHaveLength(4)
    expect(after.filter((name) => before.includes(name))).toHaveLength(3)

    // A run that selects nothing still drops what no current key names, a leftover report directory included.
    const directory = NodePath.join(workspace.root, TestUnits.blobDirectory(".flows", target))
    await Fs.mkdir(NodePath.join(directory, `${"0".repeat(64)}.reports`), { recursive: true })
    await Fs.writeFile(NodePath.join(directory, `${"0".repeat(64)}.blob`), "stale")

    // Nothing selected runs nothing and judges nothing.
    const calm = await runOf(workspace, ["notes/readme.txt"])
    expect(calm).toMatchObject({ ok: true, results: [], counts: { ran: 0, failed: 0 } })
    expect(calm).not.toHaveProperty("coverage")
    expect(await blobs(workspace)).toEqual(after)
  })

  it("fails the target's row when the merged coverage misses a threshold", async () => {
    const workspace = await fixture()
    await write(
      workspace.root,
      "pkg/test/c.test.ts",
      `import { c } from "../src/c.ts"\n// UNCOVERED\nexport const t = c\n`
    )
    const record = await runOf(workspace, "all")
    expect(record.ok).toBe(false)
    expect(record.counts).toEqual({ hit: 0, ran: 4, failed: 1, skipped: 0 })
    const merged = record.results.at(-1)!
    expect(merged).toMatchObject({ label: target, status: "failed", attempts: [{ passed: false }] })
    expect(merged.error).toContain("merged 4")
    expect(merged.error).toContain("ERROR: Coverage for lines does not meet threshold")
  })

  it("reports a failed unit with the end of its output and keeps no blob for it", async () => {
    const workspace = await fixture()
    await write(workspace.root, "pkg/test/a.test.ts", `import { a } from "../src/a.ts"\n// FAIL\nexport const t = a\n`)
    const record = await runOf(workspace, "all")
    expect(record.ok).toBe(false)
    expect(record.counts).toEqual({ hit: 0, ran: 3, failed: 1, skipped: 0 })
    expect(record.coverage).toBe("a unit failed")
    expect(record.results[0]).toMatchObject({
      label: "//pkg:test#test/a.test.ts",
      status: "failed",
      attempts: [{ passed: false }],
      error: "AssertionError: expected 1 to be 2 in test/a.test.ts"
    })
    expect(await blobs(workspace)).toHaveLength(3)
  })

  it("fails a unit whose run exits zero and writes no blob", async () => {
    const workspace = await fixture()
    await write(
      workspace.root,
      "pkg/test/c.test.ts",
      `import { c } from "../src/c.ts"\n// NOBLOB\nexport const t = c\n`
    )
    const record = await runOf(workspace, ["pkg/test/c.test.ts"])
    expect(record.results).toHaveLength(1)
    expect(record.results[0]).toMatchObject({ status: "failed", error: "\nthe run wrote no blob" })
  })

  it("bounds the output a failed unit carries", async () => {
    const workspace = await fixture()
    const index = await workspace.index()
    const units = await TestUnits.discover({ index, target })
    const record = await TestUnits.run({
      root: workspace.root,
      units,
      selected: [units.units[2]!],
      cacheDirectory: ".flows",
      jobs: 1,
      spawn: async (options) => {
        options.stderr("y".repeat(9000))
        return 1
      }
    })
    expect(record.results[0]!.error).toBe("y".repeat(4000))
  })

  it("fails a unit whose process cannot start, by a faulty spawner", async () => {
    const workspace = await fixture()
    const record = await runOf(workspace, ["pkg/src/c.ts"], async (options) => {
      options.stdout("starting")
      throw new ContainedProcess.ProcessError("process_failed", "the tool is not installed")
    })
    expect(record.results).toHaveLength(1)
    expect(record.results[0]).toMatchObject({ status: "failed", error: "starting\nthe tool is not installed" })
    const text = await runOf(workspace, ["pkg/src/c.ts"], () => Promise.reject("plain refusal"))
    expect(text.results[0]!.error).toBe("\nplain refusal")
  })
})

describe("command", () => {
  const base = { cacheDirectory: ".flows", base: "HEAD", all: false, list: false, closures: false } as const

  it("lists every unit with the reasons the working tree's change gives", async () => {
    const workspace = await fixture()
    await write(workspace.root, "pkg/src/c.ts", "export const c = 4\n")
    const index = await workspace.index()
    const listing = await TestUnits.command({ ...base, index, label: target, list: true }) as TestUnits.Listing
    expect(listing).toMatchObject({ target, files: ["pkg/src/c.ts"], shared: 4, selected: 1 })
    expect(listing.units.map((unit) => [unit.label, unit.selected, unit.reasons])).toEqual([
      ["//pkg:test#test/a.test.ts", false, []],
      ["//pkg:test#test/b.test.ts", false, []],
      ["//pkg:test#test/c.test.ts", true, [{ kind: "closure", file: "pkg/src/c.ts" }]],
      ["//pkg:test#test/lib.test.ts", false, []]
    ])
    expect(listing.units[2]).toMatchObject({ file: "pkg/test/c.test.ts", complete: true, reached: 2 })
    expect(listing.units[2]).not.toHaveProperty("closure")
  })

  it("lists every unit as selected with --all, with closures on request", async () => {
    const workspace = await fixture()
    const index = await workspace.index()
    const listing = await TestUnits.command({
      ...base,
      index,
      label: target,
      all: true,
      list: true,
      closures: true
    }) as TestUnits.Listing
    expect(listing.files).toEqual([])
    expect(listing.selected).toBe(4)
    expect(listing.units.every((unit) => unit.selected && unit.reasons[0]!.kind === "all")).toBe(true)
    expect(listing.units[0]!.closure!.entries).toEqual(["pkg/test/a.test.ts"])
  })

  it("runs the selected units and writes the record where asked", async () => {
    const workspace = await fixture()
    const index = await workspace.index()
    const record = await TestUnits.command({
      ...base,
      index,
      label: target,
      files: ["pkg/src/c.ts"],
      jobs: 1,
      resultsFile: "out/record.json"
    }) as TestUnits.RunRecord
    expect(record.results.map((row) => row.label)).toEqual(["//pkg:test#test/c.test.ts"])
    expect(record.jobs).toBe(1)
    expect(JSON.parse(await Fs.readFile(NodePath.join(workspace.root, "out/record.json"), "utf8"))).toEqual(record)
    const every = await TestUnits.command({ ...base, index, label: target, all: true }) as TestUnits.RunRecord
    expect(every.results.map((row) => row.label)).toEqual([
      "//pkg:test#test/a.test.ts",
      "//pkg:test#test/b.test.ts",
      "//pkg:test#test/c.test.ts",
      "//pkg:test#test/lib.test.ts",
      "//pkg:test"
    ])
    expect(every.jobs).toBe(Math.min(4, Os.availableParallelism()))
  })
})

describe("smithers-build units", () => {
  const serve = async (root: string, args: ReadonlyArray<string>) => {
    let exitCode = 0
    let envelope = ""
    let stderr = ""
    const terminal = (sink: (text: string) => void) => ({ write: sink, isTTY: false, columns: 100 })
    await makeCli({
      environment: { ...process.env, SMITHERS_AUDIENCE: "agent", NO_COLOR: "1", CI: undefined },
      stdout: terminal(() => {}),
      stderr: terminal((text) => {
        stderr += text
      })
    }).serve([...normalizeArgv(args), "--workspace", root, "--format", "json"], {
      exit: (code) => {
        exitCode = code
      },
      stdout: (text) => {
        envelope += text
      }
    })
    return { exitCode, envelope, stderr }
  }

  it("traces an ambient symbol from the units CLI without selecting its unrelated siblings", async () => {
    const { root } = await fixture()
    await write(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          types: [],
          allowImportingTsExtensions: true,
          allowJs: true,
          module: "esnext",
          moduleResolution: "bundler"
        },
        include: ["pkg/src/runtime.d.ts", "pkg/**/*.ts"]
      })
    )
    await write(root, "pkg/src/runtime.d.ts", "declare const runtimeFeature: boolean")
    await write(root, "pkg/src/c.ts", "export const c = runtimeFeature")
    const result = await serve(root, [
      "units",
      target,
      "--compiler",
      "--files",
      "pkg/src/runtime.d.ts",
      "--list",
      "--closures"
    ])
    expect(result.exitCode, result.stderr + result.envelope).toBe(0)
    expect(JSON.parse(result.envelope), result.envelope).toMatchObject({
      target,
      selected: 1,
      files: ["pkg/src/runtime.d.ts"]
    })
    expect(result.envelope).toContain("pkg/test/c.test.ts")
  })

  it("lists, runs, and fails with the labels that failed", async () => {
    const workspace = await fixture()
    const listed = await serve(workspace.root, ["units", target, "--list", "--files", "pkg/src/shared.ts"])
    expect(listed.exitCode).toBe(0)
    expect(JSON.parse(listed.envelope)).toMatchObject({ target, selected: 2, files: ["pkg/src/shared.ts"] })
    expect(listed.stderr).toBe("")

    const ran = await serve(workspace.root, ["units", target, "--files", "pkg/src/c.ts", "--jobs", "1"])
    expect(ran.exitCode).toBe(0)
    expect(JSON.parse(ran.envelope)).toMatchObject({ ok: true, counts: { ran: 1 }, verb: "units" })
    expect(ran.stderr).toMatch(/^ran \/\/pkg:test#test\/c\.test\.ts \d+ms\n$/m)

    await write(workspace.root, "pkg/test/a.test.ts", `import { a } from "../src/a.ts"\n// FAIL\nexport const t = a\n`)
    const failed = await serve(workspace.root, ["units", target])
    expect(failed.exitCode).toBe(1)
    expect(failed.envelope).toContain("units_failed")
    expect(failed.envelope).toContain("failed: //pkg:test#test/a.test.ts")

    const refused = await serve(workspace.root, ["units", "//pkg:lib"])
    expect(refused.exitCode).toBe(1)
    expect(refused.envelope).toContain("units_failed")
    expect(refused.envelope).toContain("runs as one unit")
  })
})

/** Slow naive BFS reference oracle for differential verification of SCC graph compilation. */
const slowReferenceReach = (rows: ReadonlyMap<string, Resolver.FileRow>, start: string) => {
  const files = new Map<string, string>()
  const packages = new Set<string>()
  const built = new Set<string>()
  const unresolved = new Map<string, TestUnits.OpenImport>()
  const dynamic = new Map<string, TestUnits.OpenImport>()
  const queue = [start]
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const row = rows.get(queue[cursor]!)!
    if (files.has(row.path)) continue
    files.set(row.path, row.digest)
    for (const edge of row.edges) {
      if (edge.status === "resolved-file") queue.push(edge.resolved!)
      else if (edge.status === "package") {
        packages.add(edge.packageName!)
        if (edge.specifier !== `${edge.packageName}/package.json`) built.add(edge.packageName!)
      } else if (edge.status !== "builtin") {
        const issue = { from: row.path, specifier: edge.specifier }
        const into = edge.status === "unresolved" ? unresolved : dynamic
        into.set(`${row.path}\u0000${edge.specifier}`, issue)
      }
    }
  }
  const sortedIssues = (issues: ReadonlyMap<string, TestUnits.OpenImport>) =>
    [...issues.keys()].sort(byCodeUnit).map((key) => issues.get(key)!)
  return {
    files: [...files.keys()].sort(byCodeUnit).map((path) => ({ path, digest: files.get(path)! })),
    packages: [...packages].sort(byCodeUnit),
    built,
    unresolved: sortedIssues(unresolved),
    dynamic: sortedIssues(dynamic)
  }
}

const slowUnder = (path: string, directory: string): boolean =>
  directory === "" || path === directory || path.startsWith(`${directory}/`)

const slowReferenceSelect = (
  units: TestUnits.Units,
  change: TestUnits.Change
): ReadonlyArray<{ readonly unit: TestUnits.Unit; readonly reasons: ReadonlyArray<TestUnits.Reason> }> => {
  const every: Array<TestUnits.Reason> = change.global.map((file) => ({ kind: "global", file }))
  const shared = new Set(units.shared.map((file) => file.path))
  const readers = new Map<string, Array<TestUnits.Unit>>()
  for (const unit of units.units) {
    for (const file of unit.reached) {
      const reading = readers.get(file.path)
      if (reading === undefined) readers.set(file.path, [unit])
      else reading.push(unit)
    }
  }
  const viaDependency = new Set([...change.dependencies.values()].flat())
  const testFiles = new Set(units.units.map((unit) => unit.file))
  const own = new Map<TestUnits.Unit, Array<TestUnits.Reason>>()
  for (const file of change.reaching) {
    if (shared.has(file)) every.push({ kind: "shared", file })
    else if (readers.has(file)) {
      for (const unit of readers.get(file)!) own.set(unit, [...own.get(unit) ?? [], { kind: "closure", file }])
    } else if (!testFiles.has(file) && !viaDependency.has(file)) every.push({ kind: "unattributed", file })
  }
  return units.units.flatMap((unit) => {
    const reasons: Array<TestUnits.Reason> = [
      ...(change.files.length > 0 && (unit.unresolved.length > 0 || unit.dynamic.length > 0)
        ? [{ kind: "incomplete" } as const]
        : []),
      ...every,
      ...own.get(unit) ?? [],
      ...unit.dependencies.filter((dependency) => change.dependencies.has(dependency)).map((dependency) => ({
        kind: "dependency" as const,
        dependency
      }))
    ]
    return reasons.length === 0 ? [] : [{ unit, reasons }]
  })
}

const rowOf = (path: string, edges: ReadonlyArray<Resolver.RowEdge>): Resolver.FileRow => ({
  path,
  digest: sha256Hex(path),
  edges
})

describe("SCC graph compilation and differential equivalence", () => {
  it("matches slow BFS reference on cycles, self-loops, figure-8 SCCs, deep chains, and canonical keys", () => {
    const rows = new Map<string, Resolver.FileRow>()
    // Self-loop + 3-node SCC (a -> b -> c -> a) + overlapping figure-8 (c -> d -> b) + shared tail.
    rows.set(
      "pkg/src/tail.ts",
      rowOf("pkg/src/tail.ts", [
        { specifier: "node:fs", status: "builtin" },
        { specifier: "@fx/core", status: "package", packageName: "@fx/core" },
        { specifier: "@fx/meta/package.json", status: "package", packageName: "@fx/meta" }
      ])
    )
    rows.set(
      "pkg/src/a.ts",
      rowOf("pkg/src/a.ts", [
        { specifier: "./a.ts", status: "resolved-file", resolved: "pkg/src/a.ts" },
        { specifier: "./b.ts", status: "resolved-file", resolved: "pkg/src/b.ts" },
        { specifier: "./missing-a", status: "unresolved" }
      ])
    )
    rows.set(
      "pkg/src/b.ts",
      rowOf("pkg/src/b.ts", [
        { specifier: "./c.ts", status: "resolved-file", resolved: "pkg/src/c.ts" },
        { specifier: "./tail.ts", status: "resolved-file", resolved: "pkg/src/tail.ts" }
      ])
    )
    rows.set(
      "pkg/src/c.ts",
      rowOf("pkg/src/c.ts", [
        { specifier: "./a.ts", status: "resolved-file", resolved: "pkg/src/a.ts" },
        { specifier: "./d.ts", status: "resolved-file", resolved: "pkg/src/d.ts" },
        { specifier: "expr", status: "dynamic" }
      ])
    )
    rows.set(
      "pkg/src/d.ts",
      rowOf("pkg/src/d.ts", [
        { specifier: "./b.ts", status: "resolved-file", resolved: "pkg/src/b.ts" },
        { specifier: "ext-dep", status: "package", packageName: "ext-dep" }
      ])
    )
    // Two test files in a mutual cycle (same SCC).
    rows.set(
      "pkg/test/cycle1.test.ts",
      rowOf("pkg/test/cycle1.test.ts", [
        { specifier: "./cycle2.test.ts", status: "resolved-file", resolved: "pkg/test/cycle2.test.ts" },
        { specifier: "../src/a.ts", status: "resolved-file", resolved: "pkg/src/a.ts" }
      ])
    )
    rows.set(
      "pkg/test/cycle2.test.ts",
      rowOf("pkg/test/cycle2.test.ts", [
        { specifier: "./cycle1.test.ts", status: "resolved-file", resolved: "pkg/test/cycle1.test.ts" }
      ])
    )
    // Deep linear chain spanning > 96 nodes (multiple 32-bit bitset words, including bit 31 and bit 63).
    const chainLength = 140
    for (let i = 0; i < chainLength; i += 1) {
      const name = `pkg/chain/n${String(i).padStart(3, "0")}.ts`
      const next = i + 1 < chainLength ? `pkg/chain/n${String(i + 1).padStart(3, "0")}.ts` : "pkg/src/tail.ts"
      rows.set(name, rowOf(name, [{ specifier: next, status: "resolved-file", resolved: next }]))
    }
    // Isolated file reading an external dependency directory and root dependency file.
    rows.set("dep/lib/out.js", rowOf("dep/lib/out.js", []))
    rows.set("root-extra.js", rowOf("root-extra.js", []))
    rows.set("dep-other/out.js", rowOf("dep-other/out.js", []))
    rows.set(
      "pkg/test/dep.test.ts",
      rowOf("pkg/test/dep.test.ts", [
        { specifier: "../../dep/lib/out.js", status: "resolved-file", resolved: "dep/lib/out.js" },
        { specifier: "../../dep-other/out.js", status: "resolved-file", resolved: "dep-other/out.js" }
      ])
    )
    rows.set(
      "pkg/test/root.test.ts",
      rowOf("pkg/test/root.test.ts", [
        { specifier: "../../root-extra.js", status: "resolved-file", resolved: "root-extra.js" }
      ])
    )
    rows.set(
      "pkg/vitest.config.ts",
      rowOf("pkg/vitest.config.ts", [
        { specifier: "./cfg-missing", status: "unresolved" },
        { specifier: "cfgExpr", status: "dynamic" }
      ])
    )
    // Exact directory match edge case + empty path edge case for prefix lookup coverage.
    rows.set("dep", rowOf("dep", []))
    rows.set("", rowOf("", []))

    const graph = TestUnitGraph.compileWalkedGraph(rows)
    // All four nodes of the figure-8 cycle collapse into one SCC.
    const cycleScc = graph.sccOf[graph.pathToId.get("pkg/src/a.ts")!]!
    expect(graph.sccOf[graph.pathToId.get("pkg/src/b.ts")!]).toBe(cycleScc)
    expect(graph.sccOf[graph.pathToId.get("pkg/src/c.ts")!]).toBe(cycleScc)
    expect(graph.sccOf[graph.pathToId.get("pkg/src/d.ts")!]).toBe(cycleScc)
    // Both cyclic test files share one SCC and memoize their reach array.
    expect(graph.sccOf[graph.pathToId.get("pkg/test/cycle1.test.ts")!]).toBe(
      graph.sccOf[graph.pathToId.get("pkg/test/cycle2.test.ts")!]
    )

    const dependencies = ["//:root", "//dep:lib", "//dep:types", "//fx:core"].sort(byCodeUnit)
    const dependencyPaths = new Map<string, string>([
      ["//:root", ""],
      ["//dep:lib", "dep"],
      ["//dep:types", "dep"],
      ["//fx:core", "packages/fx-core"]
    ])
    const declared = new Set<string>(["pkg/test/cycle1.test.ts", "pkg/test/cycle2.test.ts", "pkg/test/dep.test.ts"])
    const packageDirectories = new Map<string, string | undefined>([
      ["@fx/core", "packages/fx-core"],
      ["@fx/meta", "packages/fx-meta"],
      ["ext-dep", undefined]
    ])
    const depsOfScc = TestUnitGraph.computeSccDependencies(graph, {
      dependencies,
      dependencyPaths,
      declared,
      packageDirectories
    })

    const configured = TestUnitGraph.reachFrom(graph, "pkg/vitest.config.ts")
    const refConfigured = slowReferenceReach(rows, "pkg/vitest.config.ts")
    const settings = {
      config: "pkg/vitest.config.ts",
      coverage: true,
      cwd: "pkg",
      env: [["A", "1"]],
      environment: "node",
      passWithNoTests: false
    }
    const settingsJson = JSON.stringify(settings)
    const sharedDigest = sha256Hex("shared")
    const sharedDigestJson = JSON.stringify(sharedDigest)
    const formatJson = JSON.stringify(TestUnits.keyFormat)

    const entries = [
      "pkg/test/cycle1.test.ts",
      "pkg/test/cycle2.test.ts",
      "pkg/chain/n000.ts",
      "pkg/test/dep.test.ts",
      "pkg/test/root.test.ts",
      "dep",
      ""
    ]
    for (const entry of entries) {
      const fast = TestUnitGraph.reachFrom(graph, entry)
      const slow = slowReferenceReach(rows, entry)
      expect(fast.files).toEqual(slow.files)
      expect(fast.packages).toEqual(slow.packages)
      expect(fast.unresolved).toEqual(slow.unresolved)
      expect(fast.dynamic).toEqual(slow.dynamic)

      const fastDeps = depsOfScc(fast.sccId)
      const slowDeps = dependencies.filter((dependency) => {
        const dir = dependencyPaths.get(dependency)!
        return slow.files.some((file) => slowUnder(file.path, dir) && !declared.has(file.path)) ||
          [...slow.built].some((name) => packageDirectories.get(name) === dir)
      })
      expect(fastDeps).toEqual(slowDeps)

      const unitLabel = TestUnits.label("//pkg:test", "pkg", entry || "root.ts")
      const fastKey = TestUnitGraph.computeUnitKey({
        formatJson,
        unitLabel,
        settingsJson,
        reached: fast,
        configuredUnresolvedJson: configured.unresolvedItemsJson,
        configuredDynamicJson: configured.dynamicItemsJson,
        sharedDigestJson,
        dependencies: fastDeps
      })
      const slowKey = sha256Hex(JSON.stringify({
        format: TestUnits.keyFormat,
        label: unitLabel,
        settings,
        reached: slow.files,
        packages: slow.packages,
        unresolved: [...slow.unresolved, ...refConfigured.unresolved],
        dynamic: [...slow.dynamic, ...refConfigured.dynamic],
        shared: sharedDigest,
        dependencies: slowDeps
      }))
      expect(fastKey).toBe(slowKey)
    }

    // Reverse reachability matches exact forward reachability across every file in the graph.
    const entriesByScc = TestUnitGraph.indexEntriesByScc(graph, entries)
    for (const path of rows.keys()) {
      const rev = TestUnitGraph.reverseReachableEntries(graph, entriesByScc, path)
      const expected = entries.flatMap((entry, idx) =>
        slowReferenceReach(rows, entry).files.some((f) => f.path === path) ? [idx] : []
      )
      expect(rev).toEqual(expected)
    }
    expect(TestUnitGraph.reverseReachableEntries(graph, entriesByScc, "nonexistent.ts")).toEqual([])
    // Universe reduction matches union of slow reaches.
    const universe = TestUnitGraph.universeOfEntries(graph, entries)
    const slowUniverse = new Set(entries.flatMap((entry) => slowReferenceReach(rows, entry).files.map((f) => f.path)))
    expect(universe.filePaths).toEqual(slowUniverse)
    expect(universe.builtPackages).toEqual(["@fx/core", "ext-dep"])
  })

  it("handles bitset word boundaries (bit 31 / 0xffffffff), empty graphs, errors, and two-snapshot union", () => {
    const items = Array.from({ length: 70 }, (_, i) => i)
    const words = new Uint32Array(3)
    words[0] = 0xffffffff
    words[1] = 0x80000001
    words[2] = 0x00000020
    expect(TestUnitGraph.decodeBitset(words, 0, 3, items)).toEqual([
      ...Array.from({ length: 32 }, (_, i) => i),
      32,
      63,
      69
    ])

    const empty = TestUnitGraph.compileWalkedGraph(new Map())
    expect(TestUnitGraph.universeOfEntries(empty, [])).toEqual({ filePaths: new Set(), builtPackages: [] })
    expect(
      TestUnitGraph.computeSccDependencies(empty, {
        dependencies: ["//a:b"],
        dependencyPaths: new Map([["//a:b", "a"]]),
        declared: new Set(),
        packageDirectories: new Map()
      })(0)
    ).toEqual([])
    expect(() => TestUnitGraph.reachFrom(empty, "missing.ts")).toThrow(/absent/)

    const broken = new Map<string, Resolver.FileRow>([
      ["a.ts", rowOf("a.ts", [{ specifier: "./gone.ts", status: "resolved-file", resolved: "gone.ts" }])]
    ])
    expect(() => TestUnitGraph.compileWalkedGraph(broken)).toThrow(/missing row/)

    const single = TestUnitGraph.compileWalkedGraph(new Map([["a.ts", rowOf("a.ts", [])]]))
    expect(() => TestUnitGraph.universeOfEntries(single, ["absent.ts"])).toThrow(/absent/)
    expect(TestUnitGraph.indexEntriesByScc(single, ["a.ts", "absent.ts"]).size).toBe(1)

    // Two-snapshot reverse reachability union catches shadowing fallback (delete mod.ts -> mod/index.ts).
    const prevRows = new Map<string, Resolver.FileRow>([
      ["src/mod.ts", rowOf("src/mod.ts", [])],
      ["src/mod/index.ts", rowOf("src/mod/index.ts", [])],
      [
        "test/old.test.ts",
        rowOf("test/old.test.ts", [{ specifier: "../src/mod", status: "resolved-file", resolved: "src/mod.ts" }])
      ],
      [
        "test/deleted.test.ts",
        rowOf("test/deleted.test.ts", [{ specifier: "../src/mod", status: "resolved-file", resolved: "src/mod.ts" }])
      ]
    ])
    const currRows = new Map<string, Resolver.FileRow>([
      ["src/mod/index.ts", rowOf("src/mod/index.ts", [])],
      [
        "test/old.test.ts",
        rowOf("test/old.test.ts", [{ specifier: "../src/mod", status: "resolved-file", resolved: "src/mod/index.ts" }])
      ],
      [
        "test/new.test.ts",
        rowOf("test/new.test.ts", [{ specifier: "../src/mod", status: "resolved-file", resolved: "src/mod/index.ts" }])
      ]
    ])
    const prevGraph = TestUnitGraph.compileWalkedGraph(prevRows)
    const currGraph = TestUnitGraph.compileWalkedGraph(currRows)
    // Editing/deleting src/mod.ts only exists in previous snapshot; union still selects test/old.test.ts
    // and omits deleted test/deleted.test.ts.
    expect(
      TestUnitGraph.reverseReachableAcrossSnapshots({
        current: currGraph,
        currentEntries: ["test/old.test.ts", "test/new.test.ts"],
        previous: prevGraph,
        previousEntries: ["test/old.test.ts", "test/deleted.test.ts"],
        changedFiles: ["src/mod.ts"]
      })
    ).toEqual(["test/old.test.ts"])
    // Without previous snapshot, editing src/mod/index.ts reaches both current entries.
    expect(
      TestUnitGraph.reverseReachableAcrossSnapshots({
        current: currGraph,
        currentEntries: ["test/old.test.ts", "test/new.test.ts"],
        changedFiles: ["src/mod/index.ts"]
      })
    ).toEqual(["test/new.test.ts", "test/old.test.ts"])
  })

  it("matches slow selection across cycles, unchanged/changed dependencies, unknown/asset inputs, and repeated queries", async () => {
    const workspace = await fixture()
    // Create a mutual import cycle + a directory asset reference + a literal asset file.
    await write(
      workspace.root,
      "pkg/src/cycleA.ts",
      `import { cycleB } from "./cycleB.ts"\nexport const cycleA = () => cycleB\n`
    )
    await write(
      workspace.root,
      "pkg/src/cycleB.ts",
      `import { cycleA } from "./cycleA.ts"\nexport const cycleB = () => cycleA\n`
    )
    await write(workspace.root, "pkg/assets/dir/item.txt", "asset\n")
    await write(workspace.root, "pkg/assets/known.txt", "known\n")
    await write(
      workspace.root,
      "pkg/test/cycle.test.ts",
      `import { cycleA } from "../src/cycleA.ts"\nexport const t = cycleA\n`
    )
    await write(
      workspace.root,
      "pkg/test/dir-asset.test.ts",
      `export const dir = new URL("../assets/dir", import.meta.url)\n`
    )
    await write(
      workspace.root,
      "pkg/test/file-asset.test.ts",
      `export const file = new URL("../assets/known.txt", import.meta.url)\n`
    )
    commit(workspace.root)

    const index = await workspace.index()
    const units = await TestUnits.discover({ index, target, cacheDirectory: ".flows" })

    const probes: ReadonlyArray<ReadonlyArray<string>> = [
      [],
      ["notes/readme.txt"],
      ["pkg/src/cycleB.ts"],
      ["pkg/src/cycleA.ts", "pkg/src/shared.ts", "pkg/src/c.ts"],
      ["pkg/assets/known.txt"],
      ["pkg/assets/dir/item.txt"],
      ["pkg/lib/other.js"],
      ["pkg/lib/out.js"],
      ["pkg/data/fixture.json"],
      ["package.json"]
    ]
    for (const changed of probes) {
      const change = TestUnits.changeOf(index, units, changed, { cacheDirectory: ".flows" })
      const fast = TestUnits.select(units, change)
      const slow = slowReferenceSelect(units, change)
      expect(fast).toEqual(slow)
    }
    // Directory asset reference fails closed (dynamic -> incomplete -> selected on any change).
    const onUnrelated = TestUnits.select(units, TestUnits.changeOf(index, units, ["notes/readme.txt"]))
    expect(onUnrelated.map((entry) => entry.unit.label)).toEqual(["//pkg:test#test/dir-asset.test.ts"])
    // Literal asset file selects only its reader (plus the incomplete dir-asset unit).
    const onKnownAsset = TestUnits.select(units, TestUnits.changeOf(index, units, ["pkg/assets/known.txt"]))
    expect(onKnownAsset.map((entry) => entry.unit.label)).toEqual([
      "//pkg:test#test/dir-asset.test.ts",
      "//pkg:test#test/file-asset.test.ts"
    ])
    // Cycle edit reaches cycle.test.ts + incomplete dir-asset.test.ts, leaving unchanged dependency unit lib.test.ts untouched.
    const onCycle = TestUnits.select(units, TestUnits.changeOf(index, units, ["pkg/src/cycleB.ts"]))
    expect(onCycle.map((entry) => entry.unit.label)).toEqual([
      "//pkg:test#test/cycle.test.ts",
      "//pkg:test#test/dir-asset.test.ts"
    ])
  })

  it("handles synthetic hand-constructed Units fallback inverted index and conservative tool sources", () => {
    const u1: TestUnits.Unit = {
      label: "//pkg:test#a.test.ts",
      file: "pkg/a.test.ts",
      reached: [
        { path: "pkg/a.test.ts", digest: "1".repeat(64) },
        { path: "pkg/shared.ts", digest: "2".repeat(64) }
      ],
      packages: [],
      unresolved: [],
      dynamic: [],
      dependencies: ["//dep:a", "//dep:b"],
      key: "k1"
    }
    const u2: TestUnits.Unit = {
      label: "//pkg:test#b.test.ts",
      file: "pkg/b.test.ts",
      reached: [
        { path: "pkg/b.test.ts", digest: "3".repeat(64) },
        { path: "pkg/shared.ts", digest: "2".repeat(64) }
      ],
      packages: [],
      unresolved: [],
      dynamic: [],
      dependencies: ["//dep:b"],
      key: "k2"
    }
    const syntheticUnits: TestUnits.Units = {
      target: "//pkg:test",
      packagePath: "pkg",
      attrs: { tests: [Input.file("a.test.ts"), Input.file("b.test.ts")] } as never,
      units: [u1, u2],
      shared: [{ path: "pkg/setup.ts", digest: "0".repeat(64) }],
      dependencies: ["//dep:a", "//dep:b"]
    }
    // Empty change short-circuits.
    expect(
      TestUnits.select(syntheticUnits, { files: [], global: [], reaching: [], dependencies: new Map() })
    ).toEqual([])
    // Multiple changed files hitting the same unit accumulate closure reasons in order without quadratic copies.
    const first = TestUnits.select(syntheticUnits, {
      files: ["pkg/shared.ts", "pkg/a.test.ts"],
      global: [],
      reaching: ["pkg/shared.ts", "pkg/a.test.ts"],
      dependencies: new Map([["//dep:b", ["dep/b.js"]], ["//dep:a", ["dep/a.js"]]])
    })
    expect(first).toEqual([
      {
        unit: u1,
        reasons: [
          { kind: "closure", file: "pkg/shared.ts" },
          { kind: "closure", file: "pkg/a.test.ts" },
          { kind: "dependency", dependency: "//dep:a" },
          { kind: "dependency", dependency: "//dep:b" }
        ]
      },
      {
        unit: u2,
        reasons: [
          { kind: "closure", file: "pkg/shared.ts" },
          { kind: "dependency", dependency: "//dep:b" }
        ]
      }
    ])
    // Second call reuses cached fallback SelectionIndex; unknown dep is ignored cleanly.
    const second = TestUnits.select(syntheticUnits, {
      files: ["pkg/b.test.ts"],
      global: [],
      reaching: ["pkg/b.test.ts"],
      dependencies: new Map([["//dep:unused", ["dep/u.js"]]])
    })
    expect(second).toEqual([{ unit: u2, reasons: [{ kind: "closure", file: "pkg/b.test.ts" }] }])
  })
})

describe("deterministic scheduling and batch report verification", () => {
  const makeUnit = (name: string, reachedCount: number): TestUnitSchedule.SchedulableUnit => ({
    label: `//pkg:test#${name}`,
    file: `pkg/${name}`,
    key: sha256Hex(name),
    reached: Array.from({ length: reachedCount }, (_, i) => ({ path: `pkg/src/${i}.ts` }))
  })

  it("plans deterministic LPT bounded batches balanced across workers", () => {
    expect(TestUnitSchedule.normalizePositiveInt(undefined, 16)).toBe(16)
    expect(TestUnitSchedule.normalizePositiveInt(0, 16)).toBe(1)
    expect(TestUnitSchedule.normalizePositiveInt(Number.NaN, 16)).toBe(1)
    expect(TestUnitSchedule.normalizePositiveInt(3.9, 16)).toBe(3)
    expect(TestUnitSchedule.planExecutionBatches([], { jobs: 4, maxBatchSize: 8 })).toEqual([])

    const units = [
      makeUnit("a.test.ts", 2),
      makeUnit("b.test.ts", 10),
      makeUnit("c.test.ts", 4),
      makeUnit("d.test.ts", 8),
      makeUnit("e.test.ts", 6)
    ]
    const order = new Map(units.map((u, i) => [u.label, i]))
    const durations = new Map<string, number>([
      ["//pkg:test#a.test.ts", 500],
      ["//pkg:test#b.test.ts", 100],
      ["//pkg:test#c.test.ts", -5]
    ])
    const batches = TestUnitSchedule.planExecutionBatches(units, {
      jobs: 2,
      maxBatchSize: 3,
      durations,
      targetOrder: order
    })
    // Every unit scheduled exactly once, bounded <= 3, canonical target order within each batch.
    expect(batches).toHaveLength(2)
    expect(batches.every((batch) => batch.length <= 3)).toBe(true)
    expect(batches.flat().map((u) => u.label).sort(byCodeUnit)).toEqual(units.map((u) => u.label).sort(byCodeUnit))
    // Heaviest unit (a.test.ts with 500ms recorded duration) lands in the first-dispatched batch.
    expect(batches[0]!.some((u) => u.label === "//pkg:test#a.test.ts")).toBe(true)
    // maxBatchSize: 1 emits singletons sorted descending by weight.
    const singletons = TestUnitSchedule.planExecutionBatches(units, { jobs: 2, maxBatchSize: 1, durations })
    expect(singletons.map((b) => b.length)).toEqual([1, 1, 1, 1, 1])
    expect(singletons[0]![0]!.label).toBe("//pkg:test#a.test.ts")
    // Cap maxBatchSize strictly even when jobs < ceil(n / maxBatchSize), and tie-break without targetOrder.
    const capped = TestUnitSchedule.planExecutionBatches(units, { jobs: 1, maxBatchSize: 2 })
    expect(capped).toHaveLength(3)
    expect(capped.every((batch) => batch.length <= 2)).toBe(true)
  })

  it("matches a least-loaded scan even when weights tie or the lightest batch fills first", () => {
    for (const count of [1, 2, 3, 5, 9, 16, 37, 128]) {
      const units = Array.from({ length: count }, (_, i) => makeUnit(String(i).padStart(3, "0"), 1))
      for (const jobs of [1, 3, 8]) {
        for (const maxBatchSize of [1, 2, 5, 16]) {
          for (const weights of [[1], [1000, 1, 2, 1, 1], [1.5, 2, 2.5, 2]]) {
            const durations = new Map(units.map((u, i) => [u.label, weights[i % weights.length]!]))
            const weight = (unit: typeof units[number]) => durations.get(unit.label)!
            const size = Math.max(Math.min(jobs, count), Math.ceil(count / maxBatchSize))
            const bins = Array.from({ length: size }, () => ({ items: [] as Array<string>, total: 0 }))
            for (const unit of [...units].sort((a, b) => weight(b) - weight(a))) {
              const open = bins.filter((bin) => bin.items.length < maxBatchSize)
              const lightest = open.reduce((a, b) => a.total <= b.total ? a : b)
              lightest.total += weight(unit)
              lightest.items.push(unit.label)
            }
            for (const bin of bins) bin.items.sort(byCodeUnit)
            bins.sort((a, b) => b.total - a.total || byCodeUnit(a.items[0]!, b.items[0]!))
            const planned = TestUnitSchedule.planExecutionBatches([...units].reverse(), {
              jobs,
              maxBatchSize,
              durations
            })
            expect(planned.map((batch) => batch.map((u) => u.label))).toEqual(bins.map((bin) => bin.items))
          }
        }
      }
    }
  })

  it("rejects malformed assertion records without trusting any file in the report", () => {
    const unit = makeUnit("a.test.ts", 1)
    const expected = [{ unit, aliases: ["a.test.ts"] }]
    for (const assertionResults of [null, {}, [null], [0], [[]], [{}], [{ status: "unknown" }]]) {
      for (const name of ["a.test.ts", "extra.test.ts"]) {
        const report = { success: true, testResults: [{ name, status: "passed", assertionResults }] }
        const result = TestUnitSchedule.verifyVitestBatchReport(JSON.stringify(report), expected, {
          cwd: "/ws",
          exitPassed: true,
          fallbackError: ""
        })
        expect(result.reportValid).toBe(false)
        expect(result.globalFailure).toBe(true)
        expect(result.verdicts.get(unit)).toMatchObject({ status: "unaccounted" })
      }
    }
  })

  it("keeps failed names and fallback diagnostics when a suite has mixed results and unusable timings", () => {
    const unit = makeUnit("a.test.ts", 1)
    const expected = [{ unit, aliases: ["a.test.ts"] }]
    const importFailure = TestUnitSchedule.verifyVitestBatchReport(
      JSON.stringify({
        success: false,
        testResults: [{ name: "a.test.ts", status: "failed", message: "import failed" }]
      }),
      expected,
      { cwd: "/ws", exitPassed: false, fallbackError: "worker failed" }
    )
    expect(importFailure.verdicts.get(unit)).toEqual({ status: "failed", error: "import failed", durationMs: 0 })

    const verify = (failure: object) => {
      const suite = {
        name: "a.test.ts",
        status: "failed",
        startTime: 20,
        endTime: 19,
        assertionResults: [
          ...["passed", "skipped", "pending", "todo", "disabled"].map((status) => ({ status })),
          { status: "failed", ...failure }
        ]
      }
      const result = TestUnitSchedule.verifyVitestBatchReport(
        JSON.stringify({ success: false, testResults: [suite] }),
        expected,
        { cwd: "/ws", exitPassed: false, fallbackError: "worker failed" }
      )
      return result.verdicts.get(unit)
    }
    expect(verify({ fullName: "case", failureMessages: null })).toEqual({
      status: "failed",
      error: "failed test: case",
      durationMs: 0
    })
    expect(verify({ fullName: "case", failureMessages: ["  ", null] })).toEqual({
      status: "failed",
      error: "failed test: case",
      durationMs: 0
    })
    expect(verify({ fullName: "", failureMessages: [] })).toEqual({
      status: "failed",
      error: "worker failed",
      durationMs: 0
    })
    expect(verify({})).toEqual({ status: "failed", error: "worker failed", durationMs: 0 })
  })

  it("verifies Vitest JSON batch reports and fails closed on every integrity defect", () => {
    const cwd = "/ws/pkg"
    const u1 = makeUnit("test/a.test.ts", 1)
    const u2 = makeUnit("test/b.test.ts", 1)
    const expected: ReadonlyArray<TestUnitSchedule.ExpectedBatchUnit> = [
      { unit: u1, aliases: ["/ws/pkg/test/a.test.ts", "/real/ws/pkg/test/a.test.ts"] },
      { unit: u2, aliases: ["/ws/pkg/test/b.test.ts"] }
    ]

    // Missing / invalid JSON / non-object / missing fields / invalid suite records.
    expect(TestUnitSchedule.verifyVitestBatchReport(undefined, expected, { cwd, exitPassed: true, fallbackError: "" }))
      .toMatchObject({
        reportValid: false,
        globalFailure: false
      })
    expect(TestUnitSchedule.verifyVitestBatchReport("{bad", expected, { cwd, exitPassed: false, fallbackError: "err" }))
      .toMatchObject({
        reportValid: false,
        globalFailure: true
      })
    expect(
      TestUnitSchedule.verifyVitestBatchReport("[]", expected, { cwd, exitPassed: true, fallbackError: "" }).reportValid
    ).toBe(false)
    expect(
      TestUnitSchedule.verifyVitestBatchReport("{}", expected, { cwd, exitPassed: true, fallbackError: "" }).reportValid
    ).toBe(false)
    expect(
      TestUnitSchedule.verifyVitestBatchReport(JSON.stringify({ success: true, testResults: [null] }), expected, {
        cwd,
        exitPassed: true,
        fallbackError: ""
      }).reportValid
    ).toBe(false)
    expect(
      TestUnitSchedule.verifyVitestBatchReport(
        JSON.stringify({ success: true, testResults: [{ name: "" }] }),
        expected,
        {
          cwd,
          exitPassed: true,
          fallbackError: ""
        }
      ).reportValid
    ).toBe(false)

    // Happy path matching realpath alias + extra passing suite ignored safely.
    const happy = TestUnitSchedule.verifyVitestBatchReport(
      JSON.stringify({
        success: true,
        numFailedTestSuites: 0,
        numFailedTests: 0,
        testResults: [
          {
            name: "/real/ws/pkg/test/a.test.ts",
            status: "passed",
            startTime: 100,
            endTime: 145,
            assertionResults: [{ status: "passed" }]
          },
          { name: "test/b.test.ts", status: "passed", startTime: 200, endTime: 210, assertionResults: [] },
          { name: "/ws/pkg/test/extra.test.ts", status: "passed", startTime: 1, endTime: 2, assertionResults: [] }
        ]
      }),
      expected,
      { cwd, exitPassed: true, fallbackError: "" }
    )
    expect(happy.reportValid).toBe(true)
    expect(happy.globalFailure).toBe(false)
    expect(happy.verdicts.get(u1)).toEqual({ status: "passed", durationMs: 45 })
    expect(happy.verdicts.get(u2)).toEqual({ status: "passed", durationMs: 10 })

    // Duplicate entry for the same unit fails closed.
    const dup = TestUnitSchedule.verifyVitestBatchReport(
      JSON.stringify({
        success: true,
        testResults: [
          { name: "/ws/pkg/test/a.test.ts", status: "passed", startTime: 1, endTime: 5 },
          { name: "/ws/pkg/test/a.test.ts", status: "passed", startTime: 5, endTime: 10 },
          { name: "/ws/pkg/test/b.test.ts", status: "passed" }
        ]
      }),
      expected,
      { cwd, exitPassed: true, fallbackError: "" }
    )
    expect(dup.verdicts.get(u1)).toMatchObject({ status: "failed", durationMs: 9 })

    // Failed assertion inside suite claiming status "passed", fallback error extraction, and fullName fallback.
    const mixedFail = TestUnitSchedule.verifyVitestBatchReport(
      JSON.stringify({
        success: false,
        numFailedTestSuites: 2,
        numFailedTests: 2,
        testResults: [
          {
            name: "/ws/pkg/test/a.test.ts",
            status: "passed",
            assertionResults: [{ status: "failed", fullName: "adds numbers" }]
          },
          {
            name: "/ws/pkg/test/b.test.ts",
            status: "failed",
            message: "import exploded",
            assertionResults: [{ status: "failed", failureMessages: ["boom"] }]
          }
        ]
      }),
      expected,
      { cwd, exitPassed: false, fallbackError: "fallback" }
    )
    expect(mixedFail.globalFailure).toBe(false)
    expect(mixedFail.verdicts.get(u1)).toMatchObject({ status: "failed", error: "failed test: adds numbers" })
    expect(mixedFail.verdicts.get(u2)).toMatchObject({ status: "failed", error: "import exploded\n\nboom" })

    // Non-zero exit with zero failed suites recorded -> unexplained global failure.
    const unexplained = TestUnitSchedule.verifyVitestBatchReport(
      JSON.stringify({
        success: true,
        numFailedTestSuites: 0,
        numFailedTests: 0,
        testResults: [
          { name: "/ws/pkg/test/a.test.ts", status: "passed" },
          { name: "/ws/pkg/test/b.test.ts", status: "passed" }
        ]
      }),
      expected,
      { cwd, exitPassed: false, fallbackError: "segfault" }
    )
    expect(unexplained.globalFailure).toBe(true)
    expect(unexplained.failureReason).toContain("exited non-zero")

    // Zero exit with success: false -> inconsistent success global failure.
    const inconsistent = TestUnitSchedule.verifyVitestBatchReport(
      JSON.stringify({
        success: false,
        numFailedTestSuites: 0,
        numFailedTests: 0,
        testResults: [
          { name: "/ws/pkg/test/a.test.ts", status: "passed" },
          { name: "/ws/pkg/test/b.test.ts", status: "passed" }
        ]
      }),
      expected,
      { cwd, exitPassed: true, fallbackError: "" }
    )
    expect(inconsistent.globalFailure).toBe(true)
    expect(inconsistent.failureReason).toContain("exited zero")

    // Extra unexpected failed suite outside expected units -> globalFailure.
    const extraFailed = TestUnitSchedule.verifyVitestBatchReport(
      JSON.stringify({
        success: false,
        numFailedTestSuites: 2,
        numFailedTests: 1,
        testResults: [
          { name: "/ws/pkg/test/a.test.ts", status: "passed" },
          { name: "/ws/pkg/test/b.test.ts", status: "failed", assertionResults: [] },
          { name: "/ws/pkg/test/other.test.ts", status: "failed" }
        ]
      }),
      expected,
      { cwd, exitPassed: false, fallbackError: "fallback-msg" }
    )
    expect(extraFailed.globalFailure).toBe(true)
    expect(extraFailed.failureReason).toContain("outside the accounted units")
    expect(extraFailed.verdicts.get(u2)).toMatchObject({ status: "failed", error: "fallback-msg" })

    // Missing unit in batch report -> unaccounted verdict + failureReason.
    const missing = TestUnitSchedule.verifyVitestBatchReport(
      JSON.stringify({
        success: true,
        numFailedTestSuites: 0,
        numFailedTests: 0,
        testResults: [{ name: "/ws/pkg/test/a.test.ts", status: "passed" }]
      }),
      expected,
      { cwd, exitPassed: true, fallbackError: "" }
    )
    expect(missing.verdicts.get(u2)).toMatchObject({ status: "unaccounted" })
    expect(missing.failureReason).toContain("missing")
  })
})

describe("real Vitest 5 coverage verification and non-coverage deterministic batching", () => {
  const repository = NodePath.dirname(fileURLToPath(new URL("../../../../../package.json", import.meta.url)))
  const realVitestBin = NodePath.join(repository, "packages/smithers/build/build-cli/node_modules/.bin/vitest")

  /** A wrapper manager that delegates `pnpm exec vitest ...` directly to the installed Vitest 5 binary and logs calls. */
  const realVitestManager = (logFile: string): string =>
    `#!/usr/bin/env node
const fs = require("node:fs")
const cp = require("node:child_process")
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n")
const vitestArgs = args[0] === "exec" && args[1] === "vitest" ? args.slice(2) : args
const res = cp.spawnSync(${JSON.stringify(realVitestBin)}, vitestArgs, { stdio: "inherit" })
process.exit(res.status ?? 1)
`

  const realVitestFixture = async (options: {
    readonly coverage: boolean
    readonly bail?: number
  }): Promise<Fixture> => {
    const root = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-real-vitest-")))
    temporaryDirectories.push(root)
    const tools = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-real-vitest-tools-")))
    temporaryDirectories.push(tools)
    const log = NodePath.join(tools, "invocations.log")
    const pnpm = await writeExecutable(NodePath.join(tools, "pnpm"), realVitestManager(log))
    await write(
      root,
      "WORKSPACE.ts",
      `import { Smithers as S } from "@smthrs/targets"
export const Workspace = S.Workspace("realvitest", {
  repository: "git+https://example.invalid/realvitest.git",
  cache: S.Cache({ directory: ".flows" })
})
`
    )
    await write(root, "package.json", `${JSON.stringify({ name: "realvitest", type: "module", private: true })}\n`)
    await write(root, ".gitignore", ".flows\n")
    await write(
      root,
      "pkg/PACKAGE.ts",
      `import { Smithers as S } from "@smthrs/targets"
const runtime = S.Runtime.Node({ version: ">=26.4.0" })
const test = S.Vitest({
  tests: [S.glob("test/**/*.test.js")],
  sources: [S.glob("src/**/*.js")],
  config: S.file("vitest.config.mjs"),
  environment: "node",
  coverage: ${options.coverage},
  ${options.bail === undefined ? "" : `bail: ${options.bail},`}
  passWithNoTests: false,
  units: "file",
  packageManager: S.PackageManager.Pnpm({ version: "11.25.0", executable: ${JSON.stringify(pnpm)}, runtime }),
  cwd: "pkg"
})
export const Package = S.Package({ targets: { test } })
`
    )
    await write(
      root,
      "pkg/vitest.config.mjs",
      `export default {
  test: {
    coverage: {
      enabled: ${options.coverage},
      provider: "v8",
      include: ["src/**/*.js"],
      thresholds: { lines: 100, functions: 100 }
    }
  }
}
`
    )
    await write(root, "pkg/src/math.js", `export const add = (a, b) => a + b\nexport const mul = (a, b) => a * b\n`)
    await write(
      root,
      "pkg/test/add.test.js",
      `import { test, expect } from "vitest"\nimport { add } from "../src/math.js"\ntest("add", () => { expect(add(2, 3)).toBe(5) })\ntest.skip("sk", () => {})\ntest.todo("td")\ntest.fails("ef", () => { expect(1).toBe(2) })\n`
    )
    await write(
      root,
      "pkg/test/mul.test.js",
      `import { test, expect } from "vitest"\nimport { mul } from "../src/math.js"\ntest("mul", () => { expect(mul(2, 3)).toBe(6) })\n`
    )
    git(root, "init", "-q")
    commit(root)
    return {
      root,
      log,
      index: () => openPackageIndex({ workspace: root }),
      invocations: async () =>
        (await Fs.readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) =>
          JSON.parse(line) as ReadonlyArray<string>
        )
    }
  }

  it("verifies native Vitest V8 coverage via per-unit blobs and refuses unsafe coverage batching", async () => {
    const workspace = await realVitestFixture({ coverage: true })
    const index = await workspace.index()
    const units = await TestUnits.discover({ index, target, cacheDirectory: ".flows" })

    // Running only 1 of 2 units (even with batchSize: 4 requested) keeps per-unit blobs and flags incomplete coverage.
    const partial = await TestUnits.run({
      root: workspace.root,
      units,
      selected: [units.units[0]!],
      cacheDirectory: ".flows",
      jobs: 2,
      batchSize: 4
    })
    expect(partial.ok).toBe(true)
    expect(partial.coverage).toBe("1 of 2 units have no stored run for their inputs")

    // Running the 2nd unit merges both blobs natively and verifies 100% V8 line coverage.
    const merged = await TestUnits.run({
      root: workspace.root,
      units,
      selected: [units.units[1]!],
      cacheDirectory: ".flows",
      jobs: 2,
      batchSize: 4
    })
    expect(merged.ok).toBe(true)
    expect(merged.coverage).toBeUndefined()
    expect(merged.results.map((r) => [r.label, r.status])).toEqual([
      ["//pkg:test#test/mul.test.js", "ran"],
      ["//pkg:test", "ran"]
    ])

    // Adding an uncovered branch causes native Vitest --merge-reports to fail the coverage threshold.
    await write(
      workspace.root,
      "pkg/src/math.js",
      `export const add = (a, b) => a + b\nexport const mul = (a, b) => a * b\nexport const uncovered = () => {\n  return 42\n}\n`
    )
    const updated = await TestUnits.discover({ index, target, cacheDirectory: ".flows" })
    const uncoveredRun = await TestUnits.run({
      root: workspace.root,
      units: updated,
      selected: updated.units,
      cacheDirectory: ".flows",
      jobs: 2
    })
    expect(uncoveredRun.ok).toBe(false)
    expect(uncoveredRun.results.at(-1)).toMatchObject({ label: target, status: "failed" })
  })

  it("batches non-coverage units deterministically in real Vitest 5 and reports honest pass/fail verdicts", async () => {
    const workspace = await realVitestFixture({ coverage: false })
    await write(
      workspace.root,
      "pkg/test/sub.test.js",
      `import { test, expect } from "vitest"\ntest("sub", () => { expect(5 - 2).toBe(3) })\n`
    )
    await write(
      workspace.root,
      "pkg/test/div.test.js",
      `import { test, expect } from "vitest"\ntest("div", () => { expect(6 / 2).toBe(3) })\n`
    )
    commit(workspace.root)

    const index = await workspace.index()
    const units = await TestUnits.discover({ index, target, cacheDirectory: ".flows" })
    expect(units.units).toHaveLength(4)

    // Empty selection with coverage: false runs zero processes and omits coverage note.
    const emptyRun = await TestUnits.run({
      root: workspace.root,
      units,
      selected: [],
      cacheDirectory: ".flows",
      jobs: 2
    })
    expect(emptyRun).toMatchObject({ ok: true, results: [], counts: { ran: 0, failed: 0 } })
    expect(emptyRun).not.toHaveProperty("coverage")
    expect(await workspace.invocations()).toHaveLength(0)

    // 4 units with jobs: 2 and batchSize: 2 run in exactly 2 Vitest processes (not 4 + 1 merge).
    const passed = await TestUnits.command({
      index,
      label: target,
      cacheDirectory: ".flows",
      base: "HEAD",
      all: true,
      list: false,
      closures: false,
      jobs: 2,
      batchSize: 2
    }) as TestUnits.RunRecord
    expect(passed.ok).toBe(true)
    expect(passed.counts).toEqual({ hit: 0, ran: 4, failed: 0, skipped: 0 })
    expect(passed.coverage).toBe("coverage disabled on target")
    expect(passed.results.map((r) => [r.label, r.status])).toEqual([
      ["//pkg:test#test/add.test.js", "ran"],
      ["//pkg:test#test/div.test.js", "ran"],
      ["//pkg:test#test/mul.test.js", "ran"],
      ["//pkg:test#test/sub.test.js", "ran"]
    ])
    expect(await workspace.invocations()).toHaveLength(2)

    // Failing one file inside a 4-file batch marks only that file failed without retrying it.
    await write(
      workspace.root,
      "pkg/test/div.test.js",
      `import { test, expect } from "vitest"\ntest("div", () => { expect(6 / 2).toBe(99) })\n`
    )
    const updated = await TestUnits.discover({ index, target, cacheDirectory: ".flows" })
    const beforeCalls = (await workspace.invocations()).length
    const failed = await TestUnits.run({
      root: workspace.root,
      units: updated,
      selected: updated.units,
      cacheDirectory: ".flows",
      jobs: 1,
      batchSize: 4
    })
    expect(failed.ok).toBe(false)
    expect(failed.coverage).toBe("a unit failed")
    expect(failed.counts).toEqual({ hit: 0, ran: 3, failed: 1, skipped: 0 })
    expect(failed.results.find((r) => r.label.endsWith("div.test.js"))).toMatchObject({
      status: "failed",
      error: expect.stringContaining("expected 3 to be 99")
    })
    // Exactly 1 batched process ran — no hidden retry of the failing file.
    expect((await workspace.invocations()).length - beforeCalls).toBe(1)
  })

  it("caps non-coverage batchSize to 1 under bail and fails closed on missing or crashing batch reports", async () => {
    const workspace = await realVitestFixture({ coverage: false, bail: 1 })
    const index = await workspace.index()
    const bailUnits = await TestUnits.discover({ index, target, cacheDirectory: ".flows" })

    // With bail set, batchSize > 1 is capped to 1 (2 separate invocations).
    let bailCalls = 0
    const bailRun = await TestUnits.run({
      root: workspace.root,
      units: bailUnits,
      selected: bailUnits.units,
      cacheDirectory: ".flows",
      jobs: 1,
      batchSize: 8,
      spawn: async (opts) => {
        bailCalls += 1
        const outArg = opts.args.find((a) => a.startsWith("--outputFile="))!
        const outPath = outArg.slice("--outputFile=".length)
        const file = opts.args.find((a) => a.endsWith(".test.js"))!
        await Fs.writeFile(
          outPath,
          JSON.stringify({
            success: true,
            numFailedTestSuites: 0,
            numFailedTests: 0,
            testResults: [{ name: file, status: "passed", startTime: 10, endTime: 20 }]
          })
        )
        return 0
      }
    })
    expect(bailCalls).toBe(2)
    expect(bailRun.ok).toBe(true)

    // Non-bail non-coverage fixture for fault-injected batch report integrity tests.
    const noBailWs = await realVitestFixture({ coverage: false })
    const units = await TestUnits.discover({ index: await noBailWs.index(), target, cacheDirectory: ".flows" })

    // 1. Exit 0 with missing batch report fails closed on both multi-unit and single-unit batches.
    const missingMulti = await TestUnits.run({
      root: noBailWs.root,
      units,
      selected: units.units,
      cacheDirectory: ".flows",
      jobs: 1,
      batchSize: 4,
      spawn: async () => 0
    })
    expect(missingMulti.ok).toBe(false)
    expect(missingMulti.counts.failed).toBe(2)
    expect(missingMulti.results[0]!.error).toContain("wrote no batch report")

    const missingSingle = await TestUnits.run({
      root: noBailWs.root,
      units,
      selected: [units.units[0]!],
      cacheDirectory: ".flows",
      jobs: 1,
      batchSize: 1,
      spawn: async () => 0
    })
    expect(missingSingle.ok).toBe(false)
    expect(missingSingle.results[0]!.error).toContain("wrote no batch report")

    // 2. Exit 0 with partial report missing one unit fails closed for the missing unit.
    const partialPass = await TestUnits.run({
      root: noBailWs.root,
      units,
      selected: units.units,
      cacheDirectory: ".flows",
      jobs: 1,
      batchSize: 4,
      spawn: async (opts) => {
        const outPath = opts.args.find((a) => a.startsWith("--outputFile="))!.slice("--outputFile=".length)
        await Fs.writeFile(
          outPath,
          JSON.stringify({
            success: true,
            numFailedTestSuites: 0,
            numFailedTests: 0,
            testResults: [{ name: "test/add.test.js", status: "passed", startTime: 0, endTime: 0 }]
          })
        )
        return 0
      }
    })
    expect(partialPass.ok).toBe(false)
    expect(partialPass.results.map((r) => [r.label, r.status])).toEqual([
      ["//pkg:test#test/add.test.js", "ran"],
      ["//pkg:test#test/mul.test.js", "failed"]
    ])

    // 3. Non-zero exit with partial report: confirmed failed unit is NOT retried; unaccounted sibling runs individually.
    const isolatedCalls: Array<ReadonlyArray<string>> = []
    const partialFail = await TestUnits.run({
      root: noBailWs.root,
      units,
      selected: units.units,
      cacheDirectory: ".flows",
      jobs: 1,
      batchSize: 4,
      spawn: async (opts) => {
        const files = opts.args.filter((a) => a.endsWith(".test.js"))
        isolatedCalls.push(files)
        const outPath = opts.args.find((a) => a.startsWith("--outputFile="))!.slice("--outputFile=".length)
        if (files.length === 2) {
          await Fs.writeFile(
            outPath,
            JSON.stringify({
              success: false,
              numFailedTestSuites: 1,
              numFailedTests: 1,
              testResults: [{ name: "test/add.test.js", status: "failed", message: "add broke" }]
            })
          )
          return 1
        }
        await Fs.writeFile(
          outPath,
          JSON.stringify({
            success: true,
            numFailedTestSuites: 0,
            numFailedTests: 0,
            testResults: [{ name: files[0], status: "passed", startTime: 0, endTime: 0 }]
          })
        )
        return 0
      }
    })
    expect(isolatedCalls).toEqual([["test/add.test.js", "test/mul.test.js"], ["test/mul.test.js"]])
    expect(partialFail.results.map((r) => [r.label, r.status])).toEqual([
      ["//pkg:test#test/add.test.js", "failed"],
      ["//pkg:test#test/mul.test.js", "ran"]
    ])

    // 4. Non-zero crash with no report on multi-unit batch isolates both units; single-unit crash reports process error.
    const crashCalls: Array<ReadonlyArray<string>> = []
    const crashed = await TestUnits.run({
      root: noBailWs.root,
      units,
      selected: units.units,
      cacheDirectory: ".flows",
      jobs: 1,
      batchSize: 4,
      spawn: async (opts) => {
        const files = opts.args.filter((a) => a.endsWith(".test.js"))
        crashCalls.push(files)
        if (files.length === 2) {
          opts.stderr("worker crash")
          return 1
        }
        if (files[0] === "test/add.test.js") {
          const outPath = opts.args.find((a) => a.startsWith("--outputFile="))!.slice("--outputFile=".length)
          await Fs.writeFile(
            outPath,
            JSON.stringify({
              success: true,
              numFailedTestSuites: 0,
              numFailedTests: 0,
              testResults: [{ name: "test/add.test.js", status: "passed", startTime: 1, endTime: 4 }]
            })
          )
          return 0
        }
        opts.stderr("mul crashed alone")
        return 1
      }
    })
    expect(crashCalls).toEqual([["test/add.test.js", "test/mul.test.js"], ["test/add.test.js"], ["test/mul.test.js"]])
    expect(crashed.results.map((r) => [r.label, r.status])).toEqual([
      ["//pkg:test#test/add.test.js", "ran"],
      ["//pkg:test#test/mul.test.js", "failed"]
    ])
    expect(crashed.results[1]!.error).toContain("mul crashed alone")

    // 5. Global failure with one confirmed failed unit keeps the failed unit and isolates only the remaining unit.
    const globalCalls: Array<ReadonlyArray<string>> = []
    const globalFail = await TestUnits.run({
      root: noBailWs.root,
      units,
      selected: units.units,
      cacheDirectory: ".flows",
      jobs: 1,
      batchSize: 4,
      spawn: async (opts) => {
        const files = opts.args.filter((a) => a.endsWith(".test.js"))
        globalCalls.push(files)
        const outPath = opts.args.find((a) => a.startsWith("--outputFile="))!.slice("--outputFile=".length)
        if (files.length === 2) {
          await Fs.writeFile(
            outPath,
            JSON.stringify({
              success: false,
              numFailedTestSuites: 2,
              numFailedTests: 1,
              testResults: [
                { name: "test/add.test.js", status: "failed", message: "add failed", startTime: 1, endTime: 5 },
                { name: "test/mul.test.js", status: "passed", startTime: 1, endTime: 5 }
              ]
            })
          )
          return 1
        }
        await Fs.writeFile(
          outPath,
          JSON.stringify({
            success: true,
            numFailedTestSuites: 0,
            numFailedTests: 0,
            testResults: [{ name: files[0], status: "passed", startTime: 1, endTime: 5 }]
          })
        )
        return 0
      }
    })
    expect(globalCalls).toEqual([["test/add.test.js", "test/mul.test.js"], ["test/mul.test.js"]])
    expect(globalFail.results.map((r) => [r.label, r.status])).toEqual([
      ["//pkg:test#test/add.test.js", "failed"],
      ["//pkg:test#test/mul.test.js", "ran"]
    ])

    // 6. Aborted signal on a failed multi-unit batch fails closed without spawning individual retries.
    const abortController = new AbortController()
    let abortedSpawns = 0
    const abortedRun = await TestUnits.run({
      root: noBailWs.root,
      units,
      selected: units.units,
      cacheDirectory: ".flows",
      jobs: 1,
      batchSize: 4,
      signal: abortController.signal,
      spawn: async (opts) => {
        abortedSpawns += 1
        abortController.abort("cancelled")
        opts.stderr("aborted")
        return 1
      }
    })
    expect(abortedSpawns).toBe(1)
    expect(abortedRun.ok).toBe(false)
    expect(abortedRun.counts.failed).toBe(2)

    // 7. Single-unit failure with a valid failed suite report preserves suite failure message.
    const singleFailedSuite = await TestUnits.run({
      root: noBailWs.root,
      units,
      selected: [units.units[0]!],
      cacheDirectory: ".flows",
      jobs: 1,
      batchSize: 1,
      spawn: async (opts) => {
        const outPath = opts.args.find((a) => a.startsWith("--outputFile="))!.slice("--outputFile=".length)
        await Fs.writeFile(
          outPath,
          JSON.stringify({
            success: false,
            numFailedTestSuites: 1,
            numFailedTests: 1,
            testResults: [{
              name: "test/add.test.js",
              status: "failed",
              message: "suite failed",
              startTime: 1,
              endTime: 9
            }]
          })
        )
        return 1
      }
    })
    expect(singleFailedSuite.ok).toBe(false)
    expect(singleFailedSuite.results[0]).toMatchObject({ status: "failed", durationMs: 8, error: "suite failed" })
  })
})

it("bounds reachability storage on a large, sparse workspace without changing any selected input", () => {
  const rows = new Map<string, Resolver.FileRow>()
  const edge = (name: string): Resolver.RowEdge => ({ specifier: name, status: "resolved-file", resolved: name })
  rows.set("a", rowOf("a", [edge("b"), edge("left"), edge("right")]))
  rows.set("left", rowOf("left", [edge("shared")]))
  rows.set("right", rowOf("right", [edge("shared")]))
  rows.set("shared", rowOf("shared", [{ specifier: "external", status: "package", packageName: "external" }]))
  rows.set(
    "b",
    rowOf("b", [
      { specifier: "a", status: "resolved-file", resolved: "a" },
      { specifier: "lib", status: "package", packageName: "lib" },
      { specifier: "missing", status: "unresolved" },
      { specifier: "missing", status: "unresolved" },
      { specifier: "expr", status: "dynamic" }
    ])
  )
  const error: Facts.DiagnosticFact = {
    category: "error",
    code: 2322,
    message: "incompatible types",
    file: "shared",
    resolutionRelated: false
  }
  const evidence = Facts.buildModuleEvidence({
    ...Facts.emptyEvidence(),
    diagnostics: [
      error,
      { ...error, file: null },
      { ...error, file: "outside" },
      { ...error, file: "right", category: "warning" }
    ],
    globs: [
      { from: "a", patterns: ["events/*.ts"], excludes: ["events/skip*"], matchedFiles: [] },
      { from: "b", patterns: ["events/ok*.ts", ".hidden/*.ts"], excludes: [], matchedFiles: [] }
    ]
  })
  const evaluate = (graph: TestUnitGraph.CompiledUnitGraph) => {
    const closure = TestUnitGraph.reachFrom(graph, "a")
    const read = TestUnitGraph.computeSccDependencies(graph, {
      dependencies: ["//lib:build"],
      dependencyPaths: new Map([["//lib:build", "lib"]]),
      declared: new Set(),
      packageDirectories: new Map([["lib", "lib"]])
    })
    return {
      closure: { ...closure, sccId: 0 },
      deps: read(closure.sccId),
      universe: TestUnitGraph.universeOfEntries(graph, ["a"])
    }
  }
  const small = TestUnitGraph.compileWalkedGraph(rows, { evidence })
  const baseline = evaluate(small)
  expect(baseline.closure.diagnostics).toEqual([error])
  expect(baseline.closure.unresolved).toEqual([{ from: "b", specifier: "missing" }])
  expect(baseline.closure.globs).toEqual(evidence.globs)
  expect(small.projectDiagnostics).toEqual([{ ...error, file: null }])
  for (let i = 0; i < 25_000; i++) {
    const path = `other/${i}`
    rows.set(path, rowOf(path, []))
  }
  const large = TestUnitGraph.compileWalkedGraph(rows, { evidence })
  expect(large.sccFiles.byteLength).toBe(0)
  expect(evaluate(large)).toEqual(baseline)

  for (const graph of [small, large]) {
    const owners = TestUnitGraph.indexEntriesByScc(graph, ["a", "b", "left"])
    const matching = (file: string) => TestUnitGraph.globMatchingEntries(graph, owners, file)
    expect(matching("events/ok.ts")).toEqual([0, 1])
    expect(matching("events/skip.ts")).toEqual([])
    expect(matching(".hidden/ok.ts")).toEqual([0, 1])
    expect(matching("events/.other.ts")).toEqual([])
  }

  // Over 25,000 components × 688 words would exceed the separate 64 MiB
  // dependency index budget. Alternate components to catch stale bits when
  // the sparse traversal reuses its one scratch row.
  const labels = Array.from({ length: 22_000 }, (_, i) => `//other/${i}:build`)
  const paths = new Map(labels.map((label, i) => [label, `other/${i}`]))
  paths.set("//lib:build", "lib")
  const read = TestUnitGraph.computeSccDependencies(large, {
    dependencies: [...labels, "//lib:build"],
    dependencyPaths: paths,
    declared: new Set(),
    packageDirectories: new Map([
      ["lib", "lib"],
      ["external", "untracked"]
    ])
  })
  const component = (file: string) => large.sccOf[large.pathToId.get(file)!]!
  expect(read(component("a"))).toEqual(["//lib:build"])
  expect(read(component("other/31"))).toEqual(["//other/31:build"])
  expect(read(component("other/22000"))).toEqual([])
  expect(read(component("other/32"))).toEqual(["//other/32:build"])
  expect(read(component("b"))).toEqual(["//lib:build"])
})
