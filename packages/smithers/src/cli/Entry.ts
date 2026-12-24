/**
 * Process lifetime, cancellation, and cache-secret isolation for the unified CLI.
 * @since 1.0.0
 */

import * as Audience from "@smthrs/build-cli/Audience"
import type { Host as BuildHost } from "@smthrs/build-cli/Entry"
import * as Environment from "@smthrs/build-cli/Environment"
import * as Positionals from "@smthrs/build-cli/Positionals"
import * as Redaction from "@smthrs/journal/Redaction"
import { type Context, Effect } from "effect"
import { Cli } from "incur"
import { profileInvocation, withRegistryProject } from "../internal/Bootstrap.ts"
import * as Failure from "../internal/Failure.ts"
import type { earlyRefusal } from "../internal/FlowProject.ts"
import * as Invocation from "../internal/Invocation.ts"
import { monitorArguments, normalizeArguments } from "./Arguments.ts"
import * as Argv from "./Argv.ts"
import type { Runtime } from "./ControlBridge.ts"
import { createEnvironmentCli } from "./EnvironmentCommands.ts"
import { cacheFromLogin } from "./McpRemote.ts"
import * as Presentation from "./Presentation.ts"

/**
 * Process hosts keep MCP alive until stdin closes or the operator interrupts.
 * @category models
 * @since 1.0.0
 */
export interface Host extends BuildHost {
  /** Host eligibility for read-only inventory plans. Action keys still measure the local checkout. */
  readonly planHost?: NodeJS.Platform | undefined
  /** Optional declaration snapshot for read-only plans of one checkout. */
  readonly planIndex?: Runtime["planIndex"]
  readonly waitForDisconnect?: ((signal: AbortSignal) => Promise<void>) | undefined
}

type FlowRefusal = ReturnType<typeof earlyRefusal>

const scopedCli = (config: Runtime, refusal?: FlowRefusal) => {
  const globals = Positionals.globalOptions
  const cli = Positionals.guard(
    Cli.create(Invocation.identity.cliName, {
      version: Invocation.identity.cliVersion,
      description: Invocation.identity.cliDescription,
      globals,
      sync: Invocation.skills()
    }),
    globals
  )
  cli.use(Invocation.personOnly(config.environment ?? process.env, () => false))
  cli.use((context, next) => Presentation.scope(context, config, next))
  if (refusal) cli.command(refusal)
  else cli.command(createEnvironmentCli(config))
  const invoke = cli.serve.bind(cli)
  cli.serve = (argv = process.argv.slice(2), options) => {
    const prepared = Invocation.prepare(cli, argv, options)
    return Invocation.present((output) => invoke(prepared.argv, output), prepared.serveOptions)
  }
  return cli
}

/**
 * Runs one invocation; help and validation do not construct a durable runtime.
 * Relative `PATH` entries are fixed to the launch directory first.
 * @category constructors
 * @since 1.0.0
 */
const runMain = async (
  host: Host,
  effectContext: Context.Context<never>,
  signal: AbortSignal
): Promise<void> => {
  Environment.anchorSearchPath(host.env, host.cwd ?? process.cwd())
  const explicitCache = Environment.takeCache(host.env)
  const cache = explicitCache.cacheLogin
    ? cacheFromLogin(host.env, explicitCache.cacheLogin) ?? explicitCache
    : explicitCache
  const controller = new AbortController()
  let interrupted: number | undefined
  let status = 0
  let mcp = false
  const exit = (code: number) => {
    if (code !== 0) status = code
    host.setExitCode(interrupted ?? status)
  }
  const interrupt = (signal: "SIGINT" | "SIGTERM", listener: () => void) => {
    interrupted = signal === "SIGINT" ? 130 : 143
    host.setExitCode(interrupted)
    controller.abort(new Error(`smthrs interrupted by ${signal}`))
    queueMicrotask(() => host.removeListener(signal, listener))
  }
  const onSigint = () => {
    // Interactive TUI handles Ctrl+C itself; print mode remains cancellable.
    const parsed = Argv.parse(normalizeArguments(host.argv))
    let offset = 0
    while (parsed.rest[offset]?.startsWith("-") && parsed.rest[offset] !== "--") {
      const flag = parsed.rest[offset]!
      const value = parsed.options.get(flag.split("=")[0]!)
      offset += !flag.includes("=") && typeof value === "string" ? 2 : 1
    }
    const args = parsed.rest.slice(offset)
    if (
      !mcp && args[0] === "tui" &&
      !args.some((arg) => arg === "-p" || arg === "--print" || arg.startsWith("--print=") || /^-p.+/.test(arg))
    ) return
    interrupt("SIGINT", onSigint)
  }
  const onSigterm = () => interrupt("SIGTERM", onSigterm)
  const onAbort = () => {
    interrupted ??= 130
    host.setExitCode(interrupted)
    controller.abort(signal.reason)
  }
  host.on("SIGINT", onSigint)
  host.on("SIGTERM", onSigterm)
  signal.addEventListener("abort", onAbort, { once: true })
  if (signal.aborted) onAbort()
  try {
    const presentation = Audience.fromArguments(host.argv, {
      env: host.env,
      stdout: host.stdout.isTTY,
      stderr: host.stderr.isTTY,
      mcp
    })
    const executable = host.env === process.env ? process.argv[1] : undefined
    const refusal = host.argv[0] === "flow" && host.argv[1] === "start"
      ? (await withRegistryProject(() => import("../internal/FlowProject.ts"), host.env, executable))
        .earlyRefusal(host.argv, host.env, process.cwd())
      : undefined
    const makeCli = refusal || profileInvocation(host.argv)
      ? (config: Runtime) => scopedCli(config, refusal)
      : (await withRegistryProject(() => import("../Cli.ts"), host.env, executable)).makeCli
    if (controller.signal.aborted) return
    const cli = makeCli({
      planIndex: host.planIndex,
      planHost: host.planHost,
      effectContext,
      ...cache,
      signal: controller.signal,
      environment: host.env,
      stdout: host.stdout,
      stderr: host.stderr,
      presentation,
      exit: (code) => {
        if (!mcp) exit(code)
      }
    })
    const monitored = monitorArguments(host.argv, cli)
    const parsed = Argv.parse(normalizeArguments(monitored), cli)
    mcp = parsed.mcp
    Object.assign(
      presentation,
      Audience.resolve({
        env: host.env,
        stdout: host.stdout.isTTY,
        stderr: host.stderr.isTTY,
        audience: parsed.audience === "auto" || parsed.audience === "human" || parsed.audience === "agent"
          ? parsed.audience
          : undefined,
        silent: parsed.silent || parsed.quiet,
        verbose: monitored !== host.argv || parsed.verbose,
        formatExplicit: parsed.json || parsed.format !== undefined,
        mcp
      })
    )
    await cli.serve(Audience.incurArguments(parsed.incurArgv, presentation), {
      env: host.env,
      exit,
      stdout: (text) => host.stdout.write(text)
    })
    if (mcp) await host.waitForDisconnect?.(controller.signal)
  } catch (cause) {
    if (interrupted === undefined) {
      const text = Failure.commandReport(cause, Argv.parse(host.argv).verbose)
      host.stderr.write(`${String(Redaction.redactDiagnostic(text))}\n`)
      exit(1)
    }
  } finally {
    host.removeListener("SIGINT", onSigint)
    host.removeListener("SIGTERM", onSigterm)
    signal.removeEventListener("abort", onAbort)
    host.setExitCode(interrupted ?? status)
  }
}

/**
 * Runs an embedded invocation with its host's Effect services available to
 * shared command and suggestion runtimes, including module-loading services.
 * @category constructors
 * @since 1.0.0
 */
export const mainEffect = (host: Host): Effect.Effect<void> =>
  Effect.gen(function*() {
    const context = yield* Effect.context<never>()
    yield* Effect.callback<void>((resume, signal) => {
      const running = runMain(host, context, signal)
      void running.then(() => resume(Effect.void), (error) => resume(Effect.die(error)))
      // Cancellation aborts runMain's controller and waits for command cleanup
      // before the embedding host can close the services it supplied.
      return Effect.promise(() => running.catch(() => {}))
    })
  })

/**
 * The process boundary for one invocation. Embedded Effect hosts use mainEffect.
 * @category constructors
 * @since 1.0.0
 */
export const main = (host: Host): Promise<void> => Effect.runPromise(mainEffect(host))
