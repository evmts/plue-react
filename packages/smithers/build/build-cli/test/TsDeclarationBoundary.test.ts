/**
 * Closed TypeScript declaration units and declaration-aware graph propagation.
 *
 * Exercises both pure boundary/manifest/surface invariants and real end-to-end
 * `PackageExec.plan` + `PackageRunner.executeEffect` runs backed by the actual
 * workspace `vibelang` compiler and Node runtime.
 */
import { Smithers as S } from "@smthrs/targets"
import * as ExecSandbox from "@smthrs/targets/ExecSandbox"
import * as Effect from "effect/Effect"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  executeEffect,
  ExecutionServices,
  executionServicesLive,
  sandboxRequest
} from "../src/internal/PackageRunner.ts"
import * as TsDeclarationBoundary from "../src/internal/TsDeclarationBoundary.ts"
import * as TsDeclarationManifest from "../src/internal/TsDeclarationManifest.ts"
import * as TsDeclarationSurface from "../src/internal/TsDeclarationSurface.ts"
import { declarationDepSentinel, keyMaterialWithDeclarationDeps, plan } from "../src/PackageExec.ts"
import { PackageIndex } from "../src/PackageIndex.ts"
import * as Planner from "../src/Planner.ts"

const temporary: Array<string> = []
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((root) => Fs.rm(root, { recursive: true, force: true })))
})

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await Fs.realpath(await Fs.mkdtemp(Path.join(Os.tmpdir(), prefix)))
  temporary.push(dir)
  return dir
}

const writeFile = async (root: string, rel: string, text: string, mode = 0o644): Promise<void> => {
  const file = Path.isAbsolute(rel) ? rel : Path.join(root, rel)
  await Fs.mkdir(Path.dirname(file), { recursive: true })
  await Fs.writeFile(file, text, { mode })
  if (mode !== 0o644) await Fs.chmod(file, mode)
}

const realVibelang = Path.resolve(import.meta.dirname, "../node_modules/.bin/vibelang")
const posixIt = it.skipIf(process.platform === "win32")

const withPath = async <A>(path: string, body: () => Promise<A>): Promise<A> => {
  const previous = process.env["PATH"]
  process.env["PATH"] = path
  try {
    return await body()
  } finally {
    process.env["PATH"] = previous
  }
}

describe("TsDeclarationManifest and TsDeclarationBoundary invariants", () => {
  it("canonicalizes only EOF sourceMappingURL and CRLF while preserving semantic declaration text", () => {
    const base = "/** JSDoc */\r\n/// <reference types=\"node\" />\r\nexport declare const x: `a\r\nb`;\r\n"
    const withMap = `${base}//# sourceMappingURL=index.d.ts.map\r\n`
    const normalized = TsDeclarationSurface.normalizeDeclarationText(base)
    expect(TsDeclarationSurface.normalizeDeclarationText(withMap)).toBe(normalized)
    expect(normalized).toContain("/** JSDoc */")
    expect(normalized).toContain("/// <reference types=\"node\" />")
    expect(TsDeclarationSurface.normalizeDeclarationText("//# sourceMappingURL=empty.d.ts.map\n")).toBe("")
  })

  it("rewrites only Target key sentinels in keyMaterialWithDeclarationDeps, never ordinary string attrs", () => {
    const sentinel = declarationDepSentinel("//packages/base:lib")
    const template: Planner.KeyMaterial = {
      body: { target: "Typecheck" },
      inputs: {
        attrs: {
          note: sentinel,
          declarationDeps: [{ _tag: "Target", key: sentinel }],
          nested: { _tag: "Target", key: sentinel, extra: "not-a-target-ref" }
        },
        dependencies: [
          { label: "//packages/base:lib", key: sentinel },
          { label: "//packages/other:lib", key: "runtime-key" }
        ]
      },
      layers: [],
      capabilities: ["fs:read"]
    }
    const rewritten = keyMaterialWithDeclarationDeps(template, {
      "//packages/base:lib": "dts-unit:abc123"
    })
    const inputs = rewritten.inputs as {
      readonly attrs: {
        readonly note: string
        readonly declarationDeps: ReadonlyArray<{ readonly _tag: string; readonly key: string }>
        readonly nested: { readonly _tag: string; readonly key: string; readonly extra: string }
      }
      readonly dependencies: ReadonlyArray<{ readonly label: string; readonly key: string }>
    }
    expect(inputs.attrs.note).toBe(sentinel)
    expect(inputs.attrs.declarationDeps).toEqual([{ _tag: "Target", key: "dts-unit:abc123" }])
    expect(inputs.attrs.nested.key).toBe(sentinel)
    expect(inputs.dependencies).toEqual([
      { label: "//packages/base:lib", key: "dts-unit:abc123" },
      { label: "//packages/other:lib", key: "runtime-key" }
    ])
  })

  it("distinguishes declaration key inputs that JSON drops or coerces", () => {
    const values = [undefined, null, true, false, 0, -0, 1, "1", 1n, [1], { value: 1 }]
    const digests = values.map((value) => TsDeclarationManifest.hashInjective({ value }))
    expect(new Set(digests).size).toBe(values.length)
    expect(digests).not.toContain(TsDeclarationManifest.hashInjective({}))
  })

  it("resolves workspace-root type mappings without assuming a package subdirectory", async () => {
    const root = await makeTempDir("smithers-decl-root-")
    const inspect = () => TsDeclarationManifest.inspectProducerManifest(root, "", ["dist"], "package.json")
    expect(inspect()).toMatchObject({ ok: true, digest: "none" })
    await writeFile(root, "index.mts", "export {}")
    expect(inspect()).toMatchObject({ ok: false, reason: "source-root-index:index.mts" })
    await writeFile(
      root,
      "package.json",
      JSON.stringify({
        typesVersions: { "*": { "*": ["dist/*"] } },
        module: "./runtime.mjs"
      })
    )
    expect(inspect()).toMatchObject({ ok: true, presentPath: "package.json" })
    expect(TsDeclarationManifest.isWithinDir("./dist/index.d.ts", ".")).toBe(true)
    expect(TsDeclarationManifest.stripWildcardTail("/*.d.ts")).toBe(".")
  })

  it("enforces complete manifest hashing, conditional exports ordering, and #imports confinement", async () => {
    const root = await makeTempDir("smithers-decl-manifest-")
    const manifestRel = "packages/base/package.json"
    const inspect = () =>
      TsDeclarationManifest.inspectProducerManifest(root, "packages/base", ["packages/base/dist/esm"], manifestRel)

    await writeFile(
      root,
      manifestRel,
      JSON.stringify({
        name: "@acme/base",
        version: "1.0.0",
        type: "module",
        exports: {
          ".": {
            types: "./dist/esm/index.d.ts",
            import: "./dist/esm/index.js"
          }
        },
        imports: {
          "#ext": "effect",
          "#local": "./dist/esm/internal.d.ts"
        }
      })
    )
    const v1 = inspect()
    expect(v1.ok).toBe(true)

    // Complete manifest hash catches non-export field edits (e.g. resolveJsonModule version literal).
    await writeFile(
      root,
      manifestRel,
      JSON.stringify({
        name: "@acme/base",
        version: "2.0.0",
        type: "module",
        exports: {
          ".": {
            types: "./dist/esm/index.d.ts",
            import: "./dist/esm/index.js"
          }
        },
        imports: {
          "#ext": "effect",
          "#local": "./dist/esm/internal.d.ts"
        }
      })
    )
    const v2 = inspect()
    expect(v2.ok).toBe(true)
    expect(v2.digest).not.toBe(v1.digest)

    // Source-first manifest fails closed.
    await writeFile(
      root,
      manifestRel,
      JSON.stringify({ name: "@acme/base", exports: { ".": "./src/index.ts" } })
    )
    expect(inspect()).toMatchObject({ ok: false, reason: expect.stringContaining("source-first-manifest") })

    // Conditional object under `types` does not unconditionally shadow later `default` outside outDirs.
    await writeFile(
      root,
      manifestRel,
      JSON.stringify({
        name: "@acme/base",
        exports: {
          ".": {
            types: { node: "./dist/esm/index.d.ts" },
            default: "./lib/fallback.js"
          }
        }
      })
    )
    expect(inspect()).toMatchObject({
      ok: false,
      reason: expect.stringContaining("manifest-target-outside-declarations")
    })

    // Default before types fails closed when outside outDirs.
    await writeFile(
      root,
      manifestRel,
      JSON.stringify({
        name: "@acme/base",
        exports: {
          ".": {
            default: "./lib/index.js",
            types: "./dist/esm/index.d.ts"
          }
        }
      })
    )
    expect(inspect()).toMatchObject({
      ok: false,
      reason: expect.stringContaining("manifest-target-outside-declarations")
    })

    // Source condition name fails closed.
    await writeFile(
      root,
      manifestRel,
      JSON.stringify({
        name: "@acme/base",
        exports: {
          ".": {
            source: "./dist/esm/index.d.ts",
            types: "./dist/esm/index.d.ts"
          }
        }
      })
    )
    expect(inspect()).toMatchObject({ ok: false, reason: "source-condition-in-exports:source" })

    // Relative #imports pointing outside outDirs fails closed.
    await writeFile(
      root,
      manifestRel,
      JSON.stringify({
        name: "@acme/base",
        exports: { ".": { types: "./dist/esm/index.d.ts" } },
        imports: { "#leak": "./src/secret.ts" }
      })
    )
    expect(inspect()).toMatchObject({ ok: false, reason: expect.stringContaining("source-first-manifest") })

    // Symlinked package.json fails closed.
    await writeFile(root, "outside.json", JSON.stringify({ name: "@acme/base" }))
    await Fs.rm(Path.join(root, manifestRel))
    await Fs.symlink("../../outside.json", Path.join(root, manifestRel))
    expect(inspect()).toMatchObject({ ok: false, reason: expect.stringContaining("manifest-symlink-or-nonregular") })
  })

  it("rejects broken configuration chains and malformed project references before reuse", async () => {
    const root = await makeTempDir("smithers-decl-chain-")
    const config = "lib/tsconfig.json"
    const inspect = () => TsDeclarationBoundary.inspectProducerTsconfig(root, config, { requireDeclaration: true })
    const reject = async (value: unknown, reason: string) => {
      await writeFile(root, config, JSON.stringify(value))
      expect.soft(inspect(), reason).toEqual({ ok: false, reason: `producer-tsconfig-${reason}` })
    }
    expect(inspect()).toEqual({ ok: false, reason: "producer-tsconfig-unreadable" })
    await Fs.mkdir(Path.join(root, config), { recursive: true })
    expect(inspect()).toEqual({ ok: false, reason: "producer-tsconfig-unreadable" })
    await Fs.rmdir(Path.join(root, config))
    await reject([], "unreadable")
    await reject({ extends: ["./base", false] }, "invalid-extends")
    await reject({ extends: "./tsconfig.json" }, "extends-cycle")
    await reject({ extends: "../absent" }, "unresolved-extends:../absent")
    await reject({ extends: "absent-package" }, "unresolved-extends:absent-package")
    await reject({ compilerOptions: [] }, "invalid-compilerOptions")
    await reject({ vibe: true }, "invalid-vibe")
    await reject({ files: [3] }, "invalid-files")
    await reject({ references: {} }, "invalid-references")
    await reject({ references: [null] }, "invalid-references")
    await reject({ references: [{ path: "../other" }, { path: 3 }] }, "invalid-references")
    await reject({ compilerOptions: { tsBuildInfoFile: "build.info" } }, "tsBuildInfoFile")

    await writeFile(root, "node_modules/shared/base.json", JSON.stringify({ compilerOptions: { incremental: true } }))
    await writeFile(
      root,
      "lib/emit.json",
      JSON.stringify({ compilerOptions: { incremental: false, declaration: true } })
    )
    await reject({ extends: ["./emit", "shared/base.json"] }, "incremental")
    await writeFile(
      root,
      config,
      JSON.stringify({ extends: ["shared/base", "./emit"], references: [{ path: "../other" }] })
    )
    expect(inspect()).toEqual({ ok: true })

    for (let i = 13; i > 0; i--) {
      await writeFile(
        root,
        `lib/${i}.json`,
        JSON.stringify(i === 13 ? { compilerOptions: { declaration: true } } : { extends: `./${i + 1}` })
      )
    }
    await writeFile(root, config, JSON.stringify({ extends: "./2" }))
    expect(inspect()).toEqual({ ok: true })
    await reject({ extends: "./1" }, "extends-too-deep")
  })

  it("refuses source fallbacks when a manifest is absent, malformed or points outside declaration output", async () => {
    const root = await makeTempDir("smithers-decl-fallback-")
    const manifest = "lib/package.json"
    const inspect = () => TsDeclarationManifest.inspectProducerManifest(root, "lib", ["lib/dist"], manifest)
    expect(inspect()).toMatchObject({ ok: true, digest: "none" })
    await writeFile(root, "lib/index.ts", "export const value = 1")
    expect(inspect()).toMatchObject({ ok: false, reason: "source-root-index:index.ts" })
    await Fs.unlink(Path.join(root, "lib/index.ts"))
    await Fs.mkdir(Path.join(root, manifest))
    expect(inspect()).toMatchObject({ ok: false, reason: "manifest-symlink-or-nonregular:lib/package.json" })
    await Fs.rmdir(Path.join(root, manifest))
    await writeFile(root, manifest, "{")
    expect(inspect()).toMatchObject({ ok: false, reason: "manifest-unreadable:lib/package.json" })
    const reject = async (value: unknown, reason: string) => {
      await writeFile(root, manifest, JSON.stringify(value))
      expect.soft(inspect(), reason).toMatchObject({ ok: false, reason })
    }
    await reject([], "manifest-invalid-json:lib/package.json")
    await reject({ types: 1 }, "manifest-invalid-field:types")
    await reject({ typings: "./src/index.ts" }, "source-first-manifest:typings:./src/index.ts")
    await reject({ main: "./runtime.js" }, "manifest-target-outside-declarations:main:./runtime.js")
    await reject({ types: "../other/index.d.ts" }, "manifest-target-outside-declarations:types:../other/index.d.ts")
    await reject(
      { exports: ["./dist/index.d.ts", "../../outside.js"] },
      "manifest-target-escapes-package:../../outside.js"
    )
    await reject({ exports: false }, "manifest-invalid-exports")
    await reject({ typesVersions: { "*": { "*": ["src/*.ts"] } } }, "source-first-manifest:src/*.ts")
    await reject({ typesVersions: { "*": ["legacy/*"] } }, "manifest-typesVersions-outside-declarations:legacy/*")
    await reject({ typesVersions: { "*": { "*": ["*"] } } }, "manifest-typesVersions-outside-declarations:*")
    await writeFile(root, manifest, JSON.stringify({ typesVersions: { "*": null } }))
    expect(inspect()).toMatchObject({ ok: true, presentPath: manifest })
    await reject({ typesVersions: true }, "manifest-invalid-typesVersions")
    const nested = (depth: number): unknown => depth === 0 ? "./dist/index.d.ts" : [nested(depth - 1)]
    await writeFile(root, manifest, JSON.stringify({ typesVersions: nested(8), exports: nested(12) }))
    expect(inspect()).toMatchObject({ ok: true, presentPath: manifest })
    await reject({ typesVersions: nested(9) }, "manifest-typesVersions-too-deep")
    await reject({ exports: nested(13) }, "manifest-exports-too-deep")
    await writeFile(
      root,
      manifest,
      JSON.stringify({
        types: "./dist/index.d.ts",
        main: "./runtime.js",
        exports: { ".": [null, "./dist/index.d.ts"], "./package.json": "./package.json" },
        typesVersions: { "*": { "*": ["dist/*"] } }
      })
    )
    expect(inspect()).toMatchObject({ ok: true, presentPath: manifest })
  })

  it("requires declaration siblings for JavaScript output and propagates an unclosed upstream", async () => {
    const root = await makeTempDir("smithers-decl-siblings-")
    const options = {
      workspaceRoot: root,
      label: "//lib:build",
      packageDir: "lib",
      outDirs: ["lib/dist"],
      mode: "tsc-emit"
    } as const
    const digest = TsDeclarationSurface.digestClosedDeclarationUnit
    expect(digest({ ...options, packageDir: "." }).reason).toBe("root-package-producer-not-isolated")
    expect(digest({ ...options, outDirs: [] }).reason).toBe("no-output-directories")
    expect(digest(options).reason).toBe("missing-output-dir:lib/dist")
    await writeFile(root, "lib/dist/out.js.map", "{}")
    expect(digest(options).reason).toBe("no-declarations-emitted")
    await writeFile(root, "lib/dist/out.mjs", "export const value = 1")
    await writeFile(root, "lib/dist/sub/out.cjs", "module.exports = 1")
    const missing = digest(options)
    expect(missing).toMatchObject({
      closed: false,
      reason: "missing-declaration-for-js:lib/dist/out.mjs",
      missingDeclarationForJs: ["lib/dist/out.mjs", "lib/dist/sub/out.cjs"]
    })
    await writeFile(root, "lib/dist/out.d.mts", "export declare const value: number")
    await writeFile(root, "lib/dist/sub/out.d.cts", "declare const n: number; export = n")
    const closed = digest(options)
    expect(closed.closed).toBe(true)
    expect(closed.boundaryFiles).toEqual(["lib/dist/out.d.mts", "lib/dist/sub/out.d.cts"])
    expect(digest({ ...options, outDirs: ["lib/dist/out.d.mts"] }).fileCount).toBe(1)
    expect(digest({ ...options, mode: "dts-only" }).reason).toBe("unexpected-file-in-output:lib/dist/out.js.map")
    await writeFile(root, "app/dist/index.d.ts", "export {}")
    const app = { ...options, label: "//app:build", packageDir: "app", outDirs: ["app/dist"] }
    const downstream = digest({
      ...app,
      upstreamDependencies: [{ label: options.label, unit: missing }]
    })
    expect(downstream).toMatchObject({
      closed: false,
      reason: "unclosed-upstream-declaration://lib:build:missing-declaration-for-js:lib/dist/out.mjs"
    })
    const recovered = digest({ ...app, upstreamDependencies: [{ label: options.label, unit: closed }] })
    expect(recovered.closed).toBe(true)
    expect(recovered.boundaryFiles).toEqual(["app/dist/index.d.ts", ...closed.boundaryFiles])
    await Fs.unlink(Path.join(root, "lib/dist/out.d.mts"))
    expect(TsDeclarationSurface.measureBoundaryFiles(root, closed)).toEqual({
      ok: false,
      reason: "missing-boundary-file:lib/dist/out.d.mts"
    })
  })

  it("keeps the same declaration key when two independent upstream units arrive in reverse order", async () => {
    const root = await makeTempDir("smithers-decl-order-")
    const unit = (
      name: string,
      upstreamDependencies: ReadonlyArray<TsDeclarationSurface.UpstreamDependencyUnit> = []
    ) =>
      TsDeclarationSurface.digestClosedDeclarationUnit({
        workspaceRoot: root,
        label: `//${name}:lib`,
        packageDir: name,
        outDirs: [`${name}/dist`],
        mode: "dts-only",
        upstreamDependencies
      })
    for (const name of ["a", "b", "app"]) {
      await writeFile(root, `${name}/dist/index.d.ts`, `export declare const ${name}: number`)
    }
    const a = { label: "//a:lib", unit: unit("a") }
    const b = { label: "//b:lib", unit: unit("b") }
    const original = unit("app", [a, b])
    expect(original.closed).toBe(true)
    expect(unit("app", [b, a])).toEqual(original)
    await writeFile(root, "a/dist/index.d.ts", "export declare const changed: number")
    expect(unit("app", [b, { ...a, unit: unit("a") }]).digest).not.toBe(original.digest)
  })

  it("rejects unsafe consumer/producer tsconfigs and exposed producer dirs, JS files, or links", async () => {
    const root = await makeTempDir("smithers-decl-tsconfig-")
    const unit = {
      closed: true,
      reason: undefined,
      transitiveProducerLabels: ["//packages/base:lib"],
      producerScopes: [{
        label: "//packages/base:lib",
        packageDir: "packages/base",
        outDirs: ["packages/base/dist/esm"],
        manifestPath: "packages/base/package.json"
      }]
    }
    const baseTsconfig = "packages/app/tsconfig.json"
    const verify = (
      overrides: Partial<Parameters<typeof TsDeclarationBoundary.verifyConsumerDeclarationBoundary>[0]> = {}
    ) =>
      TsDeclarationBoundary.verifyConsumerDeclarationBoundary({
        workspaceRoot: root,
        consumerTsconfigRel: baseTsconfig,
        consumerExposedPaths: ["packages/app/src/index.ts", baseTsconfig],
        consumerExposedDirs: [],
        consumerExposedLinks: [],
        runtimeDepLabels: new Set(),
        unit,
        ...overrides
      })

    await writeFile(
      root,
      baseTsconfig,
      JSON.stringify({
        compilerOptions: { strict: true, baseUrl: ".", paths: { "@app/*": ["./src/*"] } },
        include: ["src"]
      })
    )
    expect(verify()).toEqual({ ok: true })

    expect(verify({ unit: { ...unit, closed: false } })).toEqual({ ok: false, reason: "producer-unit-not-closed" })
    expect(verify({ consumerTsconfigRel: undefined })).toEqual({ ok: false, reason: "consumer-missing-tsconfig" })
    expect(verify({ consumerExposedLinks: [{ path: "packages/base/link", target: "../app" }] })).toEqual({
      ok: false,
      reason: "consumer-exposes-producer-link:packages/base/link"
    })

    await writeFile(
      root,
      baseTsconfig,
      JSON.stringify({
        files: ["${configDir}/src/index.ts"],
        references: [{ path: "../base" }]
      })
    )
    expect(verify()).toEqual({ ok: false, reason: "consumer-tsconfig-references-escape:../base->packages/base" })
    await writeFile(root, baseTsconfig, JSON.stringify({ files: ["${configDir}/src/index.ts"] }))
    expect(verify()).toEqual({ ok: true })

    // The snapshot and native paths apply the same default include and last-wins settings.
    const rootConfig = { consumerTsconfigRel: "tsconfig.json" }
    await writeFile(root, "tsconfig.json", "{}")
    expect(verify(rootConfig)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("consumer-tsconfig-default-include-escape")
    })
    await writeFile(
      root,
      "base.json",
      JSON.stringify({ compilerOptions: { moduleSuffixes: [".ios"] }, include: ["packages/base"] })
    )
    await writeFile(
      root,
      "tsconfig.json",
      JSON.stringify({
        extends: "./base",
        compilerOptions: { moduleSuffixes: [""] },
        include: ["packages/app/src"]
      })
    )
    expect(verify(rootConfig)).toEqual({ ok: true })

    // baseUrl escaping into workspace parent fails closed even without `paths`.
    await writeFile(root, baseTsconfig, JSON.stringify({ compilerOptions: { baseUrl: ".." }, include: ["src"] }))
    expect(verify()).toMatchObject({ ok: false, reason: expect.stringContaining("consumer-tsconfig-baseUrl-escape") })

    // typeRoots pointing into producer fails closed.
    await writeFile(
      root,
      baseTsconfig,
      JSON.stringify({ compilerOptions: { typeRoots: ["../base/src"] }, include: ["src"] })
    )
    expect(verify()).toMatchObject({ ok: false, reason: expect.stringContaining("consumer-tsconfig-typeRoots-escape") })

    // moduleSuffixes fails closed.
    await writeFile(
      root,
      baseTsconfig,
      JSON.stringify({ compilerOptions: { moduleSuffixes: [".ios", ""] }, include: ["src"] })
    )
    expect(verify()).toEqual({ ok: false, reason: "consumer-tsconfig-module-suffixes" })

    // incremental/composite enabled via extended base tsconfig fails closed for both producer and consumer.
    await writeFile(root, "tsconfig.base.json", JSON.stringify({ compilerOptions: { composite: true } }))
    await writeFile(root, baseTsconfig, JSON.stringify({ extends: "../../tsconfig.base.json", include: ["src"] }))
    expect(verify()).toEqual({ ok: false, reason: "consumer-tsconfig-composite" })
    expect(TsDeclarationBoundary.inspectProducerTsconfig(root, baseTsconfig)).toEqual({
      ok: false,
      reason: "producer-tsconfig-composite"
    })

    // Malformed tsconfig field fails closed rather than being ignored.
    await writeFile(root, baseTsconfig, JSON.stringify({ include: "src/**/*" }))
    expect(verify()).toEqual({ ok: false, reason: "consumer-tsconfig-invalid-include" })

    // Reset consumer tsconfig to clean and check exposed paths/dirs/links.
    await writeFile(root, baseTsconfig, JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] }))
    expect(verify({ consumerExposedPaths: ["packages/base/dist/esm/index.js"] })).toMatchObject({
      ok: false,
      reason: "consumer-exposes-producer-source:packages/base/dist/esm/index.js"
    })
    expect(verify({ consumerExposedPaths: ["packages/base/dist/esm/index.d.ts"] })).toEqual({ ok: true })
    expect(verify({ consumerExposedDirs: ["packages"] })).toMatchObject({
      ok: false,
      reason: "consumer-exposes-producer-dir:packages"
    })
    expect(
      verify({
        consumerExposedLinks: [{ path: "packages/app/link", target: "../base/src/index.ts" }]
      })
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining("consumer-exposes-producer-link-target")
    })
  })

  it("re-measures active boundary files live on disk and catches post-settlement mutations or symlinks", async () => {
    const root = await makeTempDir("smithers-decl-measure-")
    await writeFile(
      root,
      "packages/base/package.json",
      JSON.stringify({ name: "@acme/base", exports: { ".": { types: "./dist/index.d.ts" } } })
    )
    await writeFile(
      root,
      "packages/base/dist/index.d.ts",
      "export declare const n: number;\n//# sourceMappingURL=index.d.ts.map\n"
    )
    const unit = TsDeclarationSurface.digestClosedDeclarationUnit({
      workspaceRoot: root,
      label: "//packages/base:dts",
      packageDir: "packages/base",
      outDirs: ["packages/base/dist"],
      manifestRel: "packages/base/package.json",
      mode: "dts-only"
    })
    expect(unit.closed).toBe(true)

    const m1 = TsDeclarationSurface.measureBoundaryFiles(root, unit)
    expect(m1.ok).toBe(true)

    // CRLF + sourceMappingURL changes keep measurement identical.
    await writeFile(
      root,
      "packages/base/dist/index.d.ts",
      "export declare const n: number;\r\n//# sourceMappingURL=other.d.ts.map\r\n"
    )
    const m2 = TsDeclarationSurface.measureBoundaryFiles(root, unit)
    expect(m2).toEqual(m1)

    // Mutating declaration text changes live measurement immediately.
    await writeFile(root, "packages/base/dist/index.d.ts", "export declare const n: string;\n")
    const m3 = TsDeclarationSurface.measureBoundaryFiles(root, unit)
    expect(m3.ok).toBe(true)
    if (m1.ok && m3.ok) expect(m3.digest).not.toBe(m1.digest)

    // Replacing boundary file with a symlink fails measurement closed.
    await Fs.rm(Path.join(root, "packages/base/dist/index.d.ts"))
    await Fs.symlink("../package.json", Path.join(root, "packages/base/dist/index.d.ts"))
    expect(TsDeclarationSurface.measureBoundaryFiles(root, unit)).toMatchObject({
      ok: false,
      reason: "nonregular-boundary-file:packages/base/dist/index.d.ts"
    })
  })
})

describe("real planner/runner declaration-aware graph propagation", () => {
  interface MonorepoOptions {
    readonly sourceFirstBase?: boolean
    readonly baseCacheFalse?: boolean
    readonly includeExtraSettledDep?: boolean
    readonly baseTsconfigIncremental?: boolean
    readonly useDtsOnlyBase?: boolean
    readonly sandboxNone?: boolean
    readonly appDeclaresBothBaseAndMid?: boolean
  }

  /**
   * Builds a real 3-package TypeScript workspace (`base` -> `mid` -> `app`)
   * compiled by the repository's real `vibelang` binary and executed by Node.
   */
  const createWorkspace = async (options: MonorepoOptions = {}) => {
    const baseDir = await makeTempDir("smithers-decl-e2e-")
    const root = Path.join(baseDir, "ws")
    const tools = Path.join(baseDir, "tools", "bin")
    await Fs.mkdir(tools, { recursive: true })
    await Fs.mkdir(root, { recursive: true })

    await writeFile(
      tools,
      "pnpm",
      `#!/bin/sh\nset -e\nif [ "$1" = exec ]; then\n  shift\n  tool="$1"\n  shift\n  if [ "$tool" = vibelang ]; then\n    exec ${
        JSON.stringify(realVibelang)
      } "$@"\n  fi\n  exec "$tool" "$@"\nfi\nprintf '11.21.0\\n'\n`,
      0o755
    )

    await writeFile(root, "package.json", JSON.stringify({ name: "decl-ws", private: true }) + "\n")
    await writeFile(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n")
    await writeFile(root, "node_modules/marker/index.txt", "installed\n")

    const baseManifest = options.sourceFirstBase === true
      ? {
        name: "@acme/base",
        version: "1.0.0",
        type: "module",
        exports: { ".": "./src/index.ts" }
      }
      : options.useDtsOnlyBase === true
      ? {
        name: "@acme/base",
        version: "1.0.0",
        type: "module",
        exports: {
          ".": {
            types: "./dist-types/index.d.ts",
            import: "./dist-types/index.d.ts"
          }
        }
      }
      : {
        name: "@acme/base",
        version: "1.0.0",
        type: "module",
        exports: {
          ".": {
            types: "./dist/esm/index.d.ts",
            import: "./dist/esm/index.js"
          }
        }
      }
    await writeFile(root, "packages/base/package.json", JSON.stringify(baseManifest, null, 2) + "\n")
    await writeFile(
      root,
      "packages/base/tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          declaration: true,
          declarationMap: true,
          ...(options.baseTsconfigIncremental === true ? { incremental: true } : {}),
          rootDir: "src",
          outDir: options.useDtsOnlyBase === true ? "dist-types" : "dist/esm"
        },
        include: ["src/**/*.ts"]
      }) + "\n"
    )
    await writeFile(
      root,
      "packages/base/src/index.ts",
      "export interface Token { readonly id: number }\n" +
        "export function compute(x: number): number { return x + 1 }\n" +
        "export function makeToken(id: number): Token { return { id } }\n"
    )

    await writeFile(
      root,
      "packages/mid/package.json",
      JSON.stringify({
        name: "@acme/mid",
        version: "1.0.0",
        type: "module",
        exports: {
          ".": {
            types: "./dist/esm/index.d.ts",
            import: "./dist/esm/index.js"
          }
        }
      }) + "\n"
    )
    await writeFile(
      root,
      "packages/mid/tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          declaration: true,
          declarationMap: true,
          rootDir: "src",
          outDir: "dist/esm"
        },
        include: ["src/**/*.ts"]
      }) + "\n"
    )
    await writeFile(
      root,
      "packages/mid/src/index.ts",
      "import { compute, makeToken, type Token } from \"@acme/base\"\n" +
        "export function doubleCompute(x: number): number { return compute(x) * 2 }\n" +
        "export function relay(t: Token): Token { return makeToken(t.id) }\n"
    )

    await writeFile(
      root,
      "packages/app/package.json",
      JSON.stringify({ name: "@acme/app", version: "1.0.0", type: "module" }) + "\n"
    )
    await writeFile(
      root,
      "packages/app/tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noUncheckedIndexedAccess: true
        },
        include: ["src/**/*.ts"]
      }) + "\n"
    )
    await writeFile(
      root,
      "packages/app/src/index.ts",
      "import { doubleCompute, relay } from \"@acme/mid\"\n" +
        "export const result: number = doubleCompute(3)\n" +
        "export const tokenId: number = relay({ id: 7 }).id\n"
    )
    await writeFile(
      root,
      "packages/app/test/runtime.test.mjs",
      "import assert from \"node:assert/strict\"\n" +
        "import test from \"node:test\"\n" +
        "import { doubleCompute } from \"@acme/mid\"\n" +
        "test(\"runtime computes expected value\", () => { assert.equal(doubleCompute(3), 8) })\n"
    )

    // Link workspace packages in root node_modules (the way pnpm workspaces link them).
    await Fs.mkdir(Path.join(root, "node_modules/@acme"), { recursive: true })
    await Fs.symlink("../../packages/base", Path.join(root, "node_modules/@acme/base"))
    await Fs.symlink("../../packages/mid", Path.join(root, "node_modules/@acme/mid"))

    const baseTarget = options.useDtsOnlyBase === true
      ? S.DtsBuild({
        srcs: [S.glob("src/**/*.ts")],
        entries: [S.file("src/index.ts")],
        tsconfig: S.file("tsconfig.json"),
        tool: { name: "tsc", declarationMap: true },
        outDir: "dist-types",
        ...(options.baseCacheFalse === true ? { cache: false as const } : {}),
        cwd: "packages/base"
      })
      : S.TsBuild({
        srcs: [S.glob("src/**/*.ts")],
        entries: [S.file("src/index.ts")],
        tsconfig: S.file("tsconfig.json"),
        tool: { name: "tsc" },
        format: "esm",
        outDir: "dist",
        ...(options.baseCacheFalse === true ? { cache: false as const } : {}),
        cwd: "packages/base"
      })

    const extraRuntimeDep = S.Shell.Build({
      shell: "/bin/mkdir -p packages/extra/out && /bin/cat packages/extra/stamp.txt > packages/extra/out/stamp.txt",
      data: [S.file("stamp.txt")],
      outDirs: ["out"],
      sandbox: "none"
    })
    if (options.includeExtraSettledDep === true) {
      await writeFile(root, "packages/extra/stamp.txt", "stamp-1\n")
    }

    const midLib = S.TsBuild({
      srcs: [S.glob("src/**/*.ts")],
      entries: [S.file("src/index.ts")],
      declarationDeps: [baseTarget],
      tsconfig: S.file("tsconfig.json"),
      tool: { name: "tsc" },
      format: "esm",
      outDir: "dist",
      cwd: "packages/mid"
    })

    const appCheck = S.Typecheck({
      srcs: [S.glob("src/**/*.ts")],
      declarationDeps: options.appDeclaresBothBaseAndMid === true
        ? [baseTarget, midLib]
        : [options.useDtsOnlyBase === true ? baseTarget : midLib],
      tsconfig: S.file("tsconfig.json"),
      buildMode: false,
      incremental: false,
      cwd: "packages/app"
    }).provide(...(options.includeExtraSettledDep === true ? [extraRuntimeDep] : []))

    const appTest = S.NodeTest({
      runner: S.testRunner([S.file("test/runtime.test.mjs")]),
      srcs: [S.file("test/runtime.test.mjs")],
      cwd: "packages/app"
    }).provide(midLib)

    const index = PackageIndex.make({
      root,
      workspace: S.Workspace("decl-ws", {
        repository: "git+https://example.invalid/decl-ws.git",
        cache: S.Cache({ directory: ".flows" }),
        runtime: S.Runtime.Node({ version: ">=22.0.0" }),
        packageManager: S.PackageManager.Pnpm({
          manifest: S.file("//package.json"),
          lockfile: S.file("//pnpm-lock.yaml"),
          version: "11.21.0"
        }),
        nodeModules: S.Npm.NodeModules({ packageJson: S.file("//package.json") }),
        ...(options.sandboxNone === true ? { sandboxes: S.Sandboxes({ default: S.Sandbox.None() }) } : {})
      }),
      factory: undefined,
      packages: [
        {
          file: "packages/base/PACKAGE.ts",
          packagePath: "packages/base",
          value: S.Package({ targets: { lib: baseTarget } })
        },
        ...(options.includeExtraSettledDep === true
          ? [{
            file: "packages/extra/PACKAGE.ts",
            packagePath: "packages/extra",
            value: S.Package({ targets: { gen: extraRuntimeDep } })
          }]
          : []),
        {
          file: "packages/mid/PACKAGE.ts",
          packagePath: "packages/mid",
          value: S.Package({ targets: { lib: midLib } })
        },
        {
          file: "packages/app/PACKAGE.ts",
          packagePath: "packages/app",
          value: S.Package({ targets: { check: appCheck, test: appTest } })
        }
      ]
    })

    const environment = {
      PATH: [tools, Path.dirname(process.execPath), "/usr/bin", "/bin"].join(Path.delimiter)
    }

    const sandboxRequests = new Map<string, ExecSandbox.Request>()
    const logs: Array<string> = []

    const syntheticLinuxHost = (): ExecSandbox.Host => ({
      ...ExecSandbox.host(),
      platform: "linux",
      executable: (name) => (name === "bwrap" ? "/usr/bin/bwrap" : ExecSandbox.host().executable(name))
    })

    const runTargets = async (
      patterns: ReadonlyArray<string>,
      opts: {
        readonly forceUnprovableHost?: boolean
        readonly beforeTargetRun?: (label: string) => void
      } = {}
    ) => {
      sandboxRequests.clear()
      const planned = await withPath(environment.PATH, () =>
        plan({
          index,
          cacheDirectory: ".flows",
          verb: "auto",
          patterns,
          environment
        }))
      const hostServices: ExecutionServices = opts.forceUnprovableHost === true
        ? {
          ...executionServicesLive,
          sandboxHost: () => ({ ...ExecSandbox.host(), executable: () => undefined })
        }
        : {
          ...executionServicesLive,
          sandboxHost: syntheticLinuxHost,
          target: (
            wsRoot,
            cacheDir,
            declaration,
            attrs,
            runId,
            sensitive,
            packageName,
            nixEnv,
            sandbox,
            output,
            searchPath
          ) => {
            const matchedLabel = index.labelOf(declaration) ?? declaration._tag
            if (sandbox !== undefined) sandboxRequests.set(matchedLabel, sandbox)
            opts.beforeTargetRun?.(matchedLabel)
            // Execute the real compiler/node process while recording the exact
            // confinement request built by PackageRunner.
            return executionServicesLive.target(
              wsRoot,
              cacheDir,
              declaration,
              attrs,
              runId,
              sensitive,
              packageName,
              nixEnv,
              sandbox === undefined ? undefined : { ...sandbox, policy: "none", scratch: undefined },
              output,
              searchPath
            )
          }
        }
      const summary = await withPath(environment.PATH, () =>
        Effect.runPromise(
          executeEffect(planned, {
            index,
            cacheDirectory: ".flows",
            verb: "auto",
            patterns,
            environment,
            log: (line) => logs.push(line)
          }).pipe(Effect.provideService(ExecutionServices, hostServices))
        ))
      return {
        planned,
        summary,
        status: Object.fromEntries(summary.results.map((row) => [row.label, row.status])),
        keys: Object.fromEntries(summary.results.map((row) => [row.label, row.key]))
      }
    }

    return { root, index, environment, sandboxRequests, logs, runTargets }
  }

  posixIt(
    "cuts off downstream typecheck and tsc builds on body-only edits while still catching runtime regressions and transitive type breaks",
    async () => {
      const ws = await createWorkspace()

      // Cold run: all four targets execute with real vibelang + node.
      const run1 = await ws.runTargets(["//packages/app:check", "//packages/app:test"])
      expect(run1.summary.ok).toBe(true)
      expect(run1.status).toEqual({
        "//packages/base:lib": "ran",
        "//packages/mid:lib": "ran",
        "//packages/app:check": "ran",
        "//packages/app:test": "ran"
      })

      // Verify enforced confinement: mid:lib and app:check see ONLY exact .d.ts + package.json boundary files.
      const midSandbox = ws.sandboxRequests.get("//packages/mid:lib")!
      expect(midSandbox.reads).toContain("packages/base/dist/esm/index.d.ts")
      expect(midSandbox.reads).toContain("packages/base/package.json")
      expect(midSandbox.reads).not.toContain("packages/base/dist/esm")
      expect(midSandbox.reads).not.toContain("packages/base/dist/esm/index.js")
      expect(midSandbox.reads).not.toContain("packages/base/dist/esm/index.d.ts.map")
      expect(midSandbox.reads).not.toContain("packages/base/src/index.ts")

      const appCheckSandbox = ws.sandboxRequests.get("//packages/app:check")!
      expect(appCheckSandbox.reads).toContain("packages/mid/dist/esm/index.d.ts")
      expect(appCheckSandbox.reads).toContain("packages/base/dist/esm/index.d.ts")
      expect(appCheckSandbox.reads).not.toContain("packages/mid/dist/esm/index.js")
      expect(appCheckSandbox.reads).not.toContain("packages/base/dist/esm/index.js")

      // Body-only edit to base that shifts .d.ts.map line numbers AND injects a runtime regression!
      await writeFile(
        ws.root,
        "packages/base/src/index.ts",
        "// extra comment shifts source and declaration map lines\n" +
          "export interface Token { readonly id: number }\n" +
          "export function compute(x: number): number { return x + 999 }\n" +
          "export function makeToken(id: number): Token { return { id } }\n"
      )

      const run2 = await ws.runTargets(["//packages/app:check", "//packages/app:test"])
      expect(run2.summary.ok).toBe(false)
      // Base rebuilt; mid:lib and app:check hit cache via closed declaration boundary;
      // app:test (runtime consumer through cutoff mid:lib) STILL ran and caught the bug!
      expect(run2.status).toEqual({
        "//packages/base:lib": "ran",
        "//packages/mid:lib": "hit",
        "//packages/app:check": "hit",
        "//packages/app:test": "failed"
      })
      expect(run2.keys["//packages/mid:lib"]).toBe(run1.keys["//packages/mid:lib"])
      expect(run2.keys["//packages/app:check"]).toBe(run1.keys["//packages/app:check"])
      expect(run2.keys["//packages/app:test"]).not.toBe(run1.keys["//packages/app:test"])

      // Fix the runtime regression (still body-only with identical .d.ts):
      await writeFile(
        ws.root,
        "packages/base/src/index.ts",
        "// fixed body\n" +
          "export interface Token { readonly id: number }\n" +
          "export function compute(x: number): number {\n  const step = x + 1\n  return step\n}\n" +
          "export function makeToken(id: number): Token { return { id } }\n"
      )
      const run3 = await ws.runTargets(["//packages/app:check", "//packages/app:test"])
      expect(run3.summary.ok).toBe(true)
      expect(run3.status).toEqual({
        "//packages/base:lib": "ran",
        "//packages/mid:lib": "hit",
        "//packages/app:check": "hit",
        "//packages/app:test": "ran"
      })

      // Transitive passthrough break: change Token.id from number to string in base.
      // mid/dist/esm/index.d.ts (`relay(t: Token): Token`) stays byte-identical, yet
      // app:check MUST invalidate and fail!
      await writeFile(
        ws.root,
        "packages/base/src/index.ts",
        "export interface Token { readonly id: string }\n" +
          "export function compute(x: number): number { return x + 1 }\n" +
          "export function makeToken(id: string): Token { return { id } }\n"
      )
      const run4 = await ws.runTargets(["//packages/app:check"])
      expect(run4.summary.ok).toBe(false)
      expect(run4.status).toEqual({
        "//packages/base:lib": "ran",
        "//packages/mid:lib": "ran",
        "//packages/app:check": "failed"
      })

      // Upstream producer failure blocks downstream targets instead of serving stale hits.
      await writeFile(
        ws.root,
        "packages/base/src/index.ts",
        "export function compute(x: number): number { return \"broken\" }\n"
      )
      const run5 = await ws.runTargets(["//packages/app:check"])
      expect(run5.summary.ok).toBe(false)
      expect(run5.status).toEqual({
        "//packages/base:lib": "failed",
        "//packages/mid:lib": "skipped",
        "//packages/app:check": "skipped"
      })
    },
    30_000
  )

  posixIt(
    "fails closed and promotes source-first, cache:false, unproven-host, and incremental producers to full runtime keys",
    async () => {
      // 1. Source-first producer exports (`./src/index.ts`): never cuts off.
      const srcFirst = await createWorkspace({ sourceFirstBase: true })
      const sf1 = await srcFirst.runTargets(["//packages/app:check"])
      expect(sf1.summary.ok).toBe(true)
      const promotedSandbox = srcFirst.sandboxRequests.get("//packages/mid:lib")!
      expect(promotedSandbox.reads).toContain("packages/base/dist/esm")
      expect(promotedSandbox.reads).toContain("packages/base/package.json")

      await writeFile(
        srcFirst.root,
        "packages/base/src/index.ts",
        "// body edit on source-first producer\n" +
          "export interface Token { readonly id: number }\n" +
          "export function compute(x: number): number { return x + 2 }\n" +
          "export function makeToken(id: number): Token { return { id } }\n"
      )
      const sf2 = await srcFirst.runTargets(["//packages/app:check"])
      expect(sf2.summary.ok).toBe(true)
      expect(sf2.status).toEqual({
        "//packages/base:lib": "ran",
        "//packages/mid:lib": "ran",
        "//packages/app:check": "ran"
      })

      // 2. Unproven producer (`cache: false`): never promotes to a closed declaration unit.
      const uncached = await createWorkspace({ baseCacheFalse: true })
      const uc1 = await uncached.runTargets(["//packages/app:check"])
      expect(uc1.summary.ok).toBe(true)
      await writeFile(
        uncached.root,
        "packages/base/src/index.ts",
        "// body edit on cache:false producer\n" +
          "export interface Token { readonly id: number }\n" +
          "export function compute(x: number): number { return x + 2 }\n" +
          "export function makeToken(id: number): Token { return { id } }\n"
      )
      const uc2 = await uncached.runTargets(["//packages/app:check"])
      expect(uc2.summary.ok).toBe(true)
      expect(uc2.status["//packages/mid:lib"]).toBe("ran")
      expect(uc2.status["//packages/app:check"]).toBe("ran")

      // 3. Host that cannot confine (workspace Sandbox.None): runs unproven, caches nothing, never cuts off.
      const unprovable = await createWorkspace({ sandboxNone: true })
      const up1 = await unprovable.runTargets(["//packages/app:check"], { forceUnprovableHost: true })
      expect(up1.summary.ok).toBe(true)
      const up2 = await unprovable.runTargets(["//packages/app:check"], { forceUnprovableHost: true })
      expect(up2.summary.ok).toBe(true)
      expect(up2.status).toEqual({
        "//packages/base:lib": "ran",
        "//packages/mid:lib": "ran",
        "//packages/app:check": "ran"
      })
    },
    45_000
  )

  posixIt(
    "fails closed on incremental producer tsconfigs and cascades fixed-point promotion across overlapping declarationDeps",
    async () => {
      // 1. Producer tsconfig enabling incremental: true fails closed.
      const incr = await createWorkspace({ baseTsconfigIncremental: true })
      const in1 = await incr.runTargets(["//packages/app:check"])
      expect(in1.summary.ok).toBe(true)
      await writeFile(
        incr.root,
        "packages/base/src/index.ts",
        "// body edit under incremental producer tsconfig\n" +
          "export interface Token { readonly id: number }\n" +
          "export function compute(x: number): number { return x + 2 }\n" +
          "export function makeToken(id: number): Token { return { id } }\n"
      )
      const in2 = await incr.runTargets(["//packages/app:check"])
      expect(in2.status["//packages/mid:lib"]).toBe("ran")

      // 2. Fixed-point cascading promotion: app declares declarationDeps: [base:lib, mid:lib].
      // Make mid's manifest source-first so mid fails closed; promoting mid pulls base into
      // app's runtime subgraph, which cascades and promotes base too (no partial boundary leak).
      const cascade = await createWorkspace({ appDeclaresBothBaseAndMid: true })
      await writeFile(
        cascade.root,
        "packages/mid/package.json",
        JSON.stringify({ name: "@acme/mid", version: "1.0.0", type: "module", exports: { ".": "./src/index.ts" } }) +
          "\n"
      )
      const ca1 = await cascade.runTargets(["//packages/app:check"])
      expect(ca1.summary.ok).toBe(true)
      const appSandbox = cascade.sandboxRequests.get("//packages/app:check")!
      expect(appSandbox.reads).toContain("packages/mid/dist/esm")
      expect(appSandbox.reads).toContain("packages/base/dist/esm")
      // Body-only edit to base must now invalidate app:check because base cascaded to runtime!
      await writeFile(
        cascade.root,
        "packages/base/src/index.ts",
        "// body edit after cascade promotion\n" +
          "export interface Token { readonly id: number }\n" +
          "export function compute(x: number): number { return x + 3 }\n" +
          "export function makeToken(id: number): Token { return { id } }\n"
      )
      const ca2 = await cascade.runTargets(["//packages/app:check"])
      expect(ca2.summary.ok).toBe(true)
      expect(ca2.status["//packages/app:check"]).toBe("ran")
    },
    45_000
  )

  posixIt("caches DtsBuild via CacheEvidence and cuts off consumers across shifted .d.ts.map", async () => {
    const dtsWs = await createWorkspace({ useDtsOnlyBase: true })
    await writeFile(
      dtsWs.root,
      "packages/app/src/index.ts",
      "import { compute } from \"@acme/base\"\nexport const result: number = compute(2)\n"
    )
    const d1 = await dtsWs.runTargets(["//packages/app:check"])
    expect(d1.summary.ok).toBe(true)
    expect(d1.status).toEqual({ "//packages/base:lib": "ran", "//packages/app:check": "ran" })
    const d2 = await dtsWs.runTargets(["//packages/app:check"])
    expect(d2.status).toEqual({ "//packages/base:lib": "hit", "//packages/app:check": "hit" })
    await writeFile(
      dtsWs.root,
      "packages/base/src/index.ts",
      "// shifted lines\nexport interface Token { readonly id: number }\n" +
        "export function compute(x: number): number { return x + 42 }\n" +
        "export function makeToken(id: number): Token { return { id } }\n"
    )
    const d3 = await dtsWs.runTargets(["//packages/app:check"])
    expect(d3.status).toEqual({ "//packages/base:lib": "ran", "//packages/app:check": "hit" })
  }, 30_000)

  posixIt(
    "preserves non-declaration dependencies alongside declarationDeps and rejects mid-run boundary tampering",
    async () => {
      // 1. Non-declaration dependency changes invalidate consumer even when declarationDeps stay cut off.
      const composed = await createWorkspace({ includeExtraSettledDep: true })
      const c1 = await composed.runTargets(["//packages/app:check"])
      expect(c1.summary.ok).toBe(true)
      await writeFile(composed.root, "packages/extra/stamp.txt", "stamp-2\n")
      const c2 = await composed.runTargets(["//packages/app:check"])
      expect(c2.summary.ok).toBe(true)
      expect(c2.status["//packages/base:lib"]).toBe("hit")
      expect(c2.status["//packages/mid:lib"]).toBe("hit")
      expect(c2.status["//packages/extra:gen"]).toBe("ran")
      expect(c2.status["//packages/app:check"]).toBe("ran")
      expect(c2.keys["//packages/app:check"]).not.toBe(c1.keys["//packages/app:check"])

      // 2. Mid-run mutation of an active declaration boundary refuses cache store.
      const toctou = await createWorkspace()
      let mutated = false
      const t1 = await toctou.runTargets(["//packages/app:check"], {
        beforeTargetRun: (label) => {
          if (label === "//packages/app:check" && !mutated) {
            mutated = true
            NodeFs.writeFileSync(
              Path.join(toctou.root, "packages/mid/dist/esm/index.d.ts"),
              "export declare function doubleCompute(x: number): number;\n" +
                "export declare function relay(t: import(\"@acme/base\").Token): import(\"@acme/base\").Token;\n" +
                "// tampered mid-run\n"
            )
          }
        }
      })
      expect(t1.summary.ok).toBe(true)
      expect(toctou.logs.join("\n")).toContain("a declaration boundary changed while it ran")
      const t2 = await toctou.runTargets(["//packages/app:check"])
      expect(t2.status["//packages/app:check"]).toBe("ran")
    },
    45_000
  )

  posixIt(
    "never bind-mounts a symlinked producer package.json in sandboxRequest on fail-closed promotion",
    async () => {
      const ws = await createWorkspace()
      const planned = await withPath(ws.environment.PATH, () =>
        plan({
          index: ws.index,
          cacheDirectory: ".flows",
          verb: "auto",
          patterns: ["//packages/mid:lib"],
          environment: ws.environment
        }))
      // Replace producer package.json with a symlink before constructing sandboxRequest.
      await writeFile(ws.root, "outside-secret.json", "{\"name\":\"secret\"}\n")
      await Fs.rm(Path.join(ws.root, "packages/base/package.json"))
      await Fs.symlink("../../outside-secret.json", Path.join(ws.root, "packages/base/package.json"))

      const midNode = planned.nodes.get("//packages/mid:lib")!
      const request = sandboxRequest(midNode, planned.nodes, ws.index.workspace, ".flows", [], ws.root)
      expect(request.reads).not.toContain("packages/base/package.json")
    }
  )
})
