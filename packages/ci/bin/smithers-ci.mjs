#!/usr/bin/env node
// The `smithers-ci` executable. In a checkout it runs the VibeLang source
// through vibelang/register; a published install has no source and runs the
// bundled Node CLI (`dist/bundle/cli.js`) with Node's compile cache, falling
// back to the unbundled ESM build (`dist/esm/cli/`) when needed. For proven
// commands (`inventory`), a published install may hand off to a verified
// standalone native binary (`@smthrs/ci-<platform>` or an explicit trusted
// `SMITHERS_CI_NATIVE_BIN`) and falls back to Node whenever none is available
// or compatible.
//
// A step of a replay can read what every process of this user was started with,
// so the program first starts again with a short environment. The variables it
// was started with come back in memory, for the parts that read a token.
//
// It always ends with one of its own exit codes and a line: `main` answers for
// the program once it runs, and what keeps it from running, such as an install
// with a file missing, is said here.
import { execFileSync, spawn } from "node:child_process"
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync
} from "node:fs"
import * as Module from "node:module"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, sep } from "node:path"
import { fileURLToPath } from "node:url"

const packageJsonUrl = new URL("../package.json", import.meta.url)
const bundle = new URL("../dist/bundle/cli.js", import.meta.url)
const bundleOrigin = new URL("./bundle-origin.mjs", import.meta.url)
const checkout = existsSync(new URL("../src/cli/main.vibe", import.meta.url))
const at = (file) => new URL(checkout ? `../src/cli/${file}` : `../dist/esm/cli/${file}`, import.meta.url).href

/** Commands proven for optional standalone native execution. */
export const nativeProvenCommands = new Set(["inventory"])

/** Whether the CLI invocation targets a command proven for native execution. */
export const isNativeEligibleCommand = (args) => args.length > 0 && nativeProvenCommands.has(args[0])

/** Whether `version` satisfies the minimum supported Node.js release (default `22.19.0`). */
export const satisfiesNode = (version, minimum = [22, 19, 0]) => {
  if (typeof version !== "string") return false
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (match === null) return false
  const current = [Number(match[1]), Number(match[2]), Number(match[3])]
  for (let index = 0; index < 3; index++) {
    if (current[index] !== minimum[index]) return current[index] > minimum[index]
  }
  return true
}

/** How many files the launcher's own directory of compiled code holds before the launcher empties it. */
const compiledFilesLimit = 512

/** Makes a directory only this account can read or write. False when the name is taken. */
const makePrivate = (directory) => {
  try {
    mkdirSync(directory, { mode: 0o700 })
    return true
  } catch {
    return false
  }
}

/**
 * The launcher's own directory of compiled code, or `undefined` when this
 * start keeps none. Refuses symlinks and directories owned by another user,
 * and recreates directories that are group/world writable or exceed the file cap.
 */
export const ownCompiledCode = ({ base = tmpdir(), account = process.getuid?.(), limit = compiledFilesLimit } = {}) => {
  const directory = join(base, `smithers-ci-compile-cache-${account ?? "user"}`)
  if (makePrivate(directory)) return directory
  try {
    const status = lstatSync(directory)
    if (!status.isDirectory() || (account !== undefined && status.uid !== account)) return undefined
    const open = account !== undefined && (status.mode & 0o022) !== 0
    if (!open && readdirSync(directory, { recursive: true }).length <= limit) return directory
    rmSync(directory, { recursive: true, force: true })
    return makePrivate(directory) ? directory : undefined
  } catch {
    // Another start is emptying it.
    return undefined
  }
}

/**
 * Enables Node's on-disk compile cache for installed starts unless disabled
 * with `NODE_DISABLE_COMPILE_CACHE`. Honors an explicit `NODE_COMPILE_CACHE`,
 * else uses a private user-owned cache directory under `tmpdir()`.
 */
export const keepCompiledCode = ({
  env = process.env,
  enable = Module.enableCompileCache,
  ownDirectory = ownCompiledCode
} = {}) => {
  if (typeof enable !== "function") return undefined
  if (env.NODE_DISABLE_COMPILE_CACHE) return undefined
  if (env.NODE_COMPILE_CACHE) {
    enable()
    return env.NODE_COMPILE_CACHE
  }
  const directory = ownDirectory()
  if (directory !== undefined) enable(directory)
  return directory
}

const realOf = (path) => {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

const isInside = (root, candidate) => candidate === root || candidate.startsWith(root + sep)

/** Nearest directory at or above `directory` holding `.git`, else `directory` itself. */
export const checkoutOf = (directory) => {
  let atDir = realOf(directory)
  while (!existsSync(join(atDir, ".git"))) {
    const above = dirname(atDir)
    if (above === atDir) return realOf(directory)
    atDir = above
  }
  return atDir
}

/** Detects the Linux C library without spawning a subprocess. */
export const detectLinuxLibc = ({
  readFile = (path) => readFileSync(path, "utf8"),
  exists = existsSync,
  glibcVersion = () => process.report?.getReport?.()?.header?.glibcVersionRuntime
} = {}) => {
  try {
    const maps = readFile("/proc/self/maps")
    if (/(?:ld-musl-|libc\.musl-)/i.test(maps)) return "musl"
    if (/(?:libc\.so\.6|ld-linux)/i.test(maps)) return "glibc"
  } catch {
    // Fall through to secondary signals when /proc/self/maps is unreadable.
  }
  if (exists("/etc/alpine-release")) return "musl"
  try {
    const version = glibcVersion()
    if (typeof version === "string" && version.length > 0) return "glibc"
  } catch {
    // Ignore report failures on constrained runtimes.
  }
  return undefined
}

/** Detects AVX2 support on x64 hosts; returns false conservatively when unproven. */
export const detectAvx2 = ({
  platform = process.platform,
  arch = process.arch,
  readFile = (path) => readFileSync(path, "utf8"),
  sysctl = () =>
    execFileSync("/usr/sbin/sysctl", ["-n", "hw.optional.avx2_0"], {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"]
    })
} = {}) => {
  if (arch !== "x64") return false
  if (platform === "linux") {
    try {
      return /\bavx2\b/i.test(readFile("/proc/cpuinfo"))
    } catch {
      return false
    }
  }
  if (platform === "darwin") {
    try {
      return sysctl().trim() === "1"
    } catch {
      return false
    }
  }
  return false
}

/**
 * Ordered candidate native binary packages for the host platform.
 * Never crosses between glibc and musl, and never selects a non-baseline x64
 * binary without positive AVX2 detection.
 */
export const nativeBinaryPackages = ({
  platform = process.platform,
  arch = process.arch,
  libc,
  hasAvx2
} = {}) => {
  if (platform !== "darwin" && platform !== "linux") return []
  if (arch !== "arm64" && arch !== "x64") return []
  if (platform === "linux") {
    const abi = libc === undefined ? detectLinuxLibc() : libc
    if (abi !== "glibc" && abi !== "musl") return []
    const suffix = abi === "musl" ? "-musl" : ""
    if (arch === "arm64") return [`@smthrs/ci-linux-arm64${suffix}`]
    const avx2 = typeof hasAvx2 === "function" ? hasAvx2() : hasAvx2 ?? detectAvx2({ platform, arch })
    return avx2
      ? [`@smthrs/ci-linux-x64${suffix}`, `@smthrs/ci-linux-x64-baseline${suffix}`]
      : [`@smthrs/ci-linux-x64-baseline${suffix}`]
  }
  if (arch === "arm64") return ["@smthrs/ci-darwin-arm64"]
  const avx2 = typeof hasAvx2 === "function" ? hasAvx2() : hasAvx2 ?? detectAvx2({ platform, arch })
  return avx2
    ? ["@smthrs/ci-darwin-x64", "@smthrs/ci-darwin-x64-baseline"]
    : ["@smthrs/ci-darwin-x64-baseline"]
}

const isTrustedExecutable = (candidate, { platform = process.platform, rejectInside, requireInside } = {}) => {
  if (typeof candidate !== "string" || !isAbsolute(candidate)) return undefined
  try {
    accessSync(candidate, fsConstants.X_OK)
    const real = realpathSync(candidate)
    const stat = statSync(real)
    if (!stat.isFile()) return undefined
    if (platform !== "win32" && (stat.mode & 0o002) !== 0) return undefined
    if (rejectInside !== undefined && isInside(rejectInside, real)) return undefined
    if (requireInside !== undefined && !isInside(requireInside, real)) return undefined
    return real
  } catch {
    return undefined
  }
}

const readPackageManifest = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
}

const isNonBaselineX64 = (pkg) => pkg.endsWith("-x64") || pkg.endsWith("-x64-musl")

/**
 * Resolves a verified standalone native binary for an eligible installed
 * command, or `undefined` to stay on the Node CLI.
 *
 * Never runs in a source checkout, never runs after a Node restart handoff
 * (`SMITHERS_CI_ENVIRONMENT`), never searches `PATH` or `cwd`, requires exact
 * version parity for installed `@smthrs/ci-<platform>` packages, and refuses
 * untrusted or checkout-controlled binaries.
 */
export const resolveNativeBinary = ({
  args,
  checkout: inCheckout = checkout,
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  libc,
  hasAvx2,
  ownManifestPath = fileURLToPath(packageJsonUrl),
  resolvePackage
} = {}) => {
  if (inCheckout || !isNativeEligibleCommand(args)) return undefined
  if (env.SMITHERS_CI_ENVIRONMENT !== undefined) return undefined
  if (env.SMITHERS_CI_NATIVE === "0" || env.SMITHERS_CI_DISABLE_NATIVE === "1") return undefined

  const realCheckout = realOf(checkoutOf(cwd))
  const explicit = env.SMITHERS_CI_NATIVE_BIN
  if (typeof explicit === "string" && explicit.length > 0) {
    return isTrustedExecutable(explicit, { platform, rejectInside: realCheckout })
  }

  const ownManifest = readPackageManifest(ownManifestPath)
  const ownVersion = typeof ownManifest?.version === "string" && ownManifest.version.length > 0
    ? ownManifest.version
    : undefined
  if (ownVersion === undefined) return undefined

  const ownPackageReal = realOf(dirname(ownManifestPath))
  const selfInCheckout = isInside(realCheckout, ownPackageReal)
  const resolver = resolvePackage ?? Module.createRequire(ownManifestPath).resolve
  // Defer macOS x64 sysctl until a non-baseline darwin-x64 package is actually installed.
  const deferDarwinAvx2 = hasAvx2 === undefined && platform === "darwin" && arch === "x64"
  const candidates = nativeBinaryPackages({
    platform,
    arch,
    libc,
    hasAvx2: deferDarwinAvx2 ? true : hasAvx2
  })

  for (const pkg of candidates) {
    let manifestFile
    try {
      manifestFile = resolver(`${pkg}/package.json`)
    } catch {
      continue
    }
    if (deferDarwinAvx2 && isNonBaselineX64(pkg) && !detectAvx2({ platform, arch })) continue
    const pkgManifest = readPackageManifest(manifestFile)
    if (pkgManifest?.name !== pkg || pkgManifest?.version !== ownVersion) continue
    const pkgRootReal = realOf(dirname(manifestFile))
    if (selfInCheckout && !pkgRootReal.includes(`${sep}node_modules${sep}`)) continue
    const binary = join(pkgRootReal, "bin", "smithers-ci")
    const verified = isTrustedExecutable(binary, {
      platform,
      requireInside: pkgRootReal,
      rejectInside: selfInCheckout ? undefined : realCheckout
    })
    if (verified !== undefined) return verified
  }
  return undefined
}

const fallbackSignals = new Set(["SIGILL", "SIGSYS", "SIGBUS"])
const signalNumbers = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGTERM: 15 }

/**
 * Hands off to a verified native binary, preferring `process.execve` so no
 * parent process retains environment secrets. Returns `undefined` when the
 * binary cannot be launched on this host so the launcher falls back to Node.
 */
export const execNativeBinary = async (
  binary,
  args,
  env = process.env,
  {
    execve = typeof process.execve === "function" ? process.execve.bind(process) : undefined,
    spawnChild = spawn
  } = {}
) => {
  if (typeof execve === "function") {
    const nextEnv = {}
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === "string") nextEnv[key] = value
    }
    try {
      execve(binary, [binary, ...args], nextEnv)
      return 0
    } catch {
      return undefined
    }
  }
  return await new Promise((resolve) => {
    let settled = false
    let child
    const forwardInt = () => child?.kill("SIGINT")
    const forwardTerm = () => child?.kill("SIGTERM")
    const finish = (value) => {
      if (settled) return
      settled = true
      process.off("SIGINT", forwardInt)
      process.off("SIGTERM", forwardTerm)
      resolve(value)
    }
    try {
      child = spawnChild(binary, args, { env, stdio: "inherit" })
    } catch {
      finish(undefined)
      return
    }
    process.on("SIGINT", forwardInt)
    process.on("SIGTERM", forwardTerm)
    child.once("error", () => finish(undefined))
    child.once("exit", (code, signal) => {
      if (signal !== null && fallbackSignals.has(signal)) {
        finish(undefined)
        return
      }
      if (code !== null) {
        finish(code)
        return
      }
      finish(128 + (signalNumbers[signal] ?? 1))
    })
  })
}

/** Whether this installed Node start should execute the bundled CLI entry. */
export const canUseBundle = ({
  checkout: inCheckout = checkout,
  versions = process.versions,
  registerHooks = Module.registerHooks,
  environment = process.env,
  bundlePath = fileURLToPath(bundle),
  originPath = fileURLToPath(bundleOrigin)
} = {}) => {
  if (inCheckout) return false
  if (versions?.bun !== undefined) return false
  if (typeof registerHooks !== "function") return false
  if (!satisfiesNode(versions?.node)) return false
  if (environment?.SMITHERS_CI_DISABLE_BUNDLE === "1") return false
  return existsSync(bundlePath) && existsSync(originPath)
}

const isBundleMissingError = (cause, bundleUrl) => {
  if (cause?.code !== "ERR_MODULE_NOT_FOUND") return false
  const dirUrl = new URL("./", bundleUrl).href
  return typeof cause.url === "string" && cause.url.startsWith(dirUrl)
}

// These commands have no Effect CLI help page. Resolve help before opening a
// workspace, starting a benchmark or attaching the stdio server.
const localHelp = new Map([
  [
    "bench",
    "bench [replay flags]\nsmithers-ci bench --background [--commits 1..100] [--json]\nVerify the generated graph with apply --check first. Both default to one measured commit plus a separate warmup. Use --commits 10 for an extended comparison. See smithers-ci replay --help for foreground flags."
  ],
  ["status", "status ID [--json]"],
  ["report", "report ID [--json]\nsmithers-ci report list [--json]"],
  ["stop", "stop ID [--json]"],
  ["resume", "resume ID [--json]"],
  ["setup", "setup [--hosted | --bun [--workflow=FILE...]] [--check]"],
  ["reproduce", "reproduce [COMMIT_SHA] [--json]"],
  ["compare", "compare [--whatsabi]"],
  ["github", "github start|finish"],
  ["mcp", "mcp [--allow-run]"]
])

const localToolsFooter = `\nLocal tools
  bench               Pilot one commit here or with --background
  status, report      Inspect a saved benchmark by ID
  stop, resume        Control a saved benchmark by ID
  compare             Print a comparison workflow (optional --whatsabi)
  github              Publish a trusted GitHub workflow report
  setup               Configure GitHub Actions or Smithers-hosted CI
  reproduce           Rerun failed checks locally without cache
  check               Run the workspace graph locally or on configured workers
  predict             Train, evaluate and inspect local Predictive CI models
  worktree, sandbox   Manage isolated local workspaces
  mcp                 Start a read-only code mode server on stdio
`

// Without a project, the second cold import prefills the dependency tree
// of every command in the package. Only compile what this entry loads.
// Restore discovery before the command reads the user's workspace.
const loadCommand = async (source, installed) => {
  const setProject = checkout && process.env.VIBELANG_PROJECT === undefined
  if (setProject) process.env.VIBELANG_PROJECT = fileURLToPath(new URL("../tsconfig.json", import.meta.url))
  try {
    if (checkout) await import("vibelang/register")
    return await import(at(checkout ? source : installed))
  } finally {
    if (setProject) delete process.env.VIBELANG_PROJECT
  }
}

const runUnbundled = async (args, environment) => {
  if (args[0] === "worktree" || args[0] === "sandbox") {
    const { runWorkspaceCommand } = await loadCommand("../worktree/Command.vibe", "../worktree/Command.js")
    return await runWorkspaceCommand(args, process.cwd(), environment)
  }
  if (args[0] === "github") {
    const { github } = await loadCommand("../live/GitHub.vibe", "../live/GitHub.js")
    return await github(args.slice(1), environment)
  }
  if (args[0] === "compare") {
    const { compare } = await loadCommand("../live/Compare.vibe", "../live/Compare.js")
    return await compare(args.slice(1))
  }
  if (args[0] === "reproduce") {
    const { reproduce } = await loadCommand("../live/Check.vibe", "../live/Check.js")
    return await reproduce(args.slice(1), process.cwd(), environment)
  }
  if (args[0] === "setup") {
    const { setup } = await loadCommand("../live/Setup.vibe", "../live/Setup.js")
    return await setup(args.slice(1), process.cwd(), environment)
  }
  if (args[0] === "check") {
    const { check } = await loadCommand("../live/Check.vibe", "../live/Check.js")
    return await check(args.slice(1), process.cwd(), environment)
  }
  if (args[0] === "predict") {
    const { predict } = await loadCommand("../predictive/Cli.vibe", "../predictive/Cli.js")
    return await predict(args.slice(1), process.cwd(), environment)
  }
  if (args[0] === "mcp") {
    const { serve } = await loadCommand("../mcp/Server.vibe", "../mcp/Server.js")
    return await serve(args.slice(1), process.cwd(), process.argv[1], {
      state: environment.XDG_STATE_HOME,
      strict: environment.SMITHERS_CI_REQUIRE_JAIL === "1"
    })
  }
  const { main } = await loadCommand("main.vibe", "main.js")
  const { listenTo } = await import(at(checkout ? "Signals.ts" : "Signals.js"))
  return await main(args, process.cwd(), environment, listenTo(process))
}

const run = async () => {
  const args = process.argv.slice(2)
  if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
    const version = readPackageManifest(packageJsonUrl)?.version
    if (typeof version !== "string" || version.trim() === "") throw new Error("missing smithers-ci package version")
    process.stdout.write(`${version}\n`)
    return 0
  }
  if (!checkout) {
    const nativeBinary = resolveNativeBinary({ args, checkout, cwd: process.cwd(), env: process.env })
    if (nativeBinary !== undefined) {
      const nativeCode = await execNativeBinary(nativeBinary, args, process.env)
      if (nativeCode !== undefined) return nativeCode
    }
  }

  const { own } = await import(at(checkout ? "Restart.ts" : "Restart.js"))
  const environment = await own(process)
  const isHelp = (arg) => arg === "--help" || arg === "-h"
  // Flags after `--` belong to the program launched by sandbox exec.
  const end = args.indexOf("--")
  if (args.slice(1, end === -1 ? undefined : end).some(isHelp)) {
    const help = localHelp.get(args[0])
    if (help !== undefined) {
      process.stdout.write(`smithers-ci ${help}\n`)
      return 0
    }
    if (["check", "predict", "worktree", "sandbox"].includes(args[0])) args.splice(1, args.length, "--help")
  }

  if (!checkout) keepCompiledCode()

  if (
    ["status", "report", "resume", "stop"].includes(args[0]) ||
    (args[0] === "bench" && args.includes("--background"))
  ) {
    const { runSaved } = await loadCommand("Saved.ts", "Saved.js")
    return await runSaved(args, process.cwd(), environment)
  }

  if (args[0] === "bench") {
    args[0] = "replay"
    if (!args.some((arg) => arg === "--commits" || arg.startsWith("--commits="))) args.push("--commits", "1")
  }

  let code
  if (canUseBundle({ checkout, environment })) {
    const { resolveHooks } = await import(bundleOrigin.href)
    const hooks = Module.registerHooks(resolveHooks(bundle.href))
    let mod
    try {
      // Fall back only while loading the entry. Once the command starts,
      // even a missing lazy chunk must never replay work that already ran.
      mod = await import(bundle.href).catch((cause) => {
        if (!isBundleMissingError(cause, bundle.href)) throw cause
        return undefined
      })
      if (typeof mod?.runBundled === "function") {
        code = await mod.runBundled(args, process.cwd(), environment, process.argv[1])
      }
    } finally {
      hooks.deregister()
    }
    if (typeof mod?.runBundled !== "function") code = await runUnbundled(args, environment)
  } else {
    code = await runUnbundled(args, environment)
  }

  // A rejected environment must only write the usage error to stderr.
  if (code === 0 && args.length === 1 && isHelp(args[0])) {
    process.stdout.write(localToolsFooter)
  }
  return code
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
  process.exitCode = await run().catch((cause) => {
    const reason = cause instanceof Error ? cause.message : String(cause)
    process.stderr.write(`smithers-ci: could not run: ${reason.replace(/\s+/g, " ").trim()}\n`)
    return 4
  })
}
