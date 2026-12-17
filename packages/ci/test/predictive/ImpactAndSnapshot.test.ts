import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { PredictiveObservation } from "../../src/predictive/Contract.ts"
import {
  analyzeGraphImpact,
  analyzeModuleSyntax,
  analyzeSnapshotImpact,
  countChangedLines,
  diffModuleSyntax,
  expandGlobBraces,
  isAnalyzableCodeFile,
  matchesGlob,
  parseTargetGraph,
  parseUnitLabel,
  resolveImportSpecifier,
  type WorkspacePackageEntry
} from "../../src/predictive/Impact.ts"
import { DAY_MS } from "../../src/predictive/Signals.ts"
import {
  createSnapshotCaches,
  enrichObservationsFromGit,
  extractLiveSnapshot,
  extractSnapshotFromGit,
  parseLsTreeZ,
  parseNumstatZ,
  parseWorkspacePackageManifest
} from "../../src/predictive/Snapshot.ts"
import { commit, git, repository, temporary } from "../native/repo.ts"

describe("Predictive CI compiler-syntax, import-closure, target-graph and test-unit impact engine", () => {
  it("parses unit labels and declaration globs with brace expansion", () => {
    expect(parseUnitLabel("//packages/ci:test#test/Foo.test.ts")).toEqual({
      target: "//packages/ci:test",
      packagePath: "packages/ci",
      file: "packages/ci/test/Foo.test.ts"
    })
    expect(parseUnitLabel("//:test#root.test.ts")).toEqual({
      target: "//:test",
      packagePath: ".",
      file: "root.test.ts"
    })
    expect(parseUnitLabel("//packages/ci:test#//shared/x.test.ts")).toEqual({
      target: "//packages/ci:test",
      packagePath: "packages/ci",
      file: "shared/x.test.ts"
    })
    expect(parseUnitLabel("//packages/ci:test")).toBeUndefined()
    expect(parseUnitLabel("#only")).toBeUndefined()
    expect(parseUnitLabel("//packages/ci:test#")).toBeUndefined()
    expect(parseUnitLabel("bad-label#a.ts")).toBeUndefined()
    expect(parseUnitLabel("//packages/ci:test#//")).toBeUndefined()

    expect(expandGlobBraces("src/*.ts")).toEqual(["src/*.ts"])
    expect(expandGlobBraces("src/{a,b}.{ts,vibe}")).toEqual([
      "src/a.ts",
      "src/a.vibe",
      "src/b.ts",
      "src/b.vibe"
    ])
    expect(expandGlobBraces("src/{unclosed.ts")).toEqual(["src/{unclosed.ts"])
    expect(matchesGlob("packages/a/src/**/*.{ts,vibe}", "packages/a/src/index.ts")).toBe(true)
    expect(matchesGlob("packages/a/src/**/*.{ts,vibe}", "packages/a/src/nested/mod.vibe")).toBe(true)
    expect(matchesGlob("packages/a/src/**/*.{ts,vibe}", "packages/a/src/notes.md")).toBe(false)
    expect(isAnalyzableCodeFile("src/app.vibe")).toBe(true)
    expect(isAnalyzableCodeFile("Makefile")).toBe(false)
    expect(isAnalyzableCodeFile("README.md")).toBe(false)
  })

  it("parses target-index, ci --plan and affected --list graphs and computes exact BFS distances", () => {
    const targetIndex = [
      "skip-non-object",
      { label: "" },
      {
        label: "//packages/core:lib",
        package: "packages/core",
        rule: "TsBuild",
        cacheable: true,
        dependencies: [],
        inputs: [
          "bad-input",
          { kind: "file", path: "packages/core/package.json" },
          { kind: "glob", pattern: "packages/core/src/**/*.{ts,vibe}", exclude: ["packages/core/src/**/*.test.ts"] },
          { kind: "glob", pattern: "" }
        ]
      },
      {
        label: "//packages/core:test",
        package: "packages/core",
        rule: "Vitest",
        cacheable: true,
        dependencies: ["//packages/core:lib"],
        inputs: [
          { kind: "glob", pattern: "packages/core/src/**/*.ts" },
          { kind: "glob", pattern: "packages/core/test/**/*.test.ts" }
        ]
      },
      {
        label: "//packages/app:test",
        package: "packages/app",
        rule: "Vitest",
        cacheable: true,
        dependencies: ["//packages/core:lib"],
        inputs: [{ kind: "glob", pattern: "packages/app/test/**/*.test.ts" }]
      },
      {
        label: "//packages/app:e2e",
        package: "packages/app",
        rule: "Vitest",
        cacheable: false,
        mandatory: true,
        tags: ["critical"],
        dependencies: ["//packages/app:test"],
        inputs: [{ kind: "glob", pattern: "packages/app/e2e/**/*.test.ts" }]
      },
      {
        label: "//packages/unrelated:uncached",
        package: "packages/unrelated",
        rule: "Typecheck",
        cacheable: false,
        dependencies: [],
        inputs: [{ kind: "file", path: "packages/unrelated/src/x.ts" }]
      },
      {
        label: "//packages/empty:check",
        package: "packages/empty",
        rule: "Typecheck",
        cacheable: true,
        dependencies: [],
        inputs: []
      },
      {
        label: "//:rootCheck",
        package: ".",
        rule: "Shell.Test",
        cacheable: true,
        dependencies: [],
        inputs: []
      }
    ]
    const affectedExplain = {
      conservative: false,
      globalInputs: [],
      targets: [
        { label: "//packages/core:lib", target: "TsBuild", tags: ["core"] },
        { label: "//packages/app:test", target: "Vitest" }
      ],
      edges: {
        "//packages/core:lib": ["//packages/app:test"]
      },
      sources: [
        { label: "", rule: "bad" },
        { label: "//packages/core:lib", rule: "TsBuild", changes: [0] },
        { label: "//packages/unrelated:uncached", rule: "Typecheck", changes: [1] },
        { label: "//packages/plain:unit", changes: [] }
      ],
      changeSets: [[0], [1], "bad-set"],
      changes: [
        { file: "packages/core/src/math.ts", kind: "declared-input" },
        { file: "packages/core/src/math.ts", kind: "uncacheable" }
      ]
    }
    const graph = parseTargetGraph(null, targetIndex, affectedExplain)
    expect(graph.conservative).toBe(false)
    expect(graph.directInputSources.has("//packages/core:lib")).toBe(true)
    expect(graph.conservativeOnlySources.has("//packages/unrelated:uncached")).toBe(true)

    const signals = analyzeGraphImpact(
      graph,
      ["packages/core/src/math.ts", "packages/core/src/ignored.test.ts", "packages/empty/index.ts", "README.md"],
      [
        "//packages/core:lib",
        "//packages/core:test",
        "//packages/app:test",
        "//packages/app:e2e",
        "//packages/unrelated:uncached",
        "//packages/empty:check",
        "//:rootCheck",
        "//packages/core:test#test/math.test.ts",
        "//packages/core:test#src/math.ts",
        "//packages/ghost:unit"
      ]
    )

    expect(signals.get("//packages/core:lib")!.graphDistance).toBe(0)
    expect(signals.get("//packages/core:lib")!.directInputMatch).toBe(true)
    expect(signals.get("//packages/core:lib")!.dependentCount).toBe(2)
    expect(signals.get("//packages/core:lib")!.tags).toEqual(["core"])
    expect(signals.get("//packages/core:test")!.graphDistance).toBe(0)
    expect(signals.get("//packages/app:test")!.graphDistance).toBe(1)
    expect(signals.get("//packages/app:e2e")!.graphDistance).toBe(2)
    expect(signals.get("//packages/app:e2e")!.mandatory).toBe(true)
    expect(signals.get("//packages/unrelated:uncached")!.graphDistance).toBe(-1)
    expect(signals.get("//packages/unrelated:uncached")!.conservativeSelection).toBe(true)
    expect(signals.get("//packages/empty:check")!.graphDistance).toBe(0)
    expect(signals.get("//:rootCheck")!.graphDistance).toBe(0)
    expect(signals.get("//packages/core:test#src/math.ts")!.graphDistance).toBe(0)
    expect(signals.get("//packages/core:test#src/math.ts")!.affectedInputRatio).toBe(1)
    expect(signals.get("//packages/ghost:unit")!.graphDistance).toBe(-1)

    // Conservative graph with global inputs marks unreachable targets conservative
    const consGraph = parseTargetGraph({
      conservative: true,
      globalInputs: ["package.json"],
      targets: [{ label: "//packages/a:test", declaredInputs: [{ _tag: "File", path: "packages/a/src/a.ts" }] }]
    })
    expect(consGraph.conservative).toBe(true)
    expect(consGraph.globalInputs).toEqual(["package.json"])
    const consSignals = analyzeGraphImpact(consGraph, ["package.json"], ["//packages/a:test", "//packages/b:unit"])
    expect(consSignals.get("//packages/a:test")!.conservativeSelection).toBe(true)
    expect(consSignals.get("//packages/b:unit")!.conservativeSelection).toBe(true)
  })

  it("analyzes TypeScript, JavaScript and VibeLang syntax accurately without comment/string false positives", () => {
    const code = `
      // import fake from "./never.ts"
      /* export function fakeExport() {} */
      import "side-effect"
      import type { PureType } from "./types.ts"
      import DefaultMod, * as Ns from "./ns.ts"
      import { alpha, type Beta as B, gamma as g } from "./mod.ts"
      export type { PureType } from "./types.ts"
      export * from "./reall.ts"
      export * as ReNs from "./rens.ts"
      export { alpha as exportedAlpha } from "./mod.ts"
      export type MyAlias<T> = { readonly v: T }
      export interface MyIface { readonly x: number }
      type LocalType = string
      interface LocalIface { a: number }
      export effect function runFlow(x: number): string!MyErr {
        const msg = "import { nope } from './nope'"
        const tpl = \`hello \${Ns.helper(x)} and \${DefaultMod["prop"]}\`
        const re = /foo\\/[a-z]+/gi
        const div = x / 2
        const dyn = import(msg)
        const refStatic = new URL("./data.json", import.meta.url)
        const refDyn = new URL(msg, import.meta.url)
        const reqStatic = require("./cjs.js")
        const reqDyn = require(msg)
        return tpl + re.source + div + String(dyn) + String(refStatic) + String(refDyn) + String(reqStatic) + String(reqDyn)
      }
      export const typedVal: number = 42
      export const arrowFn = (a: number): number => a + 1
      export const plainConst = 123
      export declare const ambientOnly: string
      export service MyService { ping(): boolean }
      export error MyErr { message: string }
      export enum Mode { A, B }
      export default function main() { return 1 }
    `
    const syn = analyzeModuleSyntax(code)
    expect(syn.hasOpenImport).toBe(true)
    expect(syn.imports.some((imp) => imp.specifier === "./never.ts")).toBe(false)
    expect(syn.imports.some((imp) => imp.specifier === "./nope")).toBe(false)
    expect(syn.imports.some((imp) => imp.specifier === "side-effect")).toBe(true)
    expect(syn.imports.find((imp) => imp.specifier === "./types.ts" && imp.form === "import")?.typeOnly).toBe(true)
    const nsImp = syn.imports.find((imp) => imp.specifier === "./ns.ts")
    expect(nsImp?.names).toContain("helper")
    expect(nsImp?.names).toContain("prop")
    expect(nsImp?.names).toContain("default")
    expect(syn.imports.find((imp) => imp.specifier === "./mod.ts" && imp.form === "import")?.names).toEqual([
      "Beta",
      "alpha",
      "gamma"
    ])
    expect(syn.imports.some((imp) => imp.specifier === "./data.json" && imp.form === "reference")).toBe(true)
    expect(syn.imports.some((imp) => imp.specifier === "./cjs.js" && imp.form === "require")).toBe(true)
    expect(syn.exports.has("runFlow")).toBe(true)
    expect(syn.exports.has("MyAlias")).toBe(true)
    expect(syn.exports.has("MyIface")).toBe(true)
    expect(syn.exports.has("typedVal")).toBe(true)
    expect(syn.exports.has("arrowFn")).toBe(true)
    expect(syn.exports.has("plainConst")).toBe(true)
    expect(syn.exports.has("MyService")).toBe(true)
    expect(syn.exports.has("MyErr")).toBe(true)
    expect(syn.exports.has("Mode")).toBe(true)
    expect(syn.exports.has("default")).toBe(true)
    expect(syn.exports.has("fakeExport")).toBe(false)
  })

  it("classifies comment-only, type-only, body-only, signature-change and non-code diffs", () => {
    expect(countChangedLines("a\nb\n", "a\nb\n")).toBe(0)
    expect(countChangedLines("a\nb\nc", "a\nx\nc")).toBe(2)
    expect(countChangedLines(undefined, "a\nb")).toBe(2)

    const v1 = `export type Id = string\nexport function calc(x: number): number { return x + 1 }\n`
    const vComment =
      `// updated comment\nexport type Id = string\n/* block */\nexport function calc(x: number): number { return x + 1 }\n`
    const vTypeOnly = `export type Id = number\nexport function calc(x: number): number { return x + 1 }\n`
    const vBodyOnly = `export type Id = string\nexport function calc(x: number): number { return x + 2 }\n`
    const vSigChange = `export type Id = string\nexport function calc(x: string): number { return x.length }\n`

    const dComment = diffModuleSyntax("src/calc.ts", v1, vComment)
    expect(dComment.commentOrFormatOnly).toBe(true)
    expect(dComment.runtimeBodyChanged).toBe(false)
    expect(dComment.exportedSignatureChanged).toBe(false)

    const dType = diffModuleSyntax("src/calc.ts", v1, vTypeOnly)
    expect(dType.commentOrFormatOnly).toBe(false)
    expect(dType.typeOnlyChange).toBe(true)
    expect(dType.exportedSignatureChanged).toBe(true)
    expect(dType.runtimeBodyChanged).toBe(false)
    expect(dType.changedExportNames).toEqual(["Id"])

    const dBody = diffModuleSyntax("src/calc.ts", v1, vBodyOnly)
    expect(dBody.commentOrFormatOnly).toBe(false)
    expect(dBody.typeOnlyChange).toBe(false)
    expect(dBody.exportedSignatureChanged).toBe(false)
    expect(dBody.runtimeBodyChanged).toBe(true)
    expect(dBody.changedExportNames).toEqual(["calc"])

    const dSig = diffModuleSyntax("src/calc.ts", v1, vSigChange)
    expect(dSig.exportedSignatureChanged).toBe(true)
    expect(dSig.runtimeBodyChanged).toBe(true)
    expect(dSig.changedExportNames).toEqual(["calc"])

    const dNew = diffModuleSyntax("src/new.ts", undefined, "export const added = 1\n")
    expect(dNew.exportedSignatureChanged).toBe(true)
    expect(dNew.changedExportNames).toEqual(["added"])

    const dDocs = diffModuleSyntax("docs/guide.md", "# old", "# new")
    expect(dDocs.isDocs).toBe(true)
    expect(dDocs.isCode).toBe(false)
    expect(dDocs.runtimeBodyChanged).toBe(false)

    const dCfg = diffModuleSyntax("package.json", "{\"a\":1}", "{\"a\":2}")
    expect(dCfg.isConfig).toBe(true)
    expect(dCfg.runtimeBodyChanged).toBe(true)
  })

  it("resolves relative, ESM .js sibling, index, and workspace package/subpath imports and builds test-file closures", () => {
    const files: Record<string, string> = {
      "packages/core/src/math.ts":
        "export function hot(x: number): number { return x + 2 }\nexport function cold(): number { return 0 }\n",
      "packages/core/src/helper.ts":
        "import { hot } from './math.js'\nimport './cycle.ts'\nexport const wrap = (n: number) => hot(n)\n",
      "packages/core/src/cycle.ts": "import './helper.ts'\nexport const cyc = 1\n",
      "packages/core/src/index.ts": "export { hot, cold } from './math'\n",
      "packages/core/src/sub/index.ts": "export const sub = true\n",
      "packages/core/test/hot.test.ts": "import { wrap } from '../src/helper.ts'\nexport const t = wrap(1)\n",
      "packages/core/test/cold.test.ts": "import { cold } from '../src/math.ts'\nexport const t = cold()\n",
      "packages/app/test/app.test.ts":
        "import * as Core from '@acme/core'\nimport { sub } from '@acme/core/sub'\nexport const t = Core.hot(1) + Number(sub)\n",
      "packages/app/test/dyn.test.ts": "export const run = (p: string) => import(p)\n"
    }
    const fileSet = new Set(Object.keys(files))
    const workspacePackages = new Map<string, WorkspacePackageEntry>([
      [
        "@acme/core",
        {
          name: "@acme/core",
          dir: "packages/core",
          mainEntry: "packages/core/src/index.ts",
          subpathEntries: { "./sub": "packages/core/src/sub/index.ts" }
        }
      ],
      ["plain", { name: "plain", dir: "packages/core" }]
    ])

    expect(resolveImportSpecifier("packages/core/src/helper.ts", "./math.js", fileSet, workspacePackages)).toBe(
      "packages/core/src/math.ts"
    )
    expect(resolveImportSpecifier("packages/core/src/index.ts", "./math", fileSet, workspacePackages)).toBe(
      "packages/core/src/math.ts"
    )
    expect(resolveImportSpecifier("packages/core/src/index.ts", "./sub", fileSet, workspacePackages)).toBe(
      "packages/core/src/sub/index.ts"
    )
    expect(resolveImportSpecifier("packages/core/src/index.ts", "../../../../escape", fileSet, workspacePackages))
      .toBeUndefined()
    expect(resolveImportSpecifier("packages/app/test/app.test.ts", "@acme/core", fileSet, workspacePackages)).toBe(
      "packages/core/src/index.ts"
    )
    expect(resolveImportSpecifier("packages/app/test/app.test.ts", "@acme/core/sub", fileSet, workspacePackages)).toBe(
      "packages/core/src/sub/index.ts"
    )
    expect(resolveImportSpecifier("packages/app/test/app.test.ts", "@acme/core/math", fileSet, workspacePackages)).toBe(
      "packages/core/src/math.ts"
    )
    expect(resolveImportSpecifier("packages/app/test/app.test.ts", "plain", fileSet, workspacePackages)).toBeUndefined()
    expect(resolveImportSpecifier("packages/app/test/app.test.ts", "unknown-pkg", fileSet, workspacePackages))
      .toBeUndefined()

    const graph = parseTargetGraph([
      {
        label: "//packages/core:test",
        package: "packages/core",
        rule: "Vitest",
        cacheable: true,
        dependencies: [],
        inputs: [{ kind: "glob", pattern: "packages/core/src/**/*.ts" }, {
          kind: "glob",
          pattern: "packages/core/test/**/*.test.ts"
        }]
      },
      {
        label: "//packages/app:test",
        package: "packages/app",
        rule: "Vitest",
        cacheable: true,
        dependencies: ["//packages/core:test"],
        inputs: [{ kind: "glob", pattern: "packages/app/test/**/*.test.ts" }]
      }
    ])

    const beforeMath =
      "export function hot(x: number): number { return x + 1 }\nexport function cold(): number { return 0 }\n"
    const res = analyzeSnapshotImpact({
      changedFiles: ["packages/core/src/math.ts"],
      candidateLabels: [
        "//packages/core:test",
        "//packages/core:test#test/hot.test.ts",
        "//packages/core:test#test/cold.test.ts",
        "//packages/app:test"
      ],
      graph,
      allFiles: Object.keys(files),
      workspacePackages,
      readBefore: (p) => (p === "packages/core/src/math.ts" ? beforeMath : files[p]),
      readAfter: (p) => files[p]
    })

    const byTarget = new Map(res.candidates.map((c) => [c.target, c]))
    const coreTest = byTarget.get("//packages/core:test")!
    expect(coreTest.impact?.importReachable).toBe(true)
    expect(coreTest.impact?.importDistance).toBe(1)
    expect(coreTest.impact?.affectedTestFiles).toBe(2)
    expect(coreTest.impact?.symbolOverlapRatio).toBe(1)
    expect(coreTest.impact?.runtimeBodyChange).toBe(true)
    expect(coreTest.impact?.exportedSignatureChange).toBe(false)
    expect(coreTest.affectedTestPaths).toContain("packages/core/test/hot.test.ts")

    const hotUnit = byTarget.get("//packages/core:test#test/hot.test.ts")!
    const coldUnit = byTarget.get("//packages/core:test#test/cold.test.ts")!
    expect(hotUnit.impact?.unitGranularity).toBe(true)
    expect(hotUnit.impact?.symbolOverlapRatio).toBe(1)
    expect(coldUnit.impact?.symbolOverlapRatio).toBe(0)

    const appTest = byTarget.get("//packages/app:test")!
    expect(appTest.impact?.importReachable).toBe(true)
    expect(appTest.impact?.hasOpenImport).toBe(true)
    expect(appTest.graphDistance).toBe(1)
  })

  it("reports computed readers and loaders without presenting an uncertain path as a proven import", () => {
    const files: Record<string, string> = {
      "lib/opaque.ts": "import * as fs from 'node:fs'; await fs.promises.readFile(process.env.INPUT)",
      "web/tests/helper.test.ts": "import '../../lib/opaque'",
      "web/tests/import.test.ts": "await import(new URL(`./plugins/${key}.ts`, import.meta.url).href)",
      "web/tests/alias.test.ts": "import { readFile as load } from 'fs/promises'; await load(options.name)",
      "web/tests/bun.test.ts": "await Bun.file(choose()).text()",
      "web/tests/glob.test.ts": "import.meta.glob('./*.ts')",
      "web/tests/right.test.ts": "await import(`../src/hot.js?test`)",
      "web/tests/cold.test.ts": "const s = 'readFile(name)'; /* import(key) */",
      "web/src/hot.ts": "export const hot = 1"
    }
    const analyze = (changedFiles: Array<string>, maxFilesToParse?: number) =>
      analyzeSnapshotImpact({
        graph: parseTargetGraph([]),
        allFiles: Object.keys(files),
        changedFiles,
        candidateLabels: ["//web:test", "//web:test#tests/helper.test.ts"],
        readBefore: () => undefined,
        readAfter: (file) => files[file],
        maxFilesToParse
      }).candidates
    const uncertain = ["alias", "bun", "glob", "helper", "import"].map((key) => `web/tests/${key}.test.ts`)
    expect(analyze(["web/src/hot.ts"])[0]?.affectedTestPaths).toEqual(["web/tests/right.test.ts", ...uncertain])
    const [all, one] = analyze(["data/change.txt"])
    expect(all?.affectedTestPaths).toEqual(uncertain)
    expect(one?.affectedTestPaths).toEqual(["web/tests/helper.test.ts"])
    expect(one?.impact).toMatchObject({ hasOpenImport: true, importReachable: false, importDistance: -1 })
    expect(analyze(["web/tests/cold.test.ts"])[0]?.affectedTestPaths).toEqual(["web/tests/cold.test.ts", ...uncertain])
    expect(analyze([])[0]?.affectedTestPaths).toBeUndefined()
    expect(analyzeModuleSyntax("require.resolve(path)").hasOpenImport).toBe(true)
    expect(analyzeModuleSyntax("import.meta.resolve('./a.js')").imports[0]?.specifier).toBe("./a.js")
    expect(analyzeModuleSyntax("import(secret + '.js')").imports[0]?.specifier).toBe("")
    expect(analyze(["data/change.txt"], 0)[0]?.affectedTestPaths).toHaveLength(7)
  })

  it("keeps indirect file access open and follows module-relative scripts transitively", () => {
    const indirect = [
      "const { readFile: load } = require('node:fs'); load(path)",
      "const use = fs.promises.readFile; use(path)",
      "const load = createRequire(import.meta.url); load(name)",
      "fs.promises[method](path)",
      "fs.promises['readFile'](path)"
    ]
    for (const source of indirect) expect(analyzeModuleSyntax(source).hasOpenImport, source).toBe(true)
    const files: Record<string, string> = {
      "tests/child.test.ts": "Bun.spawn(['bun', resolve(import.meta.dir, '../helper.ts')])",
      "helper.ts": "import './lib/hot.js'",
      "lib/hot.ts": "export const hot = 1"
    }
    const result = analyzeSnapshotImpact({
      graph: parseTargetGraph([]),
      allFiles: Object.keys(files),
      changedFiles: ["lib/hot.ts"],
      candidateLabels: ["//:test"],
      readBefore: () => undefined,
      readAfter: (file) => files[file]
    })
    expect(result.candidates[0]?.affectedTestPaths).toEqual(["tests/child.test.ts"])
    expect(result.candidates[0]?.impact).toMatchObject({ importDistance: 2, hasOpenImport: false })
  })

  it("keeps uncertain readers and missing units while narrowing literal directory reads", () => {
    const sources: Record<string, string> = {
      "tests/unresolved.test.ts": "import '../missing.js'",
      "tests/escape.test.ts": "new URL('../../outside', import.meta.url)",
      "tests/list.test.ts": "readdirSync(join(import.meta.dir))",
      "tests/segment.test.ts": "readFileSync(resolve(import.meta.dirname, name))",
      "tests/computed.test.ts": "Bun.file(join(__dirname + suffix))",
      "tests/base.test.ts": "fs.promises.readFile(path.join(base, 'input'))",
      "tests/concat.test.ts": "require('./plugins/' + moduleName)"
    }
    const run = (changed: string) =>
      analyzeSnapshotImpact({
        graph: parseTargetGraph([]),
        candidateLabels: ["//:test", "//:test#tests/missing.test.ts"],
        changedFiles: [changed],
        allFiles: Object.keys(sources),
        readBefore: () => undefined,
        readAfter: (file) => sources[file]
      }).candidates
    const [local, missing] = run("tests/added.txt")
    expect(local?.affectedTestPaths).toEqual([
      "tests/list.test.ts",
      ...Object.keys(sources).filter((file) => file !== "tests/list.test.ts").sort()
    ])
    expect(local?.impact).toMatchObject({ importReachable: true, hasOpenImport: true })
    expect(missing?.impact).toMatchObject({ importReachable: false, hasOpenImport: true })
    expect(missing?.affectedTestPaths).toEqual(["tests/missing.test.ts"])
    const [outside] = run("other/added.txt")
    expect(outside?.affectedTestPaths).not.toContain("tests/list.test.ts")
    expect(outside?.impact).toMatchObject({ importReachable: false, affectedTestFiles: 6 })
  })

  it("follows fixtures by path without consulting their contents, including deleted and shared files", () => {
    const files: Record<string, string> = {
      "sdk/src/load.ts": "export const load = () => readFileSync(new URL('../../assets/one.json', import.meta.url))",
      "sdk/tests/case.test.ts": "import '../src/load'",
      "sdk/tests/dir.test.ts": "Bun.file(join(import.meta.dir, '../../assets', 'one.json'))",
      "sdk/tests/cwd.test.ts": "fs.promises.readFile('assets/one.json')",
      "sdk/tests/bare.test.ts": "new URL('file.bin', import.meta.url)",
      "sdk/tests/other.test.ts": "import '../../assets/two.json'",
      "sdk/tests/unrelated.test.ts": "readFileSync(path.resolve(__dirname, '../other.json'))"
    }
    const analyze = (path: string) =>
      analyzeSnapshotImpact({
        changedFiles: [path],
        graph: parseTargetGraph([]),
        allFiles: [...Object.keys(files), "assets/two.json"],
        candidateLabels: ["//sdk:test"],
        readAfter: (file) => {
          if (!file.endsWith(".ts")) throw new Error("unexpected fixture read")
          return files[file]
        },
        readBefore: () => {
          throw new Error("unexpected base fixture read")
        },
        changedLinesByFile: new Map([[path, 7]])
      })
    const deleted = analyze("assets/one.json")
    expect(deleted.totalChangedLines).toBe(7)
    expect(deleted.candidates[0]?.affectedTestPaths).toEqual([
      "sdk/tests/dir.test.ts",
      "sdk/tests/case.test.ts",
      "sdk/tests/cwd.test.ts"
    ])
    expect(deleted.candidates[0]?.impact).toMatchObject({ importDistance: 1, affectedTestFiles: 3 })
    expect(analyze("assets/two.json").candidates[0]?.affectedTestPaths).toEqual(["sdk/tests/other.test.ts"])
    expect(analyze("sdk/tests/file.bin").candidates[0]?.affectedTestPaths).toEqual(["sdk/tests/bare.test.ts"])
    expect(analyze("assets/unrelated.json").candidates[0]?.affectedTestPaths).toBeUndefined()
  })

  it("keeps historical and live fixture impact independent of later edits and warm syntax caches", () => {
    const repo = temporary("impact-fixture")
    try {
      git(repo, "init", "-q")
      const base = commit(repo, "base", {
        "assets/input.csv": "private-fixture-v1",
        "core/package.json": JSON.stringify({ name: "core" }),
        "core/src/index.ts": "export const input = new URL('../../assets/input.csv', import.meta.url)",
        "fixtures/shadow/package.json": JSON.stringify({ name: "core" }),
        "fixtures/shadow/src/index.ts": "export const input = null",
        "tests/consumer.test.ts": "import 'core'",
        "tests/read.test.ts": "const input = new URL('../assets/input.csv', import.meta.url)"
      })
      const at = commit(repo, "data", { "assets/input.csv": "private-fixture-v2" })
      const options = { repoRoot: repo, candidateLabels: ["//:test"], base }
      // Explicit inputs can include a manifest already read while resolving workspace imports.
      const explicit = { ...options, changedFiles: ["assets/input.csv", "core/package.json"] }
      const liveDiffs = extractLiveSnapshot(explicit).fileDiffs
      const gitDiffs = extractSnapshotFromGit({ ...explicit, commit: at }).result.fileDiffs
      expect(gitDiffs.find((diff) => diff.path === "core/package.json")?.changedLines).toBe(0)
      expect(liveDiffs).toEqual(gitDiffs)
      const live = extractLiveSnapshot({ ...options, changedFiles: ["assets/input.csv"] })
      expect(live.candidates[0]?.affectedTestPaths).toEqual(["tests/read.test.ts", "tests/consumer.test.ts"])
      const future = commit(repo, "later", { "tests/read.test.ts": "const input = 'other'" })
      const caches = createSnapshotCaches()
      const later = extractSnapshotFromGit({ ...options, commit: future, changedFiles: ["assets/input.csv"], caches })
      expect(later.result.candidates[0]?.affectedTestPaths).toEqual(["tests/consumer.test.ts"])
      const historical = extractSnapshotFromGit({ ...options, commit: at, caches })
      expect(historical.result.candidates).toEqual(live.candidates)
      expect(JSON.stringify(historical)).not.toContain("private-fixture")
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it("retries a missing historical manifest without reading the working copy or caching the failed lookup", () => {
    const repo = repository({
      "core/package.json": JSON.stringify({ name: "@demo/core" }),
      "core/src/index.ts": "export const value = 1",
      "tests/direct.test.ts": "import '../core/src/index.ts'",
      "tests/package.test.ts": "import '@demo/core'"
    })
    try {
      const at = commit(repo, "edit", { "core/src/index.ts": "export const value = 2" })
      const caches = createSnapshotCaches()
      const options = { repoRoot: repo, commit: at, candidateLabels: ["//:test"], caches }
      const affected = () => extractSnapshotFromGit(options).result.candidates[0]?.affectedTestPaths
      // Leave the manifest in the checkout and tree, but withhold its Git blob until the next extraction.
      const sha = git(repo, "rev-parse", at + ":core/package.json").trim()
      const blob = join(repo, ".git/objects", sha.slice(0, 2), sha.slice(2))
      renameSync(blob, blob + ".missing")
      expect(affected()).toEqual(["tests/direct.test.ts"])
      expect(caches.manifestByBlob.size).toBe(0)
      renameSync(blob + ".missing", blob)
      expect(affected()).toEqual(["tests/direct.test.ts", "tests/package.test.ts"])
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it("tracks nested root tests and declines shallow or incomplete comparisons", () => {
    const repo = mkdtempSync(join(tmpdir(), "root-predict-"))
    const clone = mkdtempSync(join(tmpdir(), "shallow-predict-"))
    try {
      git(repo, "init", "-q")
      git(repo, "config", "user.name", "Test")
      git(repo, "config", "user.email", "test@example.com")
      const base = commit(repo, "base", {
        "src/cart.ts": "export const total = 1",
        "tests/cart.test.ts": "import { total } from '../src/cart'; console.log(total)",
        ".smithers/target-index.json": JSON.stringify([{
          label: "//:test",
          package: ".",
          inputs: [{ kind: "file", path: "tests/cart.test.ts" }]
        }])
      })
      commit(repo, "edit", { "src/cart.ts": "export const total = 2" })
      const opts = { repoRoot: repo, changedFiles: ["src/cart.ts", "added.ts"], candidateLabels: ["//:test"] }
      const live = extractLiveSnapshot(opts)
      expect(live.candidates[0]!.affectedTestPaths).toEqual(["tests/cart.test.ts"])
      git(repo, "clone", "--quiet", "--no-local", "--depth=1", repo, clone)
      expect(() => extractLiveSnapshot({ ...opts, repoRoot: clone })).toThrow("Could not read the workspace diff")
      // A missing unchanged blob leaves numstat intact and fails at the
      // source read, as can happen in a partial checkout.
      const sha = git(repo, "rev-parse", base + ":tests/cart.test.ts").trim()
      rmSync(join(repo, ".git/objects", sha.slice(0, 2), sha.slice(2)))
      expect(() => extractLiveSnapshot({ ...opts, changedFiles: ["tests/cart.test.ts"] }))
        .toThrow("Could not read a base file")
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(clone, { recursive: true, force: true })
    }
  })

  it("extracts strictly causal Git historical snapshots with zero future leakage and enriches multi-shard JSONL", () => {
    expect(parseNumstatZ("10\t2\tsrc/a.ts\0-\t-\timg.png\0bad\0")).toEqual({
      files: ["img.png", "src/a.ts"],
      linesByFile: new Map([
        ["src/a.ts", 12],
        ["img.png", 0]
      ])
    })
    expect(parseLsTreeZ("100644 blob abc123\tsrc/a.ts\u0000160000 commit def456\tsub\u0000")).toEqual(
      new Map([["src/a.ts", "abc123"]])
    )
    expect(parseWorkspacePackageManifest("package.json", "{bad")).toBeUndefined()
    expect(parseWorkspacePackageManifest("package.json", "[]")).toBeUndefined()
    expect(
      parseWorkspacePackageManifest("packages/a/package.json", JSON.stringify({ name: "@t/a", exports: "./src/x.ts" }))
    )
      .toEqual({ name: "@t/a", dir: "packages/a", mainEntry: "packages/a/src/x.ts" })
    expect(
      parseWorkspacePackageManifest(
        "packages/b/package.json",
        JSON.stringify({
          name: "@t/b",
          exports: { ".": { import: "./src/index.ts" }, "./sub": { default: "./src/sub.ts" } }
        })
      )
    ).toEqual({
      name: "@t/b",
      dir: "packages/b",
      mainEntry: "packages/b/src/index.ts",
      subpathEntries: { "./sub": "packages/b/src/sub.ts" }
    })
    expect(
      parseWorkspacePackageManifest("packages/c/package.json", JSON.stringify({ name: "@t/c", main: "lib/index.js" }))
    )
      .toEqual({ name: "@t/c", dir: "packages/c", mainEntry: "packages/c/lib/index.js" })
    expect(parseWorkspacePackageManifest("package.json", JSON.stringify({ name: "root" }))).toEqual({
      name: "root",
      dir: "",
      mainEntry: "src/index.ts"
    })

    const repo = temporary("snapshot-causal")
    const extraDir = mkdtempSync(join(tmpdir(), "target-idx-dir-"))
    try {
      git(repo, "init", "-q")
      git(repo, "config", "user.name", "Test")
      git(repo, "config", "user.email", "test@example.com")

      const indexV1 = [
        {
          label: "//packages/a:test",
          package: "packages/a",
          rule: "Vitest",
          cacheable: true,
          dependencies: [],
          inputs: [{ kind: "glob", pattern: "packages/a/src/**/*.ts" }, {
            kind: "glob",
            pattern: "packages/a/test/**/*.test.ts"
          }]
        },
        {
          label: "//packages/b:test",
          package: "packages/b",
          rule: "Vitest",
          cacheable: true,
          dependencies: ["//packages/a:test"],
          inputs: [{ kind: "glob", pattern: "packages/b/test/**/*.test.ts" }]
        }
      ]
      const c1 = commit(repo, "initial", {
        ".smithers/target-index.json": JSON.stringify(indexV1),
        "packages/a/package.json": JSON.stringify({ name: "@demo/a", exports: "./src/math.ts" }),
        "packages/a/src/math.ts": "export function add(a: number, b: number): number { return a + b }\n",
        "packages/a/test/math.test.ts": "import { add } from '../src/math.ts'\nexport const ok = add(1, 2)\n",
        "packages/a/test/unrelated.test.ts": "export const ok = true\n",
        "packages/b/package.json": JSON.stringify({ name: "@demo/b" }),
        "packages/b/test/consumer.test.ts": "import { add } from '@demo/a'\nexport const ok = add(3, 4)\n"
      })
      const c2 = commit(repo, "body change in math", {
        "packages/a/src/math.ts": "export function add(a: number, b: number): number { return a + b + 1 }\n"
      })
      // Future commit C3 changes signature AND adds a future test file; dirty tree edits more
      commit(repo, "future signature break", {
        "packages/a/src/math.ts": "export function add(a: string, b: string): string { return a + b }\n",
        "packages/a/test/future.test.ts": "import { add } from '../src/math.ts'\nexport const f = add('x', 'y')\n"
      })
      writeFileSync(join(repo, "packages/a/src/math.ts"), "// dirty working tree edit\n")

      const caches = createSnapshotCaches()
      // Root commit (no base)
      const rootSnap = extractSnapshotFromGit({ repoRoot: repo, commit: c1, caches })
      expect(rootSnap.base).toBeUndefined()
      expect(rootSnap.targetIndexSource).toBe("git-commit")
      expect(rootSnap.result.candidates).toHaveLength(2)

      // Historical C2 must NEVER see C3's signature change, future.test.ts, or dirty working tree
      const snap2 = extractSnapshotFromGit({ repoRoot: repo, commit: c2, caches })
      expect(snap2.base).toBe(c1)
      expect(snap2.result.changedFiles).toEqual(["packages/a/src/math.ts"])
      const candA = snap2.result.candidates.find((c) => c.target === "//packages/a:test")!
      const candB = snap2.result.candidates.find((c) => c.target === "//packages/b:test")!
      expect(candA.graphDistance).toBe(0)
      expect(candA.testCount).toBe(2) // math.test.ts + unrelated.test.ts (NOT future.test.ts!)
      expect(candA.impact?.importReachable).toBe(true)
      expect(candA.impact?.exportedSignatureChange).toBe(false) // NOT C3's signature break!
      expect(candA.impact?.runtimeBodyChange).toBe(true)
      expect(candA.impact?.affectedTestFiles).toBe(1)
      expect(candA.affectedTestPaths).toEqual(["packages/a/test/math.test.ts"])
      expect(candB.graphDistance).toBe(1)
      expect(candB.impact?.importReachable).toBe(true)
      expect(candB.impact?.symbolOverlapRatio).toBe(1)

      // Live snapshot sees the dirty working tree edit relative to HEAD
      const liveSnap = extractLiveSnapshot({
        repoRoot: repo,
        base: "HEAD",
        changedFiles: ["packages/a/src/math.ts"],
        candidateLabels: ["//packages/a:test"]
      })
      expect(liveSnap.candidates[0]!.graphDistance).toBe(0)
      expect(liveSnap.candidates[0]!.testCount).toBe(3) // includes future.test.ts on HEAD

      // Enrich historical observations across shards + unresolved commit + targetIndexDir
      writeFileSync(join(extraDir, `${c2}.json`), JSON.stringify(indexV1))
      const rawObs: Array<PredictiveObservation> = [
        {
          commit: c2,
          at: 1_700_000_000_000,
          target: "//packages/a:test",
          project: "packages/a",
          files: [],
          attempts: [false],
          failed: true,
          flaky: false,
          durationMs: 1200,
          graphDistance: -1
        },
        {
          commit: c2,
          at: 1_700_000_000_000,
          target: "//packages/b:test",
          project: "packages/b",
          files: ["packages/a/src/math.ts"],
          attempts: [true],
          failed: false,
          flaky: false,
          durationMs: 2400,
          graphDistance: -1
        },
        {
          commit: "deadbeef00000000000000000000000000000000",
          at: 1_700_000_000_000 + DAY_MS,
          target: "//packages/a:test",
          project: "packages/a",
          files: ["packages/a/src/math.ts"],
          attempts: [true],
          failed: false,
          flaky: false,
          durationMs: 900,
          graphDistance: -1
        }
      ]
      const enriched = enrichObservationsFromGit(rawObs, {
        repoRoot: repo,
        targetIndexDir: extraDir
      })
      expect(enriched.commitsTotal).toBe(2)
      expect(enriched.commitsEnriched).toBe(1)
      expect(enriched.commitsUnresolved).toBe(1)
      expect(enriched.observations[0]!.graphDistance).toBe(0)
      expect(enriched.observations[0]!.files).toEqual(["packages/a/src/math.ts"])
      expect(enriched.observations[0]!.impact?.importReachable).toBe(true)
      expect(enriched.observations[0]!.changedLines).toBeGreaterThan(0)
      expect(enriched.observations[1]!.graphDistance).toBe(1)
      expect(enriched.observations[2]!.graphDistance).toBe(-1)

      // A two-commit PR can end in a comment edit. Replay must compare the
      // whole PR against its recorded base, even when HEAD has moved.
      const tip = commit(repo, "comment after signature change", {
        "packages/a/src/math.ts": "export function add(a: string, b: string): string { return a + b } // note\n"
      })
      const pr = { ...rawObs[0]!, commit: tip, baseCommit: c1 }
      const saved = { ...pr, impact: candA.impact!, changedLines: 123 }
      const replay = enrichObservationsFromGit([pr, saved, { ...pr, baseCommit: "missing-base" }], { repoRoot: repo })
      expect(replay.observations[0]!.impact?.exportedSignatureChange).toBe(true)
      expect(replay.observations[1]).toEqual(saved)
      expect(replay.commitsUnresolved).toBe(1)
      expect(() => extractLiveSnapshot({ repoRoot: repo, base: "bad-base", changedFiles: [], candidateLabels: [] }))
        .toThrow("Could not read the workspace diff")
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(extraDir, { recursive: true, force: true })
    }
  })
})
