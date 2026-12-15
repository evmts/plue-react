/**
 * Additive Vite module graph evidence (using a real Vite dev server via
 * `createViteServer`), TypeScript compiler-backed test unit planning,
 * positive and negative control edits, glob matching, type diagnostics,
 * no-pruning-on-absence, facts-vs-prediction separation, and key/schema
 * invalidation.
 */
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { createViteServer } from "vitest/node"
import { openPackageIndex } from "../src/Cli.ts"
import * as TestUnits from "../src/TestUnits.ts"
import { write } from "./helpers/WriteFile.ts"

const tempDirs: Array<string> = []
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => Fs.rm(dir, { recursive: true, force: true })))
})

const createWorkspace = async (prefix: string): Promise<string> => {
  const dir = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), prefix)))
  tempDirs.push(dir)
  await write(
    dir,
    "WORKSPACE.ts",
    `import { Smithers as S } from "@smthrs/targets"
export const Workspace = S.Workspace("evidence", {
  repository: "git+https://example.invalid/evidence.git",
  cache: S.Cache({ directory: ".flows" })
})
`
  )
  await write(dir, "package.json", `${JSON.stringify({ name: "evidence", type: "module", private: true })}\n`)
  await write(dir, ".gitignore", ".flows\n")
  await write(
    dir,
    "PACKAGE.ts",
    `import { Smithers as S } from "@smthrs/targets"
const notes = S.Filegroup({ srcs: [S.glob("notes/**")] })
export const Package = S.Package({ targets: { notes } })
`
  )
  await write(dir, "notes/readme.txt", "notes\n")
  return dir
}

const selectedByFile = (
  index: Awaited<ReturnType<typeof openPackageIndex>>,
  units: TestUnits.Units,
  files: ReadonlyArray<string>
): Record<string, ReadonlyArray<string>> => {
  const change = TestUnits.changeOf(index, units, files, { cacheDirectory: ".flows" })
  return Object.fromEntries(
    TestUnits.select(units, change).map(({ reasons, unit }) => [
      unit.label.slice(units.target.length + 1),
      reasons.map((reason) => reason.kind)
    ])
  )
}

describe("additive Vite module graph evidence adapter with real Vite server", () => {
  it("consumes resolved transform edges, aliases, plugin-injected imports, virtual modules, watchFiles, and preserves static edges absent from trace", async () => {
    const root = await createWorkspace("smthrs-vite-evidence-")
    await write(
      root,
      "pkg/PACKAGE.ts",
      `import { Smithers as S } from "@smthrs/targets"
const test = S.Vitest({
  tests: [S.glob("test/**/*.test.ts")],
  sources: [S.glob("src/**/*.ts")],
  deps: [],
  config: null,
  environment: "node",
  passWithNoTests: false,
  units: "file",
  cwd: "pkg"
})
export const Package = S.Package({ targets: { test } })
`
    )
    await write(root, "pkg/src/dep.ts", "export const dep = 1\n")
    await write(root, "pkg/src/injected.ts", "export const injected = 2\n")
    await write(root, "pkg/src/rare-branch.ts", "export const rare = 3\n")
    await write(root, "pkg/src/side-effect.ts", "export const side = 4\n")
    await write(root, "pkg/src/routes/home.ts", "export const home = \"/\"\n")
    await write(root, "pkg/src/watched.ts", "export const watched = 5\n")
    await write(root, "pkg/src/unrelated.ts", "export const unrelated = 6\n")

    // 1. alias.test.ts uses Vite-only `@custom/dep` alias AND has a conditional import of `rare-branch.ts`
    //    that Vite's SSR run never executes (testing no-pruning-on-absence).
    await write(
      root,
      "pkg/test/alias.test.ts",
      [
        `import { dep } from "@custom/dep"`,
        `export const loadRare = () => import("../src/rare-branch.ts")`,
        `export const value = dep`
      ].join("\n") + "\n"
    )
    // 2. backed-virtual.test.ts imports `virtual:backed` (backed by `routes/home.ts`).
    await write(
      root,
      "pkg/test/backed-virtual.test.ts",
      `import home from "virtual:backed"\nexport const value = home\n`
    )
    // 3. opaque-virtual.test.ts imports `virtual:opaque` (arbitrary plugin load()).
    await write(
      root,
      "pkg/test/opaque-virtual.test.ts",
      `import opaque from "virtual:opaque"\nexport const value = opaque\n`
    )
    // 4. static-side.test.ts is NEVER loaded into Vite's module graph (partial trace!).
    await write(
      root,
      "pkg/test/static-side.test.ts",
      `import "../src/side-effect.ts"\nexport const ok = true\n`
    )
    // 5. unrelated.test.ts imports only unrelated.ts (negative control).
    await write(
      root,
      "pkg/test/unrelated.test.ts",
      `import { unrelated } from "../src/unrelated.ts"\nexport const value = unrelated\n`
    )

    const index = await openPackageIndex({ workspace: root })

    // Baseline WITHOUT evidence maintains prior behavior: `@custom/dep`, `virtual:backed`,
    // `virtual:opaque` stay unresolved, and no `evidence`/`diagnostics` fields appear.
    const baseline = await TestUnits.discover({ index, target: "//pkg:test", cacheDirectory: ".flows" })
    expect(baseline.evidence).toBeUndefined()
    expect(baseline.evidenceDigest).toBeUndefined()
    const baselineAlias = baseline.units.find((u) => u.file === "pkg/test/alias.test.ts")!
    expect(baselineAlias.unresolved).toEqual([{ from: "pkg/test/alias.test.ts", specifier: "@custom/dep" }])
    expect(baselineAlias.reached.map((f) => f.path)).toEqual(["pkg/src/rare-branch.ts", "pkg/test/alias.test.ts"])

    // Spin up a REAL Vite server with alias + plugin transform + virtual modules.
    const pkgRoot = NodePath.join(root, "pkg")
    const server = await createViteServer({
      root: pkgRoot,
      configFile: false,
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
      resolve: { alias: { "@custom": NodePath.join(pkgRoot, "src") } },
      plugins: [{
        name: "synthetic-evidence-plugin",
        resolveId(id) {
          if (id === "virtual:backed") return "\0virtual:backed"
          if (id === "virtual:opaque") return "\0virtual:opaque"
        },
        load(id) {
          if (id === "\0virtual:backed") {
            return `import { home } from ${
              JSON.stringify(NodePath.join(pkgRoot, "src/routes/home.ts"))
            }; export default home`
          }
          if (id === "\0virtual:opaque") {
            return `export default "dynamic-from-plugin"`
          }
        },
        transform(code, id) {
          if (id.endsWith("src/dep.ts")) {
            return `import { injected } from "./injected.ts";\n${code}\nexport const extra = injected;\n`
          }
        }
      }]
    })

    try {
      // Load ONLY 3 of 5 test files into Vite (deliberately partial trace: static-side.test.ts
      // and unrelated.test.ts are absent from Vite's module graph!).
      await server.ssrLoadModule("/test/alias.test.ts")
      await server.ssrLoadModule("/test/backed-virtual.test.ts")
      await server.ssrLoadModule("/test/opaque-virtual.test.ts")

      // Case A: Default Vite evidence (NO closed proof for virtual modules).
      const defaultViteEvidence = TestUnits.fromViteModuleGraph(server, {
        workspaceRoot: root,
        viteVersion: "8.test",
        configDigest: "cfg-v1",
        watchFiles: [{ from: "pkg/src/dep.ts", file: "pkg/src/watched.ts" }]
      })
      const withVite = await TestUnits.discover({
        index,
        target: "//pkg:test",
        cacheDirectory: ".flows",
        evidence: defaultViteEvidence
      })
      expect(withVite.evidenceDigest).toBe(defaultViteEvidence.digest)

      // Positive: alias.test.ts resolved `@custom/dep` -> dep.ts -> injected.ts + watched.ts,
      // AND kept rare-branch.ts (not pruned despite not executing at SSR load), AND is now complete!
      const aliasUnit = withVite.units.find((u) => u.file === "pkg/test/alias.test.ts")!
      expect(aliasUnit.unresolved).toEqual([])
      expect(aliasUnit.dynamic).toEqual([])
      expect(aliasUnit.reached.map((f) => f.path)).toEqual([
        "pkg/src/dep.ts",
        "pkg/src/injected.ts",
        "pkg/src/rare-branch.ts",
        "pkg/src/watched.ts",
        "pkg/test/alias.test.ts"
      ])

      // Positive control edits: editing dep.ts, plugin-injected injected.ts, watched.ts, or rare-branch.ts
      // selects alias.test.ts (plus incomplete virtual units), NEVER static-side.test.ts or unrelated.test.ts!
      for (const file of ["pkg/src/dep.ts", "pkg/src/injected.ts", "pkg/src/watched.ts", "pkg/src/rare-branch.ts"]) {
        expect(selectedByFile(index, withVite, [file])).toEqual({
          "test/alias.test.ts": ["closure"],
          "test/backed-virtual.test.ts": ["incomplete"],
          "test/opaque-virtual.test.ts": ["incomplete"]
        })
      }

      // No pruning on absence: static-side.test.ts (absent from Vite trace!) still runs on side-effect.ts!
      expect(selectedByFile(index, withVite, ["pkg/src/side-effect.ts"])).toEqual({
        "test/backed-virtual.test.ts": ["incomplete"],
        "test/opaque-virtual.test.ts": ["incomplete"],
        "test/static-side.test.ts": ["closure"]
      })

      // Negative control edit: editing unrelated.ts selects unrelated.test.ts + unproven virtuals, NOT alias.test.ts!
      expect(selectedByFile(index, withVite, ["pkg/src/unrelated.ts"])).toEqual({
        "test/backed-virtual.test.ts": ["incomplete"],
        "test/opaque-virtual.test.ts": ["incomplete"],
        "test/unrelated.test.ts": ["closure"]
      })

      // Unproven virtual module `virtual:backed` STILL added its real backing file `routes/home.ts`
      // as a positive edge AND failed closed (`dynamic` virtual invalidation).
      const backedUnproven = withVite.units.find((u) => u.file === "pkg/test/backed-virtual.test.ts")!
      expect(backedUnproven.reached.map((f) => f.path)).toEqual([
        "pkg/src/routes/home.ts",
        "pkg/test/backed-virtual.test.ts"
      ])
      expect(backedUnproven.dynamic.length).toBeGreaterThan(0)

      // Case B: Verified closed virtual module backing (`virtual:backed` proven closed by plugin manifest,
      // while `virtual:opaque` remains unproven!).
      const verifiedViteEvidence = TestUnits.fromViteModuleGraph(server, {
        workspaceRoot: root,
        viteVersion: "8.test",
        configDigest: "cfg-v2",
        watchFiles: [{ from: "pkg/src/dep.ts", file: "pkg/src/watched.ts" }],
        verifiedVirtualModules: new Map([
          ["\0virtual:backed", {
            backingFiles: ["pkg/src/routes/home.ts"],
            verifiedClosed: true,
            specifier: "virtual:backed"
          }]
        ])
      })
      const withVerified = await TestUnits.discover({
        index,
        target: "//pkg:test",
        cacheDirectory: ".flows",
        evidence: verifiedViteEvidence
      })

      // `backed-virtual.test.ts` is now CLOSED (complete: no unresolved, no dynamic)!
      const backedClosed = withVerified.units.find((u) => u.file === "pkg/test/backed-virtual.test.ts")!
      expect(backedClosed.unresolved).toEqual([])
      expect(backedClosed.dynamic).toEqual([])
      expect(backedClosed.reached.map((f) => f.path)).toEqual([
        "pkg/src/routes/home.ts",
        "pkg/test/backed-virtual.test.ts"
      ])

      // Positive control: editing `routes/home.ts` selects backed-virtual.test.ts (plus unproven opaque-virtual).
      expect(selectedByFile(index, withVerified, ["pkg/src/routes/home.ts"])).toEqual({
        "test/backed-virtual.test.ts": ["closure"],
        "test/opaque-virtual.test.ts": ["incomplete"]
      })
      // Negative control: editing `unrelated.ts` does NOT select backed-virtual.test.ts or alias.test.ts!
      expect(selectedByFile(index, withVerified, ["pkg/src/unrelated.ts"])).toEqual({
        "test/opaque-virtual.test.ts": ["incomplete"],
        "test/unrelated.test.ts": ["closure"]
      })

      // Cache / unit key schema invalidation: unit keys differ across baseline vs v1 vs v2 evidence!
      const keyBaseline = baseline.units.find((u) => u.file === "pkg/test/unrelated.test.ts")!.key
      const keyV1 = withVite.units.find((u) => u.file === "pkg/test/unrelated.test.ts")!.key
      const keyV2 = withVerified.units.find((u) => u.file === "pkg/test/unrelated.test.ts")!.key
      expect(new Set([keyBaseline, keyV1, keyV2]).size).toBe(3)
    } finally {
      await server.close()
    }
  })

  it("fails closed when a Vite module or plugin watchFile escapes the workspace or carries unproven dynamic deps", async () => {
    const root = await createWorkspace("smthrs-vite-escape-")
    const outside = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-vite-outside-")))
    tempDirs.push(outside)
    const outsideFile = NodePath.join(outside, "secret.ts")
    await Fs.writeFile(outsideFile, "export const secret = 1\n", "utf8")

    await write(
      root,
      "pkg/PACKAGE.ts",
      `import { Smithers as S } from "@smthrs/targets"
const test = S.Vitest({
  tests: [S.glob("test/**/*.test.ts")],
  sources: [S.glob("src/**/*.ts")],
  deps: [],
  config: null,
  environment: "node",
  passWithNoTests: false,
  units: "file",
  cwd: "pkg"
})
export const Package = S.Package({ targets: { test } })
`
    )
    await write(root, "pkg/src/a.ts", "export const a = 1\n")
    await write(root, "pkg/src/b.ts", "export const b = 2\n")
    await write(root, "pkg/test/escaping.test.ts", `import { a } from "../src/a.ts"\nexport const t = a\n`)
    await write(root, "pkg/test/clean.test.ts", `import { b } from "../src/b.ts"\nexport const t = b\n`)

    const aAbs = NodePath.join(root, "pkg/src/a.ts")
    const syntheticGraph: TestUnits.ViteModuleGraphLike = {
      idToModuleMap: new Map([
        [aAbs, {
          id: aAbs,
          file: aAbs,
          url: "/src/a.ts",
          importedModules: [{ id: outsideFile, file: outsideFile, url: `/@fs${outsideFile}` }],
          transformResult: { deps: [], dynamicDeps: ["/@id/__x00__virtual:unproven"] }
        }]
      ])
    }

    const evidence = TestUnits.fromViteModuleGraph(syntheticGraph, {
      workspaceRoot: root,
      viteRoot: NodePath.join(root, "pkg"),
      watchFiles: [{ from: "pkg/src/a.ts", file: outsideFile }]
    })
    expect(evidence.unprovenDynamic.length).toBeGreaterThanOrEqual(2)
    expect(evidence.virtualModules.some((vm) => vm.from === "pkg/src/a.ts" && !vm.verifiedClosed)).toBe(true)

    const index = await openPackageIndex({ workspace: root })
    const units = await TestUnits.discover({ index, target: "//pkg:test", cacheDirectory: ".flows", evidence })
    // Unrelated change invalidates ONLY escaping.test.ts, NOT clean.test.ts!
    expect(selectedByFile(index, units, ["notes/readme.txt"])).toEqual({
      "test/escaping.test.ts": ["incomplete"]
    })
  })

  it("handles virtual-to-virtual chains, resolvedImports (package/builtin/virtual), conservative mergeEvidence, and tsconfig.test.json selection", async () => {
    const root = await createWorkspace("smthrs-vite-chains-")
    await write(
      root,
      "pkg/PACKAGE.ts",
      `import { Smithers as S } from "@smthrs/targets"
const test = S.Vitest({
  tests: [S.glob("test/**/*.test.ts")],
  sources: [S.glob("src/**/*.ts")],
  deps: [],
  config: null,
  environment: "node",
  passWithNoTests: false,
  units: "file",
  cwd: "pkg"
})
export const Package = S.Package({ targets: { test } })
`
    )
    await write(
      root,
      "pkg/tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          noEmit: true,
          types: []
        },
        include: ["src/**/*"]
      })
    )
    await write(
      root,
      "pkg/tsconfig.test.json",
      JSON.stringify({ extends: "./tsconfig.json", include: ["src/**/*", "test/**/*"] })
    )
    await write(root, "pkg/src/leaf.ts", "export const leaf = 1\n")
    await write(root, "pkg/src/other.ts", "export const other = 2\n")
    await write(root, "pkg/node_modules/aliased-pkg/package.json", JSON.stringify({ name: "aliased-pkg" }))
    await write(root, "pkg/node_modules/aliased-pkg/index.js", "export const p = 1\n")
    await write(
      root,
      "pkg/test/chain.test.ts",
      `import v from "virtual:chain"\nimport p from "pkg-alias"\nimport fs from "builtin-alias"\nexport const res = [v, p, fs]\n`
    )
    await write(root, "pkg/test/other.test.ts", `import { other } from "../src/other.ts"\nexport const res = other\n`)

    const entryAbs = NodePath.join(root, "pkg/test/chain.test.ts")
    const leafAbs = NodePath.join(root, "pkg/src/leaf.ts")
    const pkgAbs = NodePath.join(root, "pkg/node_modules/aliased-pkg/index.js")
    const v2: TestUnits.ViteModuleNodeLike = {
      id: "\0virtual:inner",
      file: "\0virtual:inner",
      importedModules: [
        { id: leafAbs, file: leafAbs },
        { id: pkgAbs, file: pkgAbs }
      ]
    }
    const v1: TestUnits.ViteModuleNodeLike = {
      id: "\0virtual:chain",
      file: "\0virtual:chain",
      importedModules: [v2]
    }
    const graph: TestUnits.ViteModuleGraphLike = {
      idToModuleMap: new Map([
        [entryAbs, { id: entryAbs, file: entryAbs, importedModules: [v1] }],
        ["\0virtual:chain", v1],
        ["\0virtual:inner", v2]
      ])
    }

    const closedChain = TestUnits.fromViteModuleGraph(graph, {
      workspaceRoot: root,
      viteRoot: NodePath.join(root, "pkg"),
      resolvedImports: [
        { from: "pkg/test/chain.test.ts", specifier: "virtual:chain", resolvedId: "\0virtual:chain" },
        { from: "pkg/test/chain.test.ts", specifier: "pkg-alias", resolvedId: pkgAbs },
        { from: "pkg/test/chain.test.ts", specifier: "builtin-alias", resolvedId: "node:fs" }
      ],
      verifiedVirtualModules: new Map([
        ["virtual:chain", { backingFiles: ["pkg/src/leaf.ts"], verifiedClosed: true, specifier: "virtual:chain" }]
      ])
    })

    // Conservative merge: merging a verifiedClosed=true fact with a verifiedClosed=false fact keeps verifiedClosed=false!
    const unprovenChain = TestUnits.fromViteModuleGraph(graph, {
      workspaceRoot: root,
      viteRoot: NodePath.join(root, "pkg")
    })
    const mergedConservative = TestUnits.mergeEvidence([closedChain, unprovenChain])
    expect(mergedConservative.virtualModules.find((vm) => vm.id === "\0virtual:chain")?.verifiedClosed).toBe(false)

    // With closedChain alone: chain.test.ts resolves virtual:chain -> leaf.ts, pkg-alias -> aliased-pkg, builtin-alias -> node:fs!
    const index = await openPackageIndex({ workspace: root })
    const units = await TestUnits.discover({
      index,
      target: "//pkg:test",
      cacheDirectory: ".flows",
      evidence: closedChain
    })
    const chainUnit = units.units.find((u) => u.file === "pkg/test/chain.test.ts")!
    expect(chainUnit.unresolved).toEqual([])
    expect(chainUnit.dynamic).toEqual([])
    expect(chainUnit.reached.map((f) => f.path)).toEqual(["pkg/src/leaf.ts", "pkg/test/chain.test.ts"])
    expect(chainUnit.packages).toEqual(["aliased-pkg"])
    expect(selectedByFile(index, units, ["pkg/src/leaf.ts"])).toEqual({ "test/chain.test.ts": ["closure"] })
    expect(selectedByFile(index, units, ["pkg/src/other.ts"])).toEqual({ "test/other.test.ts": ["closure"] })

    // Compiler mode selects tsconfig.test.json automatically when present.
    const compilerUnits = await TestUnits.discover({
      index,
      target: "//pkg:test",
      cacheDirectory: ".flows",
      compiler: true
    })
    expect(
      compilerUnits.evidence?.sources.some((s) =>
        s.kind === "typescript-compiler" && s.tsconfig === "pkg/tsconfig.test.json"
      )
    ).toBe(true)
  })
})

describe("compiler-backed TestUnits planning, globs, diagnostics, and facts-vs-prediction separation", () => {
  it("selects precisely for module augmentations, globals, import types, triple-slash, globs (including new matching files), and type diagnostics", async () => {
    const root = await createWorkspace("smthrs-units-compiler-")
    await write(
      root,
      "pkg/PACKAGE.ts",
      `import { Smithers as S } from "@smthrs/targets"
const test = S.Vitest({
  tests: [S.glob("test/**/*.test.ts")],
  sources: [S.glob("src/**/*.ts"), S.glob("types/**/*.d.ts")],
  deps: [],
  config: null,
  environment: "node",
  passWithNoTests: false,
  units: "file",
  cwd: "pkg"
})
export const Package = S.Package({ targets: { test } })
`
    )
    await write(
      root,
      "pkg/tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          types: []
        },
        include: ["src/**/*", "types/**/*", "test/**/*"]
      })
    )
    await write(
      root,
      "pkg/src/target.ts",
      "export interface Target { id: number }\nexport const t = (): Target => ({ id: 1, tag: \"ok\" })\n"
    )
    await write(root, "pkg/src/barrel.ts", `export * from "./target.js"\n`)
    await write(
      root,
      "pkg/src/augment.ts",
      `export {}\ndeclare module "./target.js" { interface Target { tag: string } }\n`
    )
    await write(
      root,
      "pkg/types/global.d.ts",
      `declare global { interface SuiteGlobal { version: number } }\nexport {}\n`
    )
    await write(root, "pkg/src/type-only.ts", `export interface ImportedShape { name: string }\n`)
    await write(root, "pkg/src/triple.d.ts", `declare const TRIPLE_FLAG: boolean\n`)
    await write(root, "pkg/src/pages/home.ts", `export const home = 1\n`)
    await write(root, "pkg/src/pages/skip.ts", `export const skip = 2\n`)
    await write(root, "pkg/src/broken.ts", `export const broken: number = "wrong"\n`)
    await write(root, "pkg/src/clean.ts", `export const clean = 42\n`)

    await write(root, "pkg/test/aug.test.ts", `import { t } from "../src/barrel.js"\nexport const res = t().tag\n`)
    await write(root, "pkg/test/global.test.ts", `export type V = SuiteGlobal["version"]\n`)
    await write(root, "pkg/test/import-type.test.ts", `export type S = import("../src/type-only.js").ImportedShape\n`)
    await write(
      root,
      "pkg/test/triple.test.ts",
      `/// <reference path="../src/triple.d.ts" />\nexport const f = TRIPLE_FLAG\n`
    )
    await write(
      root,
      "pkg/test/glob.test.ts",
      `declare global { interface ImportMeta { glob(p: ReadonlyArray<string>): Record<string, unknown> } }\nexport const pages = import.meta.glob(["../src/pages/*.ts", "!../src/pages/skip.ts"])\n`
    )
    await write(
      root,
      "pkg/test/broken.test.ts",
      `import { broken } from "../src/broken.js"\nexport const res = broken\n`
    )
    await write(root, "pkg/test/clean.test.ts", `import { clean } from "../src/clean.js"\nexport const res = clean\n`)
    await write(root, "pkg/test/skip.test.ts", `import { skip } from "../src/pages/skip.js"\nexport const res = skip\n`)

    const index = await openPackageIndex({ workspace: root })
    const units = await TestUnits.discover({
      index,
      target: "//pkg:test",
      cacheDirectory: ".flows",
      compiler: true
    })

    // Positive controls (each edit selects its exact unit + broken.test.ts which has an active TS2322 diagnostic,
    // and NEVER selects clean.test.ts or unrelated sibling units!):
    expect(selectedByFile(index, units, ["pkg/src/augment.ts"])).toEqual({
      "test/aug.test.ts": ["closure"],
      "test/broken.test.ts": ["diagnostic"]
    })
    expect(selectedByFile(index, units, ["pkg/types/global.d.ts"])).toEqual({
      "test/broken.test.ts": ["diagnostic"],
      "test/global.test.ts": ["closure"]
    })
    expect(selectedByFile(index, units, ["pkg/src/type-only.ts"])).toEqual({
      "test/broken.test.ts": ["diagnostic"],
      "test/import-type.test.ts": ["closure"]
    })
    expect(selectedByFile(index, units, ["pkg/src/triple.d.ts"])).toEqual({
      "test/broken.test.ts": ["diagnostic"],
      "test/triple.test.ts": ["closure"]
    })
    expect(selectedByFile(index, units, ["pkg/src/pages/home.ts"])).toEqual({
      "test/broken.test.ts": ["diagnostic"],
      "test/glob.test.ts": ["closure"]
    })
    // Negative control for glob exclusion: editing `!../src/pages/skip.ts` selects skip.test.ts, NOT glob.test.ts!
    expect(selectedByFile(index, units, ["pkg/src/pages/skip.ts"])).toEqual({
      "test/broken.test.ts": ["diagnostic"],
      "test/skip.test.ts": ["closure"]
    })

    // New file matching the glob selects glob.test.ts via GlobFact even against the existing `units` snapshot!
    expect(selectedByFile(index, units, ["pkg/src/pages/contact.ts"])).toEqual({
      "test/broken.test.ts": ["diagnostic"],
      "test/glob.test.ts": ["glob"]
    })

    // Negative control: clean.ts edit selects ONLY clean.test.ts (+ diagnostic unit), NOT aug/global/glob/etc.
    expect(selectedByFile(index, units, ["pkg/src/clean.ts"])).toEqual({
      "test/broken.test.ts": ["diagnostic"],
      "test/clean.test.ts": ["closure"]
    })

    // Negative control: empty change selects nothing (even with active diagnostics).
    expect(selectedByFile(index, units, [])).toEqual({})

    // Facts vs prediction separation: prediction can ONLY reorder already-required checks, never skip one!
    const required = TestUnits.select(
      units,
      TestUnits.changeOf(index, units, ["pkg/src/augment.ts", "pkg/src/clean.ts"])
    ).map((entry) => entry.unit)
    const prediction: TestUnits.SelectionPrediction = {
      kind: "prediction",
      model: "risk-ranker-v1",
      scores: [
        { label: "//pkg:test#test/clean.test.ts", score: 0.99, reason: "recent failure" },
        { label: "//pkg:test#test/aug.test.ts", score: Number.NaN }
        // Deliberately omits broken.test.ts — must STILL remain in required set!
      ]
    }
    const prioritized = TestUnits.prioritizeByPrediction(required, prediction)
    expect(prioritized.map((u) => u.label)).toEqual([
      "//pkg:test#test/clean.test.ts",
      "//pkg:test#test/aug.test.ts",
      "//pkg:test#test/broken.test.ts"
    ])
    expect(new Set(prioritized.map((u) => u.label))).toEqual(new Set(required.map((u) => u.label)))
  })
})
