#!/usr/bin/env node
/**
 * The `smthrs` executable (and its `smithers` alias).
 *
 * The shebang pins Node for every installation path — `npm install -g`, `npx`,
 * and `bun x --package @smthrs/cli smthrs` — because the durable engine is
 * unsupported on Bun (the release policy). Bun honours the shebang unless
 * `--bun` is passed, and `--bun` execution of this CLI is unsupported.
 *
 * A published install ships the program twice: `dist/bundle/bin.js`, the whole
 * program as one file, and `dist/esm/bin.js`, the same program as the separate
 * modules other packages import. The shim runs the one file: a start then
 * loads one file where the separate modules are about 3,000, and Node keeps
 * its compiled code between starts (see `keepCompiledCode`). The separate
 * modules run when the installation has no bundle, and on a Node older than
 * the supported one, which is how that Node still gets the line that names
 * the Node it needs. `--version` alone needs neither: the launcher prints the
 * version in the manifest, as `src/bin.ts` does, and loads no program.
 *
 * A source checkout always runs `src/bin.ts`, even when stale `dist`
 * output is present, through Node's type stripping — the same path the tests use. That
 * is what makes `pnpm exec smthrs` run the working tree during development
 * with no build step, which `packages/smithers/test/support/check-local-smithers.mjs` requires.
 * Its compiled VibeLang is kept in `.cache/vibelang` unless
 * `VIBELANG_CACHE_DIR` names another directory.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import * as Module from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { danglingWorkspaceLinkHint } from "./dangling-workspace-links.mjs"

// A start that holds the shared cache's token and runs targets starts again where they see no other process.
// A start with no token loads nothing for this.
if (process.env.SMITHERS_CACHE_TOKEN || process.env.SMITHERS_CACHE_READ_TOKEN ||
    process.env.SMITHERS_CACHE_WRITE_TOKEN || process.env.SMITHERS_CACHE_PEER || process.env.SMITHERS_START_PIPE) {
  const { receive, startApart } = await import("./apart.mjs")
  const ended = await startApart()
  if (ended !== undefined) process.exit(ended)
  receive()
}

const built = new URL("../dist/esm/bin.js", import.meta.url)
const bundle = new URL("../dist/bundle/bin.js", import.meta.url)
// A checkout may also have old build output; only registry installations use it.
const checkout = existsSync(new URL("../../../pnpm-workspace.yaml", import.meta.url))

/**
 * Imports the entry, and explains the one failure whose message names the
 * wrong problem: a checkout whose workspace links point into a git worktree
 * that has since been removed fails with `ERR_MODULE_NOT_FOUND` for a package
 * that is right there in the tree. The 0.x bin diagnosed this; without the
 * diagnosis the reader looks for a build problem that does not exist.
 */
const load = async (entry) => {
  try {
    return await import(entry)
  } catch (cause) {
    if (cause?.code !== "ERR_MODULE_NOT_FOUND") throw cause
    const hint = danglingWorkspaceLinkHint(dirname(fileURLToPath(import.meta.url)))
    if (hint === null) throw cause
    process.stderr.write(`${hint}\n`)
    throw cause
  }
}

const start = async (entry) => {
  await load(entry)
}

/** Build execution verbs that live wholly in `@smthrs/build-cli` and need no durable engine at startup. */
const buildOnlyVerbs = new Set(["ci", "build", "test", "lint", "docs", "bench", "affected"])

/** Flags that need unified help/discovery, compatibility normalization, or protocol transports. */
const unifiedOnlyFlags = new Set([
  "--",
  "--help",
  "-h",
  "--version",
  "--mcp",
  "--http",
  "--llms",
  "--llms-full",
  "--schema",
  "--incur-update-check",
  "--update",
  "--root",
  "--quiet",
  "--no-quiet",
  "--no-json",
  "--no-silent",
  "--no-verbose",
  "--backend",
  "--mcp-config",
  "--filter-output",
  "--token-limit",
  "--token-offset"
])

const unifiedOnlyPrefixes = [
  "--root=",
  "--quiet=",
  "--json=",
  "--silent=",
  "--verbose=",
  "--mcp=",
  "--http=",
  "--backend=",
  "--mcp-config="
]

const booleanLiterals = new Set(["true", "false", "1", "0", "yes", "no", "y", "n", "on", "off"])

/**
 * Whether `args` can run directly on `@smthrs/build-cli` without importing the durable engine,
 * control plane, MCP server, or backend command tree. Any ambiguity falls back to the full CLI.
 */
const isFastBuildCommand = (args) => {
  if (process.versions.bun !== undefined || typeof Module.registerHooks !== "function") return false
  if (args.length < 2 || !buildOnlyVerbs.has(args[0])) return false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (unifiedOnlyFlags.has(arg) || unifiedOnlyPrefixes.some((prefix) => arg.startsWith(prefix))) return false
    if (
      (arg === "--json" || arg === "--silent" || arg === "--verbose") &&
      args[index + 1] !== undefined && booleanLiterals.has(args[index + 1])
    ) {
      return false
    }
  }
  return true
}

/**
 * Lighter Node-only build entry that defers durable engine and control-plane initialization
 * while preserving Node version checks, cache-secret stripping, effect resolution hooks,
 * signal exit codes, JSON terminal sanitization, and lazy durable target approvals.
 */
const runBuildOnly = async (args, fromSource) => {
  const base = fromSource ? "../src/" : "../dist/esm/"
  const ext = fromSource ? ".ts" : ".js"
  const { refusal } = await load(new URL(`${base}internal/NodeVersion${ext}`, import.meta.url).href)
  const unsupported = refusal(process.versions.node, process.execPath)
  if (unsupported !== undefined) {
    process.stderr.write(`${unsupported}\n`)
    process.exitCode = 1
    return
  }
  const binUrl = new URL(`${base}bin${ext}`, import.meta.url).href
  const { installEffectResolution } = await load("@smthrs/build-cli/effect-resolution")
  installEffectResolution({
    "@smthrs/agent": binUrl,
    "@smthrs/integrations": binUrl,
    "@smthrs/patterns": binUrl,
    "@smthrs/registry/Prompt/jsx-runtime": binUrl
  })
  const [Argv, Failure, Audience, BuildCli, Diagnostic, Environment, Reporter, { packageVersion }] = await Promise.all([
    load(new URL(`${base}cli/Argv${ext}`, import.meta.url).href),
    load(new URL(`${base}internal/Failure${ext}`, import.meta.url).href),
    load("@smthrs/build-cli/Audience"),
    load("@smthrs/build-cli/Cli"),
    load("@smthrs/build-cli/Diagnostic"),
    load("@smthrs/build-cli/Environment"),
    load("@smthrs/build-cli/Reporter"),
    load(new URL(`${base}Version${ext}`, import.meta.url).href)
  ])
  const exitOnPipeClose = () => {
    process.exit(0)
  }
  Reporter.installEpipeHandler(process.stdout, exitOnPipeClose)
  Reporter.installEpipeHandler(process.stderr, exitOnPipeClose)
  Environment.anchorSearchPath(process.env, process.cwd())
  const explicitCache = Environment.takeCache(process.env)
  const login = explicitCache.cacheLogin
    ? (await load(new URL(`${base}cli/McpRemote${ext}`, import.meta.url).href)).cacheFromLogin(process.env, explicitCache.cacheLogin)
    : undefined
  const cache = login ?? explicitCache
  const controller = new AbortController()
  let interrupted
  let status = 0
  const exit = (code) => {
    if (code !== 0) status = code
    process.exitCode = interrupted ?? status
  }
  const interrupt = (signal, listener) => {
    interrupted = signal === "SIGINT" ? 130 : 143
    process.exitCode = interrupted
    controller.abort(new Error(`smthrs interrupted by ${signal}`))
    queueMicrotask(() => process.removeListener(signal, listener))
  }
  const onSigint = () => interrupt("SIGINT", onSigint)
  const onSigterm = () => interrupt("SIGTERM", onSigterm)
  process.on("SIGINT", onSigint)
  process.on("SIGTERM", onSigterm)
  const stdoutTerminal = Reporter.terminalOf(process.stdout)
  const stderrTerminal = Reporter.terminalOf(process.stderr)
  const approvalsUrl = new URL(`${base}cli/TargetApprovals${ext}`, import.meta.url).href
  const approvals = {
    granted: async (request) => (await import(approvalsUrl)).store.granted(request)
  }
  try {
    const presentation = Audience.fromArguments(args, {
      env: process.env,
      stdout: stdoutTerminal.isTTY,
      stderr: stderrTerminal.isTTY,
      mcp: false
    })
    const cli = BuildCli.makeCli({
      cliName: "smthrs",
      cliVersion: packageVersion,
      cliDescription: "Build workspace targets and operate durable agent flows",
      ...cache,
      signal: controller.signal,
      environment: process.env,
      stdout: stdoutTerminal,
      stderr: stderrTerminal,
      presentation,
      exit,
      approvals
    })
    const parsed = Argv.parse(args, cli)
    const jsonOutput = parsed.json || parsed.format === "json" || parsed.format === "jsonl"
    await cli.serve(Audience.incurArguments([...parsed.incurArgv], presentation), {
      env: process.env,
      exit,
      stdout: (text) => stdoutTerminal.write(jsonOutput ? Failure.terminalSafeJson(text) : text)
    })
  } catch (cause) {
    if (interrupted === undefined) {
      const raw = Diagnostic.report(cause, { verbose: args.includes("--verbose") })
      let text = raw
      try {
        const Redaction = await import("@smthrs/journal/Redaction")
        text = String(Redaction.redactDiagnostic(raw))
      } catch {
        // Fall back to the diagnostic line if redaction cannot load.
      }
      stderrTerminal.write(`${text}\n`)
      exit(1)
    }
  } finally {
    process.removeListener("SIGINT", onSigint)
    process.removeListener("SIGTERM", onSigterm)
    process.exitCode = interrupted ?? status
  }
}

/**
 * Whether this start runs the one file. The bundle names every Node builtin
 * the program uses when it loads, so it loads only on a supported Node; an
 * older one runs the separate modules, whose entry refuses it by name. Bun,
 * which the CLI does not support, keeps running what it ran before.
 */
const bundled = async () => {
  if (checkout || process.versions.bun !== undefined || typeof Module.registerHooks !== "function") return false
  if (!existsSync(fileURLToPath(bundle))) return false
  const { satisfies } = await import(new URL("../dist/esm/internal/NodeVersion.js", import.meta.url).href)
  return satisfies(process.versions.node)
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
 * start keeps none.
 *
 * Node runs the compiled code it finds there, and the temporary directory is
 * shared by every account on the machine, so the directory is used only when
 * it is a real directory this account owns and no other account can write.
 * The launcher makes it that way. A link or another account's directory under
 * its name is left as it is, and this start compiles as it runs. One this
 * account owns that others could write (Node makes it so under a permissive
 * umask) is emptied and made again, as is one holding more than
 * {@link compiledFilesLimit} files.
 */
const ownCompiledCode = () => {
  const account = process.getuid?.()
  const directory = join(tmpdir(), `smthrs-compile-cache-${account ?? "user"}`)
  if (makePrivate(directory)) return directory
  try {
    const status = lstatSync(directory)
    if (!status.isDirectory() || (account !== undefined && status.uid !== account)) return undefined
    const open = account !== undefined && (status.mode & 0o022) !== 0
    if (!open && readdirSync(directory, { recursive: true }).length <= compiledFilesLimit) return directory
    rmSync(directory, { recursive: true, force: true })
    return makePrivate(directory) ? directory : undefined
  } catch {
    // Another start is emptying it.
    return undefined
  }
}

/**
 * Has Node keep the code it compiles between starts, which takes about 0.4 s
 * off each one. `NODE_DISABLE_COMPILE_CACHE=1` turns it off.
 *
 * Node writes one file per module it compiles and never removes one. The
 * bundle, the packages beside it and a workspace's declaration files have the
 * same addresses every start, so a start that changes no code adds nothing.
 * The exception is a Node before 22.22.3, or 24 before 24.11.1: tsx runs its
 * loader on a thread there, from a new address each start, which leaves about
 * three small files per start. In a directory the person names with
 * `NODE_COMPILE_CACHE` those are theirs to keep or clear. Otherwise the
 * launcher uses a directory of its own under the temporary directory (see
 * {@link ownCompiledCode}), which it empties when it grows too large.
 */
const keepCompiledCode = () => {
  if (process.env.NODE_DISABLE_COMPILE_CACHE) return
  if (process.env.NODE_COMPILE_CACHE) {
    Module.enableCompileCache()
    return
  }
  const directory = ownCompiledCode()
  if (directory !== undefined) Module.enableCompileCache(directory)
}

// Only opted-in workspaces have a default affected selection. Preserve
// affected <verb> and all of its flags in the normal build CLI.
const [, , command, option] = process.argv
if (command === "affected" && process.argv.length <= 4 &&
    (option === undefined || option === "--watch") && existsSync(".smithers/affected.json")) {
  const { run } = await import("./affected/run.mjs")
  await run(option === "--watch")
} else if (await bundled()) {
  if (process.argv.length === 3 && process.argv[2] === "--version") {
    const { packageVersion } = await import(new URL("../dist/esm/Version.js", import.meta.url).href)
    process.stdout.write(`${packageVersion}\n`)
  } else {
    keepCompiledCode()
    // The bundle's imports of packages left outside it resolve from the package that imports them.
    const { resolveHooks } = await import("./bundle-origin.mjs")
    Module.registerHooks(resolveHooks(bundle.href))
    await start(bundle.href)
  }
} else if (!checkout && existsSync(fileURLToPath(built))) {
  const original = process.argv.slice(2)
  if (isFastBuildCommand(original)) await runBuildOnly(original, false)
  else await start(built.href)
} else {
  // A checkout compiles its VibeLang sources as they load. VibeLang keeps what
  // it compiled under the temporary directory by default, so a start under a
  // new TMPDIR, as every test makes, compiled every package again (40 compiler
  // runs). The checkout keeps them instead, keyed by the sources' content, in
  // an ignored directory beside the package's sources: a test's sandbox mounts
  // `node_modules` read-only, and a replay's jail can still read it there.
  process.env.VIBELANG_CACHE_DIR ??= fileURLToPath(new URL("../.cache/vibelang", import.meta.url))
  const original = process.argv.slice(2)
  if (isFastBuildCommand(original)) await runBuildOnly(original, true)
  else await start(new URL("../src/bin.ts", import.meta.url).href)
}
