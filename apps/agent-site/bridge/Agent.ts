/**
 * The visitor's agent: its process on this machine, and its session over the Agent Client Protocol.
 *
 * `ScopedProcess` owns the process: closing the scope stops it and the group it started, first by asking, then by
 * force, and so does this process dying without closing anything. The client offers the agent no file system and no
 * terminal, so it works with its own tools.
 */
import * as Acp from "@smthrs/agent/Acp"
import * as ScopedProcess from "@smthrs/platform-node/ScopedProcess"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type { FailureCode } from "../src/contract.ts"

export type Command = readonly [string, ...ReadonlyArray<string>]

export interface Options {
  readonly command: Command
  /** The agent's working directory, and the folder its session opens. */
  readonly folder: string
  readonly env: Readonly<Record<string, string>>
  /** `reject`, or undefined to grant one request at a time and never for the whole session. */
  readonly permission: "reject" | undefined
  /** The longest line the agent may write. */
  readonly maxLine: number
  readonly startMs: number
  readonly onUpdate: (update: Acp.Update) => Effect.Effect<void>
}

/** Why the agent can't go on. `reason` and `rpcCode` are for the visitor's terminal; the page gets `code`. */
export class AgentError extends Schema.TaggedError<AgentError>()("@smthrs/agent-site/AgentError", {
  code: Schema.Literals(["agent_failed", "limit_output", "protocol"]),
  reason: Schema.Literals(["spawn", "timeout", "closed", "remote", "protocol", "line_too_long"]),
  rpcCode: Schema.optional(Schema.Int)
}) {}

export interface Agent {
  /** One prompt turn, and why it ended. */
  readonly prompt: (text: string) => Effect.Effect<Acp.StopReason, AgentError>
  /** Asks the agent to end its turn. */
  readonly cancel: Effect.Effect<void>
  /** Whether its process is still there. */
  readonly running: () => boolean
}

/** How long a stopped agent has to leave by itself before it is killed. */
export const STOP_GRACE_MS = 2000

const encoder = new TextEncoder()

/** Starts the agent and opens its session in the folder. It stops with the scope. */
export const start = (options: Options): Effect.Effect<Agent, AgentError, Scope.Scope> =>
  Effect.gen(function*() {
    const [command, ...args] = options.command
    const handle = yield* ScopedProcess.spawn({
      command,
      args,
      cwd: options.folder,
      env: options.env,
      stdin: "pipe",
      forceKillAfter: STOP_GRACE_MS
    }).pipe(Effect.mapError(() => new AgentError({ code: "agent_failed", reason: "spawn" })))

    const exited = yield* Deferred.make<void>()
    yield* handle.exitCode.pipe(
      Effect.exit,
      Effect.tap((exit) =>
        Effect.logInfo("bridge.agent").pipe(
          Effect.annotateLogs({ outcome: "exited", code: Exit.isSuccess(exit) ? exit.value : "signal" })
        )
      ),
      Effect.andThen(Deferred.succeed(exited, undefined)),
      Effect.forkScoped
    )
    // Read so the agent never blocks on it, and kept nowhere: it can quote the work.
    yield* Stream.runDrain(handle.stderr).pipe(Effect.ignore, Effect.forkScoped)
    const lines = yield* Queue.unbounded<string>()
    yield* Stream.fromQueue(lines).pipe(
      Stream.map((line) => encoder.encode(`${line}\n`)),
      Stream.run(handle.stdin),
      Effect.ignore,
      Effect.forkScoped
    )

    let tooLong = false
    const incoming = Stream.decodeText(handle.stdout).pipe(
      Stream.mapAccumEffect(() => 0, (open: number, text) => {
        const newline = text.lastIndexOf("\n")
        const next = newline === -1 ? open + text.length : text.length - newline - 1
        tooLong ||= next > options.maxLine
        return tooLong ? Effect.fail("line_too_long" as const) : Effect.succeed([next, [text]] as const)
      }),
      Stream.splitLines,
      // A child that outlives the agent can hold its output open: a moment after the agent is gone, so is its output.
      Stream.interruptWhen(Deferred.await(exited).pipe(Effect.andThen(Effect.sleep(250))))
    )
    const client = yield* Acp.make({ incoming, send: (line) => Queue.offer(lines, line) }, {
      onUpdate: options.onUpdate,
      permission: options.permission,
      clientInfo: { name: "smithers-agent-bridge", version: "1" }
    })
    const failed = (error: Acp.AcpError): AgentError =>
      tooLong
        ? new AgentError({ code: "limit_output", reason: "line_too_long" })
        : error.code === "protocol"
        ? new AgentError({ code: "protocol", reason: "protocol" })
        : new AgentError({
          code: "agent_failed",
          reason: error.code,
          ...(error.rpcCode === undefined ? {} : { rpcCode: error.rpcCode })
        })

    const sessionId = yield* client.initialize.pipe(
      Effect.andThen(client.newSession(options.folder)),
      Effect.mapError(failed),
      Effect.timeoutOrElse({
        duration: options.startMs,
        orElse: () => Effect.fail(new AgentError({ code: "agent_failed", reason: "timeout" }))
      })
    )
    return {
      prompt: (text) => client.prompt(sessionId, text).pipe(Effect.mapError(failed)),
      cancel: client.cancel(sessionId).pipe(Effect.ignore),
      running: () => !Deferred.isDoneUnsafe(exited)
    }
  })

/** What a turn's end means to the page: nothing for a turn that finished, else the code it failed with. */
export const failureOf = (reason: Acp.StopReason): FailureCode | "cancelled" | undefined => {
  switch (reason) {
    case "end_turn":
      return undefined
    case "cancelled":
      return "cancelled"
    case "max_tokens":
      return "limit_output"
    case "max_turn_requests":
      return "limit_steps"
    case "refusal":
      return "agent_failed"
  }
}
