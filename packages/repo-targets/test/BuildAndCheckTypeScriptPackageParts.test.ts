/**
 * Tests `BuildAndCheckTypeScriptPackage` `testUnits` and per-part `testParts`
 * overrides (backwards compatibility, single-glob and array inputs, scoped
 * reads/deps/tools/env/timeout/units, and real glob isolation between parts).
 */
import * as Filegroup from "@smthrs/targets/Filegroup"
import * as Input from "@smthrs/targets/Input"
import * as Reference from "@smthrs/targets/Reference"
import * as Target from "@smthrs/targets/Target"
import type * as Vitest from "@smthrs/targets/Vitest"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { BuildAndCheckTypeScriptPackage } from "../src/BuildAndCheckTypeScriptPackage.ts"
import { packageManager } from "./toolchain.ts"

const temporaryDirectories: Array<string> = []
afterAll(async () => {
  await Promise.all(temporaryDirectories.map((directory) => Fs.rm(directory, { recursive: true, force: true })))
})

const attrsOf = <A>(target: Target.AnyTarget): A => Target.metadata(target).attrs as A

const expandDeclared = async (
  root: string,
  packagePath: string,
  declarations: ReadonlyArray<Input.Declared>
): Promise<ReadonlySet<string>> => {
  const files = new Set<string>()
  for (const declaration of declarations) {
    if (declaration._tag === "File") {
      files.add(Input.resolvePath(packagePath, declaration.path))
    } else if (declaration._tag === "Glob") {
      for (const match of await Input.expandGlob(root, packagePath, declaration)) files.add(match)
    }
  }
  return files
}

describe("BuildAndCheckTypeScriptPackage testUnits and scoped testParts", () => {
  it("forwards package-level testUnits to single Vitest target and defaults to target granularity when omitted", () => {
    const defaultPkg = BuildAndCheckTypeScriptPackage({ packageManager, cwd: "packages/example" })
    expect(attrsOf<Vitest.Attrs>(defaultPkg.test).units).toBe("target")

    const fileUnitsPkg = BuildAndCheckTypeScriptPackage({
      packageManager,
      cwd: "packages/example",
      testUnits: "file"
    })
    expect(attrsOf<Vitest.Attrs>(fileUnitsPkg.test).units).toBe("file")
  })

  it("preserves backwards compatibility for plain { config } testParts while supporting per-part overrides", () => {
    const sharedRead = Filegroup.Filegroup({ srcs: [Input.file("shared.txt")], cwd: "packages/example" })
    const restOnlyRead = Filegroup.Filegroup({ srcs: [Input.file("rest.txt")], cwd: "packages/example" })
    const sharedDep = Filegroup.Filegroup({ srcs: [Input.file("dep-shared.txt")], cwd: "packages/example" })
    const restOnlyDep = Filegroup.Filegroup({ srcs: [Input.file("dep-rest.txt")], cwd: "packages/example" })
    const defaultTool = Reference.hostBin("awk")
    const partTool = Reference.hostBin("zig")

    const pkg = BuildAndCheckTypeScriptPackage({
      packageManager,
      cwd: "packages/example",
      reads: [sharedRead, restOnlyRead],
      testData: ["fixtures/all.json"],
      testDeps: [sharedDep, restOnlyDep],
      testTools: [defaultTool],
      testEnv: { BASE_VAR: "1" },
      testTimeoutMs: 600_000,
      testUnits: "file",
      testParts: {
        // Plain legacy form: inherits every package-level setting verbatim.
        testInherited: {
          config: Input.file("vitest.part-inherited.config.ts")
        },
        // Single-glob overrides + scoped reads/deps/tools/env/timeout/units.
        testSingleGlob: {
          config: Input.file("vitest.part-a.config.ts"),
          tests: Input.glob("test/a/**/*.test.ts"),
          testSources: Input.glob("test/a/**/*.ts"),
          testData: ["fixtures/a.json"],
          extraSources: [Input.file("extra-a.txt")],
          reads: [sharedRead],
          deps: [sharedDep],
          tools: [partTool],
          env: { PART_A: "yes" },
          timeoutMs: 120_000,
          units: "target"
        },
        // Array overrides for tests and testSources.
        testArrayInputs: {
          config: Input.file("vitest.part-b.config.ts"),
          tests: [Input.glob("test/b/**/*.test.ts")],
          testSources: [Input.glob("test/b/**/*.ts"), Input.file("test/shared-helper.ts")],
          testData: ["fixtures/b.json"],
          reads: [sharedRead],
          deps: [sharedDep]
        }
      }
    })

    // Inherited part matches package defaults, including testUnits: "file".
    const inherited = attrsOf<Vitest.Attrs>(pkg.testParts.testInherited!)
    expect(inherited.units).toBe("file")
    expect(inherited.tests).toEqual([Input.glob("test/**/*.test.{ts,vibe}")])
    expect(inherited.sources).toContainEqual(Input.glob("fixtures/all.json"))
    expect(inherited.deps).toContain(restOnlyRead)
    expect(inherited.deps).toContain(restOnlyDep)
    expect(inherited.tools).toEqual([defaultTool])
    expect(inherited.env).toEqual({ BASE_VAR: "1" })
    expect(inherited.timeoutMs).toBe(600_000)

    // Single-glob overridden part keeps ONLY its own inputs/reads/deps/tools/env/timeout/units.
    const single = attrsOf<Vitest.Attrs>(pkg.testParts.testSingleGlob!)
    expect(single.units).toBe("target")
    expect(single.tests).toEqual([Input.glob("test/a/**/*.test.ts")])
    expect(single.sources).toContainEqual(Input.glob("test/a/**/*.ts"))
    expect(single.sources).toContainEqual(Input.glob("fixtures/a.json"))
    expect(single.sources).toContainEqual(Input.file("extra-a.txt"))
    expect(single.sources).not.toContainEqual(Input.glob("fixtures/all.json"))
    expect(single.sources).not.toContainEqual(Input.glob("fixtures/b.json"))
    expect(single.deps).toContain(pkg.lib)
    expect(single.deps).toContain(sharedRead)
    expect(single.deps).toContain(sharedDep)
    expect(single.deps).not.toContain(restOnlyRead)
    expect(single.deps).not.toContain(restOnlyDep)
    expect(single.tools).toEqual([partTool])
    expect(single.env).toEqual({ PART_A: "yes" })
    expect(single.timeoutMs).toBe(120_000)

    // Array-input overridden part inherits package testUnits: "file" and narrows cleanly.
    const arr = attrsOf<Vitest.Attrs>(pkg.testParts.testArrayInputs!)
    expect(arr.units).toBe("file")
    expect(arr.tests).toEqual([Input.glob("test/b/**/*.test.ts")])
    expect(arr.sources).toContainEqual(Input.glob("test/b/**/*.ts"))
    expect(arr.sources).toContainEqual(Input.file("test/shared-helper.ts"))
    expect(arr.sources).toContainEqual(Input.glob("fixtures/b.json"))
    expect(arr.sources).not.toContainEqual(Input.glob("fixtures/a.json"))

    // bunTest and check still retain the full package-level suite inputs and deps.
    const bun = attrsOf<Vitest.Attrs>(pkg.bunTest)
    expect(bun.sources).toContainEqual(Input.glob("fixtures/all.json"))
    expect(bun.deps).toContain(restOnlyRead)
    expect(bun.deps).toContain(restOnlyDep)
  })

  it("isolates real expanded test files and private fixtures across scoped testParts", async () => {
    const root = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-parts-isolation-")))
    temporaryDirectories.push(root)
    const writeFixture = async (relative: string, text: string): Promise<void> => {
      const full = NodePath.join(root, relative)
      await Fs.mkdir(NodePath.dirname(full), { recursive: true })
      await Fs.writeFile(full, text, "utf8")
    }
    await writeFixture("pkg/tsconfig.json", "{}\n")
    await writeFixture("pkg/tsconfig.test.json", "{}\n")
    await writeFixture("pkg/vitest.part-a.config.ts", "export default {}\n")
    await writeFixture("pkg/vitest.part-b.config.ts", "export default {}\n")
    await writeFixture("pkg/src/index.ts", "export const v = 1\n")
    await writeFixture("pkg/test/shared.ts", "export const helper = 1\n")
    await writeFixture("pkg/test/a/one.test.ts", "export const a = 1\n")
    await writeFixture("pkg/test/b/two.test.ts", "export const b = 2\n")
    await writeFixture("pkg/fixtures/a/only-a.json", "{}\n")
    await writeFixture("pkg/fixtures/b/only-b.json", "{}\n")

    const pkg = BuildAndCheckTypeScriptPackage({
      packageManager,
      cwd: "pkg",
      reads: [],
      testParts: {
        partA: {
          config: Input.file("vitest.part-a.config.ts"),
          tests: [Input.glob("test/a/**/*.test.ts")],
          testSources: [Input.glob("test/a/**/*.ts"), Input.file("test/shared.ts")],
          testData: ["fixtures/a/**"]
        },
        partB: {
          config: Input.file("vitest.part-b.config.ts"),
          tests: [Input.glob("test/b/**/*.test.ts")],
          testSources: [Input.glob("test/b/**/*.ts"), Input.file("test/shared.ts")],
          testData: ["fixtures/b/**"]
        }
      }
    })

    const attrsA = attrsOf<Vitest.Attrs>(pkg.testParts.partA!)
    const attrsB = attrsOf<Vitest.Attrs>(pkg.testParts.partB!)
    const inputsA = await expandDeclared(root, "pkg", [...attrsA.tests, ...attrsA.sources])
    const inputsB = await expandDeclared(root, "pkg", [...attrsB.tests, ...attrsB.sources])

    expect(inputsA.has("pkg/test/a/one.test.ts")).toBe(true)
    expect(inputsA.has("pkg/fixtures/a/only-a.json")).toBe(true)
    expect(inputsA.has("pkg/test/shared.ts")).toBe(true)
    expect(inputsA.has("pkg/test/b/two.test.ts")).toBe(false)
    expect(inputsA.has("pkg/fixtures/b/only-b.json")).toBe(false)

    expect(inputsB.has("pkg/test/b/two.test.ts")).toBe(true)
    expect(inputsB.has("pkg/fixtures/b/only-b.json")).toBe(true)
    expect(inputsB.has("pkg/test/shared.ts")).toBe(true)
    expect(inputsB.has("pkg/test/a/one.test.ts")).toBe(false)
    expect(inputsB.has("pkg/fixtures/a/only-a.json")).toBe(false)
  })
})
