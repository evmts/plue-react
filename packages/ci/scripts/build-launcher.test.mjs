/**
 * Unit tests for `scripts/build.mjs` (Node CLI bundle helpers) and
 * `scripts/build-native.mjs` (optional standalone Bun native build helpers).
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  bundleEntryEsm,
  bundleEntrySource,
  dependencyChains,
  externalPackages,
  inliningRefusal,
  keyOf,
  packageName,
  packageOf,
  publishedPath,
  rewriteLocation
} from "./build.mjs"
import {
  nativeEntrySource,
  nativeExternals,
  nativeManifest,
  parseCliOptions,
  selectTargets,
  suffix,
  targets
} from "./build-native.mjs"

const runner = process.env.VITEST ? await import("vitest") : await import("node:test")
const { describe, it } = runner
const after = process.env.VITEST ? runner.afterAll : runner.after

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)))
const made = []
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  made.push(dir)
  return dir
}
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

describe("scripts/build.mjs bundle helpers", () => {
  it("resolves package names, keys, and published paths including smithers-ci and private Effect adapters", () => {
    assert.equal(packageName("jsonc-parser"), "jsonc-parser")
    assert.equal(packageName("@smthrs/cli/NodeControl"), "@smthrs/cli")
    assert.equal(externalPackages.includes("jsonc-parser"), true)
    assert.equal(externalPackages.includes("vibelang-runtime"), false)

    const ciPkg = packageOf(join(packageRoot, "src/cli/Install.ts"))
    assert.equal(ciPkg.manifest.name, "smithers-ci")
    assert.equal(keyOf(ciPkg), "smithers-ci")
    assert.equal(publishedPath(ciPkg, join(packageRoot, "src/cli/Install.ts")), "dist/esm/cli/Install.js")
    assert.equal(publishedPath(ciPkg, join(packageRoot, "src/cli/main.vibe")), "dist/esm/cli/main.js")

    const fakeAdapter = {
      root: "/repo/node_modules/@effect/platform-node",
      manifest: { name: "@effect/platform-node", version: "4.1.1" }
    }
    assert.equal(keyOf(fakeAdapter), "smithers-ci")
    assert.equal(
      publishedPath(fakeAdapter, "/repo/node_modules/@effect/platform-node/dist/NodeFileSystem.js"),
      "dist/vendor/platform-node.js"
    )

    const thirdParty = {
      root: "/repo/node_modules/yaml",
      manifest: { name: "yaml", version: "2.9.0" }
    }
    assert.equal(keyOf(thirdParty), "yaml@2.9.0")
    assert.equal(publishedPath(thirdParty, "/repo/node_modules/yaml/dist/index.js"), "dist/index.js")
  })

  it("rewrites import.meta locations without touching comments or strings and refuses factory(require, exports)", async () => {
    const unchanged = await rewriteLocation("export const text = 'import.meta.url'\n", "smithers-ci", "dist/esm/a.js", "js")
    assert.equal(unchanged, undefined)

    const rewritten = await rewriteLocation("export const here = import.meta.url\n", "smithers-ci", "dist/esm/a.js", "js")
    assert.ok(rewritten !== undefined)
    assert.match(rewritten, /__smthrsOriginMeta\("smithers-ci", "dist\/esm\/a\.js"\)/)
    assert.match(rewritten, /__smthrsMeta\.url/)

    assert.equal(inliningRefusal("export const ok = 1", "ok.js"), undefined)
    assert.match(inliningRefusal("factory(require, exports)", "umd.js") ?? "", /externalPackages/)
  })

  it("computes deterministic shortest dependency chains from smithers-ci", () => {
    const root = tempDir("smithers-ci-chains-")
    const ciDir = join(root, "packages", "ci")
    const aDir = join(root, "node_modules", "pkg-a")
    const bDir = join(root, "node_modules", "pkg-b")
    mkdirSync(join(ciDir, "src"), { recursive: true })
    mkdirSync(aDir, { recursive: true })
    mkdirSync(bDir, { recursive: true })
    writeFileSync(join(ciDir, "package.json"), "{\"name\":\"smithers-ci\",\"version\":\"1.0.0\"}\n")
    writeFileSync(join(aDir, "package.json"), "{\"name\":\"pkg-a\",\"version\":\"1.0.0\"}\n")
    writeFileSync(join(bDir, "package.json"), "{\"name\":\"pkg-b\",\"version\":\"2.0.0\"}\n")
    const ciSrc = join(ciDir, "src", "entry.js")
    const aSrc = join(aDir, "index.js")
    const bSrc = join(bDir, "index.js")
    writeFileSync(ciSrc, "")
    writeFileSync(aSrc, "")
    writeFileSync(bSrc, "")

    const metafile = {
      inputs: {
        "ci-bundle:entry": { imports: [{ path: `vibelang:${ciSrc}`, original: "./src/entry.js", external: false }] },
        [`vibelang:${ciSrc}`]: { imports: [{ path: aSrc, original: "pkg-a", external: false }] },
        [aSrc]: { imports: [{ path: bSrc, original: "pkg-b/sub", external: false }] },
        [bSrc]: { imports: [] }
      }
    }
    const chains = dependencyChains(metafile, root)
    assert.deepEqual(chains.get("smithers-ci"), [])
    assert.deepEqual(chains.get("pkg-a@1.0.0"), ["pkg-a"])
    assert.deepEqual(chains.get("pkg-b@2.0.0"), ["pkg-a", "pkg-b"])
  })

  it("routes every lazy command to its emitted JavaScript without changing dispatch", () => {
    const imports = [...bundleEntryEsm.matchAll(/import\("([^"]+)"\)/g)].map((match) => match[1])
    assert.equal(imports.length, 10)
    for (const path of imports) assert.match(path, /^\.\/dist\/esm\/[\w/]+\.js$/)
    assert.equal(
      bundleEntryEsm,
      bundleEntrySource.replaceAll("./src/", "./dist/esm/").replace(/\.(?:vibe|ts)"/g, '.js"')
    )
  })

  it("splits optional heavy commands into dynamic imports in the bundle entry", () => {
    assert.match(bundleEntrySource, /await import\("\.\/src\/worktree\/Command\.vibe"\)/)
    assert.match(bundleEntrySource, /await import\("\.\/src\/mcp\/Server\.vibe"\)/)
    assert.match(bundleEntrySource, /await import\("\.\/src\/live\/Check\.vibe"\)/)
    assert.match(bundleEntrySource, /await import\("\.\/src\/predictive\/Cli\.vibe"\)/)
    assert.match(bundleEntrySource, /import\("\.\/src\/cli\/main\.vibe"\)/)
  })
})

describe("scripts/build-native.mjs helpers", () => {
  it("formats target suffixes, selects targets, parses options, and builds platform manifests", () => {
    assert.equal(targets.length, 9)
    assert.equal(suffix({ os: "darwin", arch: "arm64" }), "darwin-arm64")
    assert.equal(suffix({ os: "linux", arch: "x64", baseline: true, musl: true }), "linux-x64-baseline-musl")

    assert.deepEqual(
      selectTargets({ single: true, platform: "darwin", arch: "arm64", musl: false }),
      [{ os: "darwin", arch: "arm64" }]
    )
    assert.deepEqual(
      selectTargets({ single: true, platform: "linux", arch: "x64", musl: true, hasAvx2: true }),
      [{ os: "linux", arch: "x64", musl: true }]
    )
    assert.deepEqual(
      selectTargets({ targetSuffixes: ["linux-x64-baseline", "darwin-arm64"] }).map(suffix),
      ["linux-x64-baseline", "darwin-arm64"]
    )
    for (const platform of ["linux", "darwin"]) {
      for (const musl of platform === "linux" ? [true, false] : [false]) {
        for (const supported of [true, false, undefined]) {
          const options = { single: true, platform, arch: "x64", musl, hasAvx2: () => supported }
          assert.deepEqual(selectTargets(options).map(suffix), [
            platform + "-x64" + (supported ? "" : "-baseline") + (musl ? "-musl" : "")
          ])
        }
      }
    }
    assert.throws(() => selectTargets({ targetSuffixes: ["win32-x64"] }), /Unknown native target/)
    assert.throws(() => selectTargets({ single: true, platform: "win32", arch: "x64", musl: false }), /No native binary/)

    const parsed = parseCliOptions(["--single", "--no-bytecode", "--no-smoke", "--target=darwin-arm64"])
    assert.equal(parsed.single, true)
    assert.equal(parsed.bytecode, false)
    assert.equal(parsed.smoke, false)
    assert.deepEqual(parsed.targetSuffixes, ["darwin-arm64"])
    assert.throws(() => parseCliOptions(["--bogus"]), /Unknown build-native option/)

    const manifest = nativeManifest(
      { os: "linux", arch: "x64", baseline: true, musl: true },
      { name: "smithers-ci", version: "1.0.0-rc.24", license: "MIT", author: "Smithers" }
    )
    assert.equal(manifest.name, "@smthrs/ci-linux-x64-baseline-musl")
    assert.equal(manifest.version, "1.0.0-rc.24")
    assert.equal(manifest.preferUnplugged, true)
    assert.deepEqual(manifest.publishConfig.executableFiles, ["bin/smithers-ci"])
    assert.deepEqual(manifest.os, ["linux"])
    assert.deepEqual(manifest.cpu, ["x64"])
    assert.deepEqual(manifest.libc, ["musl"])

    const darwinManifest = nativeManifest(
      { os: "darwin", arch: "arm64" },
      { name: "smithers-ci", version: "1.0.0-rc.24", license: "MIT" }
    )
    assert.equal("libc" in darwinManifest, false)
  })

  it("restricts the standalone native entrypoint to inventory and keeps NodeControl external", () => {
    const entry = nativeEntrySource(packageRoot)
    assert.match(entry, /args\[0\] !== "inventory"/)
    assert.match(entry, /return 3/)
    assert.match(entry, /await own\(process\)/)
    assert.equal(nativeExternals.includes("@smthrs/cli/NodeControl"), true)
    assert.equal(nativeExternals.includes("jsonc-parser"), false)
  })
})

// esbuild preserves plugin namespaces and their host-native path separators.
// Normalize source names only. Output keys must still match graph edges exactly.
const isSource = (input, module) => {
  const path = input?.replaceAll("\\", "/")
  return path === "src/" + module || path?.endsWith("/src/" + module) === true
}

describe("decomposition rule loading", () => {
  it("recognizes Windows and POSIX source names without matching lookalike entries", () => {
    assert.ok(isSource(String.raw`vibelang:C:\repo\src\cli\parts.vibe`, "cli/parts.vibe"))
    assert.ok(isSource("vibelang:/repo/src/cli/main.vibe", "cli/main.vibe"))
    assert.ok(isSource("src/decompose/Tsc.ts", "decompose/Tsc.ts"))
    assert.ok(isSource(String.raw`src\closure\zig\Strategy.vibe`, "closure/zig/Strategy.vibe"))
    assert.equal(isSource(undefined, "cli/main.vibe"), false)
    assert.equal(isSource("src/othercli/main.vibe", "cli/main.vibe"), false)
    assert.equal(isSource("src/cli/parts.vibe.map", "cli/parts.vibe"), false)
  })

  it("keeps typed analysis, Zig discovery and unrelated services out of the eager CLI graph", async () => {
    const { build } = await import("esbuild")
    const { default: vibelang } = await import("vibelang-unplugin/esbuild")
    const { metafile } = await build({
      absWorkingDir: packageRoot,
      entryPoints: ["src/cli/parts.vibe", "src/cli/main.vibe"],
      packages: "external",
      bundle: true,
      splitting: true,
      platform: "node",
      format: "esm",
      write: false,
      outdir: "dist/check",
      metafile: true,
      logLevel: "error",
      plugins: [vibelang({ root: packageRoot })]
    })

    const outputs = Object.entries(metafile.outputs)
    const entry = outputs.find(([, file]) => isSource(file.entryPoint, "cli/parts.vibe"))
    assert.ok(entry, "expected the CLI planner entry")
    const main = outputs.find(([, file]) => isSource(file.entryPoint, "cli/main.vibe"))
    assert.ok(main, "expected the CLI main entry")
    const eager = new Set([entry[0], main[0]])
    const packages = new Set()
    for (const path of eager) {
      for (const edge of metafile.outputs[path].imports) {
        if (edge.kind === "dynamic-import") continue
        if (edge.external) packages.add(edge.path)
        else eager.add(edge.path)
      }
    }
    // A package index also initializes unrelated services on every checkout start.
    assert.ok(packages.has("@smthrs/platform-node/NodeHost"), "expected the real Node host")
    for (const index of ["@smthrs/platform-node", "@smthrs/model", "@smthrs/engine"]) {
      assert.ok(!packages.has(index), index + " loaded eagerly")
    }
    for (const module of ["decompose/Typed.ts", "decompose/Tsc.ts", "decompose/Vitest.ts", "decompose/VitestConfig.ts", "closure/zig/Strategy.vibe"]) {
      const owners = outputs.filter(([, file]) =>
        Object.keys(file.inputs).some((input) => isSource(input, module))
      )
      assert.ok(owners.length > 0, "missing analyzer " + module)
      for (const [path] of owners) assert.ok(!eager.has(path), module + " is eager in " + path)
    }
  }, 30_000)
})

