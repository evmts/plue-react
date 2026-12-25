/**
 * A unit's stored run answers only for the settings it ran under.
 *
 * `smithers-build units` reruns the test files a change reaches and merges
 * their blobs with the stored blobs of every other unit. The change that
 * edits a declaration selects every unit, but the next change does not, so
 * only the unit's key stands between a run made under the old settings and
 * a green target. These cases drive that sequence over a real workspace, a
 * real git history and real child processes. The declared package manager is
 * a small program that stands in for `pnpm exec vitest`: a unit's blob holds
 * the settings its process observed, and a merge logs the blobs it was given.
 */
import * as NodeChildProcess from "node:child_process"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import * as Affected from "../src/Affected.ts"
import { openPackageIndex } from "../src/Cli.ts"
import * as TestUnits from "../src/TestUnits.ts"
import { writeExecutable } from "./helpers/Executable.ts"
import { write } from "./helpers/WriteFile.ts"

const temporaryDirectories: Array<string> = []
afterAll(async () => {
  await Promise.all(temporaryDirectories.map((directory) => Fs.rm(directory, { recursive: true, force: true })))
})

const target = "//pkg:test"
const unitLabels = ["a", "b", "c"].map((name) => `${target}#test/${name}.test.ts`)

const manager = (root: string, log: string): string =>
  `#!/usr/bin/env node
const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
const after = (name) => args[args.indexOf(name) + 1]
const merge = args.find((arg) => arg.startsWith("--merge-reports="))
if (merge !== undefined) {
  const directory = merge.slice("--merge-reports=".length)
  const blobs = fs.readdirSync(directory).filter((name) => name.endsWith(".blob"))
  const merged = blobs.map((name) => JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")))
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(merged) + "\\n")
  process.exit(0)
}
const blob = args.find((arg) => arg.startsWith("--outputFile=")).slice("--outputFile=".length)
fs.writeFileSync(blob, JSON.stringify({
  file: path.basename(args[args.indexOf("--reporter=default") - 1]),
  mode: process.env.UNITS_MODE,
  region: process.env.UNITS_REGION,
  environment: after("--environment"),
  config: path.basename(after("--config")),
  directory: path.relative(${JSON.stringify(root)}, process.cwd()) || ".",
  empty: args.includes("--passWithNoTests")
}))
`

/** What one unit's process observed, as its blob records it. */
interface Observed {
  readonly mode: string
  readonly region: string
  readonly environment: string
  readonly config: string
  readonly directory: string
  readonly empty: boolean
}

/** The settings of the declaration, as source text in `PACKAGE.ts`. */
interface Settings {
  readonly env: string
  readonly environment: string
  readonly config: string
  readonly cwd: string
  readonly passWithNoTests: boolean
  /** Whether the target declares the dependency `a.test.ts` reads. */
  readonly provided: boolean
}

const original: Settings = {
  env: `{ UNITS_MODE: "one", UNITS_REGION: "west" }`,
  environment: "node",
  config: "//pkg/vitest.config.ts",
  cwd: "pkg",
  passWithNoTests: false,
  provided: false
}
const underOriginal: Observed = {
  mode: "one",
  region: "west",
  environment: "node",
  config: "vitest.config.ts",
  directory: "pkg",
  empty: false
}

const git = (root: string, ...args: ReadonlyArray<string>): string =>
  NodeChildProcess.execFileSync("git", ["-C", root, ...args], { encoding: "utf8" })

const commit = (root: string): void => {
  git(root, "add", "-A")
  git(root, "-c", "user.email=t@t.t", "-c", "user.name=t", "commit", "-qm", "change")
}

/**
 * A committed workspace: three test files, each reaching only its own source.
 * `a.test.ts` also reads `lib`, which another target owns, and `test/parked`
 * holds a test file the target leaves out.
 */
const fixture = async () => {
  const root = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-unit-settings-")))
  temporaryDirectories.push(root)
  const tools = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-unit-settings-tools-")))
  temporaryDirectories.push(tools)
  const log = NodePath.join(tools, "merges.log")
  const pnpm = await writeExecutable(NodePath.join(tools, "pnpm"), manager(root, log))
  const declare = (settings: Settings): Promise<void> =>
    write(
      root,
      "pkg/PACKAGE.ts",
      `import { Smithers as S } from "@smthrs/targets"
const runtime = S.Runtime.Node({ version: ">=26.4.0" })
const lib = S.Filegroup({ srcs: [S.glob("lib/**")] })
const test = S.Vitest({
  tests: [S.glob("test/**/*.test.ts", { exclude: ["test/parked/**"] })],
  sources: [S.glob("src/**/*.ts"), S.glob("*.config.ts")],
  config: S.file(${JSON.stringify(settings.config)}),
  environment: ${JSON.stringify(settings.environment)},
  passWithNoTests: ${settings.passWithNoTests},
  units: "file",
  packageManager: S.PackageManager.Pnpm({ version: "11.25.0", executable: ${JSON.stringify(pnpm)}, runtime }),
  env: ${settings.env},
  cwd: ${JSON.stringify(settings.cwd)}
})${settings.provided ? ".provide(lib)" : ""}
export const Package = S.Package({ targets: { lib, test } })
`
    )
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
  await declare(original)
  await write(root, "package.json", `${JSON.stringify({ name: "units", private: true })}\n`)
  await write(root, ".gitignore", ".flows\n")
  // Both configs are declared sources, so naming the other one changes no input's bytes.
  await write(root, "pkg/vitest.config.ts", "export default {}\n")
  await write(root, "pkg/other.config.ts", "export default {}\n")
  for (const name of ["a", "b", "c"]) {
    await write(root, `pkg/src/${name}.ts`, `export const ${name} = 1\n`)
    await write(
      root,
      `pkg/test/${name}.test.ts`,
      `import { ${name} } from "../src/${name}.ts"\nexport const t = ${name}\n`
    )
  }
  await write(root, "pkg/lib/out.js", "export const out = 1\n")
  await write(
    root,
    "pkg/test/a.test.ts",
    `import { a } from "../src/a.ts"\nimport { out } from "../lib/out.js"\nexport const t = a + out\n`
  )
  await write(root, "pkg/test/parked/a.test.ts", "export {}\n")
  git(root, "init", "-q")
  commit(root)
  const run = async (options: { readonly all: boolean }): Promise<TestUnits.RunRecord> => {
    const index = await openPackageIndex({ workspace: root })
    const units = await TestUnits.discover({ index, target, cacheDirectory: ".flows" })
    const files = await Affected.changedPaths(root, { base: "HEAD" })
    return TestUnits.run({
      root,
      units,
      selected: options.all
        ? units.units
        : TestUnits.select(units, TestUnits.changeOf(index, units, files, { cacheDirectory: ".flows" }))
          .map(({ unit }) => unit),
      cacheDirectory: ".flows",
      jobs: 2
    })
  }
  return {
    root,
    declare,
    /** Runs every unit, as the first run of a checkout does. */
    runAll: () => run({ all: true }),
    commit: () => commit(root),
    /** Edits the one source `c.test.ts` reaches and runs what that reaches. */
    editAndRun: async (): Promise<TestUnits.RunRecord> => {
      await write(root, "pkg/src/c.ts", "export const c = 2\n")
      expect(await Affected.changedPaths(root, { base: "HEAD" })).toEqual(["pkg/src/c.ts"])
      return run({ all: false })
    },
    /** Every merge so far: what the units it judged had run under, by test file. */
    merges: async (): Promise<ReadonlyArray<Record<string, Observed>>> =>
      (await Fs.readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) =>
        Object.fromEntries(
          (JSON.parse(line) as ReadonlyArray<Observed & { readonly file: string }>).map(({ file, ...observed }) => [
            file,
            observed
          ])
        )
      )
  }
}

const everyUnit = (observed: Observed): Record<string, Observed> => ({
  "a.test.ts": observed,
  "b.test.ts": observed,
  "c.test.ts": observed
})

const statuses = (record: TestUnits.RunRecord) => record.results.map((row) => [row.label, row.status])

describe("stored unit runs across a change of run settings", () => {
  it.each<readonly [string, Partial<Settings>, Partial<Observed>]>([
    ["a variable's value", { env: `{ UNITS_MODE: "two", UNITS_REGION: "west" }` }, { mode: "two" }],
    ["the test environment", { environment: "edge-runtime" }, { environment: "edge-runtime" }],
    ["the config named", { config: "//pkg/other.config.ts" }, { config: "other.config.ts" }],
    ["the working directory", { cwd: "." }, { directory: "." }],
    ["the empty-suite policy", { passWithNoTests: true }, { empty: true }]
  ])("never merges a run made before %s changed", async (_, changed, observed) => {
    const workspace = await fixture()
    const first = await workspace.runAll()
    expect(statuses(first)).toEqual([...unitLabels, target].map((label) => [label, "ran"]))
    expect(await workspace.merges()).toEqual([everyUnit(underOriginal)])

    // The declaration lands without a run here: another machine ran it, or nobody did.
    await workspace.declare({ ...original, ...changed })
    workspace.commit()

    // The next change reaches one unit. The other two have no run under these settings, so nothing is merged.
    const next = await workspace.editAndRun()
    expect(statuses(next)).toEqual([[unitLabels[2], "ran"]])
    expect(next.coverage).toBe("2 of 3 units have no stored run for their inputs")
    expect(await workspace.merges()).toHaveLength(1)

    // Once each has run, the merge judges only runs made under the new settings.
    const all = await workspace.runAll()
    expect(statuses(all)).toEqual([...unitLabels, target].map((label) => [label, "ran"]))
    expect((await workspace.merges()).slice(1)).toEqual([everyUnit({ ...underOriginal, ...observed })])
  })

  it("drops only the stored run of the unit that reads a dependency the declaration adds", async () => {
    const workspace = await fixture()
    await workspace.runAll()
    await workspace.declare({ ...original, provided: true })
    workspace.commit()
    const next = await workspace.editAndRun()
    expect(statuses(next)).toEqual([[unitLabels[2], "ran"]])
    expect(next.coverage).toBe("1 of 3 units have no stored run for their inputs")
    expect(await workspace.merges()).toHaveLength(1)
  })

  it("keeps every stored run when the declaration only reorders its variables", async () => {
    const workspace = await fixture()
    await workspace.runAll()
    await workspace.declare({ ...original, env: `{ UNITS_REGION: "west", UNITS_MODE: "one" }` })
    workspace.commit()
    const next = await workspace.editAndRun()
    // One unit ran, and the merge judged the target with the two stored runs.
    expect(statuses(next)).toEqual([[unitLabels[2], "ran"], [target, "ran"]])
    expect(next).not.toHaveProperty("coverage")
    expect((await workspace.merges()).at(-1)).toEqual(everyUnit(underOriginal))
  })
})

describe("a changed file the target's test glob excludes", () => {
  // A deleted test file reaches nothing, because its unit is gone. An excluded one was never a unit, so
  // it is a file nothing says who reads: a test may load it at run time.
  it.each(["edited", "deleted"])("runs every unit when it is %s, unlike a deleted test file", async (how) => {
    const workspace = await fixture()
    const reasonsFor = async (files: ReadonlyArray<string>) => {
      const index = await openPackageIndex({ workspace: workspace.root })
      const units = await TestUnits.discover({ index, target, cacheDirectory: ".flows" })
      expect(await Affected.changedPaths(workspace.root, { base: "HEAD" })).toEqual(files)
      return TestUnits.select(units, TestUnits.changeOf(index, units, files, { cacheDirectory: ".flows" }))
        .map(({ reasons, unit }) => [unit.label, reasons])
    }
    const parked = "pkg/test/parked/a.test.ts"
    if (how === "edited") await write(workspace.root, parked, "export const edited = 1\n")
    else await Fs.rm(NodePath.join(workspace.root, parked))
    expect(await reasonsFor([parked])).toEqual(
      unitLabels.map((label) => [label, [{ kind: "unattributed", file: parked }]])
    )

    workspace.commit()
    await Fs.rm(NodePath.join(workspace.root, "pkg/test/b.test.ts"))
    expect(await reasonsFor(["pkg/test/b.test.ts"])).toEqual([])
  })
})
