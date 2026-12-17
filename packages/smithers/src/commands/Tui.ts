/**
 * `smthrs tui`: hands the terminal to the Smithers TUI.
 *
 * The TUI renders with `@opentui/core`, whose native library loads through
 * Bun's FFI or through Node's `node:ffi`, which needs Node >= 26.4 started
 * with `--experimental-ffi`. This CLI cannot enable FFI in its own running
 * process, so it always starts the TUI as a child with the terminal inherited
 * and exits with the child's status. The first usable match wins:
 *
 * 1. `SMITHERS_TUI_BIN`: that executable (no silent fallback on failure).
 * 2. An installation's compiled binary, `@smthrs/tui-<os>-<arch>[-baseline][-musl]`
 *    (a separate package built by `scripts/build-tui-binaries.mjs`), so
 *    `npx smthrs tui` needs neither Bun nor a particular Node. If an optional
 *    compiled binary is not executable or fails before launch (for example,
 *    wrong libc interpreter or binary format), launch falls back safely to the
 *    next compatible binary, Bun, or Node >= 26.4.
 * 3. Bun, when `SMITHERS_BUN` names it or this CLI already runs on Bun.
 * 4. This Node, when it is >= 26.4, with `--experimental-ffi`.
 * 5. Otherwise an `UnsupportedError` naming Node >= 26.4 and Bun.
 *
 * The entry Bun or Node runs is the bundle `scripts/build-tui.mjs` writes to
 * `dist/tui/main.js`. A source checkout skips the compiled binaries, which
 * would be stale; there Bun runs `apps/tui/src/main.tsx` directly, and Node
 * runs the bundle after rebuilding it (esbuild takes well under a second and
 * rewrites only changed files), because the workspace's TypeScript sources do
 * not run on plain Node.
 *
 * @since 1.0.0
 */

import { spawn, spawnSync } from "node:child_process"
import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { constants } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as CliError from "../CliError.ts"
import * as Environment from "../ExecutionEnvironment.ts"

/**
 * The TUI's own flags, forwarded unchanged.
 *
 * @category models
 * @since 1.0.0
 */
export interface Options {
  /** Execute the app where this environment keeps its agents and sessions. */
  readonly environment?: string | undefined
  readonly directory?: string | undefined
  readonly model?: string | undefined
  readonly continue?: boolean | undefined
  readonly resume?: boolean | undefined
  readonly print?: string | undefined
  readonly approve?: "all" | "ask" | "deny" | undefined
  /** Validated by the TUI. */
  readonly budgetTokens?: string | undefined
  /** Validated by the TUI, including 0 and none. */
  readonly budgetDailyTokens?: string | undefined
  /** Smithers Cloud workspace, owner/repo/id. */
  readonly box?: string | undefined
}

/**
 * The argument vector `apps/tui/src/main.tsx` parses.
 *
 * @category constructors
 * @since 1.0.0
 */
export const argv = (options: Options): Array<string> => [
  ...(options.model === undefined ? [] : ["--model", options.model]),
  ...(options.continue === true ? ["--continue"] : []),
  ...(options.resume === true ? ["--resume"] : []),
  ...(options.print === undefined ? [] : ["--print", options.print]),
  ...(options.approve === undefined ? [] : ["--approve", options.approve]),
  ...(options.budgetTokens === undefined ? [] : ["--budget-tokens", options.budgetTokens]),
  ...(options.budgetDailyTokens === undefined ? [] : ["--budget-daily-tokens", options.budgetDailyTokens]),
  ...(options.box === undefined ? [] : ["--box", options.box]),
  ...(options.directory === undefined ? [] : [options.directory])
]

/**
 * What the launch decision reads from the machine, so tests can fake it.
 *
 * @category models
 * @since 1.0.0
 */
export interface Host {
  readonly platform: string
  readonly arch: string
  readonly execPath: string
  readonly versions: { readonly node: string; readonly bun?: string | undefined }
  readonly exists: (path: string) => boolean
  /** Whether `path` is a regular file this process can execute. */
  readonly executable?: ((path: string) => boolean) | undefined
  /** The directory of a package as `packageRoot`'s package resolves it, or `undefined`. */
  readonly packageDirectory: (name: string, packageRoot: URL) => string | undefined
  readonly musl: () => boolean
  readonly avx2: () => boolean
}

const executableFile = (path: string): boolean => {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The process this CLI runs in. Package lookups resolve from `@smthrs/cli`,
 * which is meant to declare the platform packages as optional dependencies.
 *
 * @category constructors
 * @since 1.0.0
 */
export const host: Host = {
  platform: process.platform,
  arch: process.arch,
  execPath: process.execPath,
  versions: process.versions,
  exists: existsSync,
  executable: executableFile,
  packageDirectory: (name, packageRoot) => {
    try {
      const manifest = new URL("package.json", packageRoot)
      const file = createRequire(manifest).resolve(`${name}/package.json`)
      const cli = JSON.parse(readFileSync(manifest, "utf8"))
      const binary = JSON.parse(readFileSync(file, "utf8"))
      if (binary.name !== name || typeof cli.version !== "string" || binary.version !== cli.version) return undefined
      return dirname(file)
    } catch {
      return undefined
    }
  },
  musl: () => {
    if (process.platform !== "linux") return false
    if (existsSync("/etc/alpine-release")) return true
    const ldd = spawnSync("ldd", ["--version"], { encoding: "utf8" })
    return `${ldd.stdout ?? ""}${ldd.stderr ?? ""}`.toLowerCase().includes("musl")
  },
  avx2: () => {
    if (process.arch !== "x64") return false
    try {
      if (process.platform === "linux") return /(^|\s)avx2(\s|$)/i.test(readFileSync("/proc/cpuinfo", "utf8"))
      if (process.platform === "darwin") {
        const sysctl = spawnSync("sysctl", ["-n", "hw.optional.avx2_0"], { encoding: "utf8", timeout: 1500 })
        return sysctl.status === 0 && sysctl.stdout.trim() === "1"
      }
    } catch {
      return false
    }
    return false
  }
}

/**
 * The compiled TUI packages that can run here, best first: the exact build,
 * then the other libc or CPU-baseline builds this machine can still run.
 *
 * @category constructors
 * @since 1.0.0
 */
export const binaryPackages = (machine: Host): Array<string> => {
  if (machine.platform !== "darwin" && machine.platform !== "linux") return []
  const base = `@smthrs/tui-${machine.platform}-${machine.arch}`
  const baseline = machine.arch === "x64" && !machine.avx2()
  if (machine.platform === "linux") {
    if (machine.musl()) {
      if (machine.arch !== "x64") return [`${base}-musl`, base]
      return baseline
        ? [`${base}-baseline-musl`, `${base}-musl`, `${base}-baseline`, base]
        : [`${base}-musl`, `${base}-baseline-musl`, base, `${base}-baseline`]
    }
    if (machine.arch !== "x64") return [base, `${base}-musl`]
    return baseline
      ? [`${base}-baseline`, base, `${base}-baseline-musl`, `${base}-musl`]
      : [base, `${base}-baseline`, `${base}-musl`, `${base}-baseline-musl`]
  }
  if (machine.arch !== "x64") return [base]
  return baseline ? [`${base}-baseline`, base] : [base, `${base}-baseline`]
}

/**
 * Whether `packageRoot` is `packages/smithers` inside a Smithers checkout.
 *
 * @category predicates
 * @since 1.0.0
 */
export const checkout = (packageRoot: URL, machine: Host = host): boolean =>
  machine.exists(fileURLToPath(new URL("../../pnpm-workspace.yaml", packageRoot)))

/**
 * The TUI entry Bun (`bun: true`) or Node runs for the package rooted at
 * `packageRoot`: the checkout source for Bun inside the workspace, else the
 * bundle.
 *
 * @category constructors
 * @since 1.0.0
 */
export const entry = (packageRoot: URL, bun: boolean, machine: Host = host): string =>
  fileURLToPath(
    bun && checkout(packageRoot, machine)
      ? new URL("../../apps/tui/src/main.tsx", packageRoot)
      : new URL("dist/tui/main.js", packageRoot)
  )

/**
 * Bun reads `bunfig.toml` only from its working directory, so a checkout
 * launch from anywhere else would skip the `vibelang/bun` preload that
 * `apps/tui/bunfig.toml` names, and Bun would import each `.vibe` module of the
 * source as a file path. The launch names that plugin as apps/tui resolves it.
 */
const bunPreload = (packageRoot: URL, machine: Host): ReadonlyArray<string> =>
  checkout(packageRoot, machine)
    ? ["--preload", createRequire(new URL("../../apps/tui/package.json", packageRoot)).resolve("vibelang/bun")]
    : []

/**
 * A process to start: the executable and its arguments before the TUI's own.
 *
 * @category models
 * @since 1.0.0
 */
export interface Launch {
  readonly command: string
  readonly args: ReadonlyArray<string>
  /** The runtime the choice fell to, for messages and tests. */
  readonly runtime: "binary" | "bun" | "node"
}

/** Node >= 26.4 ships `node:ffi` behind `--experimental-ffi`. */
const ffi = (version: string): boolean => {
  const [major = 0, minor = 0] = version.split(".").map(Number)
  return major > 26 || (major === 26 && minor >= 4)
}

const usableBinary = (path: string, machine: Host): boolean => {
  if (!machine.exists(path)) return false
  if (machine.executable === undefined) return true
  // A test double that replaces `exists` without replacing `host.executable`
  // supplies virtual paths that are not on the host filesystem.
  if (machine.executable === host.executable && machine.exists !== host.exists) return true
  return machine.executable(path)
}

const unsupportedMessage = (packageRoot: URL, machine: Host): string => {
  const packages = checkout(packageRoot, machine) ? [] : binaryPackages(machine)
  return `smthrs tui needs Node >= 26.4 or Bun; this is Node ${machine.versions.node}. ` +
    "Upgrade Node, or set SMITHERS_BUN to a Bun executable" +
    (packages.length === 0 ? "." : `, or install ${packages.map((name) => JSON.stringify(name)).join(" or ")}.`)
}

/**
 * The ordered launch candidates for this machine, best first.
 *
 * An explicit `SMITHERS_TUI_BIN` yields only that executable so an operator
 * override never falls back silently. Otherwise, usable compiled platform
 * binaries come first in {@link binaryPackages} order, followed by Bun (when
 * configured or running) and Node >= 26.4 with FFI.
 *
 * @category constructors
 * @since 1.0.0
 */
export const candidates = (
  environment: Record<string, string | undefined>,
  packageRoot: URL,
  machine: Host = host
): Array<Launch> => {
  const binary = environment["SMITHERS_TUI_BIN"]
  if (binary !== undefined && binary !== "") return [{ command: binary, args: [], runtime: "binary" }]
  const found: Array<Launch> = []
  const seen = new Set<string>()
  if (!checkout(packageRoot, machine)) {
    for (const name of binaryPackages(machine)) {
      const directory = machine.packageDirectory(name, packageRoot)
      const path = directory === undefined ? undefined : join(directory, "bin", "smithers-tui")
      if (path !== undefined && !seen.has(path) && usableBinary(path, machine)) {
        seen.add(path)
        found.push({ command: path, args: [], runtime: "binary" })
      }
    }
  }
  const explicitBun = environment["SMITHERS_BUN"] !== undefined && environment["SMITHERS_BUN"] !== ""
  const bun = environment["SMITHERS_BUN"] ?? (machine.versions.bun === undefined ? undefined : machine.execPath)
  if (bun !== undefined && bun !== "") {
    found.push({
      command: bun,
      args: [...bunPreload(packageRoot, machine), entry(packageRoot, true, machine)],
      runtime: "bun"
    })
  }
  // Do not append Node behind an explicit SMITHERS_BUN override: an operator
  // who names a Bun path wants an error if that Bun fails to start.
  if (!explicitBun && ffi(machine.versions.node)) {
    found.push({
      command: machine.execPath,
      args: ["--experimental-ffi", "--disable-warning=ExperimentalWarning", entry(packageRoot, false, machine)],
      runtime: "node"
    })
  }
  return found
}

/**
 * The process that runs the TUI here, or an `UnsupportedError` when nothing
 * can. It does not build or check the Bun/Node entry; `run` does.
 *
 * @category constructors
 * @since 1.0.0
 */
export const launch = (
  environment: Record<string, string | undefined>,
  packageRoot: URL,
  machine: Host = host
): Launch | CliError.UnsupportedError => {
  const first = candidates(environment, packageRoot, machine)[0]
  return first ?? new CliError.UnsupportedError({ message: unsupportedMessage(packageRoot, machine) })
}

const cliRoot = (): URL => new URL(".", import.meta.resolve("@smthrs/cli/package.json"))

/** Rebuilds the checkout bundle so Node never runs stale workspace code. */
const rebuild = async (packageRoot: URL): Promise<void> => {
  const script = new URL("scripts/build-tui.mjs", packageRoot).href
  const { buildTui } = (await import(script)) as {
    readonly buildTui: (options: { readonly logLevel: "error" }) => Promise<void>
  }
  // A failed bundle still reports; its sources' compile warnings belong to the package build.
  await buildTui({ logLevel: "error" })
}

/** Forwarded to the TUI; SIGINT reaches it from the terminal directly. */
const forwarded = ["SIGTERM", "SIGHUP"] as const

/** Pre-exec spawn errors proving an optional compiled binary cannot start here. */
const fallbackSpawnCodes = new Set(["ENOENT", "EACCES", "ENOEXEC", "ELIBBAD", "EISDIR"])

type SpawnOutcome =
  | { readonly _tag: "exited"; readonly status: number }
  | { readonly _tag: "error"; readonly cause: NodeJS.ErrnoException }

const spawnCandidate = (
  chosen: Launch,
  options: Options,
  environment: Record<string, string | undefined>,
  signal: AbortSignal | undefined
): Promise<SpawnOutcome> =>
  new Promise((resolve) => {
    const child = spawn(chosen.command, [...chosen.args, ...argv(options)], { stdio: "inherit", env: environment })
    let interrupted = false
    // The TUI owns Ctrl+C; the parent must outlive it to report its status.
    const ignore = () => {}
    const forward = (received: NodeJS.Signals) => {
      try {
        child.kill(received)
      } catch {
        // The child has already exited.
      }
    }
    const cancel = () => {
      interrupted = true
      forward("SIGTERM")
    }
    process.on("SIGINT", ignore)
    for (const received of forwarded) process.on(received, forward)
    const settle = () => {
      signal?.removeEventListener("abort", cancel)
      process.removeListener("SIGINT", ignore)
      for (const received of forwarded) process.removeListener(received, forward)
    }
    child.once("error", (cause: NodeJS.ErrnoException) => {
      settle()
      resolve({ _tag: "error", cause })
    })
    child.once("exit", (code, exitSignal) => {
      settle()
      resolve({
        _tag: "exited",
        status: interrupted ? 130 : code ?? (exitSignal === null ? 1 : 128 + (constants.signals[exitSignal] ?? 0))
      })
    })
    signal?.addEventListener("abort", cancel, { once: true })
    if (signal?.aborted) cancel()
  })

/**
 * Runs the TUI to completion and resolves with its exit status. Locally, an already
 * aborted caller signal refuses launch; cancellation while running stops the
 * child and returns 130 once it exits.
 *
 * @category constructors
 * @since 1.0.0
 */
export const run = async (
  options: Options,
  environment: Record<string, string | undefined>,
  packageRoot: URL = cliRoot(),
  machine: Host = host,
  signal?: AbortSignal
): Promise<number> => {
  if (options.environment !== undefined) {
    const profile = await Environment.get(options.environment, environment)
    const controller = new AbortController()
    const cancel = () => controller.abort()
    signal?.addEventListener("abort", cancel, { once: true })
    if (signal?.aborted) cancel()
    const ignore = () => {}
    process.on("SIGINT", ignore)
    for (const event of forwarded) process.on(event, cancel)
    try {
      return await Environment.run(profile, ["smthrs", "tui", ...argv(options)], environment, {
        terminal: options.print === undefined,
        signal: controller.signal
      })
    } finally {
      signal?.removeEventListener("abort", cancel)
      process.removeListener("SIGINT", ignore)
      for (const event of forwarded) process.removeListener(event, cancel)
    }
  }
  signal?.throwIfAborted()
  const plan = candidates(environment, packageRoot, machine)
  if (plan.length === 0) throw new CliError.UnsupportedError({ message: unsupportedMessage(packageRoot, machine) })
  const explicitBinary = environment["SMITHERS_TUI_BIN"] !== undefined && environment["SMITHERS_TUI_BIN"] !== ""
  for (let index = 0;; index++) {
    const chosen = plan[index]!
    const fallbackAvailable = !explicitBinary && chosen.runtime === "binary" && index + 1 < plan.length
    if (chosen.runtime === "node" && checkout(packageRoot, machine)) await rebuild(packageRoot)
    signal?.throwIfAborted()
    const target = chosen.runtime === "binary" ? chosen.command : chosen.args.at(-1)!
    if (!machine.exists(target)) {
      if (fallbackAvailable) continue
      throw new CliError.UnsupportedError({ message: `The TUI is missing from this installation: ${target}` })
    }
    const outcome = await spawnCandidate(chosen, options, environment, signal)
    if (outcome._tag === "exited") return outcome.status
    const { cause } = outcome
    const canFallback = cause.code !== undefined && fallbackSpawnCodes.has(cause.code)
    if (fallbackAvailable && canFallback) continue
    if (!explicitBinary && chosen.runtime === "binary" && canFallback) {
      throw new CliError.UnsupportedError({
        message: `smthrs tui could not start ${chosen.command} (${cause.code}). ` +
          unsupportedMessage(packageRoot, machine)
      })
    }
    if (cause.code === "ENOENT") {
      throw new CliError.UnsupportedError({
        message: chosen.runtime === "bun"
          ? `smthrs tui could not start Bun: ${chosen.command} was not found. Install it from https://bun.sh, ` +
            "or unset SMITHERS_BUN to use Node >= 26.4."
          : `smthrs tui could not start ${chosen.command}: it was not found.`
      })
    }
    throw cause
  }
}
