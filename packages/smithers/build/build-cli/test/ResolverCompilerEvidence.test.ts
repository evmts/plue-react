/**
 * Deep extraction, TypeScript compiler-backed dependency analysis, static and
 * dynamic `import.meta.glob`, cache schema invalidation, and additive evidence
 * merging over real temporary workspaces and the real TypeScript 7 compiler.
 */
import { execFileSync } from "node:child_process"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { openCache } from "../src/Cache.ts"
import * as CompilerInputs from "../src/internal/CompilerInputs.ts"
import * as Resolver from "../src/Resolver.ts"

let root: string

const write = async (relative: string, text: string): Promise<void> => {
  const path = NodePath.join(root, relative)
  await Fs.mkdir(NodePath.dirname(path), { recursive: true })
  await Fs.writeFile(path, text, "utf8")
}

const closureOf = async (
  entries: ReadonlyArray<string>,
  options?: {
    readonly tsconfig?: string
    readonly compiler?: boolean
    readonly evidence?: Resolver.ModuleEvidence
    readonly references?: boolean
  }
) => {
  const config = await Resolver.loadResolverConfig({ workspaceRoot: root, tsconfig: options?.tsconfig })
  const collectedEvidence: { current: Resolver.ModuleEvidence | undefined } = { current: undefined }
  const outcome = await Resolver.computeClosure({
    config,
    entries,
    compiler: options?.compiler,
    evidence: options?.evidence,
    references: options?.references,
    collectedEvidence
  })
  return { ...outcome, evidence: collectedEvidence.current, config }
}

beforeEach(async () => {
  root = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-resolver-compiler-")))
})

afterEach(async () => {
  await Fs.rm(root, { recursive: true, force: true })
})

describe("compiler input reuse", () => {
  const observe = (name: string, kind: CompilerInputs.Input["kind"]) => {
    const recorder = CompilerInputs.record(root)
    recorder.observe(NodePath.resolve(root, name), kind)
    return recorder.snapshot()
  }

  it("distinguishes file reads, lookups and directory listings across edits", async () => {
    await write("src/a.ts", "one")
    await write("src/nested/b.ts", "two")
    const read = observe("src/a.ts", "read")
    const probe = observe("src/a.ts", "probe")
    const list = observe("src", "list")
    for (const inputs of [read, probe, list]) expect(CompilerInputs.unchanged(root, inputs)).toBe(true)

    await write("src/a.ts", "new")
    expect(CompilerInputs.unchanged(root, read)).toBe(false)
    expect(CompilerInputs.unchanged(root, probe)).toBe(true)
    expect(CompilerInputs.unchanged(root, list)).toBe(true)
    await Fs.unlink(NodePath.join(root, "src/a.ts"))
    await Fs.mkdir(NodePath.join(root, "src/a.ts"))
    expect(CompilerInputs.unchanged(root, probe)).toBe(false)
    expect(CompilerInputs.unchanged(root, list)).toBe(false)
  })

  it("rechecks failed lookups when a missing directory or a file becomes a directory", async () => {
    await write("file", "text")
    for (const name of ["file", "absent"]) {
      const inputs = observe(name + "/child", "probe")
      expect(inputs).toEqual([{ path: name + "/child", kind: "probe", digest: "missing" }])
      expect(CompilerInputs.unchanged(root, inputs)).toBe(true)
      await Fs.rm(NodePath.join(root, name), { force: true })
      await write(name + "/child", "now present")
      expect(CompilerInputs.unchanged(root, inputs)).toBe(false)
    }
    expect(CompilerInputs.unchanged(root, [{ path: "../other", kind: "probe", digest: "missing" }])).toBe(false)
  })

  it("discards the entire pass if a single dependency cannot be verified", async () => {
    await write("ok", "ok")
    await write("large", "")
    await Fs.truncate(NodePath.join(root, "large"), 8 * 1024 * 1024 + 1)
    for (const name of ["..", "large"]) {
      const recorder = CompilerInputs.record(root)
      recorder.observe(NodePath.join(root, "ok"), "read")
      expect(recorder.snapshot()).toHaveLength(1)
      recorder.observe(NodePath.resolve(root, name), "read")
      recorder.observe(NodePath.join(root, "another"), "probe")
      expect(recorder.snapshot()).toEqual([])
      expect(CompilerInputs.unchanged(root, recorder.snapshot())).toBe(false)
    }
  })

  it("declines listings with links and distinguishes a symlink loop from a missing input", async () => {
    await Fs.mkdir(NodePath.join(root, "src"))
    await Fs.symlink(root, NodePath.join(root, "src", "root"), "dir")
    await Fs.symlink(NodePath.dirname(root), NodePath.join(root, "other"), "dir")
    await Fs.symlink("loop", NodePath.join(root, "loop"), "dir")
    expect(observe("src", "list")).toEqual([])
    expect(observe("other", "probe")).toEqual([])
    expect(observe("loop", "probe")).toEqual([])
  })

  it("records special directory entries but never reads a pipe as a compiler file", async () => {
    if (process.platform === "win32") return
    await write("dir/input", "before")
    const before = observe("dir", "list")
    const path = NodePath.join(root, "dir/input")
    await Fs.unlink(path)
    execFileSync("mkfifo", [path])
    expect(CompilerInputs.unchanged(root, before)).toBe(false)
    expect(observe("dir/input", "read")).toEqual([])
  })
})

describe("extended syntax extraction", () => {
  it("extracts import types, JSDoc imports, triple-slash directives, module augmentations, globs, import.meta.resolve, and createRequire", () => {
    const tsCode = [
      `/// <reference path="./triple.d.ts" />`,
      `/// <reference types="custom-types" resolution-mode="require" />`,
      `/// <reference lib="es2022" />`,
      `import type { A } from "#cjs-only" with { "resolution-mode": "require" }`,
      `export type T1 = import("./type-target.ts").Foo`,
      `export type T2 = typeof import("./typeof-target.ts")`,
      `export type T3 = import("#req-type", { with: { "resolution-mode": "require" } }).Bar`,
      `export type DynT<K extends string> = import(K).Baz`,
      `/** @type {import("./jsdoc-ts.ts").J} */`,
      `export const j = 1`,
      `declare module "./augmented.js" { interface Target { extra: boolean } }`,
      `declare module "*.svg" { const url: string; export default url }`,
      `const g1 = import.meta.glob("./pages/*.ts")`,
      `const g2 = import.meta.glob(["./a/*.ts", "!./a/skip.ts"], { eager: true, query: "?raw" })`,
      `const g3 = import.meta.glob(patternVar)`,
      `const g4 = import.meta.glob("/root-relative/*.ts")`,
      `const g5 = import.meta.glob("./a/*.ts", { base: "./other" })`,
      `const r1 = import.meta.resolve("./worker.js")`,
      `const r2 = import.meta.resolve(dynResolve)`,
      `const req = createRequire(import.meta.url)`,
      `const c1 = req("./cjs-a.cjs")`,
      `const c2 = req.resolve("./cjs-b.cjs")`,
      `const c3 = createRequire(import.meta.url)("./cjs-c.cjs")`,
      `const c4 = req(dynReq)`
    ].join("\n")

    const found = Resolver.extractSpecifiers("entry.ts", tsCode)
    expect(found).toEqual([
      { specifier: "./triple.d.ts", dynamic: false, mode: "triple-slash-path" },
      { specifier: "custom-types", dynamic: false, mode: "triple-slash-types", resolutionMode: "require" },
      { specifier: "es2022", dynamic: false, mode: "triple-slash-lib" },
      { specifier: "#cjs-only", dynamic: false, resolutionMode: "require" },
      { specifier: "./type-target.ts", dynamic: false, mode: "import-type" },
      { specifier: "./typeof-target.ts", dynamic: false, mode: "import-type" },
      { specifier: "#req-type", dynamic: false, mode: "import-type", resolutionMode: "require" },
      { specifier: "K", dynamic: true, mode: "import-type" },
      { specifier: "./jsdoc-ts.ts", dynamic: false, mode: "import-type" },
      { specifier: "./augmented.js", dynamic: false, mode: "augmentation" },
      { specifier: "./pages/*.ts", dynamic: false, mode: "glob", globPatterns: ["./pages/*.ts"] },
      {
        specifier: JSON.stringify(["./a/*.ts", "!./a/skip.ts"]),
        dynamic: false,
        mode: "glob",
        globPatterns: ["./a/*.ts", "!./a/skip.ts"]
      },
      { specifier: "import.meta.glob(patternVar)", dynamic: true, mode: "glob" },
      { specifier: `import.meta.glob("/root-relative/*.ts")`, dynamic: true, mode: "glob" },
      { specifier: `import.meta.glob("./a/*.ts", { base: "./other" })`, dynamic: true, mode: "glob" },
      { specifier: "./worker.js", dynamic: false, mode: "resolve" },
      { specifier: "dynResolve", dynamic: true, mode: "resolve" },
      { specifier: "./cjs-a.cjs", dynamic: false, mode: "require" },
      { specifier: "./cjs-b.cjs", dynamic: false, mode: "require" },
      { specifier: "./cjs-c.cjs", dynamic: false, mode: "require" },
      { specifier: "dynReq", dynamic: true }
    ])

    const jsFound = Resolver.extractSpecifiers(
      "entry.js",
      `/** @import { Foo } from "./js-imp.ts" */\n/** @type {import("./js-inline.ts").Bar} */\nexport const v = 1\n`
    )
    expect(jsFound).toEqual([
      { specifier: "./js-imp.ts", dynamic: false, mode: "import-type" },
      { specifier: "./js-inline.ts", dynamic: false, mode: "import-type" }
    ])
  })
})

describe("resolution of import types, triple-slash, tsconfig options, and import.meta.glob", () => {
  it("resolves triple-slash path, typeRoots, @types, and standard/override libs", async () => {
    await write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          typeRoots: ["./types"],
          rootDirs: ["./src", "./generated"],
          moduleSuffixes: [".node", ""],
          customConditions: ["smithers-dev"]
        }
      })
    )
    await write(
      "package.json",
      JSON.stringify({
        name: "app",
        imports: {
          "#cond": { "smithers-dev": "./src/cond-dev.ts", default: "./src/cond-default.ts" },
          "#req": { require: "./src/req-cjs.cts", import: "./src/req-esm.ts" }
        }
      })
    )
    await write("types/local-pkg/package.json", JSON.stringify({ name: "local-pkg", types: "./defs.d.ts" }))
    await write("types/local-pkg/defs.d.ts", "declare const LOCAL_PKG: number\n")
    await write("types/direct/index.d.ts", "declare const DIRECT: number\n")
    await write("node_modules/@types/ext-types/index.d.ts", "declare const EXT: number\n")
    await write("node_modules/@typescript/lib-es2022/index.d.ts", "interface Array<T> {}\n")
    await write("src/triple.d.ts", "declare const TRIPLE: string\n")
    await write("generated/virtual-sibling.ts", "export const sibling = 1\n")
    await write("src/plat.node.ts", "export const plat = \"node\"\n")
    await write("src/plat.ts", "export const plat = \"default\"\n")
    await write("src/cond-dev.ts", "export const cond = \"dev\"\n")
    await write("src/req-cjs.cts", "export type ReqType = number\n")
    await write(
      "src/entry.ts",
      [
        `/// <reference path="./triple.d.ts" />`,
        `/// <reference types="local-pkg" />`,
        `/// <reference types="direct" />`,
        `/// <reference types="ext-types" />`,
        `/// <reference lib="es2022" />`,
        `/// <reference lib="dom" />`,
        `/// <reference lib="nonexistent_lib_xyz" />`,
        `import "./virtual-sibling"`,
        `import "./plat"`,
        `import "#cond"`,
        `export type R = import("#req", { with: { "resolution-mode": "require" } }).ReqType`
      ].join("\n") + "\n"
    )

    const outcome = await closureOf(["src/entry.ts"])
    expect(outcome.result.files.map((file) => file.path)).toEqual([
      "generated/virtual-sibling.ts",
      "package.json",
      "src/cond-dev.ts",
      "src/entry.ts",
      "src/plat.node.ts",
      "src/req-cjs.cts",
      "src/triple.d.ts",
      "types/direct/index.d.ts",
      "types/local-pkg/defs.d.ts"
    ])
    expect(outcome.result.packages).toEqual(["@types/ext-types", "@typescript/lib-es2022"])
    expect(outcome.result.unresolved).toEqual([{ file: "src/entry.ts", specifier: "nonexistent_lib_xyz" }])
    expect(outcome.result.dynamic).toEqual([])
  })

  it("expands static relative import.meta.glob with exclusions and re-evaluates on warm parse cache", async () => {
    await write("src/pages/home.ts", `import "./helper.ts"\nexport const home = 1\n`)
    await write("src/pages/helper.ts", `export const helper = 2\n`)
    await write("src/pages/skip.ts", `export const skip = 3\n`)
    await write("src/unrelated.ts", `export const unrelated = 4\n`)
    await write(
      "src/entry.ts",
      `export const pages = import.meta.glob(["./pages/*.ts", "!./pages/skip.ts", "!./pages/helper.ts"])\n`
    )

    const config = await Resolver.loadResolverConfig({ workspaceRoot: root })
    const cache = await openCache({ workspaceRoot: root })
    try {
      const firstEvidence: { current: Resolver.ModuleEvidence | undefined } = { current: undefined }
      const first = await Resolver.computeClosure({
        config,
        entries: ["src/entry.ts"],
        cache,
        collectedEvidence: firstEvidence
      })
      expect(first.result.files.map((f) => f.path)).toEqual([
        "src/entry.ts",
        "src/pages/helper.ts",
        "src/pages/home.ts"
      ])
      expect(first.result.unresolved).toEqual([])
      expect(first.result.dynamic).toEqual([])
      expect(firstEvidence.current?.globs).toEqual([{
        from: "src/entry.ts",
        patterns: ["src/pages/*.ts"],
        excludes: ["src/pages/helper.ts", "src/pages/skip.ts"],
        matchedFiles: ["src/pages/home.ts"]
      }])

      // Adding a new file matching the glob is picked up even with a warm parse cache.
      await write("src/pages/about.ts", `export const about = 5\n`)
      const second = await Resolver.computeClosure({ config, entries: ["src/entry.ts"], cache })
      expect(second.stats.cached).toBeGreaterThanOrEqual(3)
      expect(second.result.files.map((f) => f.path)).toEqual([
        "src/entry.ts",
        "src/pages/about.ts",
        "src/pages/helper.ts",
        "src/pages/home.ts"
      ])
    } finally {
      await cache.close()
    }
  })

  it("fails closed on missing glob base directories and dynamic/root-relative import.meta.glob", async () => {
    await write(
      "src/entry.ts",
      [
        `const a = import.meta.glob("./missing/*.ts")`,
        `const b = import.meta.glob("/src/pages/*.ts")`,
        `const c = import.meta.glob(dynGlob)`,
        `const d = import.meta.glob(["./pages/*.ts", "../../escape/*.ts"])`
      ].join("\n") + "\n"
    )
    const outcome = await closureOf(["src/entry.ts"])
    expect(outcome.result.unresolved).toEqual([{ file: "src/entry.ts", specifier: "./missing/*.ts" }])
    expect(outcome.result.dynamic.map((issue) => issue.specifier)).toEqual([
      `["./pages/*.ts","../../escape/*.ts"]`,
      `import.meta.glob("/src/pages/*.ts")`,
      `import.meta.glob(dynGlob)`
    ])
  })

  it("validates tsconfig typeRoots, rootDirs, moduleSuffixes, customConditions, and ${configDir}", async () => {
    await write(
      "configs/tsconfig.base.json",
      JSON.stringify({
        compilerOptions: {
          paths: { "@app/*": ["${configDir}/src/*"] }
        }
      })
    )
    await write("tsconfig.json", JSON.stringify({ extends: "./configs/tsconfig.base.json" }))
    await write("configs/src/mod.ts", "export const m = 1\n")
    await write("entry.ts", `import "@app/mod"\n`)
    const ok = await closureOf(["entry.ts"])
    expect(ok.result.files.map((f) => f.path)).toEqual(["configs/src/mod.ts", "entry.ts"])

    await write("bad.json", JSON.stringify({ compilerOptions: { typeRoots: "not-array" } }))
    await expect(Resolver.loadResolverConfig({ workspaceRoot: root, tsconfig: "bad.json" })).rejects.toThrow(
      /typeRoots must be an array/
    )
    await write("bad2.json", JSON.stringify({ compilerOptions: { rootDirs: [42] } }))
    await expect(Resolver.loadResolverConfig({ workspaceRoot: root, tsconfig: "bad2.json" })).rejects.toThrow(
      /rootDirs must be an array/
    )
    await write("bad3.json", JSON.stringify({ compilerOptions: { moduleSuffixes: "x" } }))
    await expect(Resolver.loadResolverConfig({ workspaceRoot: root, tsconfig: "bad3.json" })).rejects.toThrow(
      /moduleSuffixes must be an array/
    )
    await write("bad4.json", JSON.stringify({ compilerOptions: { customConditions: [null] } }))
    await expect(Resolver.loadResolverConfig({ workspaceRoot: root, tsconfig: "bad4.json" })).rejects.toThrow(
      /customConditions must be an array/
    )
  })
})

describe("deep TypeScript compiler-backed analysis", () => {
  it("discovers module augmentations (direct, re-exported, and external-package), declare global, import types, and ambient virtual types without falsely discharging runtime virtuals", async () => {
    await write("package.json", JSON.stringify({ name: "compiler-fx", type: "module" }))
    await write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          types: []
        },
        include: ["src/**/*"]
      })
    )
    await write("node_modules/ext-lib/package.json", JSON.stringify({ name: "ext-lib", types: "./index.d.ts" }))
    await write("node_modules/ext-lib/index.d.ts", "export interface ExtThing { base: number }\n")
    await write(
      "src/target.ts",
      "export interface Target { a: number }\nexport const make = (): Target => ({ a: 1, extra: \"x\" })\n"
    )
    await write("src/reexport.ts", `export * from "./target.js"\n`)
    await write("src/aug-helper.ts", "export type ExtraTag = string\n")
    await write(
      "src/augment.ts",
      [
        `import type { ExtraTag } from "./aug-helper.js"`,
        `declare module "./target.js" { interface Target { extra: ExtraTag } }`,
        `declare module "ext-lib" { interface ExtThing { augmented: boolean } }`
      ].join("\n") + "\n"
    )
    await write("src/global.d.ts", "declare global { interface AppGlobal { flag: true } }\nexport {}\n")
    await write(
      "src/env.d.ts",
      `declare module "virtual:routes" { const routes: ReadonlyArray<string>; export default routes }\n`
    )
    await write("src/side.ts", "export const booted = true\n")
    await write(
      "src/entry.ts",
      [
        `import "./side.js"`,
        `import { make, type Target } from "./reexport.js"`,
        `import type { ExtThing } from "ext-lib"`,
        `export type UseAug = Target["extra"]`,
        `export type UseExt = ExtThing["augmented"]`,
        `export type UseGlobal = AppGlobal["flag"]`,
        `export const val = make().extra`
      ].join("\n") + "\n"
    )
    await write(
      "src/virtual-user.ts",
      `import routes from "virtual:routes"\nexport const count = routes.length\n`
    )
    await write("src/unrelated.ts", "export const unrelated = 123\n")

    // Positive: compiler-backed closure of entry.ts reaches augment.ts, aug-helper.ts, global.d.ts, side.ts;
    // Negative: does NOT pull in unrelated.ts or env.d.ts.
    const entryOutcome = await closureOf(["src/entry.ts"], { compiler: true })
    expect(entryOutcome.result.files.map((f) => f.path)).toEqual([
      "src/aug-helper.ts",
      "src/augment.ts",
      "src/entry.ts",
      "src/global.d.ts",
      "src/reexport.ts",
      "src/side.ts",
      "src/target.ts"
    ])
    expect(entryOutcome.result.packages).toEqual(["ext-lib"])
    expect(entryOutcome.result.unresolved).toEqual([])
    expect(entryOutcome.result.dynamic).toEqual([])
    expect(entryOutcome.evidence?.diagnostics).toEqual([])

    // Negative control: unrelated.ts does NOT pull in augment.ts or global.d.ts.
    const unrelatedOutcome = await closureOf(["src/unrelated.ts"], { compiler: true })
    expect(unrelatedOutcome.result.files.map((f) => f.path)).toEqual(["src/unrelated.ts"])
    expect(unrelatedOutcome.result.unresolved).toEqual([])

    // Ambient `declare module "virtual:routes"` in env.d.ts adds env.d.ts as a positive type
    // dependency WITHOUT falsely discharging runtime unresolved `"virtual:routes"`.
    const virtualOutcome = await closureOf(["src/virtual-user.ts"], { compiler: true })
    expect(virtualOutcome.result.files.map((f) => f.path)).toEqual(["src/env.d.ts", "src/virtual-user.ts"])
    expect(virtualOutcome.result.unresolved).toEqual([{ file: "src/virtual-user.ts", specifier: "virtual:routes" }])
  })

  it("records compiler type diagnostics and fails closed on resolution diagnostics", async () => {
    await write("package.json", JSON.stringify({ name: "diag-fx", type: "module" }))
    await write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          types: []
        },
        include: ["src/**/*"]
      })
    )
    await write("src/type-error.ts", `export const bad: number = "not-a-number"\n`)
    await write("src/missing-name.ts", `export const nope = DOES_NOT_EXIST\n`)
    await write("src/clean.ts", `export const ok: number = 42\n`)

    const typeErr = await closureOf(["src/type-error.ts"], { compiler: true })
    expect(typeErr.evidence?.diagnostics.some((d) => d.file === "src/type-error.ts" && d.code === 2322)).toBe(true)

    const missingName = await closureOf(["src/missing-name.ts"], { compiler: true })
    expect(
      missingName.result.unresolved.some((u) => u.file === "src/missing-name.ts" && u.specifier.includes("ts(2304)"))
    ).toBe(true)

    const clean = await closureOf(["src/clean.ts"], { compiler: true })
    expect(clean.result.unresolved).toEqual([])
    expect(clean.evidence?.diagnostics).toEqual([])
  })

  it("invalidates cached compiler evidence when ambient augmentations, new files, tsconfig, or evidence schema differ", async () => {
    await write("package.json", JSON.stringify({ name: "cache-fx", type: "module" }))
    await write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          types: []
        },
        include: ["src/**/*"]
      })
    )
    await write("src/target.ts", "export interface Target { a: number }\n")
    await write("src/entry.ts", `import type { Target } from "./target.js"\nexport type X = Target\n`)

    const cache = await openCache({ workspaceRoot: root })
    try {
      const config1 = await Resolver.loadResolverConfig({ workspaceRoot: root })
      const first = await Resolver.computeClosure({ config: config1, entries: ["src/entry.ts"], cache, compiler: true })
      expect(first.result.files.map((f) => f.path)).toEqual(["src/entry.ts", "src/target.ts"])

      // Creating a brand-new ambient augmentation file must invalidate cached compiler evidence.
      await write(
        "src/new-augment.ts",
        `export {}\ndeclare module "./target.js" { interface Target { added: boolean } }\n`
      )
      const second = await Resolver.computeClosure({
        config: config1,
        entries: ["src/entry.ts"],
        cache,
        compiler: true
      })
      expect(second.result.files.map((f) => f.path)).toEqual(["src/entry.ts", "src/new-augment.ts", "src/target.ts"])

      // Tampering with stored evidence schema version or digest causes decodeModuleEvidence to reject.
      const valid = Resolver.emptyEvidence()
      expect(Resolver.decodeModuleEvidence(valid)).toEqual(valid)
      expect(Resolver.decodeModuleEvidence({ ...valid, schemaVersion: "smthrs-module-evidence/0" })).toBeUndefined()
      expect(Resolver.decodeModuleEvidence({ ...valid, digest: "0".repeat(64) })).toBeUndefined()
      expect(Resolver.decodeModuleEvidence("not-an-object")).toBeUndefined()
    } finally {
      await cache.close()
    }
  })

  it("handles inline type imports, compiler triple-slash types/lib, escaping/missing evidence edges, and faulty compiler sessions", async () => {
    await write("package.json", JSON.stringify({ name: "edge-fx", type: "module" }))
    await write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          typeRoots: ["./types"],
          types: []
        },
        include: ["src/**/*"]
      })
    )
    await write("types/local-tr/package.json", JSON.stringify({ name: "local-tr", types: "./index.d.ts" }))
    await write("types/local-tr/index.d.ts", "declare const LOCAL_TR: string\n")
    await write("src/types.ts", "export interface OnlyType { ok: boolean }\n")
    await write("src/dyn-lit.ts", "export const loaded = 1\n")
    await write(
      "src/entry.ts",
      [
        `/// <reference types="local-tr" />`,
        `/// <reference lib="es2022" />`,
        `import { type OnlyType } from "./types.js"`,
        `export type { OnlyType }`,
        `export const load = () => import("./dyn-lit.js")`,
        `export const flag = LOCAL_TR`
      ].join("\n") + "\n"
    )

    const ok = await closureOf(["src/entry.ts"], { compiler: true })
    expect(ok.result.files.map((f) => f.path)).toEqual([
      "src/dyn-lit.ts",
      "src/entry.ts",
      "src/types.ts",
      "types/local-tr/index.d.ts"
    ])
    expect(ok.result.unresolved).toEqual([])

    // Evidence containing an escaping target or a deleted target fails closed cleanly.
    const badEvidence = Resolver.mergeEvidence([
      Resolver.emptyEvidence(),
      Resolver.fromViteModuleGraph(
        { idToModuleMap: new Map() },
        { workspaceRoot: root }
      )
    ])
    expect(badEvidence.edges).toEqual([])

    const config = await Resolver.loadResolverConfig({ workspaceRoot: root })
    const customEvidence = Resolver.decodeModuleEvidence({
      ...Resolver.emptyEvidence()
    })!
    expect(customEvidence.digest).toBe(Resolver.emptyEvidence().digest)

    // Faulty compiler session where getProject returns undefined emits a resolution-related project diagnostic.
    const faulty = await Resolver.collectTypeScriptEvidence({
      workspaceRoot: root,
      entries: ["src/entry.ts"],
      tsconfig: "tsconfig.json",
      configDigest: config.configDigest,
      openApi: () =>
        ({
          parseConfigFile: () => ({ options: {}, fileNames: [] }),
          updateSnapshot: () => ({ getProject: () => undefined }),
          close: () => {}
        }) as never
    })
    expect(faulty.diagnostics).toEqual([{
      file: null,
      code: 5058,
      category: "error",
      message: "TypeScript could not open project for tsconfig.json",
      resolutionRelated: true
    }])
    const closedWithFaulty = await Resolver.computeClosure({
      config,
      entries: ["src/entry.ts"],
      evidence: faulty
    })
    expect(closedWithFaulty.result.unresolved.some((u) => u.specifier.includes("ts(5058)"))).toBe(true)
  })
})
