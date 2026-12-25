/**
 * A Claude subscription seat: the user's own signed-in Claude Code, driven
 * through the Claude Agent SDK, as a {@link Model.Model}.
 *
 * Anthropic lets a Claude subscription sign only Claude Code's own requests,
 * and forbids a third party to collect, store or relay its credentials. So
 * this process holds no Claude credential at all: it starts the `claude`
 * binary, and that binary signs every call. The seat exists only where no
 * `ANTHROPIC_API_KEY` is set (`Providers.claudeCode`); a key keeps Claude
 * seats on the Messages API.
 *
 * Each conversation (`request.cacheKey`) is one long-lived Claude Code session,
 * locked down so Claude Code adds as little as it can: no tools, no MCP
 * servers, settings, plugins or skills of the user's, and the request's system
 * prompt in place of Claude Code's. A frame is one turn. Claude answers in
 * text, a fenced cell like any other seat's reply, and the text passes through
 * unchanged. The next request extends the last by that reply and new messages
 * (the cell's result, the person's steering), and those messages are the next
 * user turn, so Claude reads them with the person's authority, never as tool
 * output. A request identical to the last one is a retry and gets the
 * recorded answer without advancing Claude. Any other request (another
 * process, a compacted window) starts a fresh session with the history
 * flattened into its first message.
 *
 * A request without a `cacheKey` belongs to no conversation, like a
 * compaction summary, and is answered by a session of its own that closes
 * after one turn.
 *
 * Of the generation parameters only `reasoningEffort` reaches Claude Code, as
 * its `effort`. It has no setting for the others, and refusing them would
 * refuse every flow that states one for an API seat, so they are ignored.
 * Provider-run tools and declared tools are refused: Claude Code runs none.
 *
 * @since 1.0.0
 * @private
 */

import type * as Sdk from "@anthropic-ai/claude-agent-sdk"
import type * as FlowEngineLike from "@smthrs/agent/FlowEngineLike"
import * as CanonicalJson from "@smthrs/model/CanonicalJson"
import * as Model from "@smthrs/model/Model"
import { ModelError, type ModelErrorCode } from "@smthrs/model/ModelError"
import { ModelEvent, type Usage } from "@smthrs/model/ModelEvent"
import * as ModelRequest from "@smthrs/model/ModelRequest"
import { Context, Effect, Metric, Schema, Semaphore, Stream } from "effect"
import { tmpdir } from "node:os"
import { codexEnvironment } from "../Agents.ts"
import { errorCode } from "./ErrorCode.ts"
import * as Failure from "./Failure.ts"
import { ModuleLoader } from "./ProviderModules.ts"
import * as Telemetry from "./Telemetry.ts"

/**
 * The part of an SDK query this seat drives.
 *
 * @since 1.0.0
 * @private
 */
export interface Query extends AsyncIterable<Sdk.SDKMessage> {
  readonly interrupt: () => Promise<unknown>
  readonly close: () => void
}

/**
 * Starts a Claude Code session through the host transport.
 *
 * @since 1.0.0
 * @private
 */
export type Start = (input: {
  readonly prompt: string | AsyncIterable<Sdk.SDKUserMessage>
  readonly options: Sdk.Options
}) => Query

const sdkUnavailable =
  "Claude Code needs @anthropic-ai/claude-agent-sdk, but the package could not be loaded. Repair the CLI installation."
const moduleCodes = new Set([
  "ERR_MODULE_NOT_FOUND",
  "MODULE_NOT_FOUND",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
  "ERR_PACKAGE_IMPORT_NOT_DEFINED",
  "ERR_DLOPEN_FAILED",
  "ENOENT",
  "EACCES"
])
const moduleFailure = (cause: unknown): string => {
  try {
    const code = errorCode(cause)
    if (code !== undefined && moduleCodes.has(code)) return code
    if (cause instanceof SyntaxError) return "syntax_error"
    if (cause instanceof TypeError) return "type_error"
  } catch { /* Diagnostics must not replace the typed provider failure. */ }
  return "module_error"
}

/**
 * The SDK transport, injectable as an Effect service for transport faults.
 *
 * @since 1.0.0
 * @private
 */
export const QueryTransport = Context.Reference<Effect.Effect<Start, ModelError>>("/cli/ClaudeCode/QueryTransport", {
  defaultValue: () =>
    Effect.gen(function*() {
      const loader = yield* ModuleLoader
      const sdk = yield* loader.load("@anthropic-ai/claude-agent-sdk").pipe(
        Effect.tap(() => Metric.update(Metric.counter("smithers.cli.provider_sdk.resolved"), 1)),
        Effect.tapError(() => Metric.update(Metric.counter("smithers.cli.provider_sdk.failed"), 1)),
        Effect.tap(() => Effect.logDebug("Provider SDK resolved", { provider: "claude-code" })),
        Effect.tapError((cause) =>
          Effect.logWarning(sdkUnavailable, {
            provider: "claude-code",
            package: "@anthropic-ai/claude-agent-sdk",
            reason: moduleFailure(cause)
          })
        ),
        Effect.mapError(() =>
          new ModelError({
            code: "no_route",
            message: sdkUnavailable
          })
        ),
        Effect.withSpan("cli.provider.sdk.load", {
          attributes: { provider: "claude-code", package: "@anthropic-ai/claude-agent-sdk" }
        })
      )
      return ({ options, prompt }) => sdk.query({ prompt, options })
    })
})

/**
 * @since 1.0.0
 * @private
 */
export interface Options {
  /** The model Claude Code runs. */
  readonly model: string
  /** The installed `claude` binary. */
  readonly executable: string
  /** The host environment. Claude Code gets it with API credentials and injected Node settings withheld. */
  readonly environment: Readonly<Record<string, string | undefined>>
  /** Claude Code's working directory, the system temporary directory by default: it never works in a repository. */
  readonly cwd?: string | undefined
  /**
   * Keeps each session's transcript on disk, so `claude --resume <sessionId>`
   * can open it (the `sessionId` on the `settle` event). Off by default: an
   * unattended seat leaves nothing behind.
   */
  readonly hijackable?: boolean | undefined
  readonly start?: Start | undefined
  /** How long an idle session stays open, one hour by default. */
  readonly idleMillis?: number | undefined
  /** How long a close waits for Claude Code to acknowledge the interrupt before closing anyway. */
  readonly interruptMillis?: number | undefined
}

const effort: Readonly<Record<ModelRequest.ReasoningEffort, Sdk.EffortLevel>> = {
  none: "low",
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max"
}

const errorCodes: Readonly<Record<Sdk.SDKAssistantMessageError, ModelErrorCode>> = {
  authentication_failed: "authentication",
  oauth_org_not_allowed: "authentication",
  account_on_hold: "authentication",
  verification_required: "authentication",
  cloud_credential_error: "authentication",
  billing_error: "quota_exceeded",
  rate_limit: "rate_limited",
  overloaded: "provider_internal",
  server_error: "provider_internal",
  invalid_request: "invalid_request",
  model_not_found: "invalid_request",
  max_output_tokens: "invalid_provider_output",
  unknown: "unknown"
}

const statusCode = (status: number | undefined): ModelErrorCode =>
  status === 401 || status === 403
    ? "authentication"
    : status === 429
    ? "rate_limited"
    : status === 400
    ? "invalid_request"
    : "provider_internal"

/**
 * The first Claude Code that reads the system prompt the way the Agent SDK
 * sends it. An earlier one starts the session anyway, answers under its own
 * coding assistant prompt and reports success.
 */
const minimumVersion = [2, 1, 110] as const

/**
 * The version Claude Code reported, when it is older than {@link minimumVersion}.
 * One that states no version, or not as `major.minor.patch`, is not refused.
 */
const outdated = (version: unknown): string | undefined => {
  const stated = typeof version === "string" ? /^(\d+)\.(\d+)\.(\d+)/.exec(version) : null
  if (stated === null) return undefined
  const differs = minimumVersion.findIndex((part, index) => Number(stated[index + 1]) !== part)
  return differs !== -1 && Number(stated[differs + 1]) < minimumVersion[differs]! ? stated[0] : undefined
}

interface Session {
  readonly messages: AsyncIterator<Sdk.SDKMessage>
  /** The model, system prompt and parameters the session was started with. */
  readonly identity: string
  /** The last request and its actual assistant reply, canonical, and the whole request. */
  seen: ReadonlyArray<string>
  last: string
  answer: ReadonlyArray<ModelEvent>
  /** Claude Code's running cost estimate for the session, in USD, as of the last turn. */
  spentUsd: number
  /** Sends Claude the next user turn. */
  readonly send: (text: string) => void
  /** Stops the idle clock while a turn runs, and restarts it once the session waits. */
  readonly rest: (idle: boolean) => void
  readonly close: () => void
}

type Encoded = typeof ModelRequest.ModelRequest.Encoded

/**
 * The request as plain JSON: decoded first, so a plain object is accepted,
 * and with absent optional fields dropped rather than kept as `undefined`.
 */
const encode = (request: ModelRequest.ModelRequest): Encoded => {
  try {
    const decoded = Schema.decodeUnknownSync(ModelRequest.ModelRequest)(request)
    return JSON.parse(JSON.stringify(Schema.encodeSync(ModelRequest.ModelRequest)(decoded)))
  } catch {
    throw new ModelError({ code: "invalid_request", message: "Model request failed Schema validation" })
  }
}

const textOf = (message: ModelRequest.Message): string =>
  message.role === "tool"
    ? message.content.map((part) => part.content).join("\n\n")
    : message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n\n")

/** One prompt from a history: plain when it is only the user's, labeled by role otherwise. */
const flatten = (messages: ReadonlyArray<ModelRequest.Message>): string =>
  messages.every((message) => message.role === "user")
    ? messages.map(textOf).join("\n\n")
    : messages.map((message) => `<${message.role}>\n${textOf(message)}\n</${message.role}>`).join("\n\n")

/** The messages a request adds after the last one and its reply, when it extends it. */
const extension = (
  seen: ReadonlyArray<string>,
  messages: ReadonlyArray<string>,
  request: ModelRequest.ModelRequest
): ReadonlyArray<ModelRequest.Message> | undefined => {
  if (messages.length < seen.length + 1 || seen.some((message, index) => message !== messages[index])) return undefined
  const added = request.messages.slice(seen.length)
  return added.some((message) => message.role === "assistant") ? undefined : added
}

const usageOf = (raw: {
  readonly input_tokens?: number | null
  readonly output_tokens?: number | null
  readonly cache_read_input_tokens?: number | null
  readonly cache_creation_input_tokens?: number | null
  /** How much of `output_tokens` was thinking. Claude Code hands the thinking itself to no one. */
  readonly output_tokens_details?: { readonly thinking_tokens?: number | null } | null
}): Usage => {
  const read = raw.cache_read_input_tokens ?? undefined
  const written = raw.cache_creation_input_tokens ?? undefined
  const input = raw.input_tokens ?? undefined
  const inputTokens = input === undefined && read === undefined && written === undefined
    ? undefined
    : (input ?? 0) + (read ?? 0) + (written ?? 0)
  const outputTokens = raw.output_tokens ?? undefined
  const reasoningTokens = raw.output_tokens_details?.thinking_tokens ?? undefined
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    ...(read === undefined ? {} : { cachedInputTokens: read }),
    ...(written === undefined ? {} : { cacheWriteTokens: written }),
    ...(inputTokens === undefined && outputTokens === undefined
      ? {}
      : { totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0) })
  }
}

/**
 * Reads one turn: its text, then its usage and why it stopped, from the turn's
 * result. The turn's cost is its share of the session's running total, so a
 * seat whose alias the rate card cannot price (`haiku`) still has a price; a
 * total that went backwards prices nothing. A turn that an outdated Claude Code
 * opens is refused.
 */
const read = async (
  messages: AsyncIterator<Sdk.SDKMessage>,
  ledger: { spentUsd: number }
): Promise<ReadonlyArray<ModelEvent>> => {
  let text = ""
  let responseId: string | undefined
  let failure: ModelError | undefined
  for (;;) {
    const next = await messages.next()
    if (next.done === true) throw new ModelError({ code: "transport", message: "Claude Code exited mid-answer" })
    const message = next.value
    if (message.type === "system" && message.subtype === "init") {
      const version = outdated(message.claude_code_version)
      if (version !== undefined) {
        throw new ModelError({
          code: "no_route",
          message: `Claude Code ${version} ignores the system prompt Smithers sends, so its answer was not used. ` +
            `Run \`claude update\` to get ${minimumVersion.join(".")} or later.`
        })
      }
    } else if (message.type === "assistant" && message.parent_tool_use_id === null) {
      responseId = message.message.id
      if (message.error !== undefined) {
        failure = new ModelError({ code: errorCodes[message.error], message: `Claude Code: ${message.error}` })
      }
      for (const block of message.message.content) if (block.type === "text") text += block.text
    } else if (message.type === "result") {
      if (failure !== undefined) throw failure
      if (message.subtype !== "success") {
        throw new ModelError({ code: "provider_internal", message: message.errors.join("\n") })
      }
      if (message.is_error) {
        const status = message.api_error_status ?? undefined
        throw new ModelError({
          code: statusCode(status),
          message: message.result,
          ...(status === undefined ? {} : { httpStatus: status })
        })
      }
      const costUsd = message.total_cost_usd - ledger.spentUsd
      ledger.spentUsd = message.total_cost_usd
      return [
        { type: "text-start", id: "text" },
        { type: "text-delta", id: "text", text },
        { type: "text-end", id: "text" },
        { type: "usage", ...usageOf(message.usage), ...(costUsd >= 0 ? { costUsd } : {}) },
        {
          type: "settle",
          stopReason: message.stop_reason === "max_tokens" ? "length" : "stop",
          ...(responseId === undefined ? {} : { responseId }),
          sessionId: message.session_id
        }
      ]
    }
  }
}

const userTurn = (text: string): Sdk.SDKUserMessage => ({
  type: "user",
  message: { role: "user", content: text },
  parent_tool_use_id: null
})

/**
 * The claude-code seat's {@link Model.Model}. Sessions live in the returned
 * model, one per conversation, and stay open between turns. `close` ends every
 * one of them; the host calls it on shutdown, since an open session's Claude
 * Code process keeps the host process alive.
 *
 * @category constructors
 * @since 1.0.0
 * @private
 */
export const make = (options: Options): Model.Model & { readonly close: () => void } => {
  const idleMillis = options.idleMillis ?? 60 * 60_000
  const interruptMillis = options.interruptMillis ?? 5_000
  // Interrupt the running turn, then close: closing alone can leave a turn
  // going until the process is gone. A Claude Code that never acknowledges the
  // interrupt is closed anyway once `interruptMillis` passes.
  const stop = (query: Query) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    void Promise.race([
      query.interrupt().catch(() => {}),
      new Promise((resolve) => timer = setTimeout(resolve, interruptMillis))
    ]).finally(() => {
      clearTimeout(timer)
      query.close()
    })
  }
  const sessions = new Map<string, Session>()
  const turns = new Map<string, { readonly gate: Semaphore.Semaphore; users: number }>()
  const serialized = <A, E>(key: string, turn: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        let entry = turns.get(key)
        if (entry === undefined) {
          entry = { gate: Semaphore.makeUnsafe(1), users: 0 }
          turns.set(key, entry)
        }
        entry.users++
        return entry
      }),
      (entry) => entry.gate.withPermits(1)(turn),
      (entry) =>
        Effect.sync(() => {
          if (--entry.users === 0) turns.delete(key)
        })
    )

  const locked = (request: ModelRequest.ModelRequest): Sdk.Options => ({
    model: options.model,
    pathToClaudeCodeExecutable: options.executable,
    cwd: options.cwd ?? tmpdir(),
    env: {
      ...codexEnvironment(options.environment),
      CLAUDE_AGENT_SDK_CLIENT_APP: "smithers",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false"
    },
    systemPrompt: { type: "custom", prompt: request.system.map((part) => part.text) },
    tools: [],
    mcpServers: {},
    strictMcpConfig: true,
    settingSources: [],
    plugins: [],
    skills: [],
    permissionMode: "dontAsk",
    persistSession: options.hijackable === true,
    // A session with no title is named by an extra model call over its first prompt.
    title: "Smithers",
    ...(request.params.reasoningEffort === undefined ? {} : { effort: effort[request.params.reasoningEffort] })
  })

  const open = (key: string, identity: string, request: ModelRequest.ModelRequest, start: Start): Session => {
    // The streaming input: each user turn is queued until Claude Code reads it.
    const turns: Array<Sdk.SDKUserMessage> = [userTurn(flatten(request.messages))]
    let wake = () => {}
    let closed = false
    const prompt = (async function*(): AsyncGenerator<Sdk.SDKUserMessage> {
      for (;;) {
        while (turns.length > 0) yield turns.shift()!
        if (closed) return
        await new Promise<void>((resolve) => wake = resolve)
      }
    })()
    const query = start({ prompt, options: locked(request) })
    let timer: ReturnType<typeof setTimeout> | undefined
    const session: Session = {
      messages: query[Symbol.asyncIterator](),
      identity,
      seen: [],
      last: "",
      answer: [],
      spentUsd: 0,
      send: (text) => {
        turns.push(userTurn(text))
        wake()
      },
      rest: (idle) => {
        clearTimeout(timer)
        if (!idle) return
        timer = setTimeout(session.close, idleMillis)
        timer.unref?.()
      },
      close: () => {
        if (closed) return
        clearTimeout(timer)
        if (sessions.get(key) === session) sessions.delete(key)
        closed = true
        wake()
        stop(query)
      }
    }
    sessions.set(key, session)
    return session
  }

  const conversation = async (
    request: ModelRequest.ModelRequest,
    key: string,
    signal: AbortSignal,
    start: Start
  ): Promise<ReadonlyArray<ModelEvent>> => {
    const encoded = encode(request)
    const identity = CanonicalJson.stringify({
      modelId: encoded.modelId,
      system: encoded.system,
      params: encoded.params
    })
    const messages = encoded.messages.map((message) => CanonicalJson.stringify(message))
    const last = CanonicalJson.stringify(encoded)
    const live = sessions.get(key)
    if (live !== undefined && live.last === last) return live.answer
    const added = live === undefined || live.identity !== identity ? undefined : extension(live.seen, messages, request)
    if (added === undefined) live?.close()
    const session = added === undefined ? open(key, identity, request, start) : live!
    signal.addEventListener("abort", session.close, { once: true })
    session.rest(false)
    try {
      if (added !== undefined) session.send(added.map(textOf).join("\n\n"))
      const answer = await read(session.messages, session)
      session.seen = [
        ...messages,
        CanonicalJson.stringify(
          JSON.parse(JSON.stringify(Schema.encodeSync(ModelRequest.Message)(ModelEvent.settledMessage(answer).message)))
        )
      ]
      session.last = last
      session.answer = answer
      session.rest(true)
      return answer
    } catch (error) {
      session.close()
      throw error
    } finally {
      signal.removeEventListener("abort", session.close)
    }
  }

  const oneShot = async (request: ModelRequest.ModelRequest, signal: AbortSignal, start: Start) => {
    const query = start({ prompt: flatten(request.messages), options: { ...locked(request), maxTurns: 1 } })
    let aborted = false
    const abort = () => {
      aborted = true
      stop(query)
    }
    signal.addEventListener("abort", abort, { once: true })
    try {
      return await read(query[Symbol.asyncIterator](), { spentUsd: 0 })
    } finally {
      signal.removeEventListener("abort", abort)
      if (!aborted) query.close()
    }
  }

  const answer = (
    request: ModelRequest.ModelRequest,
    start: Start
  ): Effect.Effect<ReadonlyArray<ModelEvent>, ModelError> => {
    if ((request.serverTools?.length ?? 0) > 0 || request.tools.length > 0) {
      return Effect.fail(
        new ModelError({
          code: "invalid_request",
          message: "A claude-code seat offers no declared or provider-run tools"
        })
      )
    }
    const key = request.cacheKey
    const turn = Effect.tryPromise({
      try: (signal) => key === undefined ? oneShot(request, signal, start) : conversation(request, key, signal, start),
      catch: (error) =>
        error instanceof ModelError
          ? error
          : new ModelError({ code: "transport", message: `Claude Code failed: ${Failure.operatorSentence(error)}` })
    })
    return key === undefined ? turn : serialized(key, turn)
  }

  return Object.assign(
    Model.make({
      providerName: "anthropic",
      stream: (request) =>
        Stream.unwrap(
          Effect.map(
            // Claude Code is this seat's transport: the process's start-up ends at its first turn.
            Effect.andThen(
              Telemetry.startUp.firstRequest,
              Effect.flatMap(
                options.start === undefined ? Effect.flatten(QueryTransport) : Effect.succeed(options.start),
                (start) => answer(request, start)
              )
            ),
            Stream.fromIterable
          )
        )
    }),
    {
      close: () => {
        for (const session of [...sessions.values()]) session.close()
      }
    }
  )
}

/**
 * Builds the provider only after its SDK transport has loaded successfully.
 * An explicit host transport does not need the SDK.
 * @since 1.0.0
 * @private
 */
export const load = (options: Options): Effect.Effect<ReturnType<typeof make>, ModelError> =>
  Effect.map(
    options.start === undefined ? Effect.flatten(QueryTransport) : Effect.succeed(options.start),
    (start) => make({ ...options, start })
  )

/**
 * The claude-code seat's sealed-step view of a request: the request itself,
 * canonical, since no wire body exists outside Claude Code.
 *
 * @category constructors
 * @since 1.0.0
 * @private
 */
export const route = (model: string): FlowEngineLike.RouteResolver => ({
  prepare: (request) =>
    Effect.try({
      try: () => {
        const bodyText = CanonicalJson.stringify(encode(request))
        return {
          routeId: "claude-code",
          protocolId: "claude-code",
          method: "POST" as const,
          url: `claude-code:${model}`,
          publicHeaders: {},
          body: new TextEncoder().encode(bodyText),
          bodyText
        }
      },
      catch: (error) =>
        error instanceof ModelError
          ? error
          : new ModelError({ code: "invalid_request", message: "Model request failed Schema validation" })
    })
})
