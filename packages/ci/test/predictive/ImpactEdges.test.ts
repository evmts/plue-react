import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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
  matchesGlob,
  type ModuleSyntax,
  parseTargetGraph,
  resolveImportSpecifier,
  type TargetGraph,
  type WorkspacePackageEntry
} from "../../src/predictive/Impact.ts"
import {
  createSnapshotCaches,
  enrichObservationsFromGit,
  extractLiveSnapshot,
  extractSnapshotFromGit,
  parseLsTreeZ,
  parseNumstatZ,
  parseWorkspacePackageManifest
} from "../../src/predictive/Snapshot.ts"
import { commit, git, temporary } from "../native/repo.ts"

describe("Predictive CI Impact edge cases: globs, target graphs, syntax, and resolution", () => {
  it("handles trailing globstar, excluded inputs, missing glob pattern, and malformed target graph records", () => {
    // Trailing ** after path segments are exhausted
    expect(matchesGlob("packages/a/src/**", "packages/a/src")).toBe(true)
    expect(matchesGlob("packages/a/src/**/**", "packages/a/src")).toBe(true)
    expect(matchesGlob("packages/a/src/**", "packages/b/src")).toBe(false)

    // Direct TargetGraph with a glob input missing `pattern` exercises matchesGraphInput undefined-pattern guard
    const manualGraph: TargetGraph = {
      targets: new Map([
        [
          "//packages/manual:check",
          {
            label: "//packages/manual:check",
            project: "packages/manual",
            cacheable: true,
            dependencies: [],
            inputs: [{ kind: "glob" }]
          }
        ]
      ]),
      dependents: new Map(),
      conservative: false,
      globalInputs: [],
      directSources: new Set(),
      directInputSources: new Set(),
      conservativeOnlySources: new Set()
    }
    const manualSignals = analyzeGraphImpact(
      manualGraph,
      ["packages/other/a.ts"],
      ["//packages/manual:check"]
    )
    expect(manualSignals.get("//packages/manual:check")?.directInputMatch).toBe(false)
    expect(manualSignals.get("//packages/manual:check")?.graphDistance).toBe(-1)

    // parseTargetGraph:
    // - doc without `targets` array
    // - inputs with empty path, _tag: "Glob", unknown kind
    // - addTargetNode merging: node with more inputs replacing fewer inputs, existing project "." replaced,
    //   mandatory true from existing or incoming node
    // - sources with missing changes array, non-number setId, invalid changeSet entry, non-number cid,
    //   invalid change record, non-string kind, and package/sandbox-input kinds
    const graph = parseTargetGraph(
      {
        conservative: false,
        edges: {
          "//packages/core:lib": ["//packages/core:lib", "//packages/core:test", "//packages/app:test"],
          "//packages/core:test": ["//packages/app:test"]
        }
      },
      [
        {
          label: "//:root-merge",
          package: ".",
          mandatory: true,
          cacheable: true,
          dependencies: [],
          inputs: []
        },
        {
          label: "//:root-merge",
          package: "packages/rehomed",
          cacheable: true,
          dependencies: [],
          inputs: [
            { kind: "file", path: "" },
            { kind: "File" },
            { _tag: "Glob", pattern: "packages/rehomed/src/**/*.ts", exclude: ["packages/rehomed/src/**/*.test.ts"] },
            { kind: "env", name: "NODE_ENV" }
          ]
        },
        {
          label: "//packages/core:lib",
          package: "packages/core",
          rule: "TsBuild",
          cacheable: true,
          dependencies: [],
          inputs: [
            { kind: "glob", pattern: "packages/core/src/**/*.ts", exclude: ["packages/core/src/**/*.test.ts"] }
          ]
        },
        {
          label: "//packages/core:lib",
          package: "packages/core",
          mandatory: true,
          cacheable: true,
          dependencies: [],
          inputs: []
        },
        {
          label: "//packages/parent:check",
          package: "packages/parent",
          rule: "Typecheck",
          cacheable: true,
          dependencies: [],
          inputs: [{ kind: "file", path: "packages/parent/strict.ts" }]
        },
        {
          label: "//packages/parent/child:check",
          package: "packages/parent/child",
          rule: "Typecheck",
          cacheable: true,
          dependencies: [],
          inputs: [{ kind: "file", path: "packages/parent/child/strict.ts" }]
        },
        {
          label: "//packages/cons:check",
          package: "packages/cons",
          rule: "Typecheck",
          cacheable: true,
          dependencies: [],
          inputs: [{ kind: "file", path: "packages/cons/strict.ts" }]
        },
        {
          label: "//packages/uncached:check",
          package: "packages/uncached",
          rule: "Typecheck",
          cacheable: false,
          dependencies: [],
          inputs: [{ kind: "file", path: "packages/uncached/strict.ts" }]
        },
        {
          label: "//packages/cached-idle:check",
          package: "packages/cached-idle",
          rule: "Typecheck",
          cacheable: true,
          dependencies: [],
          inputs: [{ kind: "file", path: "packages/cached-idle/strict.ts" }]
        }
      ],
      {
        sources: [
          { label: "//packages/no-changes:check" },
          { label: "//packages/bad-meta:check", changes: ["not-a-num", 0, 1] },
          { label: "//packages/cons:check", changes: [2] },
          { label: "//packages/pkg-cause:check", changes: [3] },
          { label: "//packages/sandbox-cause:check", changes: [4] }
        ],
        changeSets: [
          "not-an-array",
          ["bad-cid", 0, 1, 99],
          [2],
          [3],
          [4]
        ],
        changes: [
          "not-a-record",
          { file: "x.ts", kind: 42 },
          { file: "packages/cons/other.ts", kind: "uncacheable" },
          { file: "packages/pkg-cause/package.json", kind: "package" },
          { file: "packages/sandbox-cause/a.ts", kind: "sandbox-input" }
        ]
      }
    )

    expect(graph.targets.get("//:root-merge")?.project).toBe("packages/rehomed")
    expect(graph.targets.get("//:root-merge")?.mandatory).toBe(true)
    expect(graph.targets.get("//:root-merge")?.inputs).toHaveLength(1)
    expect(graph.targets.get("//packages/core:lib")?.mandatory).toBe(true)
    expect(graph.directInputSources.has("//packages/no-changes:check")).toBe(true)
    expect(graph.directInputSources.has("//packages/bad-meta:check")).toBe(true)
    expect(graph.directInputSources.has("//packages/pkg-cause:check")).toBe(true)
    expect(graph.directInputSources.has("//packages/sandbox-cause:check")).toBe(true)
    expect(graph.conservativeOnlySources.has("//packages/cons:check")).toBe(true)

    // Exercise:
    // - excluded file failing matchesGraphInput (packages/core/src/only.test.ts) -> inPackage else-if concreteSeed
    // - nested package packages/parent/child changed -> inPackage true for packages/parent but touchedProjects has child only
    // - conservativeOnly target in touched package (packages/cons/other.ts) -> stays unseeded & node !== undefined
    // - candidate label not in graph.targets inside a touched project (//packages/parent/child:adhoc)
    // - uncached target not in conservativeOnly (//packages/uncached:check) -> !node.cacheable conservative
    // - cached idle target (//packages/cached-idle:check) -> !node.cacheable false
    const signals = analyzeGraphImpact(
      graph,
      [
        "packages/core/src/only.test.ts",
        "packages/parent/child/other.ts",
        "packages/cons/other.ts"
      ],
      [
        "//packages/core:lib",
        "//packages/core:test",
        "//packages/app:test",
        "//packages/parent:check",
        "//packages/parent/child:check",
        "//packages/parent/child:adhoc",
        "//packages/cons:check",
        "//packages/uncached:check",
        "//packages/cached-idle:check"
      ]
    )

    // Excluded test file did not match //packages/core:lib's glob, so directInputMatch is false,
    // but same-package fallback seeded it at graphDistance 0.
    expect(signals.get("//packages/core:lib")?.directInputMatch).toBe(false)
    expect(signals.get("//packages/core:lib")?.affectedInputRatio).toBe(0)
    expect(signals.get("//packages/core:lib")?.graphDistance).toBe(0)
    expect(signals.get("//packages/app:test")?.graphDistance).toBe(1)

    // Nested child package owned the file, so parent package was NOT seeded via touchedProjects
    expect(signals.get("//packages/parent:check")?.directInputMatch).toBe(false)
    expect(signals.get("//packages/parent:check")?.graphDistance).toBe(-1)
    expect(signals.get("//packages/parent/child:check")?.directInputMatch).toBe(false)
    expect(signals.get("//packages/parent/child:check")?.graphDistance).toBe(0)

    // Unknown candidate in touched project receives dist 0, directInputMatch true, ratio 0.5
    expect(signals.get("//packages/parent/child:adhoc")?.graphDistance).toBe(0)
    expect(signals.get("//packages/parent/child:adhoc")?.directInputMatch).toBe(true)
    expect(signals.get("//packages/parent/child:adhoc")?.affectedInputRatio).toBe(0.5)

    // Conservative-only node inside touched project is not seeded concretely
    expect(signals.get("//packages/cons:check")?.graphDistance).toBe(-1)
    expect(signals.get("//packages/cons:check")?.conservativeSelection).toBe(true)

    // Uncached target not reached concretely is marked conservative via !node.cacheable
    expect(signals.get("//packages/uncached:check")?.graphDistance).toBe(-1)
    expect(signals.get("//packages/uncached:check")?.conservativeSelection).toBe(true)
    expect(signals.get("//packages/cached-idle:check")?.conservativeSelection).toBe(false)
  })

  it("tokenizes escapes, nested template braces, 3-char operators, unterminated tokens, and all export/import shapes", () => {
    const richCode = [
      `import DefaultOnly from "./def.ts"`,
      `import { type OnlyType } from "./only-type.ts"`,
      `import DefaultWithType, { type TOnly } from "./def-type.ts"`,
      `import { "str-name" as strName, 123 } from "./str-spec.ts"`,
      `import.meta.url;`,
      `export type * from "./type-star.ts"`,
      `export type * as TypeStarNs from "./type-star-ns.ts"`,
      `export * as brokenStar;`,
      `const localExport = 1;`,
      `export { localExport }`,
      `export default 42;`,
      `export let mutableCount: (x: Map<string, number>) => boolean = (x) => x.size === 1 && x.size !== 2;`,
      `export var legacySpread = (...items: number[]) => items.length;`,
      `export const destructArrow = ({ a }: { a: number }) => a;`,
      `export const withNestedBlock = () => { { const s = "escaped \\"quote\\""; return s; } };`,
      `export function nestedBlocks() { { const x = 1; return x } }`,
      `export const tupleSemi = [1; 2];`,
      `export const parenSemi = (1; 2);`,
      `export const strayClose = 1 }`,
      `export namespace AmbientNs { const inner = 1 }`,
      `type GenericLocal<T> = { value: T }`,
      `type;`,
      `function nonExportedHelper() {`,
      `  const tpl = \`escaped \\\`tick\\\` and \${({ nested: 1 }).nested}\``,
      `  const badRegex = /unterminated`,
      `  const okUrl = new URL("https://example.invalid/path")`,
      `  const nestedUrl = new URL(String("./a.json"), import.meta.url)`,
      `  const dynAttrs = import("./attr.json", { with: { type: "json" } })`,
      `  return tpl + String(badRegex) + String(okUrl) + String(nestedUrl) + String(dynAttrs)`,
      `}`
    ].join("\n")

    const syn = analyzeModuleSyntax(richCode)
    expect(syn.imports.find((imp) => imp.specifier === "./def.ts")?.names).toEqual(["default"])
    expect(syn.imports.find((imp) => imp.specifier === "./only-type.ts")?.typeOnly).toBe(true)
    expect(syn.imports.find((imp) => imp.specifier === "./def-type.ts")?.typeOnly).toBe(false)
    expect(syn.imports.find((imp) => imp.specifier === "./str-spec.ts")?.names).toEqual(["str-name"])
    expect(syn.imports.find((imp) => imp.specifier === "./type-star.ts")?.typeOnly).toBe(true)
    expect(syn.imports.find((imp) => imp.specifier === "./attr.json")?.dynamic).toBe(false)
    expect(syn.imports.some((imp) => imp.specifier === "https://example.invalid/path")).toBe(false)

    expect(syn.exports.get("*:./type-star.ts")?.kind).toBe("type")
    expect(syn.exports.get("TypeStarNs")?.kind).toBe("type")
    expect(syn.exports.get("localExport")?.kind).toBe("reexport")
    expect(syn.exports.get("default")?.body).toBe("")
    expect(syn.exports.get("mutableCount")?.signature).toContain("Map < string , number >")
    expect(syn.exports.has("legacySpread")).toBe(true)
    expect(syn.exports.get("destructArrow")?.signature).toContain("=>")
    expect(syn.exports.has("nestedBlocks")).toBe(true)
    expect(syn.runtimeFingerprint).not.toContain("GenericLocal")

    // Unterminated string/template trailing backslash, unterminated template, unclosed new URL,
    // and EOF anonymous export declarations
    expect(analyzeModuleSyntax(`const a = "trailing\\`).normalizedCode).toBe(`const a = "trailing\\`)
    expect(analyzeModuleSyntax("const b = `trailing\\").normalizedCode).toBe("const b = `trailing\\")
    expect(analyzeModuleSyntax("const c = `unclosed template").normalizedCode).toBe("const c = `unclosed template")
    expect(analyzeModuleSyntax(`new URL("./u.json", import.meta.url`).imports[0]?.specifier).toBe("./u.json")
    expect(analyzeModuleSyntax("export type").exports.has("(anon-type)")).toBe(true)
    expect(analyzeModuleSyntax("export function").exports.has("(anon)")).toBe(true)
    expect(analyzeModuleSyntax("export const").exports.has("(anon)")).toBe(true)

    // Deleted code file diff & countChangedLines with undefined/empty afterText
    expect(countChangedLines("line1\nline2", undefined)).toBe(2)
    expect(countChangedLines("line1\nline2", "")).toBe(2)
    const deletedDiff = diffModuleSyntax("src/deleted.ts", "export const gone = 1\n", undefined)
    expect(deletedDiff.exportedSignatureChanged).toBe(true)
    expect(deletedDiff.runtimeBodyChanged).toBe(true)
    expect(deletedDiff.changedExportNames).toEqual(["gone"])
  })

  it("resolves root-level relative imports, directory index probing, trailing-slash package imports, and misses", () => {
    const files = new Set([
      "index.ts",
      "util.ts",
      "packages/core/src/index.ts",
      "packages/core/src/mod.vibe",
      "packages/core/root-only.ts"
    ])
    const packages = new Map<string, WorkspacePackageEntry>([
      [
        "@acme/core",
        {
          name: "@acme/core",
          dir: "packages/core",
          mainEntry: "packages/core/src/index.ts"
        }
      ]
    ])

    // Root-level fromFile (posixDirname returns "")
    expect(resolveImportSpecifier("entry.ts", "./util", files, packages)).toBe("util.ts")
    // Parent traversal normalizing to "" -> probes root index.ts
    expect(resolveImportSpecifier("sub/entry.ts", "../", files, packages)).toBe("index.ts")
    // Empty fileSet misses root index probe -> returns undefined
    expect(resolveImportSpecifier("sub/entry.ts", "../", new Set(), packages)).toBeUndefined()
    // .js specifier resolving to .vibe sibling (after missing .ts and .tsx)
    expect(resolveImportSpecifier("packages/core/src/index.ts", "./mod.js", files, packages)).toBe(
      "packages/core/src/mod.vibe"
    )
    // .js specifier missing all siblings -> probeFile returns undefined
    expect(resolveImportSpecifier("packages/core/src/index.ts", "./missing.js", files, packages)).toBeUndefined()
    // Bare @scope without slash -> pkgName "" -> undefined
    expect(resolveImportSpecifier("entry.ts", "@solo", files, packages)).toBeUndefined()
    // Trailing-slash package specifier -> subpath "" with defined pkg.mainEntry
    expect(resolveImportSpecifier("entry.ts", "@acme/core/", files, packages)).toBe("packages/core/src/index.ts")
    // Subpath resolved on second base (`${pkg.dir}/${subpath}`)
    expect(resolveImportSpecifier("entry.ts", "@acme/core/root-only", files, packages)).toBe(
      "packages/core/root-only.ts"
    )
    // Subpath missing under known package -> returns undefined
    expect(resolveImportSpecifier("entry.ts", "@acme/core/does-not-exist", files, packages)).toBeUndefined()
  })
})

describe("Predictive CI Impact snapshot closures, warm vs cold budgets, and fallback signals", () => {
  it("enforces warm vs cold maxFilesToParse budgets and handles non-code, unreadable, external, and barrel imports", () => {
    const files: Record<string, string> = {
      "packages/chain/src/leaf.ts": "export const leaf = (): number => 2\nexport const extra = 9\n",
      "packages/chain/src/c2.ts": "export * from './leaf.ts'\n",
      "packages/chain/src/c1.ts": "import { leaf } from './c2.ts'\nexport const run = () => leaf()\n",
      "packages/chain/src/data.json": "{\"ok\":true}\n",
      "packages/chain/test/chain.test.ts": [
        "import { describe } from 'vitest'",
        "import { run } from '../src/c1.ts'",
        "export const result = run() + Number(Boolean(describe))"
      ].join("\n"),
      "packages/chain/test/ns-barrel.test.ts": [
        "import * as LeafMod from '../src/leaf.ts'",
        "import * as UsedMod from '../src/leaf.ts'",
        "import '../src/unreadable.ts'",
        "export const dataUrl = new URL('../src/data.json', import.meta.url)",
        "export const keep = [LeafMod, UsedMod.leaf(), dataUrl]"
      ].join("\n")
    }
    const allFiles = [...Object.keys(files), "packages/chain/src/unreadable.ts"]
    const beforeLeaf = "export const leaf = (): number => 1\nexport const extra = 9\n"
    const graph = parseTargetGraph([
      {
        label: "//packages/chain:test",
        package: "packages/chain",
        rule: "Vitest",
        cacheable: true,
        dependencies: [],
        inputs: [
          { kind: "glob", pattern: "packages/chain/src/**/*.ts" },
          { kind: "glob", pattern: "packages/chain/test/**/*.test.ts" }
        ]
      }
    ])

    // Cold run with tight budget (maxFilesToParse = 2): consults chain.test.ts and c1.ts, then stops before c2.ts
    const coldTight = analyzeSnapshotImpact({
      changedFiles: ["packages/chain/src/leaf.ts"],
      candidateLabels: ["//packages/chain:test#test/chain.test.ts"],
      graph,
      allFiles,
      readBefore: (p) => (p === "packages/chain/src/leaf.ts" ? beforeLeaf : files[p]),
      readAfter: (p) => files[p],
      maxFilesToParse: 2
    })
    expect(coldTight.parsedFilesCount).toBe(2)
    expect(coldTight.candidates[0]?.impact?.importReachable).toBe(false)
    expect(coldTight.candidates[0]?.impact?.hasOpenImport).toBe(true)

    // Cold run with sufficient budget populates shared syntaxCache and reaches leaf.ts at distance 3
    const sharedCache = new Map<string, ModuleSyntax>()
    const coldSufficient = analyzeSnapshotImpact({
      changedFiles: ["packages/chain/src/leaf.ts"],
      candidateLabels: ["//packages/chain:test#test/chain.test.ts"],
      graph,
      allFiles,
      readBefore: (p) => (p === "packages/chain/src/leaf.ts" ? beforeLeaf : files[p]),
      readAfter: (p) => files[p],
      syntaxCache: sharedCache,
      maxFilesToParse: 4
    })
    expect(coldSufficient.parsedFilesCount).toBe(3)
    expect(coldSufficient.candidates[0]?.impact?.importReachable).toBe(true)
    expect(coldSufficient.candidates[0]?.impact?.importDistance).toBe(3)
    expect(coldSufficient.candidates[0]?.impact?.hasOpenImport).toBe(false)
    expect(coldSufficient.candidates[0]?.impact?.symbolOverlapRatio).toBe(1)

    // Warm run with same sufficient budget parses zero files and matches cold impact identically
    const warmSufficient = analyzeSnapshotImpact({
      changedFiles: ["packages/chain/src/leaf.ts"],
      candidateLabels: ["//packages/chain:test#test/chain.test.ts"],
      graph,
      allFiles,
      readBefore: (p) => (p === "packages/chain/src/leaf.ts" ? beforeLeaf : files[p]),
      readAfter: (p) => files[p],
      syntaxCache: sharedCache,
      maxFilesToParse: 4
    })
    expect(warmSufficient.parsedFilesCount).toBe(0)
    expect(warmSufficient.candidates[0]?.impact).toEqual(coldSufficient.candidates[0]?.impact)

    // Warm run with tight budget (2) parses zero files yet still bounds consulted files to 2
    const warmTight = analyzeSnapshotImpact({
      changedFiles: ["packages/chain/src/leaf.ts"],
      candidateLabels: ["//packages/chain:test#test/chain.test.ts"],
      graph,
      allFiles,
      readBefore: (p) => (p === "packages/chain/src/leaf.ts" ? beforeLeaf : files[p]),
      readAfter: (p) => files[p],
      syntaxCache: sharedCache,
      maxFilesToParse: 2
    })
    expect(warmTight.parsedFilesCount).toBe(0)
    expect(warmTight.candidates[0]?.impact?.importReachable).toBe(false)
    expect(warmTight.candidates[0]?.impact?.hasOpenImport).toBe(true)

    // Barrel/namespace-without-member-access, unreadable imported module (readAfter -> undefined),
    // non-code reference (data.json -> !isAnalyzableCodeFile), and unresolvable external import ('vitest')
    const nsRes = analyzeSnapshotImpact({
      changedFiles: ["packages/chain/src/leaf.ts"],
      candidateLabels: ["//packages/chain:test#test/ns-barrel.test.ts"],
      graph,
      allFiles,
      readBefore: (p) => (p === "packages/chain/src/leaf.ts" ? beforeLeaf : files[p]),
      readAfter: (p) => files[p]
    })
    const nsCand = nsRes.candidates[0]!
    expect(nsCand.impact?.importReachable).toBe(true)
    expect(nsCand.impact?.importDistance).toBe(1)
    expect(nsCand.impact?.symbolOverlapRatio).toBe(1)
    expect(nsCand.impact?.hasOpenImport).toBe(true)
  })

  it("handles root targets, missing graph nodes, non-matching test inputs, external declared inputs, and conservative import refinement", () => {
    const files: Record<string, string> = {
      "root.ts": "export const rootVal = 2\n",
      "root.test.ts": "import { rootVal } from './root.ts'\nexport const r = rootVal\n",
      "package.json": "{\"name\":\"repo\",\"version\":\"2.0.0\"}\n",
      "shared/schema.json": "{\"v\":2}\n",
      "packages/core/src/mod.ts": "export const v = 2\n",
      "packages/core/test/core.test.ts": "import { v } from '../src/mod.ts'\nexport const ok = v\n",
      "packages/notests/src/lib.ts": "export const n = 2\n",
      "packages/idle/test/idle.test.ts": "export const idle = true\n",
      "packages/uncached-app/test/app.test.ts": "import { v } from '../../core/src/mod.ts'\nexport const app = v\n",
      "packages/uncached-idle/test/u.test.ts": "export const u = true\n"
    }
    const graph = parseTargetGraph(
      [
        {
          label: "//:test",
          package: ".",
          rule: "Vitest",
          cacheable: true,
          tags: ["root"],
          mandatory: true,
          dependencies: [],
          inputs: [{ kind: "file", path: "root.ts" }]
        },
        {
          label: "//:lint",
          package: ".",
          rule: "Lint",
          cacheable: true,
          dependencies: [],
          inputs: [{ kind: "file", path: "package.json" }]
        },
        {
          label: "//packages/core:build",
          package: "packages/core",
          rule: "TsBuild",
          cacheable: true,
          dependencies: [],
          // Inputs only match src/**, not test/** -> targetTests falls back to projectTests
          inputs: [{ kind: "glob", pattern: "packages/core/src/**/*.ts" }]
        },
        {
          label: "//packages/notests:build",
          package: "packages/notests",
          rule: "TsBuild",
          cacheable: true,
          dependencies: [],
          inputs: [{ kind: "glob", pattern: "packages/notests/src/**/*.ts" }]
        },
        {
          label: "//packages/consumer:build",
          package: "packages/consumer",
          rule: "Codegen",
          cacheable: true,
          dependencies: [],
          // Declares input outside its own package (sameProjectChanged=false, directInputMatch=true)
          inputs: [{ kind: "file", path: "shared/schema.json" }]
        },
        {
          label: "//packages/explained:check",
          package: "packages/explained",
          rule: "Check",
          cacheable: true,
          dependencies: [],
          inputs: []
        },
        {
          label: "//packages/idle:test",
          package: "packages/idle",
          rule: "Vitest",
          cacheable: true,
          dependencies: [],
          inputs: [{ kind: "glob", pattern: "packages/idle/test/**/*.test.ts" }]
        },
        {
          label: "//packages/uncached-app:test",
          package: "packages/uncached-app",
          rule: "Vitest",
          cacheable: false,
          dependencies: [],
          inputs: [{ kind: "glob", pattern: "packages/uncached-app/test/**/*.test.ts" }]
        },
        {
          label: "//packages/uncached-idle:test",
          package: "packages/uncached-idle",
          rule: "Vitest",
          cacheable: false,
          dependencies: [],
          inputs: [{ kind: "glob", pattern: "packages/uncached-idle/test/**/*.test.ts" }]
        }
      ],
      {
        sources: [{ label: "//packages/explained:check", changes: [] }]
      }
    )

    // Pass 1: code + non-code changes across root, packages/core, packages/notests, shared/schema.json
    const res = analyzeSnapshotImpact({
      changedFiles: [
        "root.ts",
        "package.json",
        "shared/schema.json",
        "packages/core/src/mod.ts",
        "packages/notests/src/lib.ts"
      ],
      candidateLabels: [
        "//:test",
        "//:lint",
        "//packages/core:build",
        "//packages/core:unindexed",
        "//packages/notests:build",
        "//packages/ghost:unindexed",
        "//packages/consumer:build",
        "//packages/explained:check",
        "//packages/idle:test",
        "//packages/uncached-app:test#test/app.test.ts",
        "//packages/uncached-idle:test"
      ],
      graph,
      allFiles: Object.keys(files),
      readBefore: (p) => {
        if (p === "root.ts") return "export const rootVal = 1\n"
        if (p === "package.json") return "{\"name\":\"repo\",\"version\":\"1.0.0\"}\n"
        if (p === "shared/schema.json") return "{\"v\":1}\n"
        if (p === "packages/core/src/mod.ts") return "export const v = 1\n"
        if (p === "packages/notests/src/lib.ts") return "export const n = 1\n"
        return files[p]
      },
      readAfter: (p) => files[p]
    })

    const byTarget = new Map(res.candidates.map((c) => [c.target, c]))

    // Root target with tags & mandatory & non-matching test input falling back to root.test.ts
    const rootTest = byTarget.get("//:test")!
    expect(rootTest.project).toBe(".")
    expect(rootTest.tags).toEqual(["root"])
    expect(rootTest.mandatory).toBe(true)
    expect(rootTest.testCount).toBe(1)
    expect(rootTest.impact?.importReachable).toBe(true)

    // packages/core:build inputs didn't match test file, fell back to projectTests
    const coreBuild = byTarget.get("//packages/core:build")!
    expect(coreBuild.testCount).toBe(1)
    expect(coreBuild.impact?.importReachable).toBe(true)

    // Unindexed targets: one with project tests, one without project tests & without rule
    const coreUnindexed = byTarget.get("//packages/core:unindexed")!
    expect(coreUnindexed.rule).toBeUndefined()
    expect(coreUnindexed.testCount).toBe(1)
    expect(coreUnindexed.impact?.importReachable).toBe(true)

    const ghostUnindexed = byTarget.get("//packages/ghost:unindexed")!
    expect(ghostUnindexed.rule).toBeUndefined()
    expect(ghostUnindexed.testCount).toBe(0)
    expect(ghostUnindexed.impact?.affectedTestFileRatio).toBe(0)
    expect(ghostUnindexed.affectedTestPaths).toBeUndefined()

    // No-test package target gets sameProjectChanged relevantDiffs (project !== ".")
    const noTestsBuild = byTarget.get("//packages/notests:build")!
    expect(noTestsBuild.testCount).toBe(0)
    expect(noTestsBuild.impact?.runtimeBodyChange).toBe(true)

    // External declared input target (sameProjectChanged=false, directInputMatch=true, node.inputs.length > 0)
    const consumerBuild = byTarget.get("//packages/consumer:build")!
    expect(consumerBuild.impact?.directInputMatch).toBe(true)
    expect(consumerBuild.impact?.runtimeBodyChange).toBe(true)

    // Explained target with empty inputs and no tests (sameProjectChanged=false, directInputMatch=true, inputs.length=0)
    const explainedCheck = byTarget.get("//packages/explained:check")!
    expect(explainedCheck.impact?.directInputMatch).toBe(true)
    expect(explainedCheck.impact?.runtimeBodyChange).toBe(false)

    // Idle target with tests skips import walking (exercises shouldWalkImports false & signal.directInputMatch)
    const idleTest = byTarget.get("//packages/idle:test")!
    expect(idleTest.graphDistance).toBe(-1)
    expect(idleTest.impact?.importReachable).toBe(false)
    expect(idleTest.affectedTestPaths).toBeUndefined()

    // Uncached unit target lacks graph edge (signal.graphDistance === -1) but proves import reachability (minImportDist=1)
    const uncachedApp = byTarget.get("//packages/uncached-app:test#test/app.test.ts")!
    expect(uncachedApp.graphDistance).toBe(1)
    expect(uncachedApp.impact?.importReachable).toBe(true)
    expect(uncachedApp.impact?.conservativeSelection).toBe(false)

    // Uncached idle target stays conservative (signal.conservativeSelection && minImportDist < 0)
    const uncachedIdle = byTarget.get("//packages/uncached-idle:test")!
    expect(uncachedIdle.graphDistance).toBe(-1)
    expect(uncachedIdle.impact?.conservativeSelection).toBe(true)

    // Pass 2: non-code changes only (totalChangedExports === 0, root sameProjectChanged with reachedFiles.size === 0,
    // and external unit label with node === undefined + directInputMatch === true)
    const nonCodeRes = analyzeSnapshotImpact({
      changedFiles: ["package.json", "shared/schema.json"],
      candidateLabels: [
        "//:lint",
        "//packages/consumer:build",
        "//packages/ghost:test#//shared/schema.json"
      ],
      graph,
      allFiles: Object.keys(files),
      readBefore: (p) => (p === "package.json" ? "{\"v\":1}\n" : "{\"v\":1}\n"),
      readAfter: (p) => files[p]
    })
    const nonCodeByTarget = new Map(nonCodeRes.candidates.map((c) => [c.target, c]))
    expect(nonCodeByTarget.get("//:lint")?.impact?.symbolOverlapRatio).toBe(0)
    expect(nonCodeByTarget.get("//:lint")?.impact?.runtimeBodyChange).toBe(true)
    expect(nonCodeByTarget.get("//packages/consumer:build")?.impact?.runtimeBodyChange).toBe(true)
    expect(nonCodeByTarget.get("//packages/ghost:test#//shared/schema.json")?.impact?.directInputMatch).toBe(true)
    expect(nonCodeByTarget.get("//packages/ghost:test#//shared/schema.json")?.impact?.runtimeBodyChange).toBe(false)
  })
})

describe("Predictive CI Snapshot edge cases: parsers, real Git fixtures, >1MB index, containment, and per-run isolation", () => {
  it("handles malformed numstat, ls-tree, and workspace package.json manifests", () => {
    expect(parseNumstatZ("10\tonly-one-tab\u000010\t2\t\u0000abc\tdef\tsrc/nonfinite.ts\u0000")).toEqual({
      files: ["src/nonfinite.ts"],
      linesByFile: new Map([["src/nonfinite.ts", 0]])
    })

    expect(
      parseLsTreeZ(
        "no-tab-record\u0000\tleading-tab\u0000100644 blob\tsrc/no-sha.ts\u0000100644 blob \tsrc/empty-sha.ts\u0000100644 blob abc123\t\u0000100644 blob def456\tsrc/ok.ts\u0000"
      )
    ).toEqual(new Map([["src/ok.ts", "def456"]]))

    expect(parseWorkspacePackageManifest("package.json", JSON.stringify({}))).toBeUndefined()
    expect(parseWorkspacePackageManifest("package.json", JSON.stringify({ name: "" }))).toBeUndefined()
    expect(
      parseWorkspacePackageManifest(
        "package.json",
        JSON.stringify({ name: "root-pkg", exports: "./src/entry.ts" })
      )
    ).toEqual({
      name: "root-pkg",
      dir: "",
      mainEntry: "src/entry.ts"
    })
    expect(
      parseWorkspacePackageManifest(
        "packages/x/package.json",
        JSON.stringify({
          name: "@edge/x",
          exports: {
            "./bad-null": null,
            "./bad-arr": ["./a.ts"],
            "./bad-obj": { browser: "./b.ts" },
            "import": "./src/cond.ts",
            ".": "./src/index.ts"
          }
        })
      )
    ).toEqual({
      name: "@edge/x",
      dir: "packages/x",
      mainEntry: "packages/x/src/index.ts"
    })
  })

  it("extracts historical snapshots, handles >1MB target index vs >1MB source files, containment, live budgets, and per-run isolation", () => {
    const repo = temporary("snapshot-edges")
    const rootOnlyRepo = temporary("snapshot-edges-root")
    const emptyGitRepo = temporary("snapshot-edges-empty-git")
    const extraDir = mkdtempSync(join(tmpdir(), "snapshot-edges-extra-"))
    const emptyIdxDir = mkdtempSync(join(tmpdir(), "snapshot-edges-empty-"))
    const nonGitDir = mkdtempSync(join(tmpdir(), "snapshot-edges-nongit-"))
    try {
      git(repo, "init", "-q")
      git(repo, "config", "user.name", "Test")
      git(repo, "config", "user.email", "test@example.com")

      const baseIndex = [
        {
          label: "//packages/a:test",
          package: "packages/a",
          rule: "Vitest",
          cacheable: true,
          tags: ["critical"],
          mandatory: true,
          dependencies: [],
          inputs: [
            { kind: "glob", pattern: "packages/a/src/**/*.ts" },
            { kind: "glob", pattern: "packages/a/test/**/*.test.ts" }
          ]
        },
        {
          label: "//packages/b:check",
          package: "packages/b",
          cacheable: true,
          dependencies: ["//packages/a:test"],
          inputs: [{ kind: "glob", pattern: "packages/b/src/**/*.ts" }]
        }
      ]

      const c1 = commit(repo, "initial workspace with ignored manifests and deletable module", {
        ".smithers/target-index.json": JSON.stringify(baseIndex),
        "packages/a/package.json": JSON.stringify({ name: "@edge/a", exports: "./src/math.ts" }),
        "packages/a/src/math.ts": "export const calc = (x: number): number => x + 1\n",
        "packages/a/src/chain.ts": "import { calc } from './math.ts'\nexport const run = (x: number) => calc(x)\n",
        "packages/a/src/to-delete.ts": "export const doomed = (): number => 1\n",
        "packages/a/test/math.test.ts": "import { run } from '../src/chain.ts'\nexport const ok = run(1)\n",
        "packages/b/package.json": JSON.stringify({ private: true }),
        "packages/b/src/index.ts": "export const b = 1\n",
        "packages/deleted-pkg/package.json": JSON.stringify({ name: "@edge/deleted" }),
        "node_modules/ignored/package.json": JSON.stringify({ name: "@ignored/nm" }),
        "packages/a/fixtures/demo/package.json": JSON.stringify({ name: "@ignored/fixtures" }),
        "packages/a/test/demo/package.json": JSON.stringify({ name: "@ignored/test" })
      })

      // c2 edits math.ts and package.json, and deletes to-delete.ts
      rmSync(join(repo, "packages/a/src/to-delete.ts"))
      const c2 = commit(repo, "update math and delete obsolete module", {
        "packages/a/package.json": JSON.stringify({ name: "@edge/a", version: "1.0.1", exports: "./src/math.ts" }),
        "packages/a/src/math.ts": "export const calc = (x: number): number => x + 2\n"
      })

      // 1. extractSnapshotFromGit without caches, with explicit base & explicit targetIndex
      const explicitSnap = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        base: c1,
        targetIndex: baseIndex
      })
      expect(explicitSnap.commit).toBe(c2)
      expect(explicitSnap.base).toBe(c1)
      expect(explicitSnap.targetIndexSource).toBe("explicit")
      expect(explicitSnap.result.changedFiles).toEqual([
        "packages/a/package.json",
        "packages/a/src/math.ts",
        "packages/a/src/to-delete.ts"
      ])

      // 2. targetIndexPath edge cases: missing file, directory (EISDIR), invalid JSON, blank file, and planDocument
      const badJsonPath = join(extraDir, "bad.json")
      const blankPath = join(extraDir, "blank.json")
      const validIndexPath = join(extraDir, "valid.json")
      writeFileSync(badJsonPath, "{not-valid-json")
      writeFileSync(blankPath, "   \n\t ")
      writeFileSync(validIndexPath, JSON.stringify(baseIndex))
      const dirIndex = baseIndex.map((entry) =>
        entry.label === "//packages/a:test" ? { ...entry, tags: ["critical", "from-dir"] } : entry
      )
      writeFileSync(join(extraDir, `${c2}.json`), JSON.stringify(dirIndex))

      const missingPathSnap = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        targetIndexPath: join(extraDir, "does-not-exist.json")
      })
      expect(missingPathSnap.targetIndexSource).toBe("git-commit")

      const dirPathSnap = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        targetIndexPath: extraDir
      })
      expect(dirPathSnap.targetIndexSource).toBe("git-commit")

      const badJsonSnap = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        targetIndexPath: badJsonPath
      })
      expect(badJsonSnap.targetIndexSource).toBe("git-commit")

      const blankJsonSnap = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        targetIndexPath: blankPath
      })
      expect(blankJsonSnap.targetIndexSource).toBe("git-commit")

      const withPlanSnap = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        targetIndexPath: validIndexPath,
        planDocument: {
          targets: [{ label: "//packages/a:test", tags: ["critical", "planned"] }]
        }
      })
      expect(withPlanSnap.targetIndexSource).toBe("file")
      expect(withPlanSnap.result.candidates.find((c) => c.target === "//packages/a:test")?.tags).toEqual([
        "critical",
        "planned"
      ])

      // 3. Unresolved commit ref (without base and with valid base) exercises git fallback branches with real git
      const missingRef = "0000000000000000000000000000000000000000"
      const badCommitNoBase = extractSnapshotFromGit({ repoRoot: repo, commit: missingRef })
      expect(badCommitNoBase.commit).toBe(missingRef)
      expect(badCommitNoBase.base).toBeUndefined()
      expect(badCommitNoBase.targetIndexSource).toBe("none")
      expect(badCommitNoBase.result.changedFiles).toEqual([])

      const badCommitWithBase = extractSnapshotFromGit({ repoRoot: repo, commit: missingRef, base: c1 })
      expect(badCommitWithBase.commit).toBe(missingRef)
      expect(badCommitWithBase.base).toBe(c1)
      expect(badCommitWithBase.result.changedFiles).toEqual([])

      // 4. Warm vs cold small budget via extractSnapshotFromGit caches
      const replayCaches = createSnapshotCaches()
      const coldSmall = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        caches: replayCaches,
        maxFilesToParse: 1
      })
      expect(coldSmall.result.parsedFilesCount).toBe(1)
      expect(coldSmall.result.candidates.find((c) => c.target === "//packages/a:test")?.impact?.importReachable).toBe(
        false
      )

      const coldFull = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        caches: replayCaches,
        maxFilesToParse: 10
      })
      expect(coldFull.result.parsedFilesCount).toBe(1) // chain.ts parsed; math.test.ts already cached from coldSmall
      expect(coldFull.result.candidates.find((c) => c.target === "//packages/a:test")?.impact?.importReachable).toBe(
        true
      )

      const warmSmall = extractSnapshotFromGit({
        repoRoot: repo,
        commit: c2,
        caches: replayCaches,
        maxFilesToParse: 1
      })
      expect(warmSmall.result.parsedFilesCount).toBe(0)
      expect(warmSmall.result.candidates.find((c) => c.target === "//packages/a:test")?.impact?.importReachable).toBe(
        false
      )

      // 5. >1MB target index in live checkout IS read (MAX_GIT_BUFFER=64MB), while >1MB source file,
      //    outside symlink, directory path, and deleted tracked package.json are safely skipped
      const paddedTargets = [
        ...baseIndex,
        ...Array.from({ length: 2200 }, (_, idx) => ({
          label: `//packages/big-${idx}:test`,
          package: `packages/big-${idx}`,
          rule: "Vitest",
          cacheable: true,
          dependencies: idx === 0 ? ["//packages/a:test"] : [],
          inputs: [
            {
              kind: "glob",
              pattern: `packages/big-${idx}/src/${"segment-".repeat(40)}**/*.ts`
            }
          ]
        }))
      ]
      const largeIndexJson = JSON.stringify(paddedTargets)
      expect(Buffer.byteLength(largeIndexJson, "utf8")).toBeGreaterThan(1024 * 1024)
      mkdirSync(join(repo, ".smithers"), { recursive: true })
      writeFileSync(join(repo, ".smithers/target-index.json"), largeIndexJson)

      const outsideFile = join(extraDir, "outside.ts")
      writeFileSync(outsideFile, "export const secret = 1\n")
      symlinkSync(outsideFile, join(repo, "packages/a/src/escape-link.ts"))
      writeFileSync(join(repo, "packages/a/src/huge.ts"), `export const big = "${"x".repeat(1024 * 1024 + 64)}"\n`)
      rmSync(join(repo, "packages/deleted-pkg/package.json"))

      // Default base omitted -> HEAD~1..HEAD; includes package.json in changedFiles to hit live afterCache
      const liveDefaultBase = extractLiveSnapshot({
        repoRoot: repo,
        changedFiles: [
          "packages/a/package.json",
          "packages/a/src/math.ts",
          "packages/a/src/escape-link.ts",
          "packages/a/src/huge.ts",
          "packages/a"
        ],
        candidateLabels: ["//packages/a:test", "//packages/big-0:test"]
      })
      const liveA = liveDefaultBase.candidates.find((c) => c.target === "//packages/a:test")!
      const liveBig0 = liveDefaultBase.candidates.find((c) => c.target === "//packages/big-0:test")!
      expect(liveA.rule).toBe("Vitest")
      expect(liveA.tags).toEqual(["critical"])
      expect(liveA.mandatory).toBe(true)
      expect(liveA.impact?.importReachable).toBe(true)
      expect(liveBig0.graphDistance).toBe(1) // proves >1MB target-index.json was loaded!

      // Escaped symlink and >1MB regular file had readAfter === undefined (treated as deleted/unreadable, never leaked)
      const escapeDiff = liveDefaultBase.fileDiffs.find((d) => d.path === "packages/a/src/escape-link.ts")!
      expect(escapeDiff.changedExportNames).toEqual([])
      const hugeDiff = liveDefaultBase.fileDiffs.find((d) => d.path === "packages/a/src/huge.ts")!
      expect(hugeDiff.changedExportNames).toEqual([])

      // 6. Live snapshot fail-closed checks: non-git directory, invalid explicit base,
      //    empty git repo (0 commits), and root-commit-only repo (allowed when base omitted)
      expect(() =>
        extractLiveSnapshot({
          repoRoot: nonGitDir,
          changedFiles: ["missing.ts"],
          candidateLabels: ["//packages/a:test"]
        })
      ).toThrow("Could not list workspace files.")

      expect(() =>
        extractLiveSnapshot({
          repoRoot: repo,
          base: "nonexistent-ref-00000000",
          changedFiles: ["packages/a/src/math.ts"],
          candidateLabels: ["//packages/a:test"]
        })
      ).toThrow("Could not read the workspace diff.")

      git(emptyGitRepo, "init", "-q")
      expect(() =>
        extractLiveSnapshot({
          repoRoot: emptyGitRepo,
          changedFiles: ["a.ts"],
          candidateLabels: ["//:test"]
        })
      ).toThrow("Could not read the workspace diff.")

      git(rootOnlyRepo, "init", "-q")
      git(rootOnlyRepo, "config", "user.name", "Test")
      git(rootOnlyRepo, "config", "user.email", "test@example.com")
      commit(rootOnlyRepo, "only root commit", {
        "src/a.ts": "export const a = 1\n"
      })
      const rootOnlyLive = extractLiveSnapshot({
        repoRoot: rootOnlyRepo,
        changedFiles: ["src/a.ts"],
        candidateLabels: ["//:test"]
      })
      expect(rootOnlyLive.changedFiles).toEqual(["src/a.ts"])
      expect(rootOnlyLive.candidates).toHaveLength(1)

      // 7. Live snapshot with >64 changed files throws inspection budget error
      const tooManyFiles = Array.from({ length: 65 }, (_, idx) => `packages/a/src/f${idx}.ts`)
      expect(() =>
        extractLiveSnapshot({
          repoRoot: repo,
          base: "HEAD",
          changedFiles: tooManyFiles,
          candidateLabels: ["//packages/a:test"]
        })
      ).toThrow("Live diff exceeds the predictive inspection budget.")

      // 8. enrichObservationsFromGit: same-run grouping (list.push), per-run isolation,
      //    baseCommit verification (valid & unresolved), existing impact preservation,
      //    rule/tags/mandatory preservation vs backfill, and targetIndexDir hit / empty / omitted paths
      const t0 = 1_700_000_000_000
      const preservedImpact = {
        directInputMatch: false,
        affectedInputRatio: 0,
        conservativeSelection: false,
        importReachable: false,
        importDistance: -1,
        symbolOverlapRatio: 0,
        affectedTestFiles: 0,
        affectedTestFileRatio: 0,
        exportedSignatureChange: false,
        runtimeBodyChange: false,
        typeOnlyChange: false,
        commentOnlyChange: false,
        hasOpenImport: false,
        unitGranularity: false
      }
      const obs: Array<PredictiveObservation> = [
        // Run 1: two targets sharing the same (commit, baseCommit, runId, at, sortedFiles) -> grouped together
        {
          commit: c2,
          baseCommit: c1,
          runId: "run-1",
          at: t0,
          target: "//packages/a:test",
          project: "packages/a",
          files: ["packages/a/src/math.ts", "packages/a/package.json"],
          attempts: [false],
          failed: true,
          flaky: false,
          durationMs: 1000,
          graphDistance: -1
        },
        {
          commit: c2,
          baseCommit: c1,
          runId: "run-1",
          at: t0,
          target: "//packages/b:check",
          project: "packages/b",
          files: ["packages/a/package.json", "packages/a/src/math.ts"],
          attempts: [true],
          failed: false,
          flaky: false,
          durationMs: 500,
          graphDistance: -1
        },
        // Run 2 on the SAME commit with a different runId and different files + pre-set rule/tags/mandatory
        {
          commit: c2,
          runId: "run-2",
          at: t0 + 1000,
          target: "//packages/a:test",
          project: "packages/a",
          files: ["packages/b/src/index.ts"],
          attempts: [true],
          failed: false,
          flaky: false,
          durationMs: 800,
          graphDistance: -1,
          rule: "CustomRule",
          tags: ["override"],
          mandatory: false
        },
        // Run 3 with pre-populated live impact must be preserved verbatim (not overwritten)
        {
          commit: c2,
          runId: "run-3-live",
          at: t0 + 2000,
          target: "//packages/a:test",
          project: "packages/a",
          files: ["packages/a/src/math.ts"],
          attempts: [true],
          failed: false,
          flaky: false,
          durationMs: 700,
          graphDistance: 7,
          impact: preservedImpact
        },
        // Run 4 with unresolvable baseCommit is marked unresolved and left untouched
        {
          commit: c2,
          baseCommit: "deadbeef00000000000000000000000000000000",
          runId: "run-4-bad-base",
          at: t0 + 3000,
          target: "//packages/a:test",
          project: "packages/a",
          files: ["packages/a/src/math.ts"],
          attempts: [true],
          failed: false,
          flaky: false,
          durationMs: 600,
          graphDistance: -1
        }
      ]

      // Full-SHA match in extraDir
      const enrichedFromDir = enrichObservationsFromGit(obs, {
        repoRoot: repo,
        targetIndexDir: extraDir
      })
      expect(enrichedFromDir.commitsTotal).toBe(2)
      expect(enrichedFromDir.commitsEnriched).toBe(1)
      expect(enrichedFromDir.commitsUnresolved).toBe(1)
      const r1A = enrichedFromDir.observations[0]!
      const r1B = enrichedFromDir.observations[1]!
      const r2A = enrichedFromDir.observations[2]!
      const r3Live = enrichedFromDir.observations[3]!
      const r4BadBase = enrichedFromDir.observations[4]!

      // Run 1 backfills rule, tags (from targetIndexDir), mandatory for //packages/a:test
      // and leaves them absent on //packages/b:check
      expect(r1A.graphDistance).toBe(0)
      expect(r1A.rule).toBe("Vitest")
      expect(r1A.tags).toEqual(["critical", "from-dir"])
      expect(r1A.mandatory).toBe(true)
      expect(r1A.impact?.importReachable).toBe(true)
      expect(r1B.graphDistance).toBe(1)
      expect(r1B.rule).toBeUndefined()
      expect(r1B.tags).toBeUndefined()
      expect(r1B.mandatory).toBeUndefined()

      // Per-run isolation: Run 2 on the same commit must NOT inherit Run 1's math.ts diff,
      // and must preserve its own explicit rule/tags/mandatory
      expect(r2A.files).toEqual(["packages/b/src/index.ts"])
      expect(r2A.graphDistance).toBe(-1)
      expect(r2A.impact?.importReachable).toBe(false)
      expect(r2A.rule).toBe("CustomRule")
      expect(r2A.tags).toEqual(["override"])
      expect(r2A.mandatory).toBe(false)

      // Pre-populated live impact is preserved unmodified; bad baseCommit is left untouched
      expect(r3Live.graphDistance).toBe(7)
      expect(r3Live.impact).toEqual(preservedImpact)
      expect(r4BadBase.graphDistance).toBe(-1)
      expect(r4BadBase.impact).toBeUndefined()

      // Empty targetIndexDir misses file lookup and falls back to git-commit index
      const enrichedEmptyDir = enrichObservationsFromGit([obs[0]!], {
        repoRoot: repo,
        targetIndexDir: emptyIdxDir
      })
      expect(enrichedEmptyDir.observations[0]?.graphDistance).toBe(0)
      expect(enrichedEmptyDir.observations[0]?.tags).toEqual(["critical"])

      // Omitted targetIndexDir falls back to git-commit index
      const enrichedNoDir = enrichObservationsFromGit([obs[0]!], {
        repoRoot: repo
      })
      expect(enrichedNoDir.observations[0]?.graphDistance).toBe(0)
      expect(enrichedNoDir.observations[0]?.tags).toEqual(["critical"])
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(rootOnlyRepo, { recursive: true, force: true })
      rmSync(emptyGitRepo, { recursive: true, force: true })
      rmSync(extraDir, { recursive: true, force: true })
      rmSync(emptyIdxDir, { recursive: true, force: true })
      rmSync(nonGitDir, { recursive: true, force: true })
    }
  })
})
