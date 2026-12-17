import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import * as Analysis from "../src/Analysis.ts"
import * as Compose from "../src/Compose.ts"

describe("portable dependency evidence", () => {
  it("preserves both unresolved and dynamic Compose edges and directory reads", () => {
    const result = Schema.decodeUnknownSync(Compose.ClosureResult)({
      files: [{ path: "main.ts", digest: "abc" }],
      packages: ["effect"],
      unresolved: [{ file: "main.ts", specifier: "./missing.js" }],
      dynamic: [{ file: "main.ts", specifier: "name" }]
    })
    const portable = Analysis.closure(["main.ts"], result)
    expect(Schema.decodeUnknownSync(Analysis.Closure)(portable)).toEqual({
      ...result,
      strategy: "typescript",
      entries: ["main.ts"],
      unresolved: [{ from: "main.ts", specifier: "./missing.js" }],
      dynamic: [{ from: "main.ts", specifier: "name" }]
    })
    expect(Analysis.isAffectedBy(portable, ["unrelated"])).toBe(true)
    expect(Analysis.isAffectedBy({ ...portable, unresolved: [] }, ["unrelated"])).toBe(true)
    const closed = { ...portable, dynamic: [], unresolved: [] }
    expect(Analysis.isComplete(closed)).toBe(true)
    expect(Analysis.isAffectedBy(closed, ["unrelated"])).toBe(false)
    expect(Analysis.isAffectedBy(closed, ["main.ts"])).toBe(true)
    const tree = { ...closed, directories: ["assets/"] }
    expect(Analysis.isAffectedBy(tree, ["assets-old/icon.png"])).toBe(false)
    expect(Analysis.isAffectedBy(tree, ["assets/icon.png"])).toBe(true)
    expect(Analysis.isAffectedBy(tree, ["assets"])).toBe(true)
    expect(Analysis.isAffectedBy({ ...tree, directories: ["."] }, ["x"])).toBe(true)
  })

  it("handles path filters, empty extensions and nested wildcard matches", () => {
    expect(Analysis.matchesPattern("**/test/*.ts", "a/b/test/index.ts")).toBe(true)
    expect(Analysis.matchesPattern("a/*", "a/b/c")).toBe(false)
    expect(Analysis.matchesPattern("a/*", "a/")).toBe(true)
    expect(Analysis.matchesPattern("**.ts", "a/b/c.ts")).toBe(true)
    expect(Analysis.isDocsFile("docs/LICENSE")).toBe(true)
    expect(Analysis.extensionOfPath("Makefile")).toBe("(none)")
    expect(Analysis.compareText("a", "a")).toBe(0)
  })

  it("merges repeated named imports and widens the evidence for namespace imports", () => {
    const edge = (names: string[]): Analysis.SyntaxImport => ({
      specifier: "./a",
      names,
      form: "import",
      namespaceOrDefault: names.length === 0,
      typeOnly: false,
      dynamic: false
    })
    const resolve = (...imports: Analysis.SyntaxImport[]) =>
      Analysis.resolveModuleEdges("b.ts", { hasOpenImport: false, imports }, new Set(["a.ts"]), new Map())
    expect(resolve(edge(["x"]), edge(["y"])).edges).toEqual([{ target: "a.ts", anyExport: false, names: ["x", "y"] }])
    expect(resolve(edge(["x"]), edge([]), edge(["y"])).edges).toEqual([{ target: "a.ts", anyExport: true, names: [] }])
  })

  it("retains evidence across cold, syntax-only and resolved snapshot cache states", () => {
    const syntax = new Map<string, Analysis.ModuleDependencySyntax>()
    const edges = new Map<string, Analysis.ResolvedModuleEdges>()
    const files: Record<string, string> = {
      "a.test.ts": "import { x } from \"./src\"",
      "src.ts": "export const x = 1",
      "b.test.ts": "export const y = 2",
      "c.test.ts": "import \"./src\""
    }
    const run = () =>
      Analysis.impact({
        candidateLabels: ["//:test"],
        changedFiles: ["src.ts", "b.test.ts"],
        graph: Analysis.parseTargetGraph(),
        allFiles: Object.keys(files),
        readBefore: () => "",
        readAfter: (path) => files[path],
        dependencyCache: {
          getSyntax: (path) => syntax.get(path),
          setSyntax: (path, value) => {
            syntax.set(path, value)
          },
          getResolvedEdges: (path) => edges.get(path),
          setResolvedEdges: (path, value) => {
            edges.set(path, value)
          }
        }
      })
    const cold = run()
    expect(cold.candidates[0]?.affectedTestPaths).toEqual(["b.test.ts", "a.test.ts", "c.test.ts"])
    expect(run()).toMatchObject({ candidates: cold.candidates, edgeCacheHits: 2 })
    edges.clear()
    expect(run()).toMatchObject({ candidates: cold.candidates, syntaxCacheHits: 2 })
  })

  it("checks implicit includes, effective settings and declared producer outputs", () => {
    const pkg = { packageDir: "lib", outDirs: ["lib/dist"], manifestPath: "lib/package.json" }
    const base = { dir: "", compilerOptions: { customConditions: ["dev"], moduleSuffixes: [".native"] } }
    const app = { dir: "app", compilerOptions: { customConditions: [], moduleSuffixes: [""] } }
    expect(Analysis.declarationBoundary([], [pkg])).toEqual([])
    expect(Analysis.declarationBoundary([base, app], [pkg])).toEqual([])
    expect(Analysis.declarationBoundary([{ ...app, dir: "" }], [pkg])[0]?.field).toBe("default-include")
    expect(Analysis.declarationBoundary([base], [pkg]).map((issue) => issue.field)).toEqual([
      "customConditions",
      "moduleSuffixes"
    ])
    const check = (layer: Partial<Analysis.DeclarationLayer>) =>
      Analysis.declarationBoundary([{ ...app, ...layer }], [pkg]).map((issue) => issue.field)
    expect(check({ files: ["../lib/package.json", "../lib/dist/a.d.ts"] })).toEqual([])
    expect(check({ files: ["../lib/src/index.ts", "../lib/dist/a.ts"] })).toEqual(["files", "files"])
    expect(check({ files: [], references: ["../lib"] })).toEqual(["references"])
    expect(check({ vibe: { sidecarDir: "../lib" } })).toEqual(["sidecarDir"])
    expect(check({ vibe: { sidecarDir: false } })).toEqual(["sidecarDir"])
    expect(check({ compilerOptions: { baseUrl: "../lib", paths: { "*": ["./src/*"] } } })).toEqual(["baseUrl", "paths"])
    expect(check({ compilerOptions: { paths: { "*": ["../lib/src/index.ts"] } } })).toEqual(["paths"])
    expect(check({ compilerOptions: { paths: { "*": [42] } } })).toEqual(["paths"])
    expect(check({ compilerOptions: { paths: [], rootDirs: 42, moduleSuffixes: 0, baseUrl: 0 } })).toEqual([
      "moduleSuffixes",
      "baseUrl",
      "paths",
      "rootDirs"
    ])
    expect(check({ compilerOptions: { typeRoots: ["../../external", "/absolute"] } })).toEqual([
      "typeRoots",
      "typeRoots"
    ])
    expect(check({ include: ["/*.ts"] })).toEqual(["include"])
    expect(check({ include: ["*.ts", "./*.ts"] })).toEqual([])
    expect(check({ include: ["${configDir}/../lib/**/*"] })).toEqual(["include"])
    expect(Analysis.declarationBoundary([{ ...app, include: ["**/*"] }], [])).toEqual([])
  })
})
