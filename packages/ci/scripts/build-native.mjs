#!/usr/bin/env bun
/**
 * Compiles optional standalone native Bun bytecode executables of
 * `smithers-ci` for proven commands (`inventory`) and writes each as a
 * platform package `@smthrs/ci-<os>-<arch>[-baseline][-musl]` under
 * `out/native-binaries/`, outside the `dist/` tree published in `smithers-ci`.
 *
 * Each executable preserves environment handoff (`src/cli/Restart.ts`) with
 * standalone argv rewriting (`restartArgv`), refuses unproven commands with
 * exit code 3, and runs a host smoke test verifying minimal-env, restarted-env,
 * and Node CLI byte-identical JSON parity.
 *
 * Usage:
 *   bun scripts/build-native.mjs --single
 *   bun scripts/build-native.mjs --target=darwin-arm64 --target=linux-x64
 *   bun scripts/build-native.mjs [--no-bytecode] [--no-smoke] [--outdir=DIR]
 */
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/** Every supported POSIX standalone Bun target, matching `bun build --compile --target=bun-<suffix>`. */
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

/** Packages left external when compiling the standalone native `inventory` binary. */
export const nativeExternals = [
  "@smthrs/cli/NodeControl",
  "@smthrs/platform-bun",
  "lightningcss",
  "electrobun",
  "electron",
  "better-sqlite3",
  "@opentui/*",
  "@parcel/watcher",
  "@swc/*",
  "sharp",
  "*.node"
]

/** `darwin-arm64`, `linux-x64-baseline-musl`, ... */
export const suffix = (target) =>
  [target.os, target.arch, target.baseline ? "baseline" : undefined, target.musl ? "musl" : undefined]
    .filter(Boolean)
    .join("-")

const hostIsMusl = () => {
  if (process.platform !== "linux") return false
  try {
    const maps = readFileSync("/proc/self/maps", "utf8")
    if (/(?:ld-musl-|libc\.musl-)/i.test(maps)) return true
    if (/(?:libc\.so\.6|ld-linux)/i.test(maps)) return false
  } catch {
    // Fall through to /etc/alpine-release.
  }
  return existsSync("/etc/alpine-release")
}

const hostHasAvx2 = () => {
  if (process.arch !== "x64") return false
  if (process.platform === "linux") {
    try {
      return /\bavx2\b/i.test(readFileSync("/proc/cpuinfo", "utf8"))
    } catch {
      return false
    }
  }
  if (process.platform === "darwin") {
    try {
      return execFileSync("/usr/sbin/sysctl", ["-n", "hw.optional.avx2_0"], {
        encoding: "utf8",
        timeout: 1000,
        stdio: ["ignore", "pipe", "ignore"]
      }).trim() === "1"
    } catch {
      return false
    }
  }
  return false
}

/** Parses CLI flags for `build-native.mjs`. */
export const parseCliOptions = (argv) => {
  const options = {
    single: false,
    bytecode: true,
    smoke: true,
    outdir: resolve(packageRoot, "out/native-binaries"),
    targetSuffixes: []
  }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === "--single") options.single = true
    else if (arg === "--no-bytecode") options.bytecode = false
    else if (arg === "--no-smoke") options.smoke = false
    else if (arg.startsWith("--target=")) options.targetSuffixes.push(arg.slice("--target=".length))
    else if (arg === "--target" && argv[index + 1] !== undefined) options.targetSuffixes.push(argv[++index])
    else if (arg.startsWith("--outdir=")) options.outdir = resolve(arg.slice("--outdir=".length))
    else if (arg === "--outdir" && argv[index + 1] !== undefined) options.outdir = resolve(argv[++index])
    else throw new Error(`Unknown build-native option: ${arg}`)
  }
  return options
}

/** Selects the target descriptors to compile. */
export const selectTargets = ({
  single = false,
  targetSuffixes = [],
  platform = process.platform,
  arch = process.arch,
  musl = hostIsMusl()
} = {}) => {
  if (targetSuffixes.length > 0) {
    const bySuffix = new Map(targets.map((target) => [suffix(target), target]))
    return targetSuffixes.map((name) => {
      const found = bySuffix.get(name)
      if (found === undefined) {
        throw new Error(`Unknown native target ${JSON.stringify(name)}. Known targets: ${[...bySuffix.keys()].join(", ")}`)
      }
      return found
    })
  }
  if (single) {
    const matched = targets.filter((target) =>
      target.os === platform && target.arch === arch && !target.baseline && Boolean(target.musl) === Boolean(musl)
    )
    if (matched.length === 0) {
      throw new Error(`No native binary target matches ${platform}-${arch}${musl ? "-musl" : ""}.`)
    }
    return matched
  }
  return [...targets]
}

/** Builds the published npm manifest for a platform binary package. */
export const nativeManifest = (target, rootManifest) => ({
  name: `@smthrs/ci-${suffix(target)}`,
  version: rootManifest.version,
  description: `Standalone native smithers-ci binary for ${suffix(target)} (proven commands: inventory)`,
  license: rootManifest.license,
  author: rootManifest.author,
  homepage: rootManifest.homepage,
  bugs: rootManifest.bugs,
  repository: rootManifest.repository,
  preferUnplugged: true,
  files: ["bin/smithers-ci"],
  publishConfig: { executableFiles: ["bin/smithers-ci"] },
  os: [target.os],
  cpu: [target.arch],
  ...(target.os === "linux" ? { libc: [target.musl ? "musl" : "glibc"] } : {})
})

/** Generates the standalone Bun entrypoint source restricted to proven commands (`inventory`). */
export const nativeEntrySource = (root = packageRoot) => {
  const restart = JSON.stringify(join(root, "src/cli/Restart.ts"))
  const mainModule = JSON.stringify(join(root, "src/cli/main.vibe"))
  const signals = JSON.stringify(join(root, "src/cli/Signals.ts"))
  return [
    `import { own } from ${restart}`,
    `import { main } from ${mainModule}`,
    `import { listenTo } from ${signals}`,
    `const run = async () => {`,
    `  const args = process.argv.slice(2)`,
    `  if (args[0] !== "inventory") {`,
    `    process.stderr.write("smithers-ci: native binary supports only proven commands (inventory); run through the Node launcher.\\n")`,
    `    return 3`,
    `  }`,
    `  const environment = await own(process)`,
    `  return await main(args, process.cwd(), environment, listenTo(process))`,
    `}`,
    `run().then(`,
    `  (code) => {`,
    `    process.exitCode = code`,
    `  },`,
    `  (cause) => {`,
    `    const reason = cause instanceof Error ? cause.message : String(cause)`,
    `    process.stderr.write(\`smithers-ci: could not run: \${reason.replace(/\\s+/g, " ").trim()}\\n\`)`,
    `    process.exitCode = 4`,
    `  }`,
    `)`,
    ""
  ].join("\n")
}

/**
 * Verifies the compiled host binary in a fresh Git fixture repository:
 * 1. Minimal environment `inventory --json` exits 0 with valid JSON and clean stderr.
 * 2. Environment containing a withheld variable triggers `Restart.own` and
 *    produces byte-identical JSON with clean stderr.
 * 3. Node CLI (`bin/smithers-ci.mjs inventory --json`) produces byte-identical JSON.
 * 4. An unproven command (`replay`) is refused with exit code 3.
 */
export const smokeNativeBinary = (binary, { nodeExecutable = "node" } = {}) => {
  const fixture = mkdtempSync(join(tmpdir(), "smithers-ci-native-smoke-"))
  try {
    mkdirSync(join(fixture, ".github/workflows"), { recursive: true })
    writeFileSync(
      join(fixture, "package.json"),
      JSON.stringify({ name: "smoke-fixture", version: "1.0.0", scripts: { test: "node -e 'process.exit(0)'" } }, null, 2) + "\n"
    )
    writeFileSync(
      join(fixture, "turbo.json"),
      "// Verify bundled jsonc-parser works inside the compiled binary.\n{\n  \"tasks\": {\n    \"test\": {}\n  }\n}\n"
    )
    writeFileSync(
      join(fixture, ".github/workflows/ci.yml"),
      "name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm test\n"
    )
    const gitEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: fixture,
      GIT_AUTHOR_NAME: "smoke",
      GIT_AUTHOR_EMAIL: "smoke@example.com",
      GIT_COMMITTER_NAME: "smoke",
      GIT_COMMITTER_EMAIL: "smoke@example.com"
    }
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: fixture, env: gitEnv })
    execFileSync("git", ["add", "."], { cwd: fixture, env: gitEnv })
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: fixture, env: gitEnv })

    const baseEnv = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: fixture,
      TMPDIR: process.env.TMPDIR ?? tmpdir()
    }
    const minimal = spawnSync(binary, ["inventory", "--json"], {
      cwd: fixture,
      encoding: "utf8",
      timeout: 60_000,
      env: baseEnv
    })
    if (minimal.status !== 0 || minimal.stderr !== "") {
      throw new Error(`Native smoke (minimal env) failed (${minimal.status}): ${minimal.stderr || minimal.stdout}`)
    }
    JSON.parse(minimal.stdout)

    const restarted = spawnSync(binary, ["inventory", "--json"], {
      cwd: fixture,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...baseEnv, SMITHERS_CI_SMOKE_SECRET: "trigger-restart-handoff" }
    })
    if (restarted.status !== 0 || restarted.stderr !== "") {
      throw new Error(`Native smoke (restart handoff) failed (${restarted.status}): ${restarted.stderr || restarted.stdout}`)
    }
    if (restarted.stdout !== minimal.stdout) {
      throw new Error("Native smoke (restart handoff) output diverged from minimal-env output")
    }

    const nodeEnv = process.env.VIBELANG_CACHE_DIR
      ? { ...baseEnv, VIBELANG_CACHE_DIR: process.env.VIBELANG_CACHE_DIR }
      : baseEnv
    const nodeRun = spawnSync(nodeExecutable, [join(packageRoot, "bin/smithers-ci.mjs"), "inventory", "--json"], {
      cwd: fixture,
      encoding: "utf8",
      timeout: 60_000,
      env: nodeEnv
    })
    if (nodeRun.status !== 0 || nodeRun.stderr !== "") {
      throw new Error(`Node reference smoke failed (${nodeRun.status}): ${nodeRun.stderr || nodeRun.stdout}`)
    }
    if (nodeRun.stdout !== minimal.stdout) {
      throw new Error("Native smoke output diverged from Node launcher inventory --json output")
    }

    const refused = spawnSync(binary, ["replay"], {
      cwd: fixture,
      encoding: "utf8",
      timeout: 30_000,
      env: baseEnv
    })
    if (refused.status !== 3) {
      throw new Error(`Native smoke expected exit 3 for unproven command 'replay', got ${refused.status}`)
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
}

export const buildNativeBinaries = async (options = {}) => {
  if (typeof Bun === "undefined") {
    throw new Error("build-native.mjs compiles with Bun: run `bun scripts/build-native.mjs --single`.")
  }
  const { default: vibelang } = await import("vibelang-unplugin/bun")
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"))
  const selected = selectTargets(options)
  const outdir = options.outdir ?? resolve(packageRoot, "out/native-binaries")
  const bytecode = options.bytecode ?? true
  const runSmoke = options.smoke ?? true
  const entryName = "smithers-ci-native.ts"
  const entry = nativeEntrySource(packageRoot)

  const built = []
  const isMusl = hostIsMusl()
  const avx2 = hostHasAvx2()

  for (const target of selected) {
    const tag = suffix(target)
    const pkgManifest = nativeManifest(target, manifest)
    const directory = join(outdir, `ci-${tag}`)
    rmSync(directory, { recursive: true, force: true })
    const outfile = join(directory, "bin", "smithers-ci")
    mkdirSync(dirname(outfile), { recursive: true })
    console.log(`building ${pkgManifest.name}${bytecode ? " (bytecode)" : ""}`)
    const result = await Bun.build({
      plugins: [vibelang({ root: packageRoot })],
      entrypoints: [entryName],
      files: { [entryName]: entry },
      tsconfig: join(packageRoot, "tsconfig.json"),
      format: "esm",
      minify: true,
      bytecode,
      external: nativeExternals,
      compile: {
        target: `bun-${tag}`,
        outfile,
        autoloadBunfig: false,
        autoloadDotenv: false,
        autoloadTsconfig: false,
        autoloadPackageJson: false
      }
    })
    if (!result.success) {
      for (const log of result.logs) console.error(log)
      throw new Error(`Bun native build failed for ${pkgManifest.name}`)
    }
    writeFileSync(join(directory, "package.json"), `${JSON.stringify(pkgManifest, null, 2)}\n`)
    built.push({ target, name: pkgManifest.name, directory, outfile })

    const hostCompatible =
      target.os === process.platform &&
      target.arch === process.arch &&
      Boolean(target.musl) === isMusl &&
      (target.arch !== "x64" || Boolean(target.baseline) || avx2)
    if (runSmoke && hostCompatible) {
      smokeNativeBinary(outfile)
      console.log(`smoke test passed: ${outfile}`)
    }
  }
  return built
}

const isDirectExecution = () => {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isDirectExecution()) {
  try {
    const options = parseCliOptions(process.argv.slice(2))
    await buildNativeBinaries(options)
  } catch (cause) {
    console.error(cause instanceof Error ? cause.message : String(cause))
    process.exit(1)
  }
}
