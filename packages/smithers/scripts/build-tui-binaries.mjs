#!/usr/bin/env bun
/**
 * Compiles the Smithers TUI into one self-contained executable per platform
 * with `bun build --compile` (full bytecode enabled), and writes each as an
 * npm package `@smthrs/tui-<os>-<arch>[-baseline][-musl]` under
 * `out/tui-binaries/`, outside the `dist` the CLI package publishes. Installed
 * alongside a matching `@smthrs/cli`, they let an installation carry only
 * its platform's binary, so `smthrs tui` needs neither Bun nor a particular
 * Node (see `src/commands/Tui.ts`).
 *
 * The targets and package shape follow opencode's `script/build.ts`: glibc,
 * musl and pre-AVX2 ("baseline") variants, `os`/`cpu`/`libc` fields, the
 * tree-sitter worker bundled as a second entry at a fixed `$bunfs` path,
 * embedded `zembed-cell.wasm` for offline/standalone cell execution, and a
 * replayed print-mode smoke test for the host's binary in an isolated directory.
 * Windows is not built: the TUI drives POSIX shells.
 *
 * Runs under Bun: `bun scripts/build-tui-binaries.mjs [--single | --target=<suffix>]`.
 * `--single` builds the host platform only. Cross targets need every
 * `@opentui/core-<platform>` native package and matching `smithers-jj-export`
 * helper installed.
 */
import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { verifyNativeArtifacts } from "../vendor/opentui-native/verify.mjs"
import { compiledEffectRuntime } from "./compiled-effect-runtime.mjs"
import { nativeEditorPlugin } from "./tui-native-editor.mjs"
import { nativeHelper, nativeHelperBootstrap } from "./tui-native-helper.mjs"
import { resolveZembed, zembedWasmBootstrap, zembedWasmPlugin } from "./tui-zembed-wasm.mjs"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/** Every published target, named as `bun build --compile --target=bun-<name>` names it. */
export const targets = [
  { os: "darwin", arch: "arm64" },
  { os: "darwin", arch: "x64" },
  { os: "darwin", arch: "x64", baseline: true },
  { os: "linux", arch: "arm64" },
  { os: "linux", arch: "x64" },
  { os: "linux", arch: "x64", baseline: true },
  { os: "linux", arch: "arm64", musl: true },
  { os: "linux", arch: "x64", musl: true },
  { os: "linux", arch: "x64", baseline: true, musl: true }
]

/** `darwin-arm64`, `linux-x64-baseline-musl`, ... */
export const suffix = (target) =>
  [target.os, target.arch, target.baseline ? "baseline" : undefined, target.musl ? "musl" : undefined]
    .filter(Boolean)
    .join("-")

/** `@smthrs/tui-darwin-arm64`, `@smthrs/tui-linux-x64-baseline-musl`, ... */
export const packageName = (target) => `@smthrs/tui-${suffix(target)}`

/** Optional dependency map linking `@smthrs/cli` to every compiled TUI target at `version`. */
export const optionalDependencies = (version) =>
  Object.fromEntries(targets.map((target) => [packageName(target), version]))

/** Select targets from CLI arguments (`--single` or repeatable `--target=<suffix>`). */
export const selectTargets = (
  argv = process.argv.slice(2),
  host = { platform: process.platform, arch: process.arch }
) => {
  const explicit = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === "--target") {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith("-")) {
        throw new Error("--target requires a target suffix (for example: linux-x64 or darwin-arm64).")
      }
      explicit.push(value)
      index++
    } else if (arg.startsWith("--target=")) {
      const value = arg.slice("--target=".length)
      if (value === "") throw new Error("--target= requires a non-empty target suffix.")
      explicit.push(value)
    }
  }
  if (explicit.length > 0) {
    const bySuffix = new Map(targets.map((target) => [suffix(target), target]))
    const selected = []
    const seen = new Set()
    for (const name of explicit) {
      const target = bySuffix.get(name)
      if (target === undefined) {
        throw new Error(`Unknown TUI binary target ${JSON.stringify(name)}. Known targets: ${[...bySuffix.keys()].join(", ")}.`)
      }
      if (!seen.has(name)) {
        seen.add(name)
        selected.push(target)
      }
    }
    return selected
  }
  if (argv.includes("--single")) {
    const selected = targets.filter((target) =>
      target.os === host.platform && target.arch === host.arch && !target.baseline && !target.musl
    )
    if (selected.length === 0) {
      throw new Error(`No TUI binary target matches ${host.platform}-${host.arch}.`)
    }
    return selected
  }
  return [...targets]
}

/** Package manifest for one compiled `@smthrs/tui-<target>` npm package. */
export const packageManifest = (target, manifest, { includeLicense = true } = {}) => ({
  name: packageName(target),
  version: manifest.version,
  description: `The Smithers TUI compiled for ${suffix(target)}`,
  ...(manifest.homepage === undefined ? {} : { homepage: manifest.homepage }),
  ...(manifest.bugs === undefined ? {} : { bugs: manifest.bugs }),
  license: manifest.license,
  repository: manifest.repository,
  preferUnplugged: true,
  files: includeLicense ? ["bin/smithers-tui", "LICENSE", "README.md"] : ["bin/smithers-tui", "README.md"],
  exports: {
    "./package.json": "./package.json"
  },
  os: [target.os],
  cpu: [target.arch],
  ...(target.os === "linux" ? { libc: [target.musl ? "musl" : "glibc"] } : {}),
  publishConfig: {
    access: manifest.publishConfig?.access ?? "public",
    provenance: manifest.publishConfig?.provenance ?? true,
    tag: manifest.publishConfig?.tag ?? "next",
    // pnpm otherwise writes regular files as 0644 even after chmod.
    executableFiles: ["bin/smithers-tui"]
  }
})

/** Minimal package README shipped inside each compiled platform package. */
export const packageReadme = (target) =>
  `# ${packageName(target)}\n\nPrecompiled Smithers TUI binary for \`${suffix(target)}\`, for use alongside \`@smthrs/cli\`.\n`

/** Write the platform package metadata and enforce executable mode on `bin/smithers-tui`. */
export const writePlatformPackage = ({ directory, target, manifest, licensePath }) => {
  const binaryPath = join(directory, "bin", "smithers-tui")
  if (existsSync(binaryPath)) chmodSync(binaryPath, 0o755)
  const includeLicense = typeof licensePath === "string" && existsSync(licensePath)
  if (includeLicense) copyFileSync(licensePath, join(directory, "LICENSE"))
  writeFileSync(join(directory, "README.md"), packageReadme(target))
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify(packageManifest(target, manifest, { includeLicense }), null, 2) + "\n"
  )
}

export const workerName = "opentui-tree-sitter-worker.js"
export const entryName = "smithers-tui.ts"

/** Build the `Bun.build` configuration for one standalone compiled TUI target. */
export const buildOptions = ({
  target,
  outfile,
  app,
  packageRoot: root = packageRoot,
  runtime,
  worker,
  helper,
  zembed,
  vibelangPlugin
}) => ({
  // `.vibe` modules of the workspace packages the TUI imports compile with
  // their own package's tsconfig.
  plugins: [vibelangPlugin, nativeEditorPlugin(root), zembedWasmPlugin(zembed)],
  entrypoints: [entryName, workerName],
  files: {
    [entryName]: [
      runtime,
      nativeHelperBootstrap(helper, root),
      zembedWasmBootstrap(zembed.wasmPath),
      `await import(${JSON.stringify(join(app, "src/main.tsx"))});`
    ].join("\n"),
    [workerName]: worker
  },
  tsconfig: join(app, "tsconfig.json"),
  format: "esm",
  minify: true,
  // Full Bun bytecode cuts compiled TUI cold startup roughly in half.
  bytecode: true,
  compile: {
    target: `bun-${suffix(target)}`,
    outfile,
    autoloadBunfig: false,
    autoloadDotenv: false,
    autoloadTsconfig: false,
    // Runtime project imports need package export maps, even though the host
    // itself is bundled. The generated bridge keeps Effect a single instance.
    autoloadPackageJson: true
  },
  define: {
    OTUI_TREE_SITTER_WORKER_PATH: JSON.stringify(`/$bunfs/root/${workerName}`),
    ...(target.os === "linux" ? { "process.env.OPENTUI_LIBC": JSON.stringify(target.musl ? "musl" : "glibc") } : {})
  }
})

/** Whether `target` can be smoke-tested directly on `host`. */
export const shouldSmoke = (target, host = { platform: process.platform, arch: process.arch }) =>
  target.os === host.platform && target.arch === host.arch && !target.musl

/** Replays a one-cell answer in print mode from an isolated directory; must print `pong` and exit 0. */
export const smoke = (binary, { app, interpreter }) => {
  const workDir = mkdtempSync(join(tmpdir(), "smithers-tui-smoke-"))
  try {
    const args = ["-p", "Reply with pong"]
    if (interpreter !== undefined) args.unshift(binary)
    const result = spawnSync(interpreter ?? binary, args, {
      cwd: workDir,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? workDir,
        SMITHERS_TUI_REPLAY: join(app, "test/fixtures/pong.jsonl"),
        SMITHERS_TUI_SESSION_DIR: join(workDir, "sessions")
      }
    })
    if (result.error !== undefined || result.status !== 0 || result.stdout.trim() !== "pong") {
      throw new Error(
        `Smoke test failed for ${binary}: status ${result.status}` +
          (result.error === undefined ? "" : ` (${result.error.message})`) +
          `\n${result.stdout}${result.stderr}`
      )
    }
    console.log(`smoke test passed: ${binary}`)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

/** Build the selected standalone compiled TUI platform packages under `out/tui-binaries/`. */
export const buildTuiBinaries = async ({ argv = process.argv.slice(2), root = packageRoot } = {}) => {
  if (typeof Bun === "undefined") {
    throw new Error("build-tui-binaries.mjs compiles with Bun: run `bun scripts/build-tui-binaries.mjs`.")
  }
  verifyNativeArtifacts()
  const app = resolve(root, "../../apps/tui")
  const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
  const fromApp = createRequire(join(app, "package.json"))
  const selected = selectTargets(argv)
  const { default: vibelang } = await import("vibelang-unplugin/bun")
  const worker = await Bun.file(fromApp.resolve("@opentui/core/parser.worker")).text()
  const runtime = compiledEffectRuntime(fromApp)
  // Refuse an incomplete cross-build or missing WASM asset before replacing existing artifacts.
  const helpers = new Map(selected.map((target) => [target, nativeHelper(target, root)]))
  const zembed = resolveZembed(fromApp)
  const out = resolve(root, "out/tui-binaries")
  const licensePath = resolve(root, "LICENSE")

  for (const target of selected) {
    const name = packageName(target)
    const directory = join(out, `tui-${suffix(target)}`)
    rmSync(directory, { recursive: true, force: true })
    const outfile = join(directory, "bin", "smithers-tui")
    mkdirSync(dirname(outfile), { recursive: true })
    console.log(`building ${name}`)
    const helper = helpers.get(target)
    const result = await Bun.build(buildOptions({
      target,
      outfile,
      app,
      packageRoot: root,
      runtime,
      worker,
      helper,
      zembed,
      vibelangPlugin: vibelang({ root: app })
    }))
    if (!result.success) {
      for (const log of result.logs) console.error(log)
      throw new Error(`Bun.build failed for ${name}`)
    }
    writePlatformPackage({ directory, target, manifest, licensePath })
    if (shouldSmoke(target)) smoke(outfile, { app })
  }
  return selected.map((target) => ({ target, name: packageName(target), directory: join(out, `tui-${suffix(target)}`) }))
}

const isMain = () => {
  const invoked = process.argv[1]
  if (invoked === undefined) return false
  try {
    return realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(invoked) === fileURLToPath(import.meta.url)
  }
}

if (isMain()) {
  try {
    await buildTuiBinaries()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
}
