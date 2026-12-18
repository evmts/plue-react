/**
 * Unit and integration regressions for `build-tui-binaries.mjs` and
 * `tui-zembed-wasm.mjs`: full Bun bytecode, portable `zembed-cell.wasm`
 * resolution/wrapping, target selection, platform packaging, and isolated smoke.
 */
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  buildOptions,
  entryName,
  optionalDependencies,
  packageManifest,
  packageName,
  selectTargets,
  shouldSmoke,
  smoke,
  suffix,
  targets,
  workerName,
  writePlatformPackage
} from "./build-tui-binaries.mjs"
import {
  resolvePackageEntry,
  resolveZembed,
  validateWasmBytes,
  validateWasmFile,
  ZEMBED_WASM_GLOBAL_KEY,
  zembedWasmBootstrap,
  zembedWasmPlugin,
  zembedWrapperSource
} from "./tui-zembed-wasm.mjs"

/** The shortest valid WebAssembly v1 module: magic `\0asm` + version `1`. */
const MINIMAL_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const repoRoot = resolve(packageRoot, "../..")

const withTempDir = async (fn) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "smithers-tui-binaries-test-")))
  try {
    return await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("targets, suffixes, package names, and optionalDependencies stay aligned", () => {
  assert.equal(targets.length, 9)
  const names = targets.map(packageName)
  assert.deepEqual(names, [
    "@smthrs/tui-darwin-arm64",
    "@smthrs/tui-darwin-x64",
    "@smthrs/tui-darwin-x64-baseline",
    "@smthrs/tui-linux-arm64",
    "@smthrs/tui-linux-x64",
    "@smthrs/tui-linux-x64-baseline",
    "@smthrs/tui-linux-arm64-musl",
    "@smthrs/tui-linux-x64-musl",
    "@smthrs/tui-linux-x64-baseline-musl"
  ])
  const optional = optionalDependencies("1.0.0-rc.24")
  assert.equal(Object.keys(optional).length, targets.length)
  for (const name of names) assert.equal(optional[name], "1.0.0-rc.24")
})

test("selectTargets handles default, --single, repeatable --target, and rejects invalid targets", () => {
  assert.equal(selectTargets([]).length, targets.length)
  assert.deepEqual(
    selectTargets(["--single"], { platform: "darwin", arch: "arm64" }).map(suffix),
    ["darwin-arm64"]
  )
  assert.deepEqual(
    selectTargets(["--single"], { platform: "linux", arch: "x64" }).map(suffix),
    ["linux-x64"]
  )
  assert.throws(
    () => selectTargets(["--single"], { platform: "win32", arch: "x64" }),
    /No TUI binary target matches win32-x64/
  )
  assert.deepEqual(
    selectTargets(["--target=linux-x64-musl", "--target", "darwin-arm64", "--target=linux-x64-musl"]).map(suffix),
    ["linux-x64-musl", "darwin-arm64"]
  )
  assert.throws(() => selectTargets(["--target=solaris-sparc"]), /Unknown TUI binary target/)
  assert.throws(() => selectTargets(["--target"]), /requires a target suffix/)
  assert.throws(() => selectTargets(["--target="]), /non-empty target suffix/)
})

test("buildOptions enables full Bun bytecode and wires embedded zembed WASM and native helpers", () => {
  const fakeVibelang = { name: "vibelang-fake", setup() {} }
  const zembed = { wasmPath: "/virtual/zembed/zembed-cell.wasm", entryPath: "/virtual/zembed/dist/index.js" }
  const linuxMusl = { os: "linux", arch: "x64", musl: true }
  const opts = buildOptions({
    target: linuxMusl,
    outfile: "/tmp/out/tui-linux-x64-musl/bin/smithers-tui",
    app: "/repo/apps/tui",
    packageRoot,
    runtime: "// effect-runtime",
    worker: "// worker-source",
    helper: "/helpers/linux-x64-musl/smithers-jj-export",
    zembed,
    vibelangPlugin: fakeVibelang
  })

  assert.equal(opts.format, "esm")
  assert.equal(opts.minify, true)
  assert.equal(opts.bytecode, true)
  assert.equal(Object.hasOwn(opts, "bytecodeDepth"), false)
  assert.deepEqual(opts.entrypoints, [entryName, workerName])
  assert.deepEqual(opts.compile, {
    target: "bun-linux-x64-musl",
    outfile: "/tmp/out/tui-linux-x64-musl/bin/smithers-tui",
    autoloadBunfig: false,
    autoloadDotenv: false,
    autoloadTsconfig: false,
    autoloadPackageJson: true
  })
  assert.equal(opts.define.OTUI_TREE_SITTER_WORKER_PATH, JSON.stringify(`/$bunfs/root/${workerName}`))
  assert.equal(opts.define["process.env.OPENTUI_LIBC"], JSON.stringify("musl"))
  assert.deepEqual(
    opts.plugins.map((plugin) => plugin.name),
    ["vibelang-fake", "smithers-native-editor", "smithers-zembed-wasm"]
  )
  const entrySource = opts.files[entryName]
  assert.match(entrySource, /with \{ type: "file" \}/)
  assert.ok(entrySource.includes(JSON.stringify("/helpers/linux-x64-musl/smithers-jj-export")))
  assert.ok(entrySource.includes(JSON.stringify("/virtual/zembed/zembed-cell.wasm")))
  assert.ok(entrySource.includes(`Symbol.for(${JSON.stringify(ZEMBED_WASM_GLOBAL_KEY)})`))
  assert.ok(entrySource.includes(`await import(${JSON.stringify(join("/repo/apps/tui", "src", "main.tsx"))})`))
  assert.equal(opts.files[workerName], "// worker-source")

  const darwinOpts = buildOptions({
    target: { os: "darwin", arch: "arm64" },
    outfile: "/tmp/out/tui-darwin-arm64/bin/smithers-tui",
    app: "/repo/apps/tui",
    packageRoot,
    runtime: "",
    worker: "",
    helper: "/helpers/darwin-arm64/smithers-jj-export",
    zembed,
    vibelangPlugin: fakeVibelang
  })
  assert.equal(Object.hasOwn(darwinOpts.define, "process.env.OPENTUI_LIBC"), false)
})

test("packageManifest and writePlatformPackage produce publish-ready executable platform packages", () =>
  withTempDir(async (dir) => {
    const cliManifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"))
    const pkgDir = join(dir, "tui-linux-arm64-musl")
    const binaryPath = join(pkgDir, "bin", "smithers-tui")
    mkdirSync(dirname(binaryPath), { recursive: true })
    writeFileSync(binaryPath, "#!/bin/sh\n")
    chmodSync(binaryPath, 0o444)

    const target = { os: "linux", arch: "arm64", musl: true }
    writePlatformPackage({
      directory: pkgDir,
      target,
      manifest: cliManifest,
      licensePath: join(packageRoot, "LICENSE")
    })

    // Windows exposes only the read-only attribute. The executableFiles
    // assertion below checks the packed executable declaration on every host.
    const mode = statSync(binaryPath).mode
    if (process.platform === "win32") assert.equal(mode & 0o200, 0o200)
    else assert.equal(mode & 0o777, 0o755)
    assert.ok(existsSync(join(pkgDir, "LICENSE")))
    assert.ok(existsSync(join(pkgDir, "README.md")))
    const written = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"))
    assert.equal(written.name, "@smthrs/tui-linux-arm64-musl")
    assert.equal(written.version, cliManifest.version)
    assert.equal(written.license, cliManifest.license)
    assert.equal(written.preferUnplugged, true)
    assert.deepEqual(written.os, ["linux"])
    assert.deepEqual(written.cpu, ["arm64"])
    assert.deepEqual(written.libc, ["musl"])
    assert.deepEqual(written.files, ["bin/smithers-tui", "LICENSE", "README.md"])
    assert.deepEqual(written.exports, { "./package.json": "./package.json" })
    assert.deepEqual(written.publishConfig, {
      access: "public",
      provenance: true,
      tag: cliManifest.publishConfig.tag,
      executableFiles: ["bin/smithers-tui"]
    })

    const darwinManifest = packageManifest({ os: "darwin", arch: "arm64" }, cliManifest, { includeLicense: false })
    assert.equal(Object.hasOwn(darwinManifest, "libc"), false)
    assert.deepEqual(darwinManifest.files, ["bin/smithers-tui", "README.md"])
  }))

test("shouldSmoke and smoke validate host print-mode replay from an isolated directory", () =>
  withTempDir(async (dir) => {
    assert.equal(shouldSmoke({ os: "darwin", arch: "arm64" }, { platform: "darwin", arch: "arm64" }), true)
    assert.equal(shouldSmoke({ os: "linux", arch: "x64", baseline: true }, { platform: "linux", arch: "x64" }), true)
    assert.equal(shouldSmoke({ os: "linux", arch: "x64", musl: true }, { platform: "linux", arch: "x64" }), false)
    assert.equal(shouldSmoke({ os: "linux", arch: "arm64" }, { platform: "darwin", arch: "arm64" }), false)

    const fakeApp = join(dir, "app")
    mkdirSync(join(fakeApp, "test/fixtures"), { recursive: true })
    writeFileSync(join(fakeApp, "test/fixtures/pong.jsonl"), "{}\n")

    // Launch real child processes without relying on POSIX shebang support.
    const options = { app: fakeApp, interpreter: process.execPath }
    const okBin = join(dir, "ok tui.cjs")
    writeFileSync(okBin, `
      const assert = require("node:assert/strict")
      const fs = require("node:fs")
      const path = require("node:path")
      assert.deepEqual(process.argv.slice(2), ["-p", "Reply with pong"])
      assert.equal(fs.readFileSync(process.env.SMITHERS_TUI_REPLAY, "utf8"), "{}\\n")
      assert.match(path.basename(process.cwd()), /^smithers-tui-smoke-/)
      assert.equal(fs.realpathSync(path.dirname(process.env.SMITHERS_TUI_SESSION_DIR)), fs.realpathSync("."))
      process.stdout.write("pong\\n")
    `)
    assert.doesNotThrow(() => smoke(okBin, options))

    const badBin = join(dir, "bad tui.cjs")
    writeFileSync(badBin, "process.stderr.write('missing wasm\\n'); process.exitCode = 73\n")
    assert.throws(() => smoke(badBin, options), /Smoke test failed.*: status 73\r?\nmissing wasm\r?\n$/s)
  }))

test("validateWasmBytes, validateWasmFile, and resolveZembed verify portable WASM and ESM entry resolution", () =>
  withTempDir(async (dir) => {
    assert.doesNotThrow(() => validateWasmBytes(MINIMAL_WASM, "ok.wasm"))
    assert.throws(() => validateWasmBytes(Buffer.from("not-wasm"), "bad.wasm"), /Invalid zembed WASM asset/)
    assert.throws(() => validateWasmBytes(Buffer.from([0x00, 0x61, 0x73, 0x6d]), "short.wasm"), /Invalid zembed WASM/)
    assert.throws(() => validateWasmFile(join(dir, "missing.wasm")), /Missing zembed WASM asset/)
    assert.throws(() => validateWasmFile(dir), /Missing zembed WASM asset/)

    // Synthetic strict pnpm-style layout: app -> @smthrs/harness -> zembed (ESM export + #zembed.wasm).
    const appDir = join(dir, "apps/tui")
    const harnessDir = join(dir, "node_modules/@smthrs/harness")
    const zembedDir = join(harnessDir, "node_modules/zembed")
    mkdirSync(appDir, { recursive: true })
    mkdirSync(join(zembedDir, "dist"), { recursive: true })
    writeFileSync(join(appDir, "package.json"), JSON.stringify({ name: "tui-fixture" }))
    writeFileSync(
      join(harnessDir, "package.json"),
      JSON.stringify({
        name: "@smthrs/harness",
        exports: { "./package.json": "./package.json" },
        imports: { "#zembed.wasm": { default: "zembed/zembed-cell.wasm" } }
      })
    )
    writeFileSync(
      join(zembedDir, "package.json"),
      JSON.stringify({
        name: "zembed",
        type: "module",
        exports: {
          ".": { import: "./dist/index.mjs", require: "./dist/index.cjs" },
          "./zembed-cell.wasm": "./dist/zembed-cell.wasm"
        }
      })
    )
    writeFileSync(join(zembedDir, "dist/index.mjs"), "export const Runtime = { create: async (o) => o }\n")
    writeFileSync(join(zembedDir, "dist/index.cjs"), "module.exports = {}\n")
    writeFileSync(join(zembedDir, "dist/zembed-cell.wasm"), MINIMAL_WASM)

    const resolved = resolveZembed(createRequire(join(appDir, "package.json")))
    assert.equal(resolved.wasmPath, join(zembedDir, "dist/zembed-cell.wasm"))
    assert.equal(resolved.entryPath, join(zembedDir, "dist/index.mjs"))
    assert.equal(resolved.harnessDir, harnessDir)
    assert.equal(
      resolvePackageEntry(zembedDir, JSON.parse(readFileSync(join(zembedDir, "package.json"), "utf8"))),
      join(zembedDir, "dist/index.mjs")
    )

    // Corrupt WASM bytes fail fast at build time.
    writeFileSync(join(zembedDir, "dist/zembed-cell.wasm"), "corrupt-bytes")
    assert.throws(() => resolveZembed(createRequire(join(appDir, "package.json"))), /Invalid zembed WASM asset/)
  }))

test("resolveZembed resolves the real installed zembed package when workspace dependencies are installed", () => {
  if (!existsSync(join(repoRoot, "node_modules"))) return
  const fromApp = createRequire(join(repoRoot, "apps/tui/package.json"))
  const resolved = resolveZembed(fromApp)
  assert.ok(resolved.wasmPath.endsWith("zembed-cell.wasm"))
  assert.ok(existsSync(resolved.entryPath))
  validateWasmFile(resolved.wasmPath)
})

test("zembedWasmPlugin intercepts zembed and returns the wrapper module", () => {
  assert.throws(() => zembedWasmPlugin({ entryPath: "", wasmPath: "/a.wasm" }), /entryPath/)
  assert.throws(() => zembedWasmPlugin({ entryPath: "/a.js", wasmPath: "" }), /wasmPath/)

  const resolvers = []
  const loaders = []
  const plugin = zembedWasmPlugin({ entryPath: "/real/zembed/index.mjs", wasmPath: "/real/zembed/zembed-cell.wasm" })
  plugin.setup({
    onResolve(filter, cb) {
      resolvers.push({ filter, cb })
    },
    onLoad(filter, cb) {
      loaders.push({ filter, cb })
    }
  })

  const zembedResolution = resolvers.find(({ filter }) => filter.filter.test("zembed")).cb({ path: "zembed" })
  assert.deepEqual(zembedResolution, { path: "__smithers_zembed_wrapper__", namespace: "smithers-zembed" })

  const entryResolvers = resolvers.filter(({ filter }) => filter.filter.test("__smithers_zembed_entry__"))
  assert.deepEqual(
    entryResolvers.map(({ filter }) => filter.namespace),
    ["smithers-zembed", "file"]
  )
  for (const resolver of entryResolvers) {
    assert.deepEqual(resolver.cb({ path: "__smithers_zembed_entry__" }), {
      path: "/real/zembed/index.mjs",
      namespace: "file"
    })
  }

  const loaded = loaders[0].cb({ path: "__smithers_zembed_wrapper__" })
  assert.equal(loaded.loader, "js")
  assert.ok(loaded.contents.includes("WebAssembly.compile"))
  assert.ok(zembedWasmBootstrap("/real/zembed/zembed-cell.wasm").includes("with { type: \"file\" }"))
})

test("zembedWrapperSource lazily compiles embedded WASM, caches it, retries failures, and preserves exports", () =>
  withTempDir(async (dir) => {
    const wasmFile = join(dir, "zembed-cell.wasm")
    writeFileSync(wasmFile, MINIMAL_WASM)

    const modes = [
      {
        name: "frozen-object",
        source: [
          "export const version = '0.6.0'",
          "export const Runtime = Object.freeze({",
          "  marker: 'frozen',",
          "  async create(options) { return { received: options } }",
          "})"
        ].join("\n")
      },
      {
        name: "class-runtime",
        source: [
          "export const version = '0.6.0'",
          "export class Runtime {",
          "  static marker = 'class'",
          "  static async create(options) { return { received: options, self: this } }",
          "}"
        ].join("\n")
      }
    ]

    for (const mode of modes) {
      const globalKey = `smithers.zembed.test.${mode.name}.${process.pid}`
      const symbol = Symbol.for(globalKey)
      const entryFile = join(dir, `${mode.name}-entry.mjs`)
      const wrapperFile = join(dir, `${mode.name}-wrapper.mjs`)
      writeFileSync(entryFile, mode.source + "\n")
      writeFileSync(
        wrapperFile,
        zembedWrapperSource({ entrySpecifier: `./${mode.name}-entry.mjs`, globalKey })
      )

      try {
        const wrapped = await import(pathToFileURL(wrapperFile).href)
        assert.equal(wrapped.version, "0.6.0")
        assert.equal(wrapped.Runtime.marker, mode.name === "frozen-object" ? "frozen" : "class")

        // When global WASM path is unset, fall back conservatively to underlying Runtime.create.
        delete globalThis[symbol]
        const passthrough = await wrapped.Runtime.create({ sandbox: {} })
        assert.deepEqual(passthrough.received, { sandbox: {} })

        // Transient load failure must not poison the cached promise.
        globalThis[symbol] = join(dir, "missing.wasm")
        await assert.rejects(() => wrapped.Runtime.create({ sandbox: {} }), /ENOENT/)

        // Valid embedded WASM compiles once and passes the real WebAssembly.Module through.
        globalThis[symbol] = wasmFile
        const first = await wrapped.Runtime.create({ sandbox: { id: 1 } })
        assert.ok(first.received.module instanceof WebAssembly.Module)
        assert.deepEqual(first.received.sandbox, { id: 1 })

        const second = await wrapped.Runtime.create({ sandbox: { id: 2 } })
        assert.equal(second.received.module, first.received.module)

        // Explicit caller-supplied module bypasses the embedded asset completely.
        const explicitModule = await WebAssembly.compile(MINIMAL_WASM)
        globalThis[symbol] = join(dir, "should-not-be-read.wasm")
        const explicit = await wrapped.Runtime.create({ sandbox: {}, module: explicitModule })
        assert.equal(explicit.received.module, explicitModule)
      } finally {
        delete globalThis[symbol]
      }
    }
  }))
