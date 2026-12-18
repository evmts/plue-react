/**
 * Build-only command adapter for persistent Node workers. The worker owns
 * process lifetime, framing and workspace isolation. Each dispatch creates a
 * fresh parser, presentation policy and credential scope.
 * @since 1.0.0
 */

import * as Audience from "@smthrs/build-cli/Audience"
import { withRequestTiming } from "@smthrs/build-cli/Build"
import { makeCli } from "@smthrs/build-cli/Cli"
import * as Diagnostic from "@smthrs/build-cli/Diagnostic"
import { anchorSearchPath } from "@smthrs/build-cli/Environment"
import type { Terminal } from "@smthrs/build-cli/Reporter"
import { redactDiagnostic } from "@smthrs/journal/Redaction"
import { parse } from "./cli/Argv.ts"
import { Refused } from "./CliError.ts"
import { lazyTargetApprovals } from "./internal/BuildApprovals.ts"
import { terminalSafeJson } from "./internal/Failure.ts"
import { refusal } from "./internal/NodeVersion.ts"
import { packageVersion } from "./Version.ts"

/**
 * A single dispatch in a dedicated command worker.
 *
 * @category models
 * @since 1.0.0
 */
export interface Command {
  readonly args: ReadonlyArray<string>
  readonly environment: Readonly<Record<string, string>>
  readonly signal: AbortSignal
  readonly cacheUrl?: string
  readonly cacheToken?: string
  readonly stdout: Terminal
  readonly stderr: Terminal
  readonly onDispatch?: () => void
}

/** Call once in a dedicated worker before changing its working directory.
 * @category setup
 * @since 1.0.0
 */
export const prepare = (runtime: Pick<NodeJS.Process, "versions" | "execPath"> = process): void => {
  const unsupported = refusal(runtime.versions.node, runtime.execPath)
  if (unsupported !== undefined) {
    throw new Refused({ fault: "dependency", code: "unsupported_node_version", message: unsupported })
  }
  anchorSearchPath(process.env, process.cwd())
}

/** Serve one build command in the worker's current checkout.
 * @category execution
 * @since 1.0.0
 */
export const execute = async (request: Command): Promise<number> =>
  withRequestTiming(async () => {
    const { args, cacheUrl, cacheToken, signal, stdout, stderr } = request
    const env = { ...request.environment }
    let status = 0
    const exit = (code: number) => {
      // Keep the first failure even if the renderer subsequently reports success.
      status ||= code
    }
    try {
      signal.throwIfAborted()
      anchorSearchPath(env, process.cwd())
      const presentation = Audience.fromArguments(args, { env, stdout: false, stderr: false, mcp: false })
      const cli = makeCli({
        cliName: "smthrs",
        cliVersion: packageVersion,
        cliDescription: "Build workspace targets and operate durable agent flows",
        cacheUrl,
        cacheToken,
        signal,
        environment: env,
        stdout,
        stderr,
        presentation,
        exit,
        approvals: lazyTargetApprovals
      })
      const parsed = parse(args, cli)
      const json = parsed.json || parsed.format === "json" || parsed.format === "jsonl"
      request.onDispatch?.()
      await cli.serve(Audience.incurArguments([...parsed.incurArgv], presentation), {
        env,
        exit,
        stdout: (text) => stdout.write(json ? terminalSafeJson(text) : text)
      })
    } catch (cause) {
      if (signal.aborted) return status || 143
      const raw = Diagnostic.report(cause, { verbose: args.includes("--verbose") })
      stderr.write(String(redactDiagnostic(raw)) + "\n")
      return 1
    }
    return status
  })
