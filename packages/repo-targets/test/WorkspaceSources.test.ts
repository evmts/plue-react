import * as Filegroup from "@smthrs/targets/Filegroup"
import * as Input from "@smthrs/targets/Input"
import * as Target from "@smthrs/targets/Target"
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { repoRoot } from "../scripts/workspace-packages.mjs"
import { reachedSources, WorkspaceSources } from "../src/WorkspaceSources.ts"

const context: Target.ImplementationContext = { sourceFile: undefined, packageDirectory: undefined }
const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A workspace of packages under `packages/`, each a manifest, with a `src/` and a `bin/` unless `without` names it. */
const workspace = (
  manifests: Readonly<Record<string, Record<string, unknown>>>,
  without: Readonly<Record<string, ReadonlyArray<string>>> = {}
): string => {
  const root = mkdtempSync(join(tmpdir(), "repo-targets-workspace-sources-"))
  roots.push(root)
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
  for (const [dir, manifest] of Object.entries(manifests)) {
    for (const directory of ["src", "bin"].filter((name) => !(without[dir] ?? []).includes(name))) {
      mkdirSync(join(root, "packages", dir, directory), { recursive: true })
      writeFileSync(join(root, "packages", dir, directory, "index.js"), "\n")
    }
    mkdirSync(join(root, "packages", dir), { recursive: true })
    writeFileSync(join(root, "packages", dir, "package.json"), JSON.stringify({ name: `@w/${dir}`, ...manifest }))
    if (!(without[dir] ?? []).includes("tsconfig.json")) {
      writeFileSync(join(root, "packages", dir, "tsconfig.json"), "{}\n")
    }
  }
  return root
}

const sourcesOf = (group: Target.AnyTarget) =>
  Filegroup.sources(Target.metadata(group).attrs as Filegroup.Attrs, context)

describe("WorkspaceSources", () => {
  it("names every package reached through the manifests, once each, and not the package itself", () => {
    const root = workspace({
      own: {
        dependencies: { "@w/runtime": "workspace:*", "left-pad": "1.3.0" },
        devDependencies: { "@w/tooling": "workspace:*" },
        peerDependencies: { "@w/peer": "workspace:*" }
      },
      runtime: { dependencies: { "@w/shared": "workspace:*", "@w/own": "workspace:*" } },
      tooling: { dependencies: { "@w/shared": "workspace:*" }, devDependencies: { "@w/unreached": "workspace:*" } },
      shared: { peerDependencies: { "@w/peerofshared": "workspace:*" } },
      peerofshared: {},
      peer: {},
      unreached: {}
    })
    const groups = WorkspaceSources({ cwd: "packages/own", root })
    expect(Object.keys(groups)).toEqual([
      "sources-packages-peer",
      "sources-packages-peerofshared",
      "sources-packages-runtime",
      "sources-packages-shared",
      "sources-packages-tooling"
    ])
    expect(sourcesOf(groups["sources-packages-runtime"]!)).toEqual([
      { base: "", source: Input.glob("packages/runtime/src/**") },
      { base: "", source: Input.glob("packages/runtime/bin/**") },
      { base: "", source: Input.file("packages/runtime/package.json") },
      { base: "", source: Input.glob("packages/runtime/{tsconfig,jsconfig,vibe.config}.json") }
    ])
  })

  it("keeps both source groups when a nested path flattens to a hyphenated package directory", () => {
    const root = workspace({
      own: { dependencies: { "@w/nested": "workspace:*", "@w/a-b": "workspace:*" } },
      "a/b": { name: "@w/nested" },
      "a-b": {}
    })
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n  - packages/a/*\n")
    const groups = WorkspaceSources({ cwd: "packages/own", root, files: ["src/**"] })
    expect(Object.keys(groups)).toEqual(["sources-packages-a-b", "sources-packages-a-b-2"])
    expect(sourcesOf(groups["sources-packages-a-b"]!)).toEqual([
      { base: "", source: Input.glob("packages/a-b/src/**") }
    ])
    expect(sourcesOf(groups["sources-packages-a-b-2"]!)).toEqual([
      { base: "", source: Input.glob("packages/a/b/src/**") }
    ])
  })

  it("reserves existing suffixes and keeps the same key across different dependency sets", () => {
    const root = workspace({
      own: { dependencies: { "@w/a-b": "workspace:*", "@w/other": "workspace:*", "@w/numbered": "workspace:*" } },
      other: { dependencies: { "@w/nested": "workspace:*" } },
      "a-b": {},
      "a/b": { name: "@w/nested" },
      "a/b-2": { name: "@w/numbered" }
    })
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n  - packages/a/*\n")
    const groups = WorkspaceSources({ cwd: "packages/own", root, files: ["package.json"] })
    expect(Object.keys(groups)).toEqual([
      "sources-packages-a-b",
      "sources-packages-a-b-3",
      "sources-packages-a-b-2",
      "sources-packages-other"
    ])
    expect(sourcesOf(groups["sources-packages-a-b-2"]!)).toEqual([
      { base: "", source: Input.file("packages/a/b-2/package.json") }
    ])
    expect(Object.keys(reachedSources({ cwd: "packages/other", root })!)).toEqual(["sources-packages-a-b-3"])
  })

  /**
   * `@smthrs/migrate` lists every workspace package it imports under
   * `optionalDependencies`. pnpm links them like any other, so a confined
   * lint that was not shown them failed on `import/no-unresolved`.
   */
  it("reaches optional dependencies, the package's own and each reached package's", () => {
    const root = workspace({
      own: { optionalDependencies: { "@w/optional": "workspace:*" } },
      optional: { optionalDependencies: { "@w/nested": "workspace:*" } },
      nested: {}
    })
    expect(Object.keys(WorkspaceSources({ cwd: "packages/own", root }))).toEqual([
      "sources-packages-nested",
      "sources-packages-optional"
    ])
  })

  it("answers undefined, not an error, for a directory that is not a workspace package", () => {
    const root = workspace({ own: { dependencies: { "@w/runtime": "workspace:*" } }, runtime: {} })
    expect(Object.keys(reachedSources({ cwd: "packages/own", root })!)).toEqual(["sources-packages-runtime"])
    expect(reachedSources({ cwd: "packages/missing", root })).toBeUndefined()
  })

  it("takes the files a run reads of each package", () => {
    const root = workspace({ own: { dependencies: { "@w/runtime": "workspace:*" } }, runtime: {} })
    const groups = WorkspaceSources({ cwd: "packages/own", root, files: ["lib/*.js", "tsconfig.json"] })
    expect(sourcesOf(groups["sources-packages-runtime"]!)).toEqual([
      { base: "", source: Input.glob("packages/runtime/lib/*.js") },
      { base: "", source: Input.file("packages/runtime/tsconfig.json") }
    ])
  })

  it("leaves out a directory pattern for a package without that directory", () => {
    const root = workspace({ own: { dependencies: { "@w/runtime": "workspace:*" } }, runtime: {} }, {
      runtime: ["bin"]
    })
    expect(sourcesOf(WorkspaceSources({ cwd: "packages/own", root })["sources-packages-runtime"]!)).toEqual([
      { base: "", source: Input.glob("packages/runtime/src/**") },
      { base: "", source: Input.file("packages/runtime/package.json") },
      { base: "", source: Input.glob("packages/runtime/{tsconfig,jsconfig,vibe.config}.json") }
    ])
  })

  it("leaves out a config brace pattern for a package with none of those configs", () => {
    const root = workspace(
      { own: { dependencies: { "@w/runtime": "workspace:*" } }, runtime: {} },
      { runtime: ["bin", "tsconfig.json"] }
    )
    expect(sourcesOf(WorkspaceSources({ cwd: "packages/own", root })["sources-packages-runtime"]!)).toEqual([
      { base: "", source: Input.glob("packages/runtime/src/**") },
      { base: "", source: Input.file("packages/runtime/package.json") }
    ])
  })

  it("names no missing directory among this repository's groups for packages/ci", () => {
    // `smthrs target //:targetIndex --write`, which a release cut runs, refused 46 `bin/**` patterns of these groups.
    const named = Object.values(WorkspaceSources({ cwd: "packages/ci" })).flatMap((group) =>
      sourcesOf(group).flatMap(({ source }) =>
        /^(.+)\/\*\*$/.exec("pattern" in source ? source.pattern : "")?.[1] ?? []
      )
    )
    expect(named.length).toBeGreaterThan(40)
    expect(named.filter((directory) => !existsSync(join(repoRoot, directory)))).toEqual([])
  })

  /**
   * `@smthrs/model-host`'s tests import `@smthrs/rpc/fixtures/Home`, which rpc's
   * manifest exports from `test/fixtures/*.ts`. A group of `src/**` alone hid it,
   * and the confined type-check failed on `Cannot find module`.
   */
  it("names the files a reached package exports outside src/, bin/ and dist/", () => {
    const root = workspace({
      own: { dependencies: { "@w/runtime": "workspace:*" } },
      runtime: {
        exports: {
          ".": { types: "./src/index.ts", default: "./dist/esm/index.js" },
          "./fixtures/*": { types: "./test/fixtures/*.ts", default: "./test/fixtures/*.ts" },
          // A bare target in the fallback list never names a local workspace input.
          "./wasm": ["./wasm/runtime.wasm", "other-package", { default: "./wasm/fallback.js" }],
          "./missing": "./missing/gone.js",
          "./package.json": "./package.json"
        }
      }
    })
    mkdirSync(join(root, "packages/runtime/test/fixtures"), { recursive: true })
    writeFileSync(join(root, "packages/runtime/test/fixtures/Home.ts"), "\n")
    mkdirSync(join(root, "packages/runtime/wasm"), { recursive: true })
    writeFileSync(join(root, "packages/runtime/wasm/runtime.wasm"), "\n")
    writeFileSync(join(root, "packages/runtime/wasm/fallback.js"), "\n")
    expect(sourcesOf(WorkspaceSources({ cwd: "packages/own", root })["sources-packages-runtime"]!)).toEqual([
      { base: "", source: Input.glob("packages/runtime/src/**") },
      { base: "", source: Input.glob("packages/runtime/bin/**") },
      { base: "", source: Input.file("packages/runtime/package.json") },
      { base: "", source: Input.glob("packages/runtime/{tsconfig,jsconfig,vibe.config}.json") },
      { base: "", source: Input.glob("packages/runtime/test/fixtures/*.ts") },
      { base: "", source: Input.file("packages/runtime/wasm/fallback.js") },
      { base: "", source: Input.file("packages/runtime/wasm/runtime.wasm") }
    ])
  })

  it("refuses a directory that is not a workspace package", () => {
    const root = workspace({ own: {} })
    expect(() => WorkspaceSources({ cwd: "packages/missing", root })).toThrow(
      "WorkspaceSources: packages/missing is not a workspace package"
    )
  })

  it("invalidates cached package input lists when pnpm-workspace.yaml changes", () => {
    const root = workspace({ own: { dependencies: { "@w/runtime": "workspace:*" } }, runtime: {} })
    expect(Object.keys(WorkspaceSources({ cwd: "packages/own", root }))).toEqual(["sources-packages-runtime"])
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/own\n")
    expect(Object.keys(WorkspaceSources({ cwd: "packages/own", root }))).toEqual([])
  })

  it("refreshes direct and transitive dependencies without a workspace YAML edit", () => {
    const root = workspace({
      own: { dependencies: { "@w/one": "workspace:*" } },
      one: {},
      two: {}
    })
    const names = () => Object.keys(WorkspaceSources({ cwd: "packages/own", root }))
    expect(names()).toEqual(["sources-packages-one"])
    // Replace the manifest with one of the same size, as an editor might.
    const path = join(root, "packages/own/package.json")
    writeFileSync(`${path}.new`, JSON.stringify({ name: "@w/own", dependencies: { "@w/two": "workspace:*" } }))
    renameSync(`${path}.new`, path)
    expect(names()).toEqual(["sources-packages-two"])
    writeFileSync(join(root, "packages/two/package.json"), JSON.stringify({
      name: "@w/two",
      dependencies: { "@w/one": "workspace:*" }
    }))
    expect(names()).toEqual(["sources-packages-one", "sources-packages-two"])
    rmSync(join(root, "packages/one/package.json"))
    expect(names()).toEqual(["sources-packages-two"])
  })

  it("refreshes export declarations and nested export paths independently", () => {
    const root = workspace({
      own: { dependencies: { "@w/runtime": "workspace:*" } },
      runtime: { exports: { "./data": "./assets/data.json", "./fixtures/*": "./assets/fixtures/*.ts" } }
    })
    const assets = join(root, "packages/runtime/assets")
    mkdirSync(assets)
    const manifest = { base: "", source: Input.file("packages/runtime/package.json") }
    const inputs = () => {
      const groups = WorkspaceSources({ cwd: "packages/own", root, files: ["package.json"] })
      return sourcesOf(groups["sources-packages-runtime"]!)
    }
    expect(inputs()).toEqual([manifest])
    writeFileSync(join(assets, "data.json"), "{}")
    mkdirSync(join(assets, "fixtures"))
    writeFileSync(join(assets, "fixtures/example.ts"), "\n")
    expect(inputs()).toEqual([
      manifest,
      { base: "", source: Input.file("packages/runtime/assets/data.json") },
      { base: "", source: Input.glob("packages/runtime/assets/fixtures/*.ts") }
    ])
    rmSync(join(assets, "fixtures"), { recursive: true })
    rmSync(join(assets, "data.json"))
    expect(inputs()).toEqual([manifest])
    writeFileSync(join(assets, "other.json"), "{}")
    writeFileSync(join(root, "packages/runtime/package.json"), JSON.stringify({
      name: "@w/runtime",
      exports: { "./data": "./assets/other.json" }
    }))
    expect(inputs()).toEqual([manifest, { base: "", source: Input.file("packages/runtime/assets/other.json") }])
  })

  it("reads this repository when no root is given", () => {
    const groups = WorkspaceSources({ cwd: "packages/ci" })
    expect(Object.keys(groups)).toContain("sources-packages-smithers-build-targets")
    expect(Object.keys(groups)).not.toContain("sources-packages-ci")
  })
})
