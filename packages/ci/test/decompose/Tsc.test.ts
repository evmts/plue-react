import { describe, expect, it } from "vitest"
import type { Step } from "../../src/contract/Inventory.vibe"
import {
  checkDeclarationBoundary,
  extendsTargetsOf,
  extractTscInvocation,
  inspectTscStep,
  inspectTscWords,
  loadTsconfigChain,
  resolveProjectPath,
  resolveRepoPath
} from "../../src/decompose/index.ts"
import type { Package } from "../../src/decompose/Workspace.vibe"

const readerOf = (files: Readonly<Record<string, string | null>>) => (path: string): string | null | undefined =>
  Object.hasOwn(files, path) ? files[path] : undefined

const step = (command: string, extra: Partial<Step> = {}): Step => ({
  id: "s",
  command,
  cwd: "",
  env: {},
  secrets: [],
  ...extra
})

const pkg = (name: string, directory: string): Package => ({
  name,
  directory,
  scripts: {},
  dependencies: []
})

describe("extractTscInvocation", () => {
  it("recognizes direct and package-manager-executed tsc and vibelang commands", () => {
    for (const prefix of [["nub", "exec"], ["nub", "exec", "--node"], ["nub", "x"]]) {
      expect(extractTscInvocation([...prefix, "tsc", "--noEmit"])).toEqual({ compiler: "tsc", args: ["--noEmit"] })
      expect(extractTscInvocation(prefix)).toBeUndefined()
      expect(extractTscInvocation([...prefix, "other", "tsc"])).toBeUndefined()
    }
    expect(extractTscInvocation([])).toBeUndefined()
    expect(extractTscInvocation(["tsc", "--noEmit"])).toEqual({ compiler: "tsc", args: ["--noEmit"] })
    expect(extractTscInvocation(["./node_modules/.bin/tsc", "-p", "."])).toEqual({
      compiler: "tsc",
      args: ["-p", "."]
    })
    expect(extractTscInvocation(["node_modules/.bin/vibelang", "--noEmit"])).toEqual({
      compiler: "vibelang",
      args: ["--noEmit"]
    })
    expect(extractTscInvocation(["pnpm", "exec", "tsc", "--noEmit"])).toEqual({
      compiler: "tsc",
      args: ["--noEmit"]
    })
    expect(extractTscInvocation(["yarn", "exec", "vibelang", "--noEmit"])).toEqual({
      compiler: "vibelang",
      args: ["--noEmit"]
    })
    expect(extractTscInvocation(["pnpm", "tsc", "--noEmit"])).toEqual({ compiler: "tsc", args: ["--noEmit"] })
    expect(extractTscInvocation(["pnpm", "tsc", "--noEmit"], new Set(["tsc"]))).toBeUndefined()
    expect(extractTscInvocation(["bun", "x", "tsc"])).toEqual({ compiler: "tsc", args: [] })
    expect(extractTscInvocation(["bunx", "vibelang"])).toEqual({ compiler: "vibelang", args: [] })
    expect(extractTscInvocation(["npx", "tsc", "--noEmit"])).toEqual({ compiler: "tsc", args: ["--noEmit"] })
    expect(extractTscInvocation(["npx", "--no", "tsc"])).toEqual({ compiler: "tsc", args: [] })
    expect(extractTscInvocation(["npx", "--no-install", "vibelang"])).toEqual({ compiler: "vibelang", args: [] })
    for (
      const other of [
        ["eslint", "."],
        ["pnpm", "exec", "eslint"],
        ["pnpm", "eslint"],
        ["bun", "x", "eslint"],
        ["bunx", "eslint"],
        ["npx"],
        ["npx", "eslint"]
      ]
    ) {
      expect(extractTscInvocation(other)).toBeUndefined()
    }
  })
})

describe("Tsconfig loading and declaration boundary checks", () => {
  it("resolves paths, loads JSONC and diamond extends chains, and extracts extends targets", () => {
    expect(resolveRepoPath("packages/app", "/abs")).toBeUndefined()
    expect(resolveRepoPath("packages/app", "~/cfg")).toBeUndefined()
    expect(resolveRepoPath("packages/app", "../../outside")).toBe("outside")
    expect(resolveRepoPath("packages/app", "../../../outside")).toBeUndefined()
    expect(resolveRepoPath("packages/app", "../base.json")).toBe("packages/base.json")

    const files = {
      "tsconfig.root.json": `// base\n{ "compilerOptions": { "strict": true, } }`,
      "tsconfig.a.json": `{ "extends": "./tsconfig.root" }`,
      "tsconfig.b.json": `{ "extends": ["./tsconfig.root.json"] }`,
      "tsconfig.json": `{ "extends": ["./tsconfig.a", "./tsconfig.b.json"], "compilerOptions": { "noEmit": true } }`,
      "packages/app/tsconfig.json": `{ "compilerOptions": { "noEmit": true } }`,
      "packages/app/plain": `{ "compilerOptions": { "noEmit": true } }`
    }
    const readFile = readerOf(files)
    expect(resolveProjectPath("", undefined, readFile)).toBe("tsconfig.json")
    expect(resolveProjectPath("", ".", readFile)).toBe("tsconfig.json")
    expect(resolveProjectPath("", "packages/app", readFile)).toBe("packages/app/tsconfig.json")
    expect(resolveProjectPath("packages/app", "plain", readFile)).toBe("packages/app/plain")
    expect(resolveProjectPath("packages/app", "../../../outside.json", readFile)).toBeUndefined()

    const loaded = loadTsconfigChain("tsconfig.json", readFile)
    expect(loaded.ok).toBe(true)
    if (loaded.ok) {
      expect(loaded.layers.map((layer) => layer.path)).toEqual([
        "tsconfig.root.json",
        "tsconfig.a.json",
        "tsconfig.root.json",
        "tsconfig.b.json",
        "tsconfig.json"
      ])
    }

    const fileSet = new Set(Object.keys(files))
    expect(extendsTargetsOf("tsconfig.json", files["tsconfig.json"], fileSet)).toEqual([
      "tsconfig.a.json",
      "tsconfig.b.json"
    ])
    expect(extendsTargetsOf("tsconfig.a.json", files["tsconfig.a.json"], fileSet)).toEqual(["tsconfig.root.json"])
    expect(extendsTargetsOf("tsconfig.json", "{ broken", fileSet)).toEqual([])
    expect(extendsTargetsOf("tsconfig.json", "[]", fileSet)).toEqual([])
    expect(
      extendsTargetsOf(
        "tsconfig.json",
        JSON.stringify({ extends: ["@pkg/base", "../outside", "./missing", 42, "./packages/app/plain"] }),
        fileSet
      )
    ).toEqual(["packages/app/plain"])
    expect(extendsTargetsOf("tsconfig.json", JSON.stringify({ extends: 42 }), fileSet)).toEqual([])
  })

  it("fails closed on cycles, excessive depth, unresolved extends, unreadable or malformed tsconfigs", () => {
    const deep: Record<string, string> = {}
    for (let index = 0; index <= 13; index += 1) {
      deep[`d${index}.json`] = index === 13 ? "{}" : JSON.stringify({ extends: `./d${index + 1}.json` })
    }
    expect(loadTsconfigChain("d0.json", readerOf(deep))).toMatchObject({
      ok: false,
      error: { code: "tsc-extends-too-deep" }
    })

    const cycle = readerOf({
      "a.json": `{ "extends": "./b.json" }`,
      "b.json": `{ "extends": "./a.json" }`
    })
    expect(loadTsconfigChain("a.json", cycle)).toMatchObject({ ok: false, error: { code: "tsc-extends-cycle" } })

    expect(loadTsconfigChain("missing.json", readerOf({}))).toMatchObject({
      ok: false,
      error: { code: "tsc-unreadable-tsconfig" }
    })
    expect(loadTsconfigChain("unreadable.json", readerOf({ "unreadable.json": null }))).toMatchObject({
      ok: false,
      error: { code: "tsc-unreadable-tsconfig" }
    })
    expect(loadTsconfigChain("bad.json", readerOf({ "bad.json": "{ broken" }))).toMatchObject({
      ok: false,
      error: { code: "tsc-unreadable-tsconfig" }
    })
    expect(loadTsconfigChain("arr.json", readerOf({ "arr.json": "[]" }))).toMatchObject({
      ok: false,
      error: { code: "tsc-unreadable-tsconfig" }
    })
    expect(loadTsconfigChain("a.json", readerOf({ "a.json": JSON.stringify({ extends: 123 }) }))).toMatchObject({
      ok: false,
      error: { code: "tsc-invalid-tsconfig" }
    })
    expect(
      loadTsconfigChain("a.json", readerOf({ "a.json": JSON.stringify({ extends: "@tsconfig/node/tsconfig.json" }) }))
    ).toMatchObject({ ok: false, error: { code: "tsc-unresolved-extends" } })
    expect(
      loadTsconfigChain("a.json", readerOf({ "a.json": JSON.stringify({ extends: "../outside.json" }) }))
    ).toMatchObject({ ok: false, error: { code: "tsc-unresolved-extends" } })
    expect(
      loadTsconfigChain("a.json", readerOf({ "a.json": JSON.stringify({ compilerOptions: [] }) }))
    ).toMatchObject({ ok: false, error: { code: "tsc-invalid-tsconfig" } })
    expect(loadTsconfigChain("a.json", readerOf({ "a.json": JSON.stringify({ files: [1] }) }))).toMatchObject({
      ok: false,
      error: { code: "tsc-invalid-tsconfig" }
    })
    expect(loadTsconfigChain("a.json", readerOf({ "a.json": JSON.stringify({ include: "src" }) }))).toMatchObject({
      ok: false,
      error: { code: "tsc-invalid-tsconfig" }
    })
    expect(loadTsconfigChain("a.json", readerOf({ "a.json": JSON.stringify({ references: "bad" }) }))).toMatchObject({
      ok: false,
      error: { code: "tsc-invalid-tsconfig" }
    })
    expect(
      loadTsconfigChain("a.json", readerOf({ "a.json": JSON.stringify({ references: [{ nope: 1 }] }) }))
    ).toMatchObject({ ok: false, error: { code: "tsc-invalid-tsconfig" } })
  })

  it("uses effective config settings, implicit includes and sidecars from the build planner", () => {
    const upstream = [pkg("lib", "lib")]
    const check = (config: object) => {
      const read = readerOf({
        "base.json": JSON.stringify({ compilerOptions: { moduleSuffixes: [".native"] }, include: ["lib"] }),
        "tsconfig.json": JSON.stringify(config),
        "lib/package.json": JSON.stringify({ types: "./dist/index.d.ts" })
      })
      const loaded = loadTsconfigChain("tsconfig.json", read)
      if (!loaded.ok) throw new Error(loaded.error.message)
      return checkDeclarationBoundary(loaded.layers, upstream, read)
    }
    expect(check({})).toMatchObject({
      eligible: false,
      reasons: [{ code: "tsc-boundary-source-escape", message: expect.stringContaining("default-include") }]
    })
    expect(check({ extends: "./base", compilerOptions: { moduleSuffixes: [""] }, include: ["src"] }))
      .toEqual({ eligible: true, producerPackages: ["lib"] })
    expect(check({ files: [], vibe: { sidecarDir: "lib/src" } })).toMatchObject({
      eligible: false,
      reasons: [{ code: "tsc-boundary-source-escape", message: expect.stringContaining("sidecarDir") }]
    })
    expect(check({ files: [], compilerOptions: { paths: { invalid: "bad" } } })).toMatchObject({
      eligible: false,
      reasons: [{ code: "tsc-invalid-tsconfig" }]
    })
    expect(loadTsconfigChain("tsconfig.json", readerOf({ "tsconfig.json": "{\"vibe\":[]}" }))).toMatchObject({
      ok: false,
      error: { code: "tsc-invalid-tsconfig" }
    })
  })

  it("resolves inherited configDir paths from the consuming package and respects blocked subpaths", () => {
    const upstream = [pkg("@acme/lib", "packages/lib")]
    const read = readerOf({
      "config/base.json": JSON.stringify({
        compilerOptions: {
          baseUrl: "${configDir}/../lib",
          paths: { "@acme/lib/*": ["./src/*"] }
        }
      }),
      "packages/app/tsconfig.json": JSON.stringify({ extends: "../../config/base.json" }),
      "packages/lib/package.json": JSON.stringify({ exports: { ".": "./dist/index.d.ts", "./internal/*": null } })
    })
    // A null export blocks a subpath without exposing any producer source.
    expect(checkDeclarationBoundary([], upstream, read)).toEqual({ eligible: true, producerPackages: ["@acme/lib"] })
    const config = loadTsconfigChain("packages/app/tsconfig.json", read)
    expect(config.ok).toBe(true)
    if (!config.ok) return
    expect(checkDeclarationBoundary(config.layers, upstream, read)).toEqual({
      eligible: false,
      reasons: [
        {
          code: "tsc-boundary-source-escape",
          message: "baseUrl in \"config/base.json\" reaches upstream (${configDir}/../lib -> packages/lib)"
        },
        {
          code: "tsc-boundary-source-escape",
          message: "paths in \"config/base.json\" reaches upstream (./src/* -> packages/lib)"
        }
      ]
    })
  })

  it("verifies closed declaration boundaries and rejects source-first manifests or tsconfig escapes", () => {
    const upstream = [pkg("@acme/lib", "packages/lib")]
    const cleanFiles = readerOf({
      "packages/app/tsconfig.json": JSON.stringify({
        compilerOptions: { noEmit: true, paths: { "@local/*": ["./src/*"] } },
        include: ["src/**/*"],
        files: ["src/index.ts"]
      }),
      "packages/lib/package.json": JSON.stringify({
        name: "@acme/lib",
        main: "./dist/index.js",
        types: "./dist/index.d.ts",
        exports: {
          ".": {
            types: "./dist/index.d.ts",
            import: ["./dist/index.mjs"],
            deep: { a: { b: { c: { d: { e: { f: { g: { h: { i: "./src/ignored-past-depth.ts" } } } } } } } } }
          }
        }
      })
    })
    const cleanLoaded = loadTsconfigChain("packages/app/tsconfig.json", cleanFiles)
    expect(cleanLoaded.ok).toBe(true)
    if (cleanLoaded.ok) {
      expect(checkDeclarationBoundary(cleanLoaded.layers, upstream, cleanFiles)).toEqual({
        eligible: true,
        producerPackages: ["@acme/lib"]
      })
    }

    const leakyFiles = readerOf({
      "packages/app/tsconfig.json": JSON.stringify({
        compilerOptions: {
          customConditions: ["source"],
          moduleSuffixes: [".ios"],
          baseUrl: "../../..",
          paths: { "@acme/lib": ["../lib/src/index.ts"] },
          rootDirs: ["../lib/src", 7],
          typeRoots: "invalid"
        },
        files: ["../lib/src/index.ts"],
        include: ["../lib/**/*", "**/*.ts"]
      }),
      "packages/lib/package.json": JSON.stringify({
        name: "@acme/lib",
        exports: { ".": "./src/index.vibe" }
      })
    })
    const leakyLoaded = loadTsconfigChain("packages/app/tsconfig.json", leakyFiles)
    expect(leakyLoaded.ok).toBe(true)
    if (leakyLoaded.ok) {
      const verdict = checkDeclarationBoundary(leakyLoaded.layers, upstream, leakyFiles)
      expect(verdict.eligible).toBe(false)
      if (!verdict.eligible) {
        const codes = new Set(verdict.reasons.map((reason) => reason.code))
        expect(codes).toEqual(
          new Set([
            "tsc-custom-conditions",
            "tsc-module-suffixes",
            "tsc-invalid-tsconfig",
            "tsc-boundary-source-escape",
            "tsc-source-first-manifest"
          ])
        )
      }
    }

    const rootCover = loadTsconfigChain(
      "tsconfig.json",
      readerOf({ "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: "." } }) })
    )
    expect(rootCover.ok).toBe(true)
    if (rootCover.ok) {
      const verdict = checkDeclarationBoundary(rootCover.layers, upstream, readerOf({}))
      expect(verdict.eligible).toBe(false)
      if (!verdict.eligible) {
        expect(verdict.reasons.map((r) => r.code)).toEqual([
          "tsc-boundary-source-escape",
          "tsc-source-first-manifest"
        ])
      }
    }
  })
})

describe("inspectTscWords and inspectTscStep", () => {
  it("resolves configDir in a shared base against the extending project", () => {
    const readFile = readerOf({
      "base.json": JSON.stringify({ compilerOptions: { outDir: "${configDir}/dist", declaration: true } }),
      "app/tsconfig.json": JSON.stringify({ extends: "../base.json" })
    })
    const result = inspectTscWords(["tsc", "-p", "tsconfig.json"], "app", { readFile })
    expect(result).toMatchObject({ target: { outDir: "app/dist" } })
  })

  it("recognizes valid typecheck, dts-build, and ts-build invocations and preserves safety blockers", () => {
    const files = readerOf({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          noEmit: true,
          emitDeclarationOnly: false,
          incremental: true,
          composite: true,
          declaration: true,
          declarationMap: true,
          skipLibCheck: true,
          outDir: "${configDir}/dist"
        }
      }),
      "tsconfig.build.json": JSON.stringify({
        compilerOptions: { declaration: true, outDir: "dist" }
      })
    })

    const vibeCmd = [
      "set -e",
      "set -o pipefail",
      "pnpm exec vibelang --noEmit --incremental=false --composite=false --pretty=true --noErrorTruncation"
    ].join("\n")
    const directVibe = inspectTscStep(step(vibeCmd), { readFile: files })
    expect(directVibe).toEqual({
      kind: "recognized",
      target: {
        kind: "tsc",
        compiler: "vibelang",
        mode: "typecheck",
        cwd: "",
        tsconfig: "tsconfig.json",
        tsconfigChain: ["tsconfig.json"],
        noEmit: true,
        emitDeclarationOnly: false,
        declaration: true,
        declarationMap: true,
        skipLibCheck: true,
        outDir: "dist",
        targetCompatibility: "direct",
        declarationBoundary: { eligible: true, producerPackages: [] },
        blockingDiagnostics: [],
        preserveShellCommand: false
      }
    })

    const dtsCmd = [
      "tsc -p tsconfig.build.json --emitDeclarationOnly",
      "--declarationMap --skipLibCheck=false --outDir dist/types"
    ].join(" ")
    const dts = inspectTscStep(
      step(dtsCmd, { runner: "__ci_load ''" }),
      { readFile: files, precededByWrites: true }
    )
    expect(dts.kind).toBe("recognized")
    if (dts.kind === "recognized") {
      expect(dts.target.mode).toBe("dts-build")
      expect(dts.target.outDir).toBe("dist/types")
      expect(dts.target.targetCompatibility).toBe("requires-tsc-tool")
      expect(dts.target.preserveShellCommand).toBe(true)
      expect(dts.target.blockingDiagnostics.map((d) => d.code)).toEqual([
        "tsc-runner-wrapper",
        "tsc-preceded-by-writes",
        "tsc-requires-tsc-tool"
      ])
    }

    const tsBuild = inspectTscWords(["tsc", "-p", "tsconfig.build.json", "-d", "--outDir=dist/out"], "", {
      readFile: files
    })
    expect(tsBuild.kind).toBe("recognized")
    if (tsBuild.kind === "recognized") {
      expect(tsBuild.target.mode).toBe("ts-build")
      expect(tsBuild.target.declaration).toBe(true)
      expect(tsBuild.target.outDir).toBe("dist/out")
    }
  })

  it("rejects incremental, build, watch, invalid flags, references, missing outDir, and complex shells", () => {
    const base = readerOf({
      "tsconfig.json": JSON.stringify({
        compilerOptions: { incremental: true, composite: true, tsBuildInfoFile: ".buildinfo" },
        references: [{ path: "./packages/a" }]
      }),
      "tsconfig.bare.json": JSON.stringify({ compilerOptions: {} })
    })

    expect(inspectTscWords(["eslint", "."], "", { readFile: base })).toEqual({ kind: "none" })
    expect(inspectTscWords(["tsc"], "/abs", { readFile: base })).toMatchObject({
      kind: "rejected",
      diagnostics: [{ code: "tsc-cwd-invalid" }]
    })
    expect(inspectTscWords(["tsc"], "${{ matrix.dir }}", { readFile: base })).toMatchObject({
      kind: "rejected",
      diagnostics: [{ code: "tsc-cwd-invalid" }]
    })
    expect(inspectTscWords(["tsc", "-p", "../../outside.json"], "", { readFile: base })).toMatchObject({
      kind: "rejected",
      diagnostics: [{ code: "tsc-project-outside-repo" }]
    })
    expect(inspectTscWords(["tsc", "-p", "tsconfig.bare.json", "--outDir", "../out"], "", { readFile: base }))
      .toMatchObject({
        kind: "rejected",
        diagnostics: [{ code: "tsc-project-outside-repo" }]
      })
    expect(inspectTscWords(["tsc", "-p", "missing.json"], "", { readFile: base })).toMatchObject({
      kind: "rejected",
      diagnostics: [{ code: "tsc-unreadable-tsconfig" }]
    })

    const cliCases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
      [["tsc", "index.ts"], "tsc-positional-files"],
      [["tsc", "-b"], "tsc-build-mode"],
      [["tsc", "--watch"], "tsc-watch-mode"],
      [["tsc", "--incremental"], "tsc-incremental-flag"],
      [["tsc", "--composite"], "tsc-composite-flag"],
      [["tsc", "--tsBuildInfoFile", ".info"], "tsc-build-info-flag"],
      [["tsc", "--tsBuildInfoFile=.info"], "tsc-build-info-flag"],
      [["tsc", "--showConfig"], "tsc-non-check-flag"],
      [["tsc", "-p"], "tsc-unknown-flag"],
      [["tsc", "-p", "a.json", "--project=b.json"], "tsc-multiple-projects"],
      [["tsc", "--outDir"], "tsc-unknown-flag"],
      [["tsc", "--noEmit=maybe"], "tsc-unknown-flag"],
      [["tsc", "--emitDeclarationOnly=maybe"], "tsc-unknown-flag"],
      [["tsc", "--declaration=maybe"], "tsc-unknown-flag"],
      [["tsc", "--declarationMap=maybe"], "tsc-unknown-flag"],
      [["tsc", "--skipLibCheck=maybe"], "tsc-unknown-flag"],
      [["tsc", "--pretty=maybe"], "tsc-unknown-flag"],
      [["tsc", "--unknownFlag"], "tsc-unknown-flag"]
    ]
    for (const [words, code] of cliCases) {
      const inspected = inspectTscWords(words, "", { readFile: base })
      expect(inspected.kind, words.join(" ")).toBe("rejected")
      if (inspected.kind === "rejected") {
        expect(inspected.diagnostics.map((d) => d.code), words.join(" ")).toContain(code)
      }
    }

    const fromConfig = inspectTscWords(["tsc", "--noEmit"], "", { readFile: base })
    expect(fromConfig.kind).toBe("rejected")
    if (fromConfig.kind === "rejected") {
      expect(fromConfig.diagnostics.map((d) => d.code)).toEqual([
        "tsc-tsconfig-incremental",
        "tsc-tsconfig-composite",
        "tsc-tsconfig-build-info",
        "tsc-tsconfig-references"
      ])
    }

    const missingDts = inspectTscWords(["tsc", "-p", "tsconfig.bare.json", "--emitDeclarationOnly"], "", {
      readFile: base
    })
    expect(missingDts.kind).toBe("rejected")
    if (missingDts.kind === "rejected") {
      expect(missingDts.diagnostics.map((d) => d.code)).toEqual(["tsc-missing-declarations", "tsc-missing-out-dir"])
    }

    expect(inspectTscStep(step("echo $("), { readFile: base })).toEqual({ kind: "none" })
    expect(inspectTscStep(step("set -e"), { readFile: base })).toEqual({ kind: "none" })
    expect(inspectTscStep(step("set bad\ntsc --noEmit"), { readFile: base })).toEqual({ kind: "none" })
    for (
      const complex of [
        "tsc --noEmit > out.log",
        "tsc --noEmit && echo ok",
        "set -e && tsc --noEmit",
        "tsc --noEmit &",
        "if set -e; then tsc --noEmit; fi",
        "CI=1 tsc --noEmit",
        "tsc \"$FLAG\""
      ]
    ) {
      expect(inspectTscStep(step(complex), { readFile: base }), complex).toMatchObject({
        kind: "rejected",
        diagnostics: [{ code: "tsc-complex-shell" }]
      })
    }
  })
})
