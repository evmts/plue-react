import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  analyzeModuleSyntax,
  type ModuleDependencySyntax,
  type ModuleSyntax,
  parseTargetGraph,
  resolveModuleEdges,
  type WorkspacePackageEntry
} from "../../src/predictive/Impact.ts"
import {
  type CachedResolvedModuleEdges,
  computeResolutionFingerprint,
  contentFingerprint,
  createSnapshotCaches,
  extractLiveSnapshot,
  extractSnapshotFromGit,
  type GitRunner,
  LIVE_DEPENDENCY_ANALYZER_VERSION,
  LIVE_DEPENDENCY_CACHE_FILENAME,
  LIVE_DEPENDENCY_CACHE_SCHEMA_VERSION,
  type LiveDependencyCacheData,
  loadLiveDependencyCache,
  pruneLiveDependencyCache,
  resolveDefaultLiveCachePath,
  saveLiveDependencyCache,
  type SnapshotCaches,
  validateLiveDependencyCache
} from "../../src/predictive/Snapshot.ts"
import { commit, git, temporary } from "../native/repo.ts"

const initTestRepo = (prefix: string): string => {
  const repo = temporary(prefix)
  git(repo, "init", "-q")
  git(repo, "config", "user.name", "Test")
  git(repo, "config", "user.email", "test@example.com")
  return repo
}

const makeWorkspaceFixture = (repo: string): { readonly base: string; readonly tip: string } => {
  const targetIndex = [
    {
      label: "//packages/core:test",
      package: "packages/core",
      rule: "Vitest",
      cacheable: true,
      dependencies: [],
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
      dependencies: ["//packages/core:test"],
      inputs: [
        { kind: "glob", pattern: "packages/app/src/**/*.ts" },
        { kind: "glob", pattern: "packages/app/test/**/*.test.ts" }
      ]
    }
  ]

  const base = commit(repo, "base workspace", {
    ".smithers/target-index.json": JSON.stringify(targetIndex),
    "assets/secret.csv": "TOP_SECRET_FIXTURE_TOKEN_V1\n",
    "package.json": JSON.stringify({ private: true, description: "ROOT_PRIVATE_DESCRIPTION" }),
    "packages/core/package.json": JSON.stringify({
      name: "@acme/core",
      version: "1.0.0",
      description: "PRIVATE_MANIFEST_DESCRIPTION",
      scripts: { deploy: "echo PRIVATE_DEPLOY_TOKEN" },
      exports: { ".": "./src/index.ts", "./alt": "./src/alt.ts" }
    }),
    "packages/core/src/math.ts": [
      "export function calc(x: number): number {",
      "  const hidden = \"TOP_SECRET_SOURCE_BODY_LITERAL\"",
      "  return x + hidden.length",
      "}"
    ].join("\n"),
    "packages/core/src/alt.ts": "export const altCalc = (x: number): number => x * 2\n",
    "packages/core/src/chain.ts": [
      "import { calc } from \"./math.ts\"",
      "export const runChain = (x: number): number => {",
      "  const secretImpl = \"PRIVATE_CHAIN_IMPL_SECRET\"",
      "  return calc(x) + secretImpl.length",
      "}"
    ].join("\n"),
    "packages/core/src/index.ts": "export { runChain } from \"./chain.ts\"\n",
    "packages/core/test/core.test.ts": [
      "import { runChain } from \"../src/chain.ts\"",
      "export const ok = runChain(1)"
    ].join("\n"),
    "packages/core/test/idle.test.ts": "export const idle = true\n",
    "packages/app/package.json": JSON.stringify({ name: "@acme/app", exports: "./src/index.ts" }),
    "packages/app/src/index.ts": "import { runChain } from \"@acme/core\"\nexport const appRun = () => runChain(2)\n",
    "packages/app/test/app.test.ts": "import { appRun } from \"../src/index.ts\"\nexport const ok = appRun()\n"
  })

  const tip = commit(repo, "edit math leaf", {
    "packages/core/src/math.ts": [
      "export function calc(x: number): number {",
      "  const hidden = \"TOP_SECRET_SOURCE_BODY_LITERAL\"",
      "  return x + hidden.length + 1",
      "}"
    ].join("\n")
  })

  return { base, tip }
}

describe("Persistent live dependency cache primitives, validation, persistence and pruning", () => {
  it("resolves and merges module edges cleanly across duplicate imports, references and open imports", () => {
    const fileSet = new Set([
      "packages/a/src/target.ts",
      "packages/a/src/other.ts",
      "packages/a/src/mod.ts",
      "packages/a/data/file.json"
    ])
    const packages = new Map<string, WorkspacePackageEntry>([
      ["@acme/a", { name: "@acme/a", dir: "packages/a", mainEntry: "packages/a/src/target.ts" }]
    ])

    const source = [
      "import { alpha } from \"./target.ts\"",
      "import { beta } from \"./target.ts\"",
      "import * as All from \"./other.ts\"",
      "import { gamma } from \"./other.ts\"",
      "import { delta } from \"./other.ts\"",
      "import * as Upgrade from \"@acme/a\"",
      "import { describe } from \"vitest\"",
      "import \"./missing.ts\"",
      "import \"#internal/mod\"",
      "const cwdRead = readFileSync(\"assets/input.csv\")",
      "const dirRef = readdirSync(join(import.meta.dir, \"../fixtures\"))",
      "const escapeRef = new URL(\"../../../../escape.txt\", import.meta.url)",
      "const okRef = new URL(\"../data/file.json\", import.meta.url)",
      "const dyn = import(dynamicName)",
      "export const keep = [alpha, beta, All, gamma, delta, Upgrade, describe, cwdRead, dirRef, escapeRef, okRef, dyn]"
    ].join("\n")

    const syn = analyzeModuleSyntax(source)
    const resolved = resolveModuleEdges("packages/a/src/mod.ts", syn, fileSet, packages)

    expect(resolved.hasOpenImport).toBe(true)
    expect(resolved.cwdRefs).toEqual(["assets/input.csv"])
    expect(resolved.directoryRefs).toEqual(["packages/a/fixtures"])

    const byTarget = new Map(resolved.edges.map((edge) => [edge.target, edge]))
    // Upgraded from named imports (alpha, beta) to anyExport via @acme/a namespace without member access
    expect(byTarget.get("packages/a/src/target.ts")).toEqual({
      target: "packages/a/src/target.ts",
      anyExport: true,
      names: []
    })
    // Started as anyExport (* as All), subsequent named imports preserve anyExport: true
    expect(byTarget.get("packages/a/src/other.ts")).toEqual({
      target: "packages/a/src/other.ts",
      anyExport: true,
      names: []
    })
    expect(byTarget.get("packages/a/data/file.json")).toEqual({
      target: "packages/a/data/file.json",
      anyExport: false,
      names: []
    })

    // Named-only duplicate imports merge their sorted symbol names without setting anyExport
    const namedOnly = analyzeModuleSyntax("import { b } from \"./target.ts\"\nimport { a } from \"./target.ts\"\n")
    const mergedNamed = resolveModuleEdges("packages/a/src/mod.ts", namedOnly, fileSet, packages)
    expect(mergedNamed.hasOpenImport).toBe(false)
    expect(mergedNamed.edges).toEqual([{ target: "packages/a/src/target.ts", anyExport: false, names: ["a", "b"] }])
  })

  it("fingerprints live contents and the resolution context", () => {
    expect(contentFingerprint("abc")).toBe(contentFingerprint("abc"))
    expect(contentFingerprint("abc")).not.toBe(contentFingerprint("abd"))

    const pkgWithSub = new Map<string, WorkspacePackageEntry>([
      [
        "@acme/a",
        {
          name: "@acme/a",
          dir: "packages/a",
          mainEntry: "packages/a/src/index.ts",
          subpathEntries: { "./sub": "packages/a/src/sub.ts", "./z": "packages/a/src/z.ts" }
        }
      ],
      ["plain", { name: "plain", dir: "packages/plain" }]
    ])
    const pkgReordered = new Map<string, WorkspacePackageEntry>([
      ["plain", { name: "plain", dir: "packages/plain" }],
      [
        "@acme/a",
        {
          name: "@acme/a",
          dir: "packages/a",
          mainEntry: "packages/a/src/index.ts",
          subpathEntries: { "./z": "packages/a/src/z.ts", "./sub": "packages/a/src/sub.ts" }
        }
      ]
    ])
    const fp1 = computeResolutionFingerprint(new Set(["b.ts", "a.ts"]), pkgWithSub)
    const fp2 = computeResolutionFingerprint(new Set(["a.ts", "b.ts"]), pkgReordered)
    const fp3 = computeResolutionFingerprint(new Set(["a.ts", "b.ts", "c.ts"]), pkgWithSub)
    expect(fp1).toBe(fp2)
    expect(fp1).not.toBe(fp3)
    const signature = (subpathEntries: Record<string, string>) =>
      computeResolutionFingerprint(
        new Set(["baz.ts", "bar=baz.ts"]),
        new Map([["demo", { name: "demo", dir: "", subpathEntries }]])
      )
    expect(signature({ "./foo=bar": "baz.ts" })).not.toBe(signature({ "./foo": "bar=baz.ts" }))
  })

  it("strictly validates cache schemas, rejects stale or corrupt inputs and handles filesystem failures safely", () => {
    const dir = mkdtempSync(join(tmpdir(), "live-dep-cache-unit-"))
    try {
      expect(resolveDefaultLiveCachePath(dir, () => undefined)).toBeUndefined()
      expect(resolveDefaultLiveCachePath(dir, () => "   \n")).toBeUndefined()
      expect(resolveDefaultLiveCachePath(dir, () => join(dir, ".git") + "\n")).toBe(
        join(dir, ".git", "smithers-ci", "predictive", LIVE_DEPENDENCY_CACHE_FILENAME)
      )

      const validData: LiveDependencyCacheData = {
        schemaVersion: LIVE_DEPENDENCY_CACHE_SCHEMA_VERSION,
        analyzerVersion: LIVE_DEPENDENCY_ANALYZER_VERSION,
        resolutionFingerprint: "res-fp-1",
        syntaxByFingerprint: new Map<string, ModuleDependencySyntax>([
          [
            "git:aaa",
            {
              hasOpenImport: false,
              imports: [
                {
                  specifier: "./a.ts",
                  form: "import",
                  typeOnly: false,
                  dynamic: false,
                  names: ["a"],
                  namespaceOrDefault: false
                },
                {
                  specifier: "./b.ts",
                  form: "export",
                  typeOnly: true,
                  dynamic: false,
                  names: ["B"],
                  namespaceOrDefault: false
                },
                {
                  specifier: "./c.cjs",
                  form: "require",
                  typeOnly: false,
                  dynamic: false,
                  names: [],
                  namespaceOrDefault: true
                },
                {
                  specifier: "./d.ts",
                  form: "dynamic-import",
                  typeOnly: false,
                  dynamic: false,
                  names: [],
                  namespaceOrDefault: true
                },
                {
                  specifier: "./e.json",
                  form: "reference",
                  typeOnly: false,
                  dynamic: false,
                  names: [],
                  namespaceOrDefault: false
                }
              ]
            }
          ]
        ]),
        manifestsByKey: new Map<string, WorkspacePackageEntry | undefined>([
          [
            "packages/a/package.json\u0000git:m1",
            {
              name: "@acme/a",
              dir: "packages/a",
              mainEntry: "packages/a/src/index.ts",
              subpathEntries: { "./sub": "packages/a/src/sub.ts" }
            }
          ],
          ["packages/b/package.json\u0000git:m2", { name: "@acme/b", dir: "packages/b" }],
          ["package.json\u0000git:m3", undefined]
        ]),
        edgesByPath: new Map<string, CachedResolvedModuleEdges>([
          [
            "packages/a/test/a.test.ts",
            {
              fingerprint: "git:aaa",
              resolved: {
                hasOpenImport: false,
                edges: [{ target: "packages/a/src/a.ts", anyExport: false, names: ["a"] }],
                directoryRefs: ["packages/a/fixtures"],
                cwdRefs: ["assets/x.csv"]
              }
            }
          ]
        ])
      }

      const cacheFile = join(dir, "nested", LIVE_DEPENDENCY_CACHE_FILENAME)
      expect(loadLiveDependencyCache(cacheFile)).toEqual({ status: "miss" })
      expect(saveLiveDependencyCache(cacheFile, validData)).toBe(true)
      const reloaded = loadLiveDependencyCache(cacheFile)
      expect(reloaded.status).toBe("hit")
      if (reloaded.status === "hit") {
        expect(reloaded.data.resolutionFingerprint).toBe("res-fp-1")
        expect(reloaded.data.syntaxByFingerprint.get("git:aaa")?.imports).toHaveLength(5)
        expect(reloaded.data.manifestsByKey.get("packages/b/package.json\u0000git:m2")).toEqual({
          name: "@acme/b",
          dir: "packages/b"
        })
        expect(reloaded.data.manifestsByKey.has("package.json\u0000git:m3")).toBe(true)
        expect(reloaded.data.manifestsByKey.get("package.json\u0000git:m3")).toBeUndefined()
      }

      // Symlink, directory, oversized file, invalid JSON, and ENOTDIR are all rejected as corrupt
      const linkPath = join(dir, "cache-link.json")
      symlinkSync(cacheFile, linkPath)
      expect(loadLiveDependencyCache(linkPath)).toEqual({ status: "corrupt" })
      expect(loadLiveDependencyCache(dirname(cacheFile))).toEqual({ status: "corrupt" })
      expect(loadLiveDependencyCache(cacheFile, 16)).toEqual({ status: "corrupt" })

      const badJsonFile = join(dir, "bad.json")
      writeFileSync(badJsonFile, "{truncated")
      expect(loadLiveDependencyCache(badJsonFile)).toEqual({ status: "corrupt" })

      const regularFileAsDir = join(dir, "not-a-dir")
      writeFileSync(regularFileAsDir, "x")
      expect(loadLiveDependencyCache(join(regularFileAsDir, "cache.json"))).toEqual({ status: "corrupt" })
      expect(saveLiveDependencyCache(join(regularFileAsDir, "cache.json"), validData)).toBe(false)

      // Rename failure (destination is an existing directory) cleans up its temporary file without throwing
      const existingDirTarget = join(dir, "dir-as-target")
      mkdirSync(existingDirTarget)
      expect(saveLiveDependencyCache(existingDirTarget, validData)).toBe(false)
      expect(readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false)

      // Validation edge cases: stale versions and every corrupt shape
      const baseValid = JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, unknown>
      expect(validateLiveDependencyCache(null)).toEqual({ status: "corrupt" })
      expect(validateLiveDependencyCache([])).toEqual({ status: "corrupt" })
      expect(validateLiveDependencyCache("str")).toEqual({ status: "corrupt" })
      expect(validateLiveDependencyCache({ ...baseValid, schemaVersion: "1" })).toEqual({ status: "corrupt" })
      expect(validateLiveDependencyCache({ ...baseValid, analyzerVersion: 1 })).toEqual({ status: "corrupt" })
      expect(validateLiveDependencyCache({ ...baseValid, schemaVersion: 999 })).toEqual({ status: "stale-schema" })
      expect(validateLiveDependencyCache({ ...baseValid, analyzerVersion: "impact-v0" })).toEqual({
        status: "stale-schema"
      })

      const protoObj = JSON.parse("{\"__proto__\":{}}") as unknown
      const corruptCases: Array<unknown> = [
        { ...baseValid, resolutionFingerprint: 42 },
        { ...baseValid, syntaxByFingerprint: [] },
        { ...baseValid, manifestsByKey: null },
        { ...baseValid, edgesByPath: "bad" },
        { ...baseValid, syntaxByFingerprint: { "": { hasOpenImport: false, imports: [] } } },
        { ...baseValid, syntaxByFingerprint: protoObj },
        { ...baseValid, syntaxByFingerprint: { "git:x": "not-obj" } },
        { ...baseValid, syntaxByFingerprint: { "git:x": { hasOpenImport: "no", imports: [] } } },
        { ...baseValid, syntaxByFingerprint: { "git:x": { hasOpenImport: false, imports: "bad" } } },
        { ...baseValid, syntaxByFingerprint: { "git:x": { hasOpenImport: false, imports: ["bad"] } } },
        {
          ...baseValid,
          syntaxByFingerprint: {
            "git:x": {
              hasOpenImport: false,
              imports: [{
                specifier: "./a",
                form: "bogus",
                typeOnly: false,
                dynamic: false,
                names: [],
                namespaceOrDefault: false
              }]
            }
          }
        },
        {
          ...baseValid,
          syntaxByFingerprint: {
            "git:x": {
              hasOpenImport: false,
              imports: [{
                specifier: 1,
                form: "import",
                typeOnly: false,
                dynamic: false,
                names: [],
                namespaceOrDefault: false
              }]
            }
          }
        },
        {
          ...baseValid,
          syntaxByFingerprint: {
            "git:x": {
              hasOpenImport: false,
              imports: [{
                specifier: "./a",
                form: "import",
                typeOnly: 0,
                dynamic: false,
                names: [],
                namespaceOrDefault: false
              }]
            }
          }
        },
        {
          ...baseValid,
          syntaxByFingerprint: {
            "git:x": {
              hasOpenImport: false,
              imports: [{
                specifier: "./a",
                form: "import",
                typeOnly: false,
                dynamic: 0,
                names: [],
                namespaceOrDefault: false
              }]
            }
          }
        },
        {
          ...baseValid,
          syntaxByFingerprint: {
            "git:x": {
              hasOpenImport: false,
              imports: [{
                specifier: "./a",
                form: "import",
                typeOnly: false,
                dynamic: false,
                names: [],
                namespaceOrDefault: 0
              }]
            }
          }
        },
        {
          ...baseValid,
          syntaxByFingerprint: {
            "git:x": {
              hasOpenImport: false,
              imports: [{
                specifier: "./a",
                form: "import",
                typeOnly: false,
                dynamic: false,
                names: [123],
                namespaceOrDefault: false
              }]
            }
          }
        },
        { ...baseValid, manifestsByKey: { "": null } },
        { ...baseValid, manifestsByKey: protoObj },
        { ...baseValid, manifestsByKey: { "k": 123 } },
        { ...baseValid, manifestsByKey: { "k": { name: "", dir: "a" } } },
        { ...baseValid, manifestsByKey: { "k": { name: "a", dir: 42 } } },
        { ...baseValid, manifestsByKey: { "k": { name: "a", dir: "a", mainEntry: 42 } } },
        { ...baseValid, manifestsByKey: { "k": { name: "a", dir: "a", subpathEntries: [] } } },
        {
          ...baseValid,
          manifestsByKey: {
            "k": { name: "a", dir: "a", subpathEntries: JSON.parse("{\"__proto__\":\"x\"}") }
          }
        },
        { ...baseValid, manifestsByKey: { "k": { name: "a", dir: "a", subpathEntries: { "./s": 123 } } } },
        { ...baseValid, edgesByPath: { "": {} } },
        { ...baseValid, edgesByPath: protoObj },
        { ...baseValid, edgesByPath: { "a.ts": "bad" } },
        {
          ...baseValid,
          edgesByPath: {
            "a.ts": { fingerprint: "", hasOpenImport: false, edges: [], directoryRefs: [], cwdRefs: [] }
          }
        },
        {
          ...baseValid,
          edgesByPath: {
            "a.ts": { fingerprint: "git:1", hasOpenImport: "no", edges: [], directoryRefs: [], cwdRefs: [] }
          }
        },
        {
          ...baseValid,
          edgesByPath: {
            "a.ts": { fingerprint: "git:1", hasOpenImport: false, edges: "bad", directoryRefs: [], cwdRefs: [] }
          }
        },
        {
          ...baseValid,
          edgesByPath: {
            "a.ts": { fingerprint: "git:1", hasOpenImport: false, edges: [], directoryRefs: [1], cwdRefs: [] }
          }
        },
        {
          ...baseValid,
          edgesByPath: {
            "a.ts": { fingerprint: "git:1", hasOpenImport: false, edges: [], directoryRefs: [], cwdRefs: "bad" }
          }
        },
        {
          ...baseValid,
          edgesByPath: {
            "a.ts": { fingerprint: "git:1", hasOpenImport: false, edges: ["bad"], directoryRefs: [], cwdRefs: [] }
          }
        },
        {
          ...baseValid,
          edgesByPath: {
            "a.ts": {
              fingerprint: "git:1",
              hasOpenImport: false,
              edges: [{ target: "", anyExport: false, names: [] }],
              directoryRefs: [],
              cwdRefs: []
            }
          }
        },
        {
          ...baseValid,
          edgesByPath: {
            "a.ts": {
              fingerprint: "git:1",
              hasOpenImport: false,
              edges: [{ target: "b.ts", anyExport: "no", names: [] }],
              directoryRefs: [],
              cwdRefs: []
            }
          }
        },
        {
          ...baseValid,
          edgesByPath: {
            "a.ts": {
              fingerprint: "git:1",
              hasOpenImport: false,
              edges: [{ target: "b.ts", anyExport: false, names: [1] }],
              directoryRefs: [],
              cwdRefs: []
            }
          }
        }
      ]
      for (const bad of corruptCases) {
        expect(validateLiveDependencyCache(bad)).toEqual({ status: "corrupt" })
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("prunes deleted, stale, dirty and over-capacity entries deterministically", () => {
    const emptyResolved = { hasOpenImport: false, edges: [], directoryRefs: [], cwdRefs: [] }
    const emptySyn: ModuleDependencySyntax = { hasOpenImport: false, imports: [] }

    const edgesByPath = new Map<string, CachedResolvedModuleEdges>([
      ["clean-keep.ts", { fingerprint: "git:clean1", resolved: emptyResolved }],
      ["clean-stale.ts", { fingerprint: "sha256:old-dirty", resolved: emptyResolved }],
      ["live-keep.ts", { fingerprint: "sha256:live1", resolved: emptyResolved }],
      ["live-unreadable.ts", { fingerprint: "sha256:gone", resolved: emptyResolved }],
      ["unconsulted-untracked.ts", { fingerprint: "sha256:untracked1", resolved: emptyResolved }],
      ["unconsulted-dirty.ts", { fingerprint: "git:old-tracked", resolved: emptyResolved }],
      ["deleted.ts", { fingerprint: "git:deleted", resolved: emptyResolved }]
    ])

    const syntaxByFingerprint = new Map<string, ModuleDependencySyntax>([
      ["git:clean1", emptySyn],
      ["sha256:used-only", emptySyn],
      ["sha256:untracked1", emptySyn],
      ["sha256:stale-orphan", emptySyn]
    ])

    const manifestsByKey = new Map<string, WorkspacePackageEntry | undefined>([
      ["a/package.json\u0000git:m1", { name: "a", dir: "a" }],
      ["old/package.json\u0000git:m2", { name: "old", dir: "old" }]
    ])

    const res = pruneLiveDependencyCache({
      resolutionFingerprint: "rfp",
      fileSet: new Set([
        "clean-keep.ts",
        "clean-stale.ts",
        "live-keep.ts",
        "live-unreadable.ts",
        "unconsulted-untracked.ts",
        "unconsulted-dirty.ts"
      ]),
      fileFingerprints: new Map<string, string | undefined>([
        ["clean-keep.ts", "git:clean1"],
        ["clean-stale.ts", "sha256:new"],
        ["live-keep.ts", "sha256:live1"],
        ["live-unreadable.ts", undefined]
      ]),
      usedFingerprints: new Set(["sha256:used-only"]),
      activeManifestKeys: new Set(["a/package.json\u0000git:m1"]),
      syntaxByFingerprint,
      manifestsByKey,
      edgesByPath
    })

    expect(res.pruned).toBe(true)
    expect([...res.data.edgesByPath.keys()]).toEqual(["clean-keep.ts", "live-keep.ts"])
    expect([...res.data.syntaxByFingerprint.keys()]).toEqual(["git:clean1", "sha256:used-only"])
    expect([...res.data.manifestsByKey.keys()]).toEqual(["a/package.json\u0000git:m1"])

    // Enforces explicit maxEntries cap across edges, syntax and manifests
    const capped = pruneLiveDependencyCache({
      resolutionFingerprint: "rfp",
      fileSet: new Set(["a.ts", "b.ts"]),
      fileFingerprints: new Map([["a.ts", "git:s1"], ["b.ts", "git:s2"]]),
      usedFingerprints: new Set(),
      activeManifestKeys: new Set(["m1", "m2"]),
      syntaxByFingerprint: new Map([
        ["git:s1", emptySyn],
        ["git:s2", emptySyn]
      ]),
      manifestsByKey: new Map([
        ["m1", { name: "m1", dir: "m1" }],
        ["m2", { name: "m2", dir: "m2" }]
      ]),
      edgesByPath: new Map([
        ["a.ts", { fingerprint: "git:s1", resolved: emptyResolved }],
        ["b.ts", { fingerprint: "git:s2", resolved: emptyResolved }]
      ]),
      maxEntries: 1
    })
    expect(capped.pruned).toBe(true)
    expect(capped.data.edgesByPath.size).toBe(1)
    expect(capped.data.syntaxByFingerprint.size).toBe(1)
    expect(capped.data.manifestsByKey.size).toBe(1)
  })
})

describe("Persistent incremental live dependency analysis across real Git CLI invocations", () => {
  it("re-resolves ambiguous equals signs in package exports across a warm run", () => {
    const repo = initTestRepo("live-dep-exports")
    try {
      makeWorkspaceFixture(repo)
      const manifest = (entries: Record<string, string>) => JSON.stringify({ name: "demo", exports: entries })
      const base = commit(repo, "root package exports", {
        "package.json": manifest({ "./foo=bar": "./baz.ts" }),
        "bar=baz.ts": "export const x = true",
        "baz.ts": "export const x = false",
        "packages/app/test/app.test.ts": "import { x } from \"demo/foo\"\nexport const ok = x"
      })
      const opts = { repoRoot: repo, base, changedFiles: ["bar=baz.ts"], candidateLabels: ["//packages/app:test"] }
      extractLiveSnapshot(opts)
      writeFileSync(join(repo, "package.json"), manifest({ "./foo": "./bar=baz.ts" }))
      const warm = extractLiveSnapshot(opts)
      expect(warm.liveCache?.edgeEpochReused).toBe(false)
      expect(warm.candidates).toEqual(extractLiveSnapshot({ ...opts, cachePath: false }).candidates)
      expect(warm.candidates[0]?.impact?.importReachable).toBe(true)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it("reuses syntax, import edges and manifests across invocations with zero tracked dirt or source leaks", () => {
    const repo = initTestRepo("live-dep-warm")
    try {
      const { base } = makeWorkspaceFixture(repo)
      const baseOpts = {
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: ["//packages/core:test", "//packages/app:test"]
      }

      const uncached = extractLiveSnapshot({ ...baseOpts, cachePath: false })
      expect(uncached.liveCache?.status).toBe("disabled")
      expect(uncached.liveCache?.persisted).toBe(false)
      expect(uncached.liveCache?.wroteCache).toBe(false)

      // Cold invocation populates default private cache under <gitDir>/smithers-ci/predictive/
      const cold = extractLiveSnapshot(baseOpts)
      expect(cold.candidates).toEqual(uncached.candidates)
      expect(cold.fileDiffs).toEqual(uncached.fileDiffs)
      expect(cold.totalChangedLines).toBe(uncached.totalChangedLines)
      expect(cold.parsedFilesCount).toBe(6)
      expect(cold.liveCache).toEqual({
        status: "miss",
        edgeEpochReused: false,
        manifestHits: 0,
        manifestParses: 3,
        syntaxHits: 0,
        filesParsed: 6,
        edgeHits: 0,
        edgeComputations: 6,
        persisted: true,
        wroteCache: true
      })

      // Zero tracked or untracked dirt in the working tree
      expect(git(repo, "status", "--porcelain").trim()).toBe("")

      const gitDir = git(repo, "rev-parse", "--absolute-git-dir").trim()
      const cacheFile = join(gitDir, "smithers-ci", "predictive", LIVE_DEPENDENCY_CACHE_FILENAME)
      expect(existsSync(cacheFile)).toBe(true)
      if (process.platform !== "win32") {
        expect(statSync(dirname(cacheFile)).mode & 0o777).toBe(0o700)
        expect(statSync(cacheFile).mode & 0o777).toBe(0o600)
      }

      // Cache never leaks raw source code, export bodies, private fixtures or manifest secrets
      const rawCache = readFileSync(cacheFile, "utf8")
      expect(rawCache).not.toContain("TOP_SECRET_FIXTURE_TOKEN")
      expect(rawCache).not.toContain("TOP_SECRET_SOURCE_BODY_LITERAL")
      expect(rawCache).not.toContain("PRIVATE_CHAIN_IMPL_SECRET")
      expect(rawCache).not.toContain("PRIVATE_MANIFEST_DESCRIPTION")
      expect(rawCache).not.toContain("PRIVATE_DEPLOY_TOKEN")
      expect(rawCache).not.toContain("ROOT_PRIVATE_DESCRIPTION")

      // Warm invocation reuses manifests and resolved edges with zero file parses and zero disk rewrite
      const warm = extractLiveSnapshot(baseOpts)
      expect(warm.candidates).toEqual(uncached.candidates)
      expect(warm.fileDiffs).toEqual(uncached.fileDiffs)
      expect(warm.parsedFilesCount).toBe(0)
      expect(warm.liveCache).toEqual({
        status: "hit",
        edgeEpochReused: true,
        manifestHits: 3,
        manifestParses: 0,
        syntaxHits: 0,
        filesParsed: 0,
        edgeHits: 6,
        edgeComputations: 0,
        persisted: true,
        wroteCache: false
      })
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it("incrementally re-analyzes only edited dependencies across dirty, staged and reverted states", () => {
    const repo = initTestRepo("live-dep-dirty")
    try {
      const { base } = makeWorkspaceFixture(repo)
      const labels = ["//packages/core:test", "//packages/app:test"]

      // Warm cache on clean tree
      const initial = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      })
      expect(initial.parsedFilesCount).toBe(6)
      expect(initial.candidates.find((c) => c.target === "//packages/core:test")?.impact?.importReachable).toBe(true)
      expect(initial.candidates.find((c) => c.target === "//packages/app:test")?.impact?.importReachable).toBe(true)

      // Dirty unstaged edit to intermediate dependency chain.ts: redirect from math.ts to alt.ts
      const chainPath = join(repo, "packages/core/src/chain.ts")
      git(repo, "update-index", "--assume-unchanged", "packages/core/src/chain.ts")
      const originalChain = readFileSync(chainPath, "utf8")
      writeFileSync(
        chainPath,
        "import { altCalc } from \"./alt.ts\"\nexport const runChain = (x: number): number => altCalc(x)\n"
      )

      // Only chain.ts and its newly imported target alt.ts parse (2 files); the other 5 modules hit resolved edges
      const afterDirtyEdit = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      })
      expect(afterDirtyEdit.parsedFilesCount).toBe(2)
      expect(afterDirtyEdit.liveCache?.status).toBe("hit")
      expect(afterDirtyEdit.liveCache?.edgeEpochReused).toBe(true)
      expect(afterDirtyEdit.liveCache?.manifestHits).toBe(3)
      expect(afterDirtyEdit.liveCache?.manifestParses).toBe(0)
      expect(afterDirtyEdit.liveCache?.edgeHits).toBe(5)
      expect(afterDirtyEdit.liveCache?.edgeComputations).toBe(2)
      expect(afterDirtyEdit.candidates.find((c) => c.target === "//packages/core:test")?.impact?.importReachable).toBe(
        false
      )
      expect(afterDirtyEdit.candidates.find((c) => c.target === "//packages/app:test")?.impact?.importReachable).toBe(
        false
      )

      // Same dirty edit now reaches alt.ts with 0 parses and 6 edge hits
      const reachesAlt = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/alt.ts"],
        candidateLabels: labels
      })
      expect(reachesAlt.parsedFilesCount).toBe(0)
      expect(reachesAlt.liveCache?.edgeHits).toBe(6)
      expect(reachesAlt.liveCache?.edgeComputations).toBe(0)
      expect(reachesAlt.candidates.find((c) => c.target === "//packages/core:test")?.affectedTestPaths).toEqual([
        "packages/core/test/core.test.ts"
      ])
      expect(reachesAlt.candidates.find((c) => c.target === "//packages/app:test")?.affectedTestPaths).toEqual([
        "packages/app/test/app.test.ts"
      ])

      // Second dirty edit to the SAME file (switches back to math.ts) invalidates by SHA-256 content fingerprint
      writeFileSync(
        chainPath,
        "import { calc } from \"./math.ts\"\nexport const runChain = (x: number): number => calc(x) + 9\n"
      )
      const secondDirty = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      })
      expect(secondDirty.parsedFilesCount).toBe(1)
      expect(secondDirty.liveCache?.edgeHits).toBe(5)
      expect(secondDirty.liveCache?.edgeComputations).toBe(1)
      expect(secondDirty.candidates.find((c) => c.target === "//packages/core:test")?.impact?.importReachable).toBe(
        true
      )
      expect(secondDirty.candidates.find((c) => c.target === "//packages/app:test")?.impact?.importReachable).toBe(true)

      // Staging leaves the working bytes unchanged.
      git(repo, "update-index", "--no-assume-unchanged", "packages/core/src/chain.ts")
      git(repo, "add", "packages/core/src/chain.ts")
      const stagedFirst = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      })
      expect(stagedFirst.parsedFilesCount).toBe(0)
      expect(stagedFirst.liveCache?.edgeHits).toBe(6)

      const stagedWarm = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      })
      expect(stagedWarm.parsedFilesCount).toBe(0)
      expect(stagedWarm.liveCache?.edgeHits).toBe(6)
      expect(stagedWarm.liveCache?.wroteCache).toBe(false)

      // Revert back to original content and verify cache matches uncached cleanly
      git(repo, "reset", "-q", "HEAD", "--", "packages/core/src/chain.ts")
      writeFileSync(chainPath, originalChain)
      const reverted = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      })
      const uncachedReverted = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels,
        cachePath: false
      })
      expect(reverted.candidates).toEqual(uncachedReverted.candidates)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it("handles untracked files, renames, deletions and workspace manifest edits without stale edges", () => {
    const repo = initTestRepo("live-dep-tree-manifest")
    try {
      const { base } = makeWorkspaceFixture(repo)
      const labels = ["//packages/core:test", "//packages/app:test"]

      // Seed warm cache
      expect(
        extractLiveSnapshot({
          repoRoot: repo,
          base,
          changedFiles: ["packages/core/src/math.ts"],
          candidateLabels: labels
        }).parsedFilesCount
      ).toBe(6)

      // 1. Add untracked helper and untracked test: resolution epoch invalidates edges, existing syntax stays warm
      const freshHelper = join(repo, "packages/core/src/fresh.ts")
      const freshTest = join(repo, "packages/core/test/fresh.test.ts")
      writeFileSync(freshHelper, "import { calc } from \"./math.ts\"\nexport const fresh = () => calc(5)\n")
      writeFileSync(freshTest, "import { fresh } from \"../src/fresh.ts\"\nexport const ok = fresh()\n")

      const withUntracked = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      })
      expect(withUntracked.liveCache?.edgeEpochReused).toBe(false)
      expect(withUntracked.parsedFilesCount).toBe(2)
      expect(withUntracked.liveCache?.syntaxHits).toBe(6)
      expect(withUntracked.candidates.find((c) => c.target === "//packages/core:test")?.affectedTestPaths).toEqual([
        "packages/core/test/core.test.ts",
        "packages/core/test/fresh.test.ts"
      ])

      // Second run with untracked files untouched hits resolved edges for all 8 files
      const untrackedWarm = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      })
      expect(untrackedWarm.liveCache?.edgeEpochReused).toBe(true)
      expect(untrackedWarm.parsedFilesCount).toBe(0)
      expect(untrackedWarm.liveCache?.edgeHits).toBe(8)
      expect(untrackedWarm.liveCache?.wroteCache).toBe(false)

      // Edit untracked helper to drop math import: only fresh.ts re-parses
      writeFileSync(freshHelper, "export const fresh = () => 99\n")
      const untrackedEdited = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      })
      expect(untrackedEdited.parsedFilesCount).toBe(1)
      expect(untrackedEdited.liveCache?.edgeHits).toBe(7)
      expect(untrackedEdited.candidates.find((c) => c.target === "//packages/core:test")?.affectedTestPaths).toEqual([
        "packages/core/test/core.test.ts"
      ])

      // Remove untracked files
      rmSync(freshHelper)
      rmSync(freshTest)

      // 2. Non-semantic package.json edit (version bump only) re-parses 1 manifest and keeps edge epoch valid!
      const coreManifestPath = join(repo, "packages/core/package.json")
      const originalCoreManifest = readFileSync(coreManifestPath, "utf8")
      // Re-warm clean epoch after removing untracked files
      extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      })
      const versionBumped = JSON.parse(originalCoreManifest) as Record<string, unknown>
      versionBumped["version"] = "1.0.1"
      writeFileSync(coreManifestPath, JSON.stringify(versionBumped))
      const nonSemanticManifest = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      })
      expect(nonSemanticManifest.liveCache?.manifestParses).toBe(1)
      expect(nonSemanticManifest.liveCache?.manifestHits).toBe(2)
      expect(nonSemanticManifest.liveCache?.edgeEpochReused).toBe(true)
      expect(nonSemanticManifest.parsedFilesCount).toBe(0)
      expect(nonSemanticManifest.liveCache?.edgeHits).toBe(6)

      // 3. Semantic package.json edit (redirect "." export to ./src/alt.ts): invalidates edges while reusing syntax
      const redirectedManifest = { ...versionBumped, exports: { ".": "./src/alt.ts" } }
      writeFileSync(coreManifestPath, JSON.stringify(redirectedManifest))
      const afterManifestRedirect = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/alt.ts"],
        candidateLabels: labels
      })
      expect(afterManifestRedirect.liveCache?.manifestParses).toBe(1)
      expect(afterManifestRedirect.liveCache?.manifestHits).toBe(2)
      expect(afterManifestRedirect.liveCache?.edgeEpochReused).toBe(false)
      expect(afterManifestRedirect.parsedFilesCount).toBe(0)
      expect(afterManifestRedirect.liveCache?.syntaxHits).toBe(6)
      expect(afterManifestRedirect.candidates.find((c) => c.target === "//packages/app:test")?.impact?.importReachable)
        .toBe(true)
      expect(
        afterManifestRedirect.candidates.find((c) => c.target === "//packages/core:test")?.impact?.importReachable
      ).toBe(false)

      // Restore manifest: only the unvisited index needs parsing after it was pruned
      writeFileSync(coreManifestPath, originalCoreManifest)
      const afterManifestRestore = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      })
      expect(afterManifestRestore.liveCache?.edgeEpochReused).toBe(false)
      expect(afterManifestRestore.parsedFilesCount).toBe(1)
      expect(afterManifestRestore.liveCache?.syntaxHits).toBe(5)

      // 4. Rename (`git mv`) keeps content fingerprint so syntax is reused while edges re-resolve for the new path
      git(repo, "mv", "packages/core/test/idle.test.ts", "packages/core/test/renamed.test.ts")
      const afterRename = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      })
      expect(afterRename.liveCache?.edgeEpochReused).toBe(false)
      expect(afterRename.parsedFilesCount).toBe(0)
      expect(afterRename.liveCache?.syntaxHits).toBe(6)

      // 5. Deleting a workspace package.json removes the package mapping without leaving stale workspace edges
      rmSync(coreManifestPath)
      const afterManifestDelete = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      })
      const uncachedManifestDelete = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels,
        cachePath: false
      })
      expect(afterManifestDelete.liveCache?.edgeEpochReused).toBe(false)
      expect(afterManifestDelete.candidates).toEqual(uncachedManifestDelete.candidates)
      expect(afterManifestDelete.candidates.find((c) => c.target === "//packages/app:test")?.impact?.importReachable)
        .toBe(false)

      // 6. Unstaged deletion of an imported dependency fails closed (open import, never serves stale edge)
      rmSync(join(repo, "packages/core/src/chain.ts"))
      const afterDeleteOnDisk = extractLiveSnapshot({
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: ["//packages/core:test"]
      })
      const coreAfterDelete = afterDeleteOnDisk.candidates[0]!
      expect(coreAfterDelete.impact?.hasOpenImport).toBe(true)
      expect(coreAfterDelete.impact?.importReachable).toBe(false)
      expect(coreAfterDelete.affectedTestPaths).toEqual(["packages/core/test/core.test.ts"])
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it("recovers deterministically from stale schemas, corrupt caches, unwritable paths and custom git runners", () => {
    const repo = initTestRepo("live-dep-fallback")
    const outside = mkdtempSync(join(tmpdir(), "live-dep-fallback-ext-"))
    try {
      const { base } = makeWorkspaceFixture(repo)
      // Add an oversized (>1MB) committed package.json to verify unreadable clean manifests are skipped safely
      const hugeManifest = JSON.stringify({ name: "@acme/huge", pad: "x".repeat(1024 * 1024 + 64) })
      commit(repo, "add huge manifest", { "packages/huge/package.json": hugeManifest })

      const labels = ["//packages/core:test", "//packages/app:test"]
      const baseOpts = {
        repoRoot: repo,
        base,
        changedFiles: ["packages/core/src/math.ts"],
        candidateLabels: labels
      }
      const baseline = extractLiveSnapshot({ ...baseOpts, cachePath: false })

      // 1. Stale schema version on disk -> status "stale-schema", recovers and rewrites valid cache
      const staleCache = join(outside, "stale.json")
      writeFileSync(
        staleCache,
        JSON.stringify({
          schemaVersion: 999,
          analyzerVersion: LIVE_DEPENDENCY_ANALYZER_VERSION,
          resolutionFingerprint: "old",
          syntaxByFingerprint: {},
          manifestsByKey: {},
          edgesByPath: {}
        })
      )
      const fromStale = extractLiveSnapshot({ ...baseOpts, cachePath: staleCache })
      expect(fromStale.liveCache?.status).toBe("stale-schema")
      expect(fromStale.liveCache?.persisted).toBe(true)
      expect(fromStale.liveCache?.wroteCache).toBe(true)
      expect(fromStale.candidates).toEqual(baseline.candidates)

      const warmAfterStale = extractLiveSnapshot({ ...baseOpts, cachePath: staleCache })
      expect(warmAfterStale.liveCache?.status).toBe("hit")
      expect(warmAfterStale.parsedFilesCount).toBe(0)

      // 2. Corrupt JSON on disk -> status "corrupt", recovers cleanly
      const corruptCache = join(outside, "corrupt.json")
      writeFileSync(corruptCache, "{not valid json")
      const fromCorrupt = extractLiveSnapshot({ ...baseOpts, cachePath: corruptCache })
      expect(fromCorrupt.liveCache?.status).toBe("corrupt")
      expect(fromCorrupt.liveCache?.persisted).toBe(true)
      expect(fromCorrupt.candidates).toEqual(baseline.candidates)

      // 3. Unwritable cache path (parent is a regular file) -> deterministic fallback without throwing
      const fileAsDir = join(outside, "blocker")
      writeFileSync(fileAsDir, "blocked")
      const unwritable = extractLiveSnapshot({ ...baseOpts, cachePath: join(fileAsDir, "cache.json") })
      expect(unwritable.liveCache?.status).toBe("corrupt")
      expect(unwritable.liveCache?.persisted).toBe(false)
      expect(unwritable.liveCache?.wroteCache).toBe(false)
      expect(unwritable.candidates).toEqual(baseline.candidates)

      // 4. Custom GitRunner fallbacks: missing git-dir and repoRoot
      const realGit: GitRunner = (cwd, args) => {
        try {
          return git(cwd, ...args)
        } catch {
          return undefined
        }
      }

      const noGitDir = extractLiveSnapshot({
        ...baseOpts,
        git: (cwd, args) => (args.includes("--absolute-git-dir") ? undefined : realGit(cwd, args))
      })
      expect(noGitDir.liveCache?.status).toBe("unavailable")
      expect(noGitDir.liveCache?.persisted).toBe(false)
      expect(noGitDir.candidates).toEqual(baseline.candidates)

      // Non-existent repoRoot with custom git runner falls back safely via canonicalRootOf -> undefined
      const missingRootSnap = extractLiveSnapshot({
        repoRoot: join(outside, "does-not-exist"),
        base: "HEAD",
        changedFiles: ["src/a.ts"],
        candidateLabels: ["//:test"],
        cachePath: false,
        git: (_cwd, args) => {
          if (args[0] === "ls-files") return "src/a.ts\0"
          if (args[0] === "diff") return "1\t0\tsrc/a.ts\0"
          if (args[0] === "ls-tree") return ""
          return undefined
        }
      })
      expect(missingRootSnap.changedFiles).toEqual(["src/a.ts"])
      expect(missingRootSnap.candidates).toHaveLength(1)
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it("reuses resolved edges in historical SnapshotCaches and supports legacy 3-field caches", () => {
    const repo = initTestRepo("hist-edge-cache")
    try {
      const { base, tip: c2 } = makeWorkspaceFixture(repo)
      const c3 = commit(repo, "edit chain to import alt", {
        "packages/core/src/chain.ts":
          "import { altCalc } from \"./alt.ts\"\nexport const runChain = (x: number) => altCalc(x)\n"
      })
      const c4 = commit(repo, "edit alt leaf", {
        "packages/core/src/alt.ts": "export const altCalc = (x: number): number => x * 3\n"
      })

      const caches = createSnapshotCaches()
      const snap2 = extractSnapshotFromGit({ repoRoot: repo, commit: c2, base, caches })
      expect(snap2.result.parsedFilesCount).toBe(6)
      expect(snap2.result.edgeComputations).toBe(6)

      // Re-analyzing c2 reuses resolved edges directly without re-parsing or re-resolving
      const snap2Warm = extractSnapshotFromGit({ repoRoot: repo, commit: c2, base, caches })
      expect(snap2Warm.result.parsedFilesCount).toBe(0)
      expect(snap2Warm.result.edgeCacheHits).toBe(6)
      expect(snap2Warm.result.edgeComputations).toBe(0)

      // c4 shares the same resolutionFingerprint (same file set & manifests) while chain.ts changed in c3:
      // untouched 5 modules hit cached edges, only chain.ts misses on content and re-parses!
      const snap4 = extractSnapshotFromGit({ repoRoot: repo, commit: c4, base: c3, caches })
      expect(snap4.result.parsedFilesCount).toBe(1)
      expect(snap4.result.edgeCacheHits).toBe(5)
      expect(snap4.result.edgeComputations).toBe(1)
      expect(snap4.result.candidates.find((c) => c.target === "//packages/core:test")?.impact?.importReachable).toBe(
        true
      )
      expect(snap4.result.candidates.find((c) => c.target === "//packages/app:test")?.impact?.importReachable).toBe(
        true
      )

      // Legacy 3-field SnapshotCaches object (without edgesByResolution) continues to work identically
      const legacyCaches: SnapshotCaches = {
        syntaxByBlob: new Map<string, ModuleSyntax>(),
        manifestByBlob: new Map<string, WorkspacePackageEntry | undefined>(),
        graphByKey: new Map<string, ReturnType<typeof parseTargetGraph>>()
      }
      const legacySnap = extractSnapshotFromGit({ repoRoot: repo, commit: c4, base: c3, caches: legacyCaches })
      expect(legacySnap.result.candidates).toEqual(snap4.result.candidates)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
