/**
 * Process policy shared by the full command tree and scoped invocations.
 * @since 1.0.0
 */

import type { makeCli } from "@smthrs/build-cli/Cli"
import { createRequire } from "node:module"
import { dirname } from "node:path"
import * as Argv from "../cli/Argv.ts"
import * as Presentation from "../cli/Presentation.ts"
import * as Delegate from "../Delegate.ts"
import { packageVersion } from "../Version.ts"
import { catalogCommands } from "./backend/Catalog.ts"
import * as Failure from "./Failure.ts"

type ServeOptions = Parameters<ReturnType<typeof makeCli>["serve"]>[1]

/**
 * The unified CLI identity, including for scoped commands.
 * @category constants
 * @since 1.0.0
 */
export const identity = {
  cliName: "smthrs",
  cliVersion: packageVersion,
  cliDescription: "Build workspace targets and operate durable agent flows"
}

/**
 * Resolve installed skills from this package.
 * @category constructors
 * @since 1.0.0
 */
export const skills = () => ({
  cwd: dirname(createRequire(import.meta.url).resolve("@smthrs/cli/package.json")),
  include: ["skills/*"]
})

/**
 * Operations unavailable to delegates.
 * @category constants
 * @since 1.0.0
 */
export const personOnlyCommands: ReadonlyArray<string> = [
  ...catalogCommands.filter((row) => row.agent === "never").map((row) => row.cli!.join(" ")),
  "approvals approve",
  "approvals deny",
  "approvals grant",
  "approvals grant-trigger",
  "approvals revoke-trigger",
  "credentials add",
  "credentials rotate",
  "credentials revoke",
  "token mint",
  // Account SSH keys are credentials: adding one grants repository and workspace access as the person.
  "ssh-key add",
  "ssh-key delete"
]

/**
 * Enforce the same person-only policy for every command tree.
 * @category constructors
 * @since 1.0.0
 */
export const personOnly = (environment: Record<string, string | undefined>, served: () => boolean) => {
  /**
   * Refuses a person-only command to a delegate: this process once it serves `--mcp` or `--http`, any process the
   * environment marks, and every call that arrives as an HTTP request. An MCP tool's name joins its path with `_`.
   */
  return (
    context: {
      readonly command: string
      readonly request?: Request | undefined
      readonly error: (options: {
        readonly code: string
        readonly message: string
        readonly exitCode: number
      }) => never
    },
    next: () => Promise<void>
  ): Promise<void> => {
    const delegated = served() || Delegate.principalOf(environment) === "agent" || context.request !== undefined
    const command = personOnlyCommands.find((path) =>
      path === context.command || path.replaceAll(" ", "_") === context.command
    )
    return delegated && command !== undefined
      ? context.error({
        code: "person_only",
        message: `smthrs ${command} needs a person. An agent can propose it; a person runs it from their own terminal.`,
        exitCode: 1
      })
      : next()
  }
}

/**
 * Resolve built-in flags against the actual command and sanitize structured output.
 * @category utils
 * @since 1.0.0
 */
export const prepare = (cli: object, argv: Array<string>, serveOptions: ServeOptions): {
  readonly parsed: ReturnType<typeof Argv.parse>
  readonly argv: Array<string>
  readonly serveOptions: ServeOptions
} => {
  // Read the selected command's actual option arities before Incur extracts
  // built-ins. A message named --mcp is one value, never a transport switch.
  const initial = Argv.parse(argv, cli)
  argv = [...initial.incurArgv]
  const parsed = argv.length === initial.argv.length && argv.every((word, pos) => word === initial.argv[pos])
    ? initial
    : Argv.parse(argv, cli)
  if (parsed.json || parsed.format === "json" || parsed.format === "jsonl") {
    const stdout = serveOptions?.stdout ?? ((text: string) => void process.stdout.write(text))
    serveOptions = { ...serveOptions, stdout: (text) => stdout(Failure.terminalSafeJson(text)) }
  }
  return { parsed, argv, serveOptions }
}

/**
 * Preserve error classifications for one local invocation.
 * @category utils
 * @since 1.0.0
 */
export const present = (dispatch: (options: ServeOptions) => Promise<void>, options: ServeOptions) =>
  Presentation.withErrorEnvelope(
    options?.stdout ?? ((text) => process.stdout.write(text)),
    (stdout) => dispatch({ ...options, stdout })
  )
