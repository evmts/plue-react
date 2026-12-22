/**
 * Prepare a tool-free question using the provider and model selected for an agent launch.
 *
 * @since 1.0.0-rc.29
 */

/**
 * The model identity, system instructions, history, prompt and context limit available at
 * launch.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export interface LaunchContext {
  readonly provider: string
  readonly modelId: string
  readonly system: ReadonlyArray<string>
  readonly history: ReadonlyArray<{ readonly role: string; readonly content: string }>
  readonly prompt: string
  readonly contextWindowTokens: number
}

/**
 * Counts tokens and dispatches questions to one provider and model. An optional fork can
 * reuse native context.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export interface Adapter {
  readonly fork?: (request: AdapterRequest, signal: AbortSignal) => Promise<AdapterResponse>
  readonly provider: string
  readonly modelId: string
  readonly countTokens: (messages: ReadonlyArray<Record<string, unknown>>) => number
  readonly ask: (request: AdapterRequest, signal: AbortSignal) => Promise<AdapterResponse>
}

/**
 * A question with a context representation, an empty tool list and a reserved output
 * budget.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export interface AdapterRequest {
  readonly provider: string
  readonly modelId: string
  readonly system: string
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: string }>
  readonly tools: readonly []
  readonly maxOutputTokens: number
  readonly representation: "snapshot" | "compacted" | "native"
}

/**
 * The answer and the provider and model that produced it.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export interface AdapterResponse {
  readonly provider: string
  readonly modelId: string
  readonly answer: string
}

/**
 * The question and system message to fit alongside the launch context and reserved output
 * tokens.
 *
 * @category models
 * @since 1.0.0-rc.29
 */
export interface PrepareInput {
  readonly question: string
  readonly context: LaunchContext
  readonly adapter: Adapter
  readonly systemMessage: string
  readonly maxOutputTokens: number
}

import * as MR from "@smthrs/model/ModelRequest"

/**
 * Adapt a model request runner and token counter for tool-free side questions.
 *
 * @category constructors
 * @since 1.0.0-rc.29
 */
export function modelStepAdapter(
  provider: string,
  modelId: string,
  countTokens: Adapter["countTokens"],
  run: (request: MR.ModelRequest, signal: AbortSignal) => Promise<AdapterResponse>
): Adapter {
  return {
    provider,
    modelId,
    countTokens,
    ask(r: AdapterRequest, signal: AbortSignal): Promise<AdapterResponse> {
      const mr = new MR.ModelRequest({
        modelId,
        system: [MR.SystemPart.make({ text: r.system })],
        messages: [MR.Message.user(r.messages[0]!.content)],
        params: new MR.GenerationParams({ maxTokens: r.maxOutputTokens }),
        tools: [],
        toolChoice: "none"
      })
      return run(mr, signal)
    }
  }
}

/**
 * Build a request within the context window. Reject mismatched model identities and
 * budgets too small for the minimal request.
 *
 * @category constructors
 * @since 1.0.0-rc.29
 */
export function prepare(input: PrepareInput): AdapterRequest {
  const { question, context, adapter, systemMessage, maxOutputTokens } = input

  if (!Number.isFinite(context.contextWindowTokens) || context.contextWindowTokens <= 0) {
    throw new Error("contextWindowTokens must be a positive finite number")
  }
  if (!Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) {
    throw new Error("maxOutputTokens must be a positive finite number")
  }

  if (context.provider !== adapter.provider) {
    throw new Error(`Provider mismatch: context ${context.provider} vs adapter ${adapter.provider}`)
  }
  if (context.modelId !== adapter.modelId) {
    throw new Error(`Model mismatch: context ${context.modelId} vs adapter ${adapter.modelId}`)
  }

  const historyItems: ReadonlyArray<{ readonly role: string; readonly content: string }> = context.history.map((h) =>
    Object.freeze({ role: h.role, content: h.content })
  )

  const innerContext = Object.freeze({
    system: context.system,
    history: Object.freeze(historyItems),
    prompt: context.prompt
  })

  const innerContextJson = JSON.stringify(innerContext)

  const buildMessages = (ctxJson: string): ReadonlyArray<{ readonly role: string; readonly content: string }> => {
    const msg = Object.freeze({
      role: "user" as const,
      content: question + "\n\n<context>\n" + ctxJson + "\n</context>"
    })
    return Object.freeze([msg])
  }

  const buildRequest = (
    msgs: ReadonlyArray<{ readonly role: string; readonly content: string }>,
    rep: "snapshot" | "compacted" | "native"
  ): AdapterRequest => {
    const req: AdapterRequest = {
      provider: adapter.provider,
      modelId: adapter.modelId,
      system: systemMessage,
      messages: msgs,
      tools: Object.freeze<[]>([]),
      maxOutputTokens,
      representation: rep
    }
    Object.freeze(req)
    return req
  }

  const countFor = (sys: string, msgs: ReadonlyArray<{ readonly role: string; readonly content: string }>): number => {
    const toCount: ReadonlyArray<Record<string, unknown>> = [
      { role: "system", content: sys },
      ...msgs.map((m) => ({ role: m.role, content: m.content }))
    ]
    return adapter.countTokens(toCount)
  }

  // Check if full fits
  const fullMsgs = buildMessages(innerContextJson)
  const fullTokens = countFor(systemMessage, fullMsgs) + maxOutputTokens

  if (!Number.isFinite(fullTokens)) {
    throw new Error("Token count is not finite")
  }

  if (fullTokens <= context.contextWindowTokens) {
    return buildRequest(fullMsgs, adapter.fork ? "native" : "snapshot")
  }

  // Binary search for longest fitting compacted excerpt
  // Use deterministic JSON.stringify({excerpt: head + "…" + tail})
  const makeExcerpt = (len: number): string => {
    const head = Math.ceil(len / 2)
    const tail = len - head
    const headStr = innerContextJson.slice(0, head)
    const tailStr = tail > 0 ? innerContextJson.slice(-tail) : ""
    return JSON.stringify({ excerpt: headStr + "\u2026" + tailStr })
  }

  let lo = 0
  // The complete request already exceeded the input budget.
  let hi = innerContextJson.length - 1
  let best = -1

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const compacted = makeExcerpt(mid)
    const msgs = buildMessages(compacted)
    const tokens = countFor(systemMessage, msgs) + maxOutputTokens
    if (!Number.isFinite(tokens)) {
      throw new Error("Token count is not finite")
    }
    if (tokens <= context.contextWindowTokens) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  if (best < 0) {
    throw new Error("Context window too small for even minimal request")
  }

  const compactedJson = makeExcerpt(best)
  const truncMsgs = buildMessages(compactedJson)
  return buildRequest(truncMsgs, "compacted")
}

/**
 * Dispatch a prepared question with the caller’s abort signal. Check provider and model
 * identity on both the request and the returned answer.
 *
 * @category execution
 * @since 1.0.0-rc.29
 */
export function ask(adapter: Adapter, r: AdapterRequest, signal: AbortSignal): Promise<AdapterResponse> {
  if (r.provider !== adapter.provider) {
    throw new Error(`Provider pin mismatch: ${r.provider} vs ${adapter.provider}`)
  }
  if (r.modelId !== adapter.modelId) {
    throw new Error(`Model pin mismatch: ${r.modelId} vs ${adapter.modelId}`)
  }
  if (r.tools.length !== 0) {
    throw new Error("Tools must be empty")
  }

  if (r.representation === "native" && !adapter.fork) {
    throw new Error("Native representation requires fork on adapter")
  }
  const dispatch = r.representation === "native" && adapter.fork
    ? adapter.fork(r, signal)
    : adapter.ask(r, signal)
  return dispatch.then((response) => {
    if (response.provider !== r.provider) {
      throw new Error(`Response provider mismatch: ${response.provider} vs ${r.provider}`)
    }
    if (response.modelId !== r.modelId) {
      throw new Error(`Response model mismatch: ${response.modelId} vs ${r.modelId}`)
    }
    return response
  })
}
