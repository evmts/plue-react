/**
 * Automatic TypeScript `declarationDeps` narrowing, opt-out and fail-closed
 * fallback, plus shadow-only named-export fingerprint evaluation.
 *
 * Exercises pure eligibility/export/shadow invariants alongside real end-to-end
 * `PackageExec.plan`, `PackageRunner.executeEffect`, and `vibelang` compiler
 * runs (no mocks).
 */
import { Smithers as S } from "@smthrs/targets"
import * as ExecSandbox from "@smthrs/targets/ExecSandbox"
import * as Effect from "effect/Effect"
import { spawnSync } from "node:child_process"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { PackageNode } from "../src/internal/PackageOptions.ts"
import { executeEffect, ExecutionServices, executionServicesLive } from "../src/internal/PackageRunner.ts"
import * as TsDeclarationBoundary from "../src/internal/TsDeclarationBoundary.ts"
import * as TsDeclarationConsumerDemand from "../src/internal/TsDeclarationConsumerDemand.ts"
import * as TsDeclarationEligibility from "../src/internal/TsDeclarationEligibility.ts"
import * as TsDeclarationExports from "../src/internal/TsDeclarationExports.ts"
import * as TsDeclarationShadow from "../src/internal/TsDeclarationShadow.ts"
import * as TsDeclarationSurface from "../src/internal/TsDeclarationSurface.ts"
import { plan } from "../src/PackageExec.ts"
import { PackageIndex } from "../src/PackageIndex.ts"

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

const fakeNode = (overrides: Partial<PackageNode> & { readonly label: string; readonly rule: string }): PackageNode =>
  ({
    target: overrides.rule,
    kinds: ["build"],
    attrs: {},
    dependencies: [],
    declaredInputs: [],
    declaredOutputs: undefined,
    cacheable: true,
    cacheLookup: "not-wired",
    wouldRun: true,
    keyMaterial: { body: {}, inputs: {}, layers: [], capabilities: [] },
    keyPreview: `key:${overrides.label}`,
    mode: "execute",
    packagePath: "",
    declaration: {} as PackageNode["declaration"],
    serviceDeps: [],
    refusal: undefined,
    sandbox: undefined,
    secrets: [],
    argv: undefined,
    shards: 1,
    timeoutMs: 1_000,
    cwd: ".",
    env: {},
    absoluteEnv: [],
    writeSet: [],
    readSet: [],
    externalReads: [],
    outDirs: [],
    outFiles: [],
    overlays: [],
    emit: undefined,
    stdoutPath: undefined,
    members: [],
    aliasOf: undefined,
    materializeOf: undefined,
    gateDeps: [],
    cleanOutDirs: [],
    cleanPaths: [],
    family: "tool",
    lane: undefined,
    ...overrides
  }) as unknown as PackageNode

describe("TsDeclarationBoundary declaration-emit inspection and TsDeclarationEligibility", () => {
  it("checks producer declaration emission when requireDeclaration is enabled", async () => {
    const root = await makeTempDir("smithers-decl-emit-")
    await writeFile(root, "tsconfig.base.json", JSON.stringify({ compilerOptions: { declaration: true } }))
    await writeFile(root, "packages/a/tsconfig.json", JSON.stringify({ extends: "../../tsconfig.base.json" }))
    await writeFile(
      root,
      "packages/b/tsconfig.json",
      JSON.stringify({ compilerOptions: { emitDeclarationOnly: true } })
    )
    await writeFile(root, "packages/c/tsconfig.json", JSON.stringify({ compilerOptions: { strict: true } }))

    expect(
      TsDeclarationBoundary.inspectProducerTsconfig(root, "packages/a/tsconfig.json", { requireDeclaration: true })
    ).toEqual({ ok: true })
    expect(
      TsDeclarationBoundary.inspectProducerTsconfig(root, "packages/b/tsconfig.json", { requireDeclaration: true })
    ).toEqual({ ok: true })
    expect(
      TsDeclarationBoundary.inspectProducerTsconfig(root, "packages/c/tsconfig.json", { requireDeclaration: true })
    ).toEqual({ ok: false, reason: "producer-tsconfig-no-declaration-emit" })
    expect(
      TsDeclarationBoundary.inspectProducerTsconfig(root, "packages/c/tsconfig.json", { requireDeclaration: false })
    ).toEqual({ ok: true })
    expect(TsDeclarationBoundary.inspectProducerTsconfig(root, undefined, { requireDeclaration: true })).toEqual({
      ok: true
    })
  })

  it("handles environment opt-out and consumer/producer fail-closed eligibility cases", async () => {
    expect(TsDeclarationEligibility.isAutoDeclarationDepsDisabled({})).toBe(false)
    expect(TsDeclarationEligibility.isAutoDeclarationDepsDisabled({ SMTHRS_DECLARATION_DEPS_AUTO: "0" })).toBe(true)
    expect(TsDeclarationEligibility.isAutoDeclarationDepsDisabled({ SMTHRS_DECLARATION_DEPS_AUTO: " FALSE " })).toBe(
      true
    )
    expect(TsDeclarationEligibility.isAutoDeclarationDepsDisabled({ SMTHRS_DECLARATION_DEPS_AUTO: "off" })).toBe(true)
    expect(TsDeclarationEligibility.isAutoDeclarationDepsDisabled({ SMTHRS_DECLARATION_DEPS_AUTO: "no" })).toBe(true)
    expect(TsDeclarationEligibility.isAutoDeclarationDepsDisabled({ SMTHRS_DECLARATION_DEPS_AUTO: "1" })).toBe(false)

    const root = await makeTempDir("smithers-decl-elig-")
    await writeFile(
      root,
      "packages/base/package.json",
      JSON.stringify({ name: "@acme/base", exports: { ".": { types: "./dist/esm/index.d.ts" } } })
    )
    await writeFile(
      root,
      "packages/base/tsconfig.json",
      JSON.stringify({ compilerOptions: { declaration: true }, include: ["src"] })
    )
    await writeFile(
      root,
      "packages/mid/package.json",
      JSON.stringify({ name: "@acme/mid", exports: { ".": { types: "./dist/esm/index.d.ts" } } })
    )
    await writeFile(
      root,
      "packages/mid/tsconfig.json",
      JSON.stringify({ compilerOptions: { declaration: true }, include: ["src"] })
    )
    await writeFile(
      root,
      "packages/app/tsconfig.json",
      JSON.stringify({ compilerOptions: { strict: true }, include: ["src"] })
    )
    await writeFile(
      root,
      "tsconfig.root.json",
      JSON.stringify({ compilerOptions: { strict: true }, include: ["app-src"] })
    )

    const baseTsconfig = S.file("tsconfig.json")
    const midTsconfig = S.file("tsconfig.json")
    const appTsconfig = S.file("tsconfig.json")
    const rootTsconfig = S.file("tsconfig.root.json")

    const makeBaseNode = (overrides: Partial<PackageNode> = {}) =>
      Object.assign(
        fakeNode({
          label: "//packages/base:lib",
          rule: "TsBuild",
          packagePath: "packages/base",
          attrs: { tool: { name: "tsc" }, tsconfig: baseTsconfig, cwd: "packages/base" },
          declaredInputs: [{
            declaration: baseTsconfig,
            files: [{ path: "packages/base/tsconfig.json", digest: "d1" }],
            digest: "d1"
          }],
          declaredOutputs: { cwd: "packages/base", paths: ["dist/esm", "."] },
          outDirs: ["packages/base/dist/esm"]
        }),
        overrides
      )

    const appInputs = [{
      declaration: appTsconfig,
      files: [{ path: "packages/app/tsconfig.json", digest: "da" }],
      digest: "da"
    }]

    // Consumer env opt-out, cache:false, sandbox:none, missing tsconfig, accessor property.
    const validBase = makeBaseNode()
    const baseMap = new Map<string, PackageNode>([[validBase.label, validBase]])
    expect(
      TsDeclarationEligibility.selectAutoDeclarationDeps({
        workspaceRoot: root,
        environment: { SMTHRS_DECLARATION_DEPS_AUTO: "0" },
        consumerPackagePath: "packages/app",
        consumerAttrs: { tsconfig: appTsconfig },
        consumerDeclaredInputs: appInputs,
        candidates: [{ target: "b", node: validBase }],
        runtimeDepLabels: [],
        nodes: baseMap
      })
    ).toMatchObject({ mode: "disabled-by-env", reason: "env-opt-out", eligible: [] })

    expect(
      TsDeclarationEligibility.selectAutoDeclarationDeps({
        workspaceRoot: root,
        environment: {},
        consumerPackagePath: "packages/app",
        consumerAttrs: { tsconfig: appTsconfig, cache: false },
        consumerDeclaredInputs: appInputs,
        candidates: [{ target: "b", node: validBase }],
        runtimeDepLabels: [],
        nodes: baseMap
      })
    ).toMatchObject({ mode: "consumer-ineligible", reason: "consumer-cache-false" })

    expect(
      TsDeclarationEligibility.selectAutoDeclarationDeps({
        workspaceRoot: root,
        environment: {},
        consumerPackagePath: "packages/app",
        consumerAttrs: { tsconfig: appTsconfig, sandbox: "none" },
        consumerDeclaredInputs: appInputs,
        candidates: [{ target: "b", node: validBase }],
        runtimeDepLabels: [],
        nodes: baseMap
      })
    ).toMatchObject({ mode: "consumer-ineligible", reason: "consumer-sandbox-none" })

    expect(
      TsDeclarationEligibility.selectAutoDeclarationDeps({
        workspaceRoot: root,
        environment: {},
        consumerPackagePath: "packages/app",
        consumerAttrs: null,
        consumerDeclaredInputs: [],
        candidates: [{ target: "b", node: validBase }],
        runtimeDepLabels: [],
        nodes: baseMap
      })
    ).toMatchObject({ mode: "consumer-ineligible", reason: "consumer-missing-tsconfig" })

    expect(
      TsDeclarationEligibility.selectAutoDeclarationDeps({
        workspaceRoot: root,
        environment: {},
        consumerPackagePath: "packages/app",
        consumerAttrs: { tsconfig: appTsconfig },
        consumerDeclaredInputs: [],
        candidates: [{ target: "b", node: validBase }],
        runtimeDepLabels: [],
        nodes: baseMap
      })
    ).toMatchObject({ mode: "consumer-ineligible", reason: "consumer-missing-tsconfig" })

    // Accessor getter on consumerAttrs is ignored safely by readOwn (no accessor invocation).
    const accessorAttrs: Record<string, unknown> = { tsconfig: appTsconfig }
    Object.defineProperty(accessorAttrs, "cache", {
      get: () => false,
      enumerable: true
    })
    expect(
      TsDeclarationEligibility.selectAutoDeclarationDeps({
        workspaceRoot: root,
        environment: {},
        consumerPackagePath: "packages/app",
        consumerAttrs: accessorAttrs,
        consumerDeclaredInputs: appInputs,
        candidates: [{ target: "b", node: validBase }],
        runtimeDepLabels: [],
        nodes: baseMap
      }).eligible
    ).toHaveLength(1)

    // Root consumer (packagePath: "") with safe non-overlapping tsconfig is eligible.
    expect(
      TsDeclarationEligibility.selectAutoDeclarationDeps({
        workspaceRoot: root,
        environment: {},
        consumerPackagePath: "",
        consumerAttrs: { tsconfig: rootTsconfig },
        consumerDeclaredInputs: [{
          declaration: rootTsconfig,
          files: [{ path: "tsconfig.root.json", digest: "dr" }],
          digest: "dr"
        }],
        candidates: [{ target: "b", node: validBase }],
        runtimeDepLabels: [],
        nodes: baseMap
      }).eligible
    ).toHaveLength(1)

    // Producer-side rejection checks: rule, tool, refusal, cacheable, cache:false attr, sandbox, root pkg,
    // same/nested pkg, empty outDirs, bad tsconfig, bad manifest, cycle, missing upstream, bad upstream,
    // unclosed upstream & isolated internal Filegroups.
    const fgShared = fakeNode({
      label: "//packages/base:shared",
      rule: "Filegroup",
      packagePath: "packages/base",
      declaredInputs: [{
        declaration: S.file("src/a.ts"),
        files: [{ path: "packages/base/src/a.ts", digest: "x" }],
        digest: "x"
      }]
    })
    const fgDiamondA = fakeNode({
      label: "//packages/base:fgA",
      rule: "Filegroup",
      packagePath: "packages/base",
      dependencies: [fgShared.label]
    })
    const fgDiamondB = fakeNode({
      label: "//packages/base:fgB",
      rule: "Filegroup",
      packagePath: "packages/base",
      // Both the direct path and the path through A reach the same internal input.
      dependencies: [fgDiamondA.label, fgShared.label]
    })
    const fgWithOutDir = fakeNode({
      label: "//packages/base:fgOutDir",
      rule: "Filegroup",
      outDirs: ["packages/base/out"]
    })
    const fgWithOutFile = fakeNode({
      label: "//packages/base:fgOutFile",
      rule: "Filegroup",
      outFiles: ["packages/base/out.txt"]
    })
    const fgWithGitDiff = fakeNode({
      label: "//packages/base:fgDiff",
      rule: "Filegroup",
      declaredInputs: [{
        declaration: {
          _tag: "GitDiff",
          base: "HEAD"
        } as unknown as PackageNode["declaredInputs"][number]["declaration"],
        files: [],
        digest: "gd"
      }]
    })
    const fgWithLink = fakeNode({
      label: "//packages/base:fgLink",
      rule: "Filegroup",
      declaredInputs: [{
        declaration: S.file("src/link.ts"),
        files: [{ path: "packages/base/src/link.ts", digest: "lk", link: "../other" }],
        digest: "lk"
      }]
    })
    const fgOutside = fakeNode({
      label: "//packages/base:fgOut",
      rule: "Filegroup",
      declaredInputs: [{
        declaration: S.file("src/x.ts"),
        files: [{ path: "packages/other/src/x.ts", digest: "ox" }],
        digest: "ox"
      }]
    })
    const runtimeFilegroup = fakeNode({
      label: "//packages/extra:fg",
      rule: "Filegroup",
      declaredInputs: [
        {
          declaration: {
            _tag: "GitDiff",
            base: "HEAD"
          } as unknown as PackageNode["declaredInputs"][number]["declaration"],
          files: [],
          digest: "gd2"
        },
        {
          declaration: S.file("src/info.txt"),
          files: [
            { path: "packages/extra/info.txt", digest: "inf" },
            { path: "packages/extra/link.txt", digest: "lnk", link: "info.txt" }
          ],
          digest: "inf"
        }
      ],
      dependencies: ["//packages/extra:leaf"]
    })
    const runtimeLeaf = fakeNode({
      label: "//packages/extra:leaf",
      rule: "Shell.Build",
      outFiles: ["packages/extra/out.txt"],
      outDirs: ["packages/extra/out"]
    })

    const cyclicA = makeBaseNode({
      label: "//packages/base:cycA",
      dependencies: ["//packages/base:cycB"],
      declarationDepLabels: ["//packages/base:cycB"]
    })
    const cyclicB = makeBaseNode({
      label: "//packages/base:cycB",
      dependencies: ["//packages/base:cycA"],
      declarationDepLabels: ["//packages/base:cycA"]
    })
    const missingUpstream = makeBaseNode({
      label: "//packages/base:missUp",
      dependencies: ["//packages/ghost:lib"],
      declarationDepLabels: ["//packages/ghost:lib"]
    })
    const badUpstream = makeBaseNode({
      label: "//packages/base:badUp",
      cacheable: false
    })
    const dependsOnBadUpstream = fakeNode({
      label: "//packages/mid:lib",
      rule: "TsBuild",
      packagePath: "packages/mid",
      attrs: { tool: { name: "tsc" }, tsconfig: midTsconfig, cwd: "packages/mid" },
      declaredInputs: [{
        declaration: midTsconfig,
        files: [{ path: "packages/mid/tsconfig.json", digest: "dm" }],
        digest: "dm"
      }],
      declaredOutputs: undefined,
      outDirs: ["packages/mid/dist/esm"],
      dependencies: [badUpstream.label],
      declarationDepLabels: [badUpstream.label]
    })

    const badCandidates: ReadonlyArray<PackageNode> = [
      fakeNode({ label: "//packages/base:shell", rule: "Shell.Build" }),
      makeBaseNode({ label: "//packages/base:prog", attrs: { tool: { name: "program" }, tsconfig: baseTsconfig } }),
      makeBaseNode({ label: "//packages/base:refused", refusal: "broken" }),
      makeBaseNode({ label: "//packages/base:uncached", cacheable: false }),
      makeBaseNode({
        label: "//packages/base:cacheAttrFalse",
        attrs: { tool: { name: "tsc" }, tsconfig: baseTsconfig, cache: false }
      }),
      makeBaseNode({ label: "//packages/base:noSandbox", sandbox: "none" }),
      makeBaseNode({
        label: "//:rootLib",
        packagePath: "",
        attrs: { tool: { name: "tsc" }, tsconfig: baseTsconfig }
      }),
      makeBaseNode({
        label: "//packages/app:samePkg",
        packagePath: "packages/app",
        attrs: { tool: { name: "tsc" }, tsconfig: baseTsconfig, cwd: "packages/app" }
      }),
      makeBaseNode({ label: "//packages/base:noOut", declaredOutputs: undefined, outDirs: [] }),
      makeBaseNode({
        label: "//packages/base:noDeclEmit",
        declaredInputs: [{
          declaration: baseTsconfig,
          files: [{ path: "packages/c/tsconfig.json", digest: "dc" }],
          digest: "dc"
        }]
      }),
      cyclicA,
      missingUpstream,
      dependsOnBadUpstream,
      makeBaseNode({ label: "//packages/base:unclosedMissing", dependencies: ["//packages/base:absent"] }),
      makeBaseNode({ label: "//packages/base:unclosedShell", dependencies: [runtimeLeaf.label] }),
      makeBaseNode({ label: "//packages/base:unclosedOutDir", dependencies: [fgWithOutDir.label] }),
      makeBaseNode({ label: "//packages/base:unclosedOutFile", dependencies: [fgWithOutFile.label] }),
      makeBaseNode({ label: "//packages/base:unclosedDiff", dependencies: [fgWithGitDiff.label] }),
      makeBaseNode({ label: "//packages/base:unclosedLink", dependencies: [fgWithLink.label] }),
      makeBaseNode({ label: "//packages/base:unclosedOutside", dependencies: [fgOutside.label] })
    ]
    await writeFile(root, "packages/c/tsconfig.json", JSON.stringify({ compilerOptions: { strict: true } }))

    const validWithDiamondFg = makeBaseNode({
      label: "//packages/base:withFg",
      dependencies: [fgDiamondA.label, fgDiamondB.label]
    })
    const validMid = fakeNode({
      label: "//packages/mid:valid",
      rule: "TsBuild",
      packagePath: "packages/mid",
      attrs: { tool: { name: "tsc" }, tsconfig: midTsconfig, cwd: "packages/mid" },
      declaredInputs: [{
        declaration: midTsconfig,
        files: [{ path: "packages/mid/tsconfig.json", digest: "dm" }],
        digest: "dm"
      }],
      outDirs: ["packages/mid/dist/esm", ""],
      dependencies: [validWithDiamondFg.label],
      declarationDepLabels: [validWithDiamondFg.label]
    })

    const allNodes = new Map<string, PackageNode>(
      [
        fgShared,
        fgDiamondA,
        fgDiamondB,
        fgWithOutDir,
        fgWithOutFile,
        fgWithGitDiff,
        fgWithLink,
        fgOutside,
        runtimeFilegroup,
        runtimeLeaf,
        cyclicB,
        badUpstream,
        validWithDiamondFg,
        validMid,
        ...badCandidates
      ].map((n) => [n.label, n])
    )

    const selection = TsDeclarationEligibility.selectAutoDeclarationDeps({
      workspaceRoot: root,
      environment: {},
      consumerPackagePath: "packages/app",
      consumerAttrs: { tsconfig: appTsconfig },
      consumerDeclaredInputs: [
        ...appInputs,
        {
          declaration: S.file("src/ok.ts"),
          files: [
            { path: "packages/app/src/ok.ts", digest: "ok" },
            { path: "packages/app/src/self-link.ts", digest: "sl", link: "ok.ts" }
          ],
          digest: "ok"
        }
      ],
      candidates: [...badCandidates, validWithDiamondFg, validMid].map((node) => ({ target: node.label, node })),
      runtimeDepLabels: [runtimeFilegroup.label, runtimeLeaf.label, "//packages/missing:dep"],
      nodes: allNodes
    })

    expect(selection.mode).toBe("auto")
    // A rejected candidate that exposes base/out.txt makes base visible at
    // runtime. The same restriction propagates through mid.
    expect(selection.eligible).toEqual([])
    const isolated = TsDeclarationEligibility.selectAutoDeclarationDeps({
      workspaceRoot: root,
      environment: {},
      consumerPackagePath: "packages/app",
      consumerAttrs: { tsconfig: appTsconfig },
      consumerDeclaredInputs: appInputs,
      candidates: [validWithDiamondFg, validMid].map((node) => ({ target: node.label, node })),
      runtimeDepLabels: [runtimeFilegroup.label, runtimeLeaf.label],
      nodes: allNodes
    })
    expect(isolated.eligible.map((entry) => entry.node.label)).toEqual([validWithDiamondFg.label, validMid.label])
    // Two declaration paths to the same base are a DAG, even if one is direct.
    const diamond = {
      ...validMid,
      label: "//packages/mid:diamond",
      dependencies: [validMid.label, validWithDiamondFg.label],
      declarationDepLabels: [validMid.label, validWithDiamondFg.label]
    }
    const sharedBase = TsDeclarationEligibility.selectAutoDeclarationDeps({
      workspaceRoot: root,
      environment: {},
      consumerPackagePath: "packages/app",
      consumerAttrs: { tsconfig: appTsconfig },
      consumerDeclaredInputs: appInputs,
      candidates: [{ target: diamond.label, node: diamond }],
      runtimeDepLabels: [],
      nodes: new Map(allNodes).set(diamond.label, diamond)
    })
    expect(sharedBase.eligible.map((entry) => entry.node.label)).toEqual([diamond.label])
    const reasons = new Map(selection.skipped.map((item) => [item.label, item.reason]))
    expect(reasons.get("//packages/base:shell")).toBe("producer-rule-ineligible:Shell.Build")
    expect(reasons.get("//packages/base:prog")).toBe("producer-tool-not-tsc")
    expect(reasons.get("//packages/base:refused")).toBe("producer-refused")
    expect(reasons.get("//packages/base:uncached")).toBe("producer-not-cacheable")
    expect(reasons.get("//packages/base:cacheAttrFalse")).toBe("producer-not-cacheable")
    expect(reasons.get("//packages/base:noSandbox")).toBe("producer-sandbox-none")
    expect(reasons.get("//:rootLib")).toBe("root-package-producer-not-isolated")
    expect(reasons.get("//packages/app:samePkg")).toBe("same-or-nested-producer-package:packages/app")
    expect(reasons.get("//packages/base:noOut")).toBe("no-output-directories")
    expect(reasons.get("//packages/base:noDeclEmit")).toBe("producer-tsconfig-no-declaration-emit")
    expect(reasons.get("//packages/base:cycA")).toContain("producer-cycle")
    expect(reasons.get("//packages/base:missUp")).toBe("missing-upstream-producer://packages/ghost:lib")
    expect(reasons.get("//packages/mid:lib")).toContain("unclosed-upstream-declaration://packages/base:badUp")
    expect(reasons.get("//packages/base:unclosedMissing")).toBe("unclosed-upstream-dependency://packages/base:absent")
    expect(reasons.get("//packages/base:unclosedShell")).toBe("unclosed-upstream-dependency://packages/extra:leaf")
    expect(reasons.get("//packages/base:unclosedOutDir")).toContain("unclosed-upstream-dependency")
    expect(reasons.get("//packages/base:unclosedOutFile")).toContain("unclosed-upstream-dependency")
    expect(reasons.get("//packages/base:unclosedDiff")).toContain("unclosed-upstream-dependency")
    expect(reasons.get("//packages/base:unclosedLink")).toContain("unclosed-upstream-dependency")
    expect(reasons.get("//packages/base:unclosedOutside")).toContain("unclosed-upstream-dependency")

    // Fixed-point cascade: when mid fails closed (source-first), promoting mid pulls base into runtime
    // subgraph and cascades base out of eligible too.
    await writeFile(
      root,
      "packages/mid/package.json",
      JSON.stringify({ name: "@acme/mid", exports: { ".": "./src/index.ts" } })
    )
    const cascaded = TsDeclarationEligibility.selectAutoDeclarationDeps({
      workspaceRoot: root,
      environment: {},
      consumerPackagePath: "packages/app",
      consumerAttrs: { tsconfig: appTsconfig },
      consumerDeclaredInputs: appInputs,
      candidates: [
        { target: validWithDiamondFg.label, node: validWithDiamondFg },
        { target: validMid.label, node: validMid }
      ],
      runtimeDepLabels: [],
      nodes: allNodes
    })
    expect(cascaded.eligible).toEqual([])
    const cascadeReasons = new Map(cascaded.skipped.map((item) => [item.label, item.reason]))
    expect(cascadeReasons.get(validMid.label)).toContain("source-first-manifest")
    expect(cascadeReasons.get(validWithDiamondFg.label)).toContain("producer-also-runtime-dependency")
  })
})

describe("real end-to-end automatic declarationDeps narrowing, opt-out, and fallback", () => {
  interface AutoMonorepoOptions {
    readonly explicitEmptyOptOut?: boolean
    readonly explicitPartialDeclDeps?: boolean
    readonly sourceFirstBase?: boolean
    readonly baseTsconfigIncremental?: boolean
    readonly baseNoDeclarationEmit?: boolean
    readonly useDtsOnlyBase?: boolean
    readonly samePackageCheck?: boolean
    readonly appBuildMode?: boolean
    readonly appTsconfigEscapes?: boolean
    readonly baseProgramTool?: boolean
    readonly sandboxNone?: boolean
    readonly extraEnv?: Readonly<Record<string, string | undefined>>
  }

  const createAutoWorkspace = async (options: AutoMonorepoOptions = {}) => {
    const baseDir = await makeTempDir("smithers-decl-auto-e2e-")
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

    await writeFile(root, "package.json", JSON.stringify({ name: "auto-ws", private: true }) + "\n")
    await writeFile(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n")
    await writeFile(root, "node_modules/marker/index.txt", "installed\n")

    const baseManifest = options.sourceFirstBase === true
      ? { name: "@acme/base", version: "1.0.0", type: "module", exports: { ".": "./src/index.ts" } }
      : options.useDtsOnlyBase === true
      ? {
        name: "@acme/base",
        version: "1.0.0",
        type: "module",
        exports: { ".": { types: "./dist-types/index.d.ts", import: "./dist-types/index.d.ts" } }
      }
      : {
        name: "@acme/base",
        version: "1.0.0",
        type: "module",
        exports: { ".": { types: "./dist/esm/index.d.ts", import: "./dist/esm/index.js" } }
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
          declaration: options.baseNoDeclarationEmit === true ? false : true,
          declarationMap: options.baseNoDeclarationEmit === true ? false : true,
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
    if (options.baseProgramTool === true) {
      await writeFile(root, "packages/base/build.mjs", "console.log('noop')\n")
    }

    await writeFile(
      root,
      "packages/mid/package.json",
      JSON.stringify({
        name: "@acme/mid",
        version: "1.0.0",
        type: "module",
        exports: { ".": { types: "./dist/esm/index.d.ts", import: "./dist/esm/index.js" } }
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
          ...(options.appTsconfigEscapes === true ? { paths: { "@leak/*": ["../base/src/*"] } } : {})
        },
        include: ["src/**/*.ts"]
      }) + "\n"
    )
    await writeFile(
      root,
      "packages/app/src/index.ts",
      options.useDtsOnlyBase === true
        ? "import { compute } from \"@acme/base\"\nexport const result: number = compute(2)\n"
        : "import { doubleCompute, relay } from \"@acme/mid\"\n" +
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
        cwd: "packages/base"
      })
      : options.baseProgramTool === true
      ? S.TsBuild({
        srcs: [S.glob("src/**/*.ts")],
        entries: [S.file("src/index.ts")],
        tsconfig: S.file("tsconfig.json"),
        tool: { name: "program", entry: S.file("build.mjs") },
        format: "esm",
        outDir: "dist",
        cwd: "packages/base"
      })
      : S.TsBuild({
        srcs: [S.glob("src/**/*.ts")],
        entries: [S.file("src/index.ts")],
        tsconfig: S.file("tsconfig.json"),
        tool: { name: "tsc" },
        format: "esm",
        outDir: "dist",
        cwd: "packages/base"
      })

    const baseSelfCheck = S.Typecheck({
      srcs: [S.glob("src/**/*.ts")],
      tsconfig: S.file("tsconfig.json"),
      buildMode: false,
      incremental: false,
      cwd: "packages/base"
    }).provide(baseTarget)

    const midLib = S.TsBuild({
      srcs: [S.glob("src/**/*.ts")],
      entries: [S.file("src/index.ts")],
      ...(options.explicitEmptyOptOut === true ? { declarationDeps: [] } : {}),
      tsconfig: S.file("tsconfig.json"),
      tool: { name: "tsc" },
      format: "esm",
      outDir: "dist",
      cwd: "packages/mid"
    }).provide(baseTarget)

    const appCheck = S.Typecheck({
      srcs: [S.glob("src/**/*.ts")],
      ...(options.explicitEmptyOptOut === true
        ? { declarationDeps: [] }
        : options.explicitPartialDeclDeps === true
        ? { declarationDeps: [midLib] }
        : {}),
      tsconfig: S.file("tsconfig.json"),
      buildMode: options.appBuildMode === true,
      incremental: false,
      cwd: "packages/app"
    }).provide(
      ...(options.explicitPartialDeclDeps === true
        ? [baseTarget]
        : [options.useDtsOnlyBase === true ? baseTarget : midLib])
    )

    const appTest = S.NodeTest({
      runner: S.testRunner([S.file("test/runtime.test.mjs")]),
      srcs: [S.file("test/runtime.test.mjs")],
      cwd: "packages/app"
    }).provide(midLib)

    const index = PackageIndex.make({
      root,
      workspace: S.Workspace("auto-ws", {
        repository: "git+https://example.invalid/auto-ws.git",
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
          value: S.Package({
            targets: options.samePackageCheck === true
              ? { lib: baseTarget, check: baseSelfCheck }
              : { lib: baseTarget }
          })
        },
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

    const environment: Record<string, string | undefined> = {
      PATH: [tools, Path.dirname(process.execPath), "/usr/bin", "/bin"].join(Path.delimiter),
      ...options.extraEnv
    }

    const sandboxRequests = new Map<string, ExecSandbox.Request>()
    const syntheticLinuxHost = (): ExecSandbox.Host => ({
      ...ExecSandbox.host(),
      platform: "linux",
      executable: (name) => (name === "bwrap" ? "/usr/bin/bwrap" : ExecSandbox.host().executable(name))
    })

    const runTargets = async (
      patterns: ReadonlyArray<string>,
      opts: { readonly forceUnprovableHost?: boolean } = {}
    ) => {
      sandboxRequests.clear()
      const planned = await withPath(
        environment["PATH"]!,
        () => plan({ index, cacheDirectory: ".flows", verb: "auto", patterns, environment })
      )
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
      const summary = await withPath(environment["PATH"]!, () =>
        Effect.runPromise(
          executeEffect(planned, {
            index,
            cacheDirectory: ".flows",
            verb: "auto",
            patterns,
            environment
          }).pipe(Effect.provideService(ExecutionServices, hostServices))
        ))
      return {
        planned,
        summary,
        status: Object.fromEntries(summary.results.map((row) => [row.label, row.status])),
        keys: Object.fromEntries(summary.results.map((row) => [row.label, row.key]))
      }
    }

    return { root, index, environment, sandboxRequests, runTargets }
  }

  posixIt(
    "automatically narrows eligible deps on nonincremental tsc boundaries while propagating runtime keys to tests",
    async () => {
      const ws = await createAutoWorkspace()
      const run1 = await ws.runTargets(["//packages/app:check", "//packages/app:test"])
      expect(run1.summary.ok).toBe(true)
      expect(run1.planned.nodes.get("//packages/mid:lib")!.declarationDepLabels).toEqual(["//packages/base:lib"])
      expect(run1.planned.nodes.get("//packages/app:check")!.declarationDepLabels).toEqual(["//packages/mid:lib"])
      expect(run1.planned.nodes.get("//packages/app:test")!.declarationDepLabels).toBeUndefined()

      // Confinement grants only exact .d.ts + package.json boundary files to auto-narrowed consumers.
      const midSandbox = ws.sandboxRequests.get("//packages/mid:lib")!
      expect(midSandbox.reads).toContain("packages/base/dist/esm/index.d.ts")
      expect(midSandbox.reads).toContain("packages/base/package.json")
      expect(midSandbox.reads).not.toContain("packages/base/dist/esm/index.js")

      // Body-only edit injecting a runtime regression: mid:lib and app:check hit cache automatically,
      // while app:test runs and catches the bug!
      await writeFile(
        ws.root,
        "packages/base/src/index.ts",
        "// shifted line\nexport interface Token { readonly id: number }\n" +
          "export function compute(x: number): number { return x + 999 }\n" +
          "export function makeToken(id: number): Token { return { id } }\n"
      )
      const run2 = await ws.runTargets(["//packages/app:check", "//packages/app:test"])
      expect(run2.summary.ok).toBe(false)
      expect(run2.status).toEqual({
        "//packages/base:lib": "ran",
        "//packages/mid:lib": "hit",
        "//packages/app:check": "hit",
        "//packages/app:test": "failed"
      })
      expect(run2.keys["//packages/mid:lib"]).toBe(run1.keys["//packages/mid:lib"])
      expect(run2.keys["//packages/app:check"]).toBe(run1.keys["//packages/app:check"])
      expect(run2.keys["//packages/app:test"]).not.toBe(run1.keys["//packages/app:test"])

      // Transitive passthrough type break still invalidates and fails app:check.
      await writeFile(
        ws.root,
        "packages/base/src/index.ts",
        "export interface Token { readonly id: string }\n" +
          "export function compute(x: number): number { return x + 1 }\n" +
          "export function makeToken(id: string): Token { return { id } }\n"
      )
      const run3 = await ws.runTargets(["//packages/app:check"])
      expect(run3.summary.ok).toBe(false)
      expect(run3.status).toEqual({
        "//packages/base:lib": "ran",
        "//packages/mid:lib": "ran",
        "//packages/app:check": "failed"
      })

      // DtsBuild(tsc) producer is also automatically narrowed when declarationDeps is omitted.
      const dtsWs = await createAutoWorkspace({ useDtsOnlyBase: true })
      const d1 = await dtsWs.runTargets(["//packages/app:check"])
      expect(d1.summary.ok).toBe(true)
      expect(d1.planned.nodes.get("//packages/app:check")!.declarationDepLabels).toEqual(["//packages/base:lib"])
      await writeFile(
        dtsWs.root,
        "packages/base/src/index.ts",
        "// body edit\nexport interface Token { readonly id: number }\n" +
          "export function compute(x: number): number { return x + 42 }\n" +
          "export function makeToken(id: number): Token { return { id } }\n"
      )
      const d2 = await dtsWs.runTargets(["//packages/app:check"])
      expect(d2.status).toEqual({ "//packages/base:lib": "ran", "//packages/app:check": "hit" })
    },
    45_000
  )

  posixIt(
    "preserves explicit opt-out (declarationDeps: [], SMTHRS_DECLARATION_DEPS_AUTO=0, explicit mode) " +
      "and fails closed on unsafe boundaries",
    async () => {
      // 1. Explicit opt-out via declarationDeps: [] forces full runtime keys.
      const optOutDecl = await createAutoWorkspace({ explicitEmptyOptOut: true })
      const o1 = await optOutDecl.runTargets(["//packages/app:check"])
      expect(o1.summary.ok).toBe(true)
      expect(o1.planned.nodes.get("//packages/mid:lib")!.declarationDepLabels).toBeUndefined()
      expect(o1.planned.nodes.get("//packages/app:check")!.declarationDepLabels).toBeUndefined()
      await writeFile(
        optOutDecl.root,
        "packages/base/src/index.ts",
        "// body edit with explicit declarationDeps: []\nexport interface Token { readonly id: number }\n" +
          "export function compute(x: number): number { return x + 2 }\n" +
          "export function makeToken(id: number): Token { return { id } }\n"
      )
      const o2 = await optOutDecl.runTargets(["//packages/app:check"])
      expect(o2.status).toEqual({
        "//packages/base:lib": "ran",
        "//packages/mid:lib": "ran",
        "//packages/app:check": "ran"
      })

      // 2. Environment opt-out SMTHRS_DECLARATION_DEPS_AUTO=0 disables automatic narrowing globally.
      const optOutEnv = await createAutoWorkspace({ extraEnv: { SMTHRS_DECLARATION_DEPS_AUTO: "0" } })
      const e1 = await optOutEnv.runTargets(["//packages/app:check"])
      expect(e1.summary.ok).toBe(true)
      expect(e1.planned.nodes.get("//packages/mid:lib")!.declarationDepLabels).toBeUndefined()
      expect(e1.planned.nodes.get("//packages/app:check")!.declarationDepLabels).toBeUndefined()

      // 3. Explicit declarationDeps: [midLib] with .provide(baseTarget) never silently narrows deps.
      const explicitMode = await createAutoWorkspace({ explicitPartialDeclDeps: true })
      const exPlan = await withPath(explicitMode.environment["PATH"]!, () =>
        plan({
          index: explicitMode.index,
          cacheDirectory: ".flows",
          verb: "auto",
          patterns: ["//packages/app:check"],
          environment: explicitMode.environment
        }))
      expect(exPlan.nodes.get("//packages/app:check")!.declarationDepLabels).toEqual(["//packages/mid:lib"])

      // 4. Plan-time fail-closed rejections: source-first, incremental, declaration:false, same-package,
      // buildMode:true, program tool, consumer tsconfig escape.
      const checkUnnarrowed = async (opts: AutoMonorepoOptions, targetLabel: string) => {
        const ws = await createAutoWorkspace(opts)
        const planned = await withPath(ws.environment["PATH"]!, () =>
          plan({
            index: ws.index,
            cacheDirectory: ".flows",
            verb: "auto",
            patterns: [targetLabel],
            environment: ws.environment
          }))
        expect(planned.nodes.get(targetLabel)!.declarationDepLabels).toBeUndefined()
      }
      await checkUnnarrowed({ sourceFirstBase: true }, "//packages/mid:lib")
      await checkUnnarrowed({ baseTsconfigIncremental: true }, "//packages/mid:lib")
      await checkUnnarrowed({ baseNoDeclarationEmit: true }, "//packages/mid:lib")
      await checkUnnarrowed({ samePackageCheck: true }, "//packages/base:check")
      await checkUnnarrowed({ appBuildMode: true }, "//packages/app:check")
      await checkUnnarrowed({ baseProgramTool: true }, "//packages/mid:lib")
      await checkUnnarrowed({ appTsconfigEscapes: true }, "//packages/app:check")

      // 5. Runtime fail-closed on unprovable host even when plan-time eligibility succeeded.
      const unprovable = await createAutoWorkspace({ sandboxNone: true })
      const u1 = await unprovable.runTargets(["//packages/app:check"], { forceUnprovableHost: true })
      expect(u1.summary.ok).toBe(true)
      const u2 = await unprovable.runTargets(["//packages/app:check"], { forceUnprovableHost: true })
      expect(u2.status).toEqual({
        "//packages/base:lib": "ran",
        "//packages/mid:lib": "ran",
        "//packages/app:check": "ran"
      })
    },
    60_000
  )
})

describe("TsDeclarationExports and TsDeclarationShadow invariants", () => {
  it(
    "extracts named exports, declaration merges, local helper closures, relative re-exports, and all producer hazards",
    () => {
      expect(TsDeclarationExports.extractDeclarationExportSurface([])).toEqual({
        format: TsDeclarationExports.declarationExportSurfaceFormat,
        modules: {},
        hazards: []
      })

      // Local helper closure + multi-declarator isolation + declaration merging + default exports + re-exports.
      const makeSurface = (helperType: string, unusedType: string, subType: string) =>
        TsDeclarationExports.extractDeclarationExportSurface([
          {
            path: "packages/base/dist/empty.d.ts",
            text: ""
          },
          {
            path: "packages/base/dist/index.d.ts",
            text: [
              "import defImp, { importedA as aliasedA, directImp } from \"./sub.js\";",
              "import onlyDef from \"./sub.js\";",
              "import * as nsImp from \"./ns.mjs\";",
              "import \"./side.js\";",
              "import eqImp = require(\"ext-cjs\");",
              "import badEq = require(123);",
              "import localEq = LocalNs.Member;",
              "import badSpec from 123;",
              `interface Helper { readonly v: ${helperType}; readonly ext?: import("ext-local").L; }`,
              "declare namespace LocalNs { export type Member = number; }",
              "export declare namespace ExportedNs { export const x: number; }",
              "export interface Merged { readonly a: number; }",
              "export interface Merged { readonly b: string; }",
              "export declare function useHelper(): Helper;",
              "export declare function useSub(): typeof aliasedA | typeof directImp | typeof defImp | typeof onlyDef;",
              "export declare function useNs(): typeof nsImp.k | typeof eqImp | localEq;",
              "export declare function useInline(): import(\"ext-inline\").Tok | typeof import(\"ext-typeof\") | import(Bad);",
              `export declare const a: number, unused: ${unusedType};`,
              "export declare const { destructured }: { destructured: number };",
              "export declare const singleVar: boolean;",
              "export default class DefaultNamed {}",
              "const localTarget = 1;",
              "export { localTarget as aliasedLocal, localTarget };",
              "export { localTarget as aliasedLocal };",
              "export { subExport as renamedSub } from \"./sub.js\";",
              "export { subExport as renamedSub } from \"./sub.js\";",
              "export { absentInSub } from \"./sub.js\";",
              "export { mjsVal } from \"./ns.mjs\";",
              "export { cjsVal } from \"./cjs.cjs\";",
              "export { bareVal } from \"./bare\";",
              "export { missingVal } from \"./missing.js\";",
              "export { escapedVal } from \"../outside.js\";",
              "export { extVal } from \"external-pkg\";",
              "export * from \"./sub.js\";",
              "export * as reexportedNs from \"./sub.js\";",
              "export *;",
              ";"
            ].join("\n")
          },
          {
            path: "packages/base/dist/sub.d.ts",
            text: [
              "export default function(): void;",
              `export declare const importedA: ${subType};`,
              "export declare const directImp: number;",
              `export declare const subExport: ${subType};`
            ].join("\n")
          },
          {
            path: "packages/base/dist/ns.d.mts",
            text: "export declare const k: number;\nexport declare const mjsVal: string;\n"
          },
          {
            path: "packages/base/dist/cjs.d.cts",
            text: "export declare const cjsVal: number;\n"
          },
          {
            path: "packages/base/dist/bare.d.ts",
            text: "export declare const bareVal: boolean;\n"
          }
        ])

      const s1 = makeSurface("number", "number", "number")
      const s2 = makeSurface("number", "string", "number")
      const s3 = makeSurface("string", "number", "number")
      const s4 = makeSurface("number", "number", "string")

      const idx1 = s1.modules["packages/base/dist/index.d.ts"]!
      const idx2 = s2.modules["packages/base/dist/index.d.ts"]!
      const idx3 = s3.modules["packages/base/dist/index.d.ts"]!
      const idx4 = s4.modules["packages/base/dist/index.d.ts"]!

      expect(idx1.exports["Merged"]!.merged).toBe(true)
      expect(idx1.exports["singleVar"]!.merged).toBe(false)
      expect(idx1.exports["a"]!.digest).toBe(idx2.exports["a"]!.digest)
      expect(idx1.exports["unused"]!.digest).not.toBe(idx2.exports["unused"]!.digest)
      expect(idx1.exports["useHelper"]!.digest).toBe(idx2.exports["useHelper"]!.digest)
      expect(idx1.exports["useHelper"]!.digest).not.toBe(idx3.exports["useHelper"]!.digest)
      expect(idx1.exports["renamedSub"]!.digest).not.toBe(idx4.exports["renamedSub"]!.digest)
      expect(idx1.exports["useSub"]!.digest).not.toBe(idx4.exports["useSub"]!.digest)
      expect(idx1.exports["useInline"]!.referencedImports).toEqual([
        { specifier: "ext-inline", importedName: "Tok" },
        { specifier: "ext-typeof", importedName: "*" }
      ])

      const kinds = new Set(s1.hazards.map((h) => h.kind))
      expect(kinds.has("star-reexport")).toBe(true)
      expect(kinds.has("namespace-reexport")).toBe(true)
      expect(kinds.has("external-reexport")).toBe(true)
      expect(kinds.has("unresolved-reexport")).toBe(true)

      // Ambient, global, augmentation, triple-slash, UMD, export=, export default expr, cyclic re-export hazards.
      const hazardous = TsDeclarationExports.extractDeclarationExportSurface([
        {
          path: "ambient.d.ts",
          text: "declare const GLOBAL_ONLY: number;\n"
        },
        {
          path: "globals.d.ts",
          text: [
            "/// <reference path=\"./other.d.ts\" />",
            "/// <reference types=\"node\" />",
            "/// <reference lib=\"es2022\" />",
            "declare global { interface Window { tag: number } }",
            "declare module \"@acme/other\" { interface Extra { ok: boolean } }",
            "export as namespace AcmeGlobal;",
            "export default 42;"
          ].join("\n")
        },
        {
          path: "cjs-eq.d.ts",
          text: "declare const root: number;\nexport = root;\n"
        },
        {
          path: "cyc-a.d.ts",
          text: "export { x } from \"./cyc-b.js\";\n"
        },
        {
          path: "cyc-b.d.ts",
          text: "export { x } from \"./cyc-a.js\";\n"
        },
        {
          path: "self-rec.d.ts",
          text: "export interface Node { readonly next?: Node; }\n"
        }
      ])
      const hKinds = new Set(hazardous.hazards.map((h) => h.kind))
      expect(hKinds.has("ambient-script-declaration")).toBe(true)
      expect(hKinds.has("triple-slash-reference")).toBe(true)
      expect(hKinds.has("ambient-global-block")).toBe(true)
      expect(hKinds.has("module-augmentation")).toBe(true)
      expect(hKinds.has("umd-global-namespace")).toBe(true)
      expect(hKinds.has("export-equals")).toBe(true)
      expect(hKinds.has("unresolved-reexport")).toBe(true)
      expect(hazardous.modules["globals.d.ts"]!.exports["default"]).toBeDefined()
      expect(hazardous.modules["self-rec.d.ts"]!.exports["Node"]).toBeDefined()
    }
  )

  it("reports repeated missing re-exports once and retains unresolved type imports", () => {
    const path = "index.d.ts"
    const surface = TsDeclarationExports.extractDeclarationExportSurface([{
      path,
      text: [
        "export type Local = import(\"../outside.js\").Value;",
        "export { Missing as A } from \"../outside.js\";",
        "export { Missing as B } from \"../outside.js\";"
      ].join("\n")
    }])
    expect(surface.modules[path]!.exports["Local"]!.referencedImports).toEqual([
      { specifier: "../outside.js", importedName: "Value" }
    ])
    expect(surface.hazards.filter((hazard) => hazard.kind === "unresolved-reexport")).toEqual([
      { kind: "unresolved-reexport", file: path, detail: "../outside.js#Missing" }
    ])
  })

  it("refuses a named-export shortcut when neither producer snapshot has a manifest", () => {
    const producerLabel = "//packages/base:lib"
    const snapshot = (digest: string) => ({
      unit: { digest, closed: true, files: [], transitiveProducerLabels: [producerLabel] },
      producerPackageDir: "packages/base",
      manifestText: undefined,
      producerFiles: []
    })
    const evaluation = TsDeclarationShadow.evaluateNamedExportShadow({
      consumerLabel: "//packages/app:check",
      producerLabel,
      baseline: snapshot("before"),
      candidate: snapshot("after"),
      consumerFiles: [],
      actualCompilerOutcomeChanged: false
    })
    expect(evaluation.hazards.map((hazard) => hazard.kind)).toContain("missing-package-name")
    expect(evaluation.guardedOutcome).toBe("conservative-miss")
    expect(evaluation.shadowAuthorizesHit).toBe(false)
  })

  it("extracts consumer named imports and flags every unsafe consumer import pattern", () => {
    expect(TsDeclarationConsumerDemand.extractConsumerImportDemand([], "@acme/base")).toEqual({
      packageName: "@acme/base",
      importsBySubpath: {},
      hazards: []
    })

    const demand = TsDeclarationConsumerDemand.extractConsumerImportDemand(
      [
        {
          path: "src/a.ts",
          text: [
            "/// <reference path=\"./local.d.ts\" />",
            "/// <reference types=\"@acme/base\" />",
            "/// <reference types=\"node\" />",
            "import defVal, { compute as calc, makeToken } from \"@acme/base\"",
            "import onlyDefault from \"@acme/base\"",
            "import { subFn } from \"@acme/base/sub\"",
            "import { ignored } from \"other-pkg\"",
            "import \"@acme/base\"",
            "import * as ns from \"@acme/base\"",
            "import bad from 123",
            "export { compute } from \"@acme/base\"",
            "export { other } from \"other-pkg\"",
            "import eq = require(\"@acme/base\")",
            "import eqOther = require(\"other-pkg\")",
            "type T1 = import(\"@acme/base\").Token",
            "type T2 = import(\"other-pkg\").Other",
            "type T3 = import(string)",
            "/** @import { Token } from \"@acme/base\" */",
            "/** @import { Other } from \"other-pkg\" */",
            "declare module \"@acme/base\" { interface Token { extra?: boolean } }",
            "declare module \"other-pkg\" { interface X {} }",
            "const d1 = import(\"@acme/base\")",
            "const d2 = import(\"other-pkg\")",
            "const d3 = import(dynSpec)",
            "const d4 = import()",
            "const r1 = require(\"@acme/base\")",
            "const r2 = require(\"other-pkg\")",
            "const r3 = require(dynSpec)",
            "const r4 = require()",
            "export const used = [defVal, onlyDefault, calc, makeToken, subFn, ignored, ns, eq, eqOther, " +
            "d1, d2, d3, d4, r1, r2, r3, r4]"
          ].join("\n")
        },
        {
          path: "src/b.js",
          text: "/** @import { compute } from \"@acme/base\" */\n" +
            "/** @import { x } from \"other-pkg\" */\nexport const v = 1\n"
        }
      ],
      "@acme/base"
    )

    expect(demand.importsBySubpath).toEqual({
      ".": ["compute", "default", "makeToken"],
      "./sub": ["subFn"]
    })
    const kinds = new Set(demand.hazards.map((h) => h.kind))
    expect(kinds).toEqual(
      new Set([
        "consumer-triple-slash-reference",
        "consumer-side-effect-import",
        "consumer-namespace-import",
        "consumer-reexport",
        "consumer-import-equals",
        "consumer-import-type",
        "consumer-jsdoc-import",
        "consumer-module-augmentation",
        "consumer-dynamic-import",
        "consumer-require"
      ])
    )
  })

  it("handles shadow env flag, subpath resolution, snapshots, and summary aggregation", async () => {
    expect(TsDeclarationShadow.isDeclarationShadowEnabled({})).toBe(false)
    expect(TsDeclarationShadow.isDeclarationShadowEnabled({ SMTHRS_DECLARATION_SHADOW: "1" })).toBe(true)
    expect(TsDeclarationShadow.isDeclarationShadowEnabled({ SMTHRS_DECLARATION_SHADOW: "TRUE" })).toBe(true)
    expect(TsDeclarationShadow.isDeclarationShadowEnabled({ SMTHRS_DECLARATION_SHADOW: "on" })).toBe(true)
    expect(TsDeclarationShadow.isDeclarationShadowEnabled({ SMTHRS_DECLARATION_SHADOW: "yes" })).toBe(true)
    expect(TsDeclarationShadow.isDeclarationShadowEnabled({ SMTHRS_DECLARATION_SHADOW: "0" })).toBe(false)

    expect(TsDeclarationShadow.resolveSubpathDeclarationFile(undefined, "packages/base", ".")).toBeUndefined()
    expect(
      TsDeclarationShadow.resolveSubpathDeclarationFile({ typesVersions: {} }, "packages/base", ".")
    ).toBeUndefined()
    expect(
      TsDeclarationShadow.resolveSubpathDeclarationFile({ exports: "./dist/index.d.ts" }, "packages/base", ".")
    ).toBe("packages/base/dist/index.d.ts")
    expect(
      TsDeclarationShadow.resolveSubpathDeclarationFile({ exports: "./dist/index.d.ts" }, "packages/base", "./sub")
    ).toBeUndefined()
    expect(TsDeclarationShadow.resolveSubpathDeclarationFile({ exports: ["./dist/index.d.ts"] }, "packages/base", "."))
      .toBeUndefined()
    expect(TsDeclarationShadow.resolveSubpathDeclarationFile({ exports: null }, "packages/base", ".")).toBeUndefined()
    expect(
      TsDeclarationShadow.resolveSubpathDeclarationFile(
        { exports: { types: "./dist/index.d.ts" } },
        "",
        "."
      )
    ).toBe("dist/index.d.ts")
    expect(
      TsDeclarationShadow.resolveSubpathDeclarationFile(
        { exports: { types: "./dist/index.d.ts" } },
        "packages/base",
        "./sub"
      )
    ).toBeUndefined()
    expect(
      TsDeclarationShadow.resolveSubpathDeclarationFile(
        {
          exports: {
            ".": { import: "./dist/index.d.ts" },
            "./def": { default: "./dist/def.d.ts" },
            "./bad": { import: "./dist/index.js" },
            "./arr": ["./dist/a.d.ts"],
            "./wild": "./dist/*.d.ts",
            "./esc": "../../out.d.ts",
            "./null": null
          }
        },
        "packages/base",
        "."
      )
    ).toBe("packages/base/dist/index.d.ts")
    expect(
      TsDeclarationShadow.resolveSubpathDeclarationFile(
        { exports: { "./def": { default: "./dist/def.d.ts" } } },
        "packages/base",
        "./def"
      )
    ).toBe("packages/base/dist/def.d.ts")
    expect(
      TsDeclarationShadow.resolveSubpathDeclarationFile(
        { exports: { "./bad": { import: "./dist/index.js" } } },
        "packages/base",
        "./bad"
      )
    ).toBeUndefined()
    expect(
      TsDeclarationShadow.resolveSubpathDeclarationFile(
        { exports: { "./arr": ["./dist/a.d.ts"] } },
        "packages/base",
        "./arr"
      )
    ).toBeUndefined()
    expect(
      TsDeclarationShadow.resolveSubpathDeclarationFile(
        { exports: { "./wild": "./dist/*.d.ts" } },
        "packages/base",
        "./wild"
      )
    ).toBeUndefined()
    expect(
      TsDeclarationShadow.resolveSubpathDeclarationFile(
        { exports: { "./esc": "../../out.d.ts" } },
        "",
        "./esc"
      )
    ).toBeUndefined()
    expect(
      TsDeclarationShadow.resolveSubpathDeclarationFile({ exports: { "./null": null } }, "packages/base", "./null")
    ).toBeUndefined()
    expect(
      TsDeclarationShadow.resolveSubpathDeclarationFile({ exports: { "./num": 42 } }, "packages/base", "./num")
    ).toBeUndefined()
    expect(TsDeclarationShadow.resolveSubpathDeclarationFile({ types: "./dist/index.d.ts" }, "packages/base", "."))
      .toBe("packages/base/dist/index.d.ts")
    expect(TsDeclarationShadow.resolveSubpathDeclarationFile({ typings: "./dist/index.d.ts" }, "packages/base", "."))
      .toBe("packages/base/dist/index.d.ts")
    expect(TsDeclarationShadow.resolveSubpathDeclarationFile({ types: "./dist/index.d.ts" }, "packages/base", "./sub"))
      .toBeUndefined()
    expect(TsDeclarationShadow.resolveSubpathDeclarationFile({}, "packages/base", ".")).toBeUndefined()

    // Workspace snapshot helper: valid, root pkgDir, missing manifest, non-.d.ts ignored, missing .d.ts tolerated.
    const root = await makeTempDir("smithers-decl-snap-")
    await writeFile(root, "package.json", JSON.stringify({ name: "@acme/root" }))
    await writeFile(root, "dist/index.d.ts", "export declare const x: number;\n")
    const snap1 = TsDeclarationShadow.readSnapshotFromWorkspace({
      workspaceRoot: root,
      producerPackageDir: "",
      unit: {
        digest: "u1",
        closed: true,
        files: [
          { path: "dist/index.d.ts", digest: "f1" },
          { path: "dist/index.js", digest: "f2" },
          { path: "dist/missing.d.ts", digest: "f3" }
        ],
        transitiveProducerLabels: ["//:lib"]
      },
      upstreamUnitDigests: { "//:up": "d0" }
    })
    expect(snap1.manifestText).toContain("@acme/root")
    expect(snap1.producerFiles).toHaveLength(1)
    expect(snap1.upstreamUnitDigests).toEqual({ "//:up": "d0" })

    const snapMissing = TsDeclarationShadow.readSnapshotFromWorkspace({
      workspaceRoot: root,
      producerPackageDir: "packages/missing",
      unit: { digest: "u0", closed: false, files: [], transitiveProducerLabels: ["//packages/missing:lib"] }
    })
    expect(snapMissing.manifestText).toBeUndefined()

    // Evaluate unclosed units, invalid/array manifest JSON, missing name, unmapped subpath, unresolved export.
    const unclosedEval = TsDeclarationShadow.evaluateNamedExportShadow({
      consumerLabel: "//packages/app:check",
      producerLabel: "//packages/base:lib",
      baseline: {
        unit: { digest: "d1", closed: false, files: [], transitiveProducerLabels: ["//packages/base:lib"] },
        producerPackageDir: "packages/base",
        manifestText: "{bad-json",
        producerFiles: []
      },
      candidate: {
        unit: { digest: "d1", closed: false, files: [], transitiveProducerLabels: ["//packages/base:lib"] },
        producerPackageDir: "packages/base",
        manifestText: "[]",
        producerFiles: []
      },
      consumerFiles: [],
      actualCompilerOutcomeChanged: false
    })
    expect(unclosedEval.shadowAuthorizesHit).toBe(false)
    expect(unclosedEval.guardedOutcome).toBe("conservative-miss")
    expect(new Set(unclosedEval.hazards.map((h) => h.kind))).toEqual(
      new Set(["unit-not-closed", "missing-package-name", "manifest-changed"])
    )

    // Unmapped subpath + unresolved export + transitive upstream digest absent when >1 producers.
    const manifestJson = JSON.stringify({ name: "@acme/base", exports: { ".": { types: "./dist/index.d.ts" } } })
    const subpathEval = TsDeclarationShadow.evaluateNamedExportShadow({
      consumerLabel: "//packages/app:check",
      producerLabel: "//packages/base:lib",
      baseline: {
        unit: {
          digest: "d1",
          closed: true,
          files: [{ path: "packages/base/dist/index.d.ts", digest: "f1" }],
          transitiveProducerLabels: ["//packages/base:lib", "//packages/root:lib"]
        },
        producerPackageDir: "packages/base",
        manifestText: manifestJson,
        producerFiles: [{ path: "packages/base/dist/index.d.ts", text: "export declare const ok: number;\n" }]
      },
      candidate: {
        unit: {
          digest: "d1",
          closed: true,
          files: [{ path: "packages/base/dist/index.d.ts", digest: "f1" }],
          transitiveProducerLabels: ["//packages/base:lib", "//packages/root:lib"]
        },
        producerPackageDir: "packages/base",
        manifestText: manifestJson,
        producerFiles: [{ path: "packages/base/dist/index.d.ts", text: "export declare const ok: number;\n" }]
      },
      consumerFiles: [{
        path: "packages/app/src/index.ts",
        text: "import { missing } from \"@acme/base\"\n" +
          "import { sub } from \"@acme/base/unmapped\"\n" +
          "export const v = [missing, sub]\n"
      }],
      actualCompilerOutcomeChanged: false
    })
    expect(new Set(subpathEval.hazards.map((h) => h.kind))).toEqual(
      new Set(["transitive-upstream-changed", "unmapped-subpath", "unresolved-export"])
    )

    // Candidate-only transitive upstream labels without candidate upstreamUnitDigests also fails closed.
    const candTransitiveEval = TsDeclarationShadow.evaluateNamedExportShadow({
      consumerLabel: "//packages/app:check",
      producerLabel: "//packages/base:lib",
      baseline: {
        unit: {
          digest: "d1",
          closed: true,
          files: [{ path: "packages/base/dist/index.d.ts", digest: "f1" }],
          transitiveProducerLabels: ["//packages/base:lib"]
        },
        producerPackageDir: "packages/base",
        manifestText: manifestJson,
        producerFiles: [{ path: "packages/base/dist/index.d.ts", text: "export declare const ok: number;\n" }],
        upstreamUnitDigests: {}
      },
      candidate: {
        unit: {
          digest: "d1",
          closed: true,
          files: [{ path: "packages/base/dist/index.d.ts", digest: "f1" }],
          transitiveProducerLabels: ["//packages/base:lib", "//packages/root:lib"]
        },
        producerPackageDir: "packages/base",
        manifestText: manifestJson,
        producerFiles: [{ path: "packages/base/dist/index.d.ts", text: "export declare const ok: number;\n" }]
      },
      consumerFiles: [{
        path: "packages/app/src/index.ts",
        text: "import { ok } from \"@acme/base\"\nexport const v = ok\n"
      }],
      actualCompilerOutcomeChanged: false
    })
    expect(candTransitiveEval.hazards.map((h) => h.kind)).toContain("transitive-upstream-changed")

    // Module added/removed, subpath remapped, and missing candidate export/module all fail closed.
    const remapManifestA = JSON.stringify({
      name: "@acme/base",
      exports: { ".": { types: "./dist/a.d.ts" }, "./gone": { types: "./dist/a.d.ts" } }
    })
    const remapManifestB = JSON.stringify({
      name: "@acme/base",
      exports: { ".": { types: "./dist/b.d.ts" } }
    })
    const remapEval = TsDeclarationShadow.evaluateNamedExportShadow({
      consumerLabel: "//packages/app:check",
      producerLabel: "//packages/base:lib",
      baseline: {
        unit: {
          digest: "d1",
          closed: true,
          files: [{ path: "packages/base/dist/a.d.ts", digest: "fa" }],
          transitiveProducerLabels: ["//packages/base:lib"]
        },
        producerPackageDir: "packages/base",
        manifestText: remapManifestA,
        producerFiles: [{ path: "packages/base/dist/a.d.ts", text: "export declare const ok: number;\n" }]
      },
      candidate: {
        unit: {
          digest: "d2",
          closed: true,
          files: [{ path: "packages/base/dist/b.d.ts", digest: "fb" }],
          transitiveProducerLabels: ["//packages/base:lib"]
        },
        producerPackageDir: "packages/base",
        manifestText: remapManifestB,
        producerFiles: [{ path: "packages/base/dist/b.d.ts", text: "export declare const other: number;\n" }]
      },
      consumerFiles: [{
        path: "packages/app/src/index.ts",
        text:
          "import { ok } from \"@acme/base\"\nimport { gone } from \"@acme/base/gone\"\nexport const v = [ok, gone]\n"
      }],
      actualCompilerOutcomeChanged: false
    })
    expect(remapEval.changedExports).toEqual(["packages/base/dist/a.d.ts#ok", "packages/base/dist/b.d.ts#other"])
    expect(remapEval.hazards.map((h) => h.kind)).toContain("unmapped-subpath")

    // Missing module in candidate snapshot + deleted export + mismatched package names fail closed.
    const missingModEval = TsDeclarationShadow.evaluateNamedExportShadow({
      consumerLabel: "//packages/app:check",
      producerLabel: "//packages/base:lib",
      baseline: {
        unit: {
          digest: "d1",
          closed: true,
          files: [{ path: "packages/base/dist/index.d.ts", digest: "f1" }],
          transitiveProducerLabels: ["//packages/base:lib"]
        },
        producerPackageDir: "packages/base",
        manifestText: manifestJson,
        producerFiles: [{ path: "packages/base/dist/index.d.ts", text: "export declare const ok: number;\n" }]
      },
      candidate: {
        unit: {
          digest: "d2",
          closed: true,
          files: [],
          transitiveProducerLabels: ["//packages/base:lib"]
        },
        producerPackageDir: "packages/base",
        manifestText: manifestJson,
        producerFiles: []
      },
      consumerFiles: [{
        path: "packages/app/src/index.ts",
        text: "import { ok } from \"@acme/base\"\nexport const v = ok\n"
      }],
      actualCompilerOutcomeChanged: true
    })
    expect(missingModEval.hazards.map((h) => h.kind)).toContain("unresolved-export")

    const renamedPkgEval = TsDeclarationShadow.evaluateNamedExportShadow({
      consumerLabel: "//packages/app:check",
      producerLabel: "//packages/base:lib",
      baseline: {
        unit: { digest: "d1", closed: true, files: [], transitiveProducerLabels: ["//packages/base:lib"] },
        producerPackageDir: "packages/base",
        manifestText: JSON.stringify({ name: "@acme/a" }),
        producerFiles: []
      },
      candidate: {
        unit: { digest: "d2", closed: true, files: [], transitiveProducerLabels: ["//packages/base:lib"] },
        producerPackageDir: "packages/base",
        manifestText: JSON.stringify({ name: "@acme/b" }),
        producerFiles: []
      },
      consumerFiles: [],
      actualCompilerOutcomeChanged: false
    })
    expect(renamedPkgEval.hazards.map((h) => h.kind)).toContain("missing-package-name")

    // Agree-hit and summary aggregation across all 5 outcome buckets.
    const agreeHit = TsDeclarationShadow.evaluateNamedExportShadow({
      consumerLabel: "//packages/app:check",
      producerLabel: "//packages/base:lib",
      baseline: {
        unit: {
          digest: "same",
          closed: true,
          files: [{ path: "packages/base/dist/index.d.ts", digest: "f1" }],
          transitiveProducerLabels: ["//packages/base:lib"]
        },
        producerPackageDir: "packages/base",
        manifestText: manifestJson,
        producerFiles: [{ path: "packages/base/dist/index.d.ts", text: "export declare const ok: number;\n" }],
        upstreamUnitDigests: { "//packages/up:lib": "u1" }
      },
      candidate: {
        unit: {
          digest: "same",
          closed: true,
          files: [{ path: "packages/base/dist/index.d.ts", digest: "f1" }],
          transitiveProducerLabels: ["//packages/base:lib"]
        },
        producerPackageDir: "packages/base",
        manifestText: manifestJson,
        producerFiles: [{ path: "packages/base/dist/index.d.ts", text: "export declare const ok: number;\n" }],
        upstreamUnitDigests: { "//packages/up:lib": "u1" }
      },
      consumerFiles: [{
        path: "packages/app/src/index.ts",
        text: "import { ok } from \"@acme/base\"\nexport const v = ok\n"
      }],
      actualCompilerOutcomeChanged: false
    })
    expect(agreeHit.guardedOutcome).toBe("agree-hit")

    const summary = TsDeclarationShadow.summarizeShadowEvaluations([
      agreeHit,
      unclosedEval,
      { ...agreeHit, fullUnitChanged: true, guardedOutcome: "potential-saving", naiveOutcome: "potential-saving" },
      { ...agreeHit, fullUnitChanged: true, guardedOutcome: "agree-miss", naiveOutcome: "unsound-false-hit-detected" },
      {
        ...agreeHit,
        fullUnitChanged: true,
        guardedOutcome: "unsound-false-hit-detected",
        naiveOutcome: "unsound-false-hit-detected"
      }
    ])
    expect(summary).toMatchObject({
      total: 5,
      fullUnitMisses: 3,
      guardedPotentialSavings: 1,
      guardedConservativeMisses: 1,
      guardedAgreeHits: 1,
      guardedAgreeMisses: 1,
      guardedFalseHits: 1,
      naiveFalseHits: 2
    })
  })
})

describe("real vibelang compiler shadow-evaluation corpus", () => {
  const runVibelang = (args: ReadonlyArray<string>, cwd: string): boolean => {
    const result = spawnSync(realVibelang, args, { cwd, encoding: "utf8" })
    return result.status === 0
  }

  posixIt(
    "identifies safe unrelated-export savings while achieving zero guarded false hits " +
      "across every TypeScript soundness trap",
    async () => {
      const evaluations: Array<TsDeclarationShadow.NamedExportShadowEvaluation> = []

      const runCase = async (spec: {
        readonly name: string
        readonly producerFilesV1: Readonly<Record<string, string>>
        readonly producerFilesV2: Readonly<Record<string, string>>
        readonly consumerSource: string
        readonly extraUpstream?: {
          readonly v1: string
          readonly v2: string
        }
      }) => {
        const root = await makeTempDir(`smithers-shadow-${spec.name}-`)
        const emitPackage = async (pkgDir: string, pkgName: string, sources: Readonly<Record<string, string>>) => {
          await Fs.rm(Path.join(root, pkgDir, "dist"), { recursive: true, force: true })
          await writeFile(
            root,
            `${pkgDir}/package.json`,
            JSON.stringify({
              name: pkgName,
              version: "1.0.0",
              type: "module",
              exports: { ".": { types: "./dist/esm/index.d.ts", import: "./dist/esm/index.js" } }
            }) + "\n"
          )
          await writeFile(
            root,
            `${pkgDir}/tsconfig.json`,
            JSON.stringify({
              compilerOptions: {
                target: "ES2022",
                module: "NodeNext",
                moduleResolution: "NodeNext",
                strict: true,
                declaration: true,
                rootDir: "src",
                outDir: "dist/esm"
              },
              include: ["src/**/*.ts"]
            }) + "\n"
          )
          for (const [rel, text] of Object.entries(sources)) await writeFile(root, `${pkgDir}/src/${rel}`, text)
          expect(runVibelang(["-p", Path.join(root, pkgDir, "tsconfig.json")], root)).toBe(true)
        }

        await Fs.mkdir(Path.join(root, "node_modules/@acme"), { recursive: true })
        await Fs.symlink("../../packages/prod", Path.join(root, "node_modules/@acme/prod"))
        if (spec.extraUpstream !== undefined) {
          await Fs.symlink("../../packages/up", Path.join(root, "node_modules/@acme/up"))
        }

        await writeFile(root, "packages/app/package.json", JSON.stringify({ name: "@acme/app", type: "module" }) + "\n")
        await writeFile(
          root,
          "packages/app/tsconfig.json",
          JSON.stringify({
            compilerOptions: {
              target: "ES2022",
              module: "NodeNext",
              moduleResolution: "NodeNext",
              strict: true
            },
            include: ["src/**/*.ts"]
          }) + "\n"
        )
        await writeFile(root, "packages/app/src/index.ts", spec.consumerSource)

        const captureVersion = async (
          prodSources: Readonly<Record<string, string>>,
          upSource?: string
        ) => {
          let upstreamUnit: TsDeclarationSurface.ClosedDeclarationUnit | undefined
          if (upSource !== undefined) {
            await emitPackage("packages/up", "@acme/up", { "index.ts": upSource })
            upstreamUnit = TsDeclarationSurface.digestClosedDeclarationUnit({
              workspaceRoot: root,
              label: "//packages/up:lib",
              packageDir: "packages/up",
              outDirs: ["packages/up/dist/esm"],
              manifestRel: "packages/up/package.json",
              producerTsconfigRel: "packages/up/tsconfig.json",
              mode: "tsc-emit"
            })
            expect(upstreamUnit.closed).toBe(true)
          }
          await emitPackage("packages/prod", "@acme/prod", prodSources)
          const unit = TsDeclarationSurface.digestClosedDeclarationUnit({
            workspaceRoot: root,
            label: "//packages/prod:lib",
            packageDir: "packages/prod",
            outDirs: ["packages/prod/dist/esm"],
            manifestRel: "packages/prod/package.json",
            producerTsconfigRel: "packages/prod/tsconfig.json",
            mode: "tsc-emit",
            upstreamDependencies: upstreamUnit === undefined
              ? []
              : [{ label: "//packages/up:lib", unit: upstreamUnit }]
          })
          expect(unit.closed).toBe(true)
          const compilerOk = runVibelang(["-p", Path.join(root, "packages/app/tsconfig.json"), "--noEmit"], root)
          const snapshot = TsDeclarationShadow.readSnapshotFromWorkspace({
            workspaceRoot: root,
            producerPackageDir: "packages/prod",
            unit,
            upstreamUnitDigests: upstreamUnit === undefined
              ? undefined
              : { "//packages/up:lib": upstreamUnit.digest }
          })
          return { snapshot, compilerOk }
        }

        const v1 = await captureVersion(spec.producerFilesV1, spec.extraUpstream?.v1)
        expect(v1.compilerOk).toBe(true)
        const v2 = await captureVersion(spec.producerFilesV2, spec.extraUpstream?.v2)

        const evaluation = TsDeclarationShadow.evaluateNamedExportShadow({
          consumerLabel: "//packages/app:check",
          producerLabel: "//packages/prod:lib",
          baseline: v1.snapshot,
          candidate: v2.snapshot,
          consumerFiles: [{ path: "packages/app/src/index.ts", text: spec.consumerSource }],
          actualCompilerOutcomeChanged: v1.compilerOk !== v2.compilerOk
        })
        expect(evaluation.shadowAuthorizesHit).toBe(false)
        evaluations.push(evaluation)
        return { evaluation, v1Ok: v1.compilerOk, v2Ok: v2.compilerOk }
      }

      // 1. Unrelated export type change -> full unit misses, compiler stays green, guarded shadow sees saving!
      const unrelated = await runCase({
        name: "unrelated-export",
        producerFilesV1: {
          "index.ts": "export function compute(x: number): number { return x + 1 }\n" +
            "export const unused: number = 1\n"
        },
        producerFilesV2: {
          "index.ts": "export function compute(x: number): number { return x + 1 }\n" +
            "export const unused: string = \"a\"\n"
        },
        consumerSource: "import { compute } from \"@acme/prod\"\nexport const out: number = compute(1)\n"
      })
      expect(unrelated.v2Ok).toBe(true)
      expect(unrelated.evaluation.fullUnitChanged).toBe(true)
      expect(unrelated.evaluation.guardedOutcome).toBe("potential-saving")
      expect(unrelated.evaluation.hazards).toEqual([])

      // 2. Imported export type break -> compiler fails, guarded shadow misses.
      const directBreak = await runCase({
        name: "direct-break",
        producerFilesV1: { "index.ts": "export function compute(x: number): number { return x + 1 }\n" },
        producerFilesV2: { "index.ts": "export function compute(x: string): number { return x.length }\n" },
        consumerSource: "import { compute } from \"@acme/prod\"\nexport const out: number = compute(1)\n"
      })
      expect(directBreak.v2Ok).toBe(false)
      expect(directBreak.evaluation.guardedOutcome).toBe("agree-miss")

      // 3. Unexported local helper type break -> local closure catches it!
      const localHelperBreak = await runCase({
        name: "local-helper",
        producerFilesV1: {
          "index.ts": "interface Secret { readonly id: number }\n" +
            "export function make(): Secret { return { id: 1 } }\n"
        },
        producerFilesV2: {
          "index.ts": "interface Secret { readonly id: string }\n" +
            "export function make(): Secret { return { id: \"1\" } }\n"
        },
        consumerSource: "import { make } from \"@acme/prod\"\nexport const id: number = make().id\n"
      })
      expect(localHelperBreak.v2Ok).toBe(false)
      expect(localHelperBreak.evaluation.guardedOutcome).toBe("agree-miss")

      // 4. Cross-package transitive type break: naive filter gets an unsound false hit; guarded shadow catches it!
      const transitiveBreak = await runCase({
        name: "transitive-type",
        extraUpstream: {
          v1: "export interface Token { readonly id: number }\n",
          v2: "export interface Token { readonly id: string }\n"
        },
        producerFilesV1: {
          "index.ts": "import type { Token } from \"@acme/up\"\nexport function relay(t: Token): Token { return t }\n"
        },
        producerFilesV2: {
          "index.ts": "import type { Token } from \"@acme/up\"\nexport function relay(t: Token): Token { return t }\n"
        },
        consumerSource: "import { relay } from \"@acme/prod\"\nexport const id: number = relay({ id: 7 }).id\n"
      })
      expect(transitiveBreak.v2Ok).toBe(false)
      expect(transitiveBreak.evaluation.naiveOutcome).toBe("unsound-false-hit-detected")
      expect(transitiveBreak.evaluation.guardedOutcome).toBe("agree-miss")
      expect(transitiveBreak.evaluation.hazards.map((h) => h.kind)).toContain("transitive-upstream-changed")

      // 5. Ambient global augmentation break: naive filter gets an unsound false hit; guarded shadow catches it!
      const ambientGlobalBreak = await runCase({
        name: "ambient-global",
        producerFilesV1: {
          "index.ts": "declare global { interface ShadowGlobal { readonly tag: number } }\n" +
            "export const ok: number = 1\n"
        },
        producerFilesV2: {
          "index.ts": "declare global { interface ShadowGlobal { readonly tag: string } }\n" +
            "export const ok: number = 1\n"
        },
        consumerSource: "import { ok } from \"@acme/prod\"\n" +
          "export const useGlobal = (g: ShadowGlobal): number => g.tag + ok\n"
      })
      expect(ambientGlobalBreak.v2Ok).toBe(false)
      expect(ambientGlobalBreak.evaluation.naiveOutcome).toBe("unsound-false-hit-detected")
      expect(ambientGlobalBreak.evaluation.guardedOutcome).toBe("agree-miss")
      expect(ambientGlobalBreak.evaluation.hazards.map((h) => h.kind)).toContain("ambient-global-block")

      // 6. Star re-export break: guarded shadow fails closed on star-reexport hazard!
      const starReexportBreak = await runCase({
        name: "star-reexport",
        producerFilesV1: {
          "sub.ts": "export function helper(x: number): number { return x }\n",
          "index.ts": "export * from \"./sub.js\"\n"
        },
        producerFilesV2: {
          "sub.ts": "export function helper(x: string): number { return x.length }\n",
          "index.ts": "export * from \"./sub.js\"\n"
        },
        consumerSource: "import { helper } from \"@acme/prod\"\nexport const out: number = helper(1)\n"
      })
      expect(starReexportBreak.v2Ok).toBe(false)
      expect(starReexportBreak.evaluation.guardedOutcome).toBe("agree-miss")
      expect(starReexportBreak.evaluation.hazards.map((h) => h.kind)).toContain("star-reexport")

      // 7. Namespace import break: naive filter misses it; guarded shadow catches consumer-namespace-import!
      const namespaceImportBreak = await runCase({
        name: "namespace-import",
        producerFilesV1: { "index.ts": "export function compute(x: number): number { return x + 1 }\n" },
        producerFilesV2: { "index.ts": "export function compute(x: string): number { return x.length }\n" },
        consumerSource: "import * as prod from \"@acme/prod\"\nexport const out: number = prod.compute(1)\n"
      })
      expect(namespaceImportBreak.v2Ok).toBe(false)
      expect(namespaceImportBreak.evaluation.naiveOutcome).toBe("unsound-false-hit-detected")
      expect(namespaceImportBreak.evaluation.guardedOutcome).toBe("agree-miss")
      expect(namespaceImportBreak.evaluation.hazards.map((h) => h.kind)).toContain("consumer-namespace-import")

      // 8. Declaration merging break: merged interface fingerprint detects change!
      const mergedBreak = await runCase({
        name: "decl-merge",
        producerFilesV1: {
          "index.ts": "export interface Config { readonly a: number }\n" +
            "export interface Config { readonly b: number }\n"
        },
        producerFilesV2: {
          "index.ts": "export interface Config { readonly a: number }\n" +
            "export interface Config { readonly b: string }\n"
        },
        consumerSource: "import type { Config } from \"@acme/prod\"\n" +
          "export const check = (c: Config): number => c.a + c.b\n"
      })
      expect(mergedBreak.v2Ok).toBe(false)
      expect(mergedBreak.evaluation.guardedOutcome).toBe("agree-miss")
      expect(mergedBreak.evaluation.changedImportedExports).toEqual([".#Config"])

      const summary = TsDeclarationShadow.summarizeShadowEvaluations(evaluations)
      expect(summary.total).toBe(8)
      expect(summary.guardedFalseHits).toBe(0)
      expect(summary.naiveFalseHits).toBe(3)
      expect(summary.guardedPotentialSavings).toBe(1)
    },
    60_000
  )
})
