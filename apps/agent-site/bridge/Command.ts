/** The command line: what is shared is decided here, by the visitor, and printed before anything is served. */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Cause from "effect/Cause"
import * as Argument from "effect/cli/Argument"
import * as CliError from "effect/cli/CliError"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Runtime from "effect/Runtime"
import { realpathSync, statSync } from "node:fs"
import { basename, resolve } from "node:path"
import { DEFAULT_PORT, formatPairing } from "../src/bridge/Wire.ts"
import * as Bridge from "./Bridge.ts"
import * as Environment from "./Environment.ts"
import * as Pairing from "./Pairing.ts"

export const SITE = "https://agent.smithers.sh"

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])

/** An origin exactly as a browser sends it: `https`, or `http` on this machine. */
export const isOrigin = (text: string): boolean => {
  const url = URL.canParse(text) ? new URL(text) : undefined
  return url !== undefined && url.origin === text &&
    (url.protocol === "https:" || url.protocol === "http:" && LOOPBACK.has(url.hostname))
}

/** pnpm runs a package's script from the package, and says in `INIT_CWD` where the visitor was. */
const startedIn = (env: Environment.Environment): string =>
  env.npm_lifecycle_event === "bridge" && env.INIT_CWD !== undefined ? env.INIT_CWD : process.cwd()

const folderOf = (text: string): string | undefined => {
  try {
    const folder = realpathSync(resolve(startedIn(process.env), text))
    return statSync(folder).isDirectory() ? folder : undefined
  } catch {
    return undefined
  }
}

/** Text for a terminal, with any control character shown as its escape. */
const shown = (text: string): string => /^[\w@%+=:,./-]+$/.test(text) ? text : JSON.stringify(text)

const invalid = (message: string) => new CliError.UserError({ cause: message, userMessage: message })

const flags = {
  dir: Flag.String("dir").pipe(
    Flag.withMetavar("folder"),
    Flag.withDescription("The folder your agent works in.")
  ),
  port: Flag.Int("port").pipe(
    Flag.filter((port) => port >= 1 && port <= 65_535, () => "a port from 1 to 65535"),
    Flag.withDefault(DEFAULT_PORT),
    Flag.withDescription(`The port on 127.0.0.1. ${DEFAULT_PORT} unless set.`)
  ),
  origin: Flag.String("origin").pipe(
    Flag.withMetavar("origin"),
    Flag.filter(isOrigin, () => "https://host, or http://localhost:port, with nothing after it"),
    Flag.atLeast(0),
    Flag.withDescription(`A page that may connect besides ${SITE}. Repeat for more.`)
  ),
  env: Flag.String("env").pipe(
    Flag.withMetavar("NAME"),
    Flag.atLeast(0),
    Flag.withDescription("A variable of this terminal your agent also gets, by name. Repeat for more.")
  ),
  name: Flag.String("name").pipe(
    Flag.withMetavar("name"),
    Flag.filter((name) => /^[\w .-]{1,64}$/.test(name), () => "1 to 64 letters, digits, spaces, dots or dashes"),
    Flag.optional,
    Flag.withDescription("What the page calls your agent. Its command's name unless set.")
  ),
  allowPermissions: Flag.Boolean("allow-permissions").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Grant what your agent asks permission for, one request at a time. Rejected unless set.")
  ),
  command: Argument.String("command").pipe(
    Argument.withDescription("The command that starts your agent speaking the Agent Client Protocol on stdio."),
    Argument.variadic({ min: 1 })
  )
}

const stoppedBecause = (reason: Bridge.BridgeStopped["reason"], port: number): string => {
  switch (reason) {
    case "port_in_use":
      return `Port ${port} is in use. Pick another with --port.`
    case "cannot_listen":
      return `Can't listen on 127.0.0.1:${port}.`
    case "too_many_codes":
      return "Too many wrong pairing codes. Start the bridge again."
  }
}

export const bridge = Command.make("bridge", flags, (input) =>
  Effect.gen(function*() {
    const own = process.env
    const folder = folderOf(input.dir)
    if (folder === undefined) return yield* invalid(`--dir ${shown(input.dir)} is not a folder.`)
    // Checked here so a value given by mistake isn't printed back.
    if (input.env.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
      return yield* invalid("--env takes a variable's name, not its value.")
    }
    const missing = input.env.filter((name) => own[name] === undefined)
    if (missing.length > 0) return yield* invalid(`--env ${missing.join(", ")} is not set in this terminal.`)
    const [program = "", ...args] = input.command
    const env = Environment.forAgent(own, input.env)
    const origins = [...new Set([SITE, ...input.origin])]
    const minutes = Pairing.RULES.lifetimeMs / 60_000
    yield* Console.log([
      "Smithers agent bridge",
      "",
      `  Folder       ${shown(folder)}`,
      `  Command      ${input.command.map(shown).join(" ")}`,
      `  Address      127.0.0.1:${input.port}, this machine only`,
      `  Pages        ${origins.join(", ")}`,
      `  Variables    ${Object.keys(env).sort().join(", ")}`,
      `  Permissions  ${input.allowPermissions ? "granted one at a time" : "rejected"}`,
      "",
      "Your agent starts when a page pairs. It runs as you: it can reach your files and logins, not only this folder.",
      "Stop with Ctrl-C.",
      ""
    ].join("\n"))
    return yield* Bridge.serve({
      command: [program, ...args],
      folder,
      env,
      permission: input.allowPermissions ? undefined : "reject",
      name: Option.getOrElse(input.name, () => basename(program).replace(/[^\w .-]/g, "").slice(0, 64) || "Agent"),
      origins,
      port: input.port,
      secrets: Environment.secrets(own, input.env, [folder, resolve(startedIn(own), input.dir)]),
      onCode: (code) => {
        const pairing = formatPairing({ port: input.port, code })
        return Console.log([
          `Pairing code: ${pairing} (one page, ${minutes} minutes)`,
          ...origins.map((origin) => `${origin}/#connect=${pairing}`),
          ""
        ].join("\n"))
      }
    }).pipe(
      Effect.catchTag("@smthrs/agent-site/BridgeStopped", ({ reason }) =>
        Effect.fail(invalid(stoppedBecause(reason, input.port))))
    )
  })).pipe(
    Command.withDescription("Lets the page at agent.smithers.sh run prompts on an agent on this machine."),
    Command.withExamples([
      {
        command: "pnpm --filter @smthrs/agent-site bridge --dir . -- my-agent --acp",
        description: "Let the page use my-agent in this folder"
      }
    ])
  )

/** Stopping the bridge is how it ends, so an interrupt exits 0. */
const teardown: Runtime.Teardown = (exit, onExit) =>
  Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? onExit(0) : Runtime.defaultTeardown(exit, onExit)

export const main = (): void =>
  Command.runWith(bridge, { version: "1" })(process.argv.slice(2)).pipe(
    // What happens goes to stderr as codes and counts. Stdout has only what the visitor reads.
    Effect.provide(Logger.layer([Logger.withConsoleError(Logger.formatLogFmt)])),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain({ disableErrorReporting: true, teardown })
  )
