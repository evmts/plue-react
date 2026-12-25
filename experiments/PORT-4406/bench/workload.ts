/**
 * Synthetic journals, deterministic from a seed and written through the real `SqlJournal`.
 *
 * `agent` follows the record shapes `AgentSession.trace` and the durable engine write today: a turn journals the
 * new messages of its request, the reply, the cell in it, each call with its input and output, what the cell
 * printed, and the engine's own node and attempt records. Digests, call ids and prose are drawn at random, so
 * nothing compresses better than a real run's would for being repeated by the generator.
 *
 * `noise` is the case meant to defeat a compressor: every payload is random base64.
 */

export interface Event {
  readonly at: number
  readonly runId: string
  readonly sourceId: string
  readonly sourceSeq?: number
  readonly eventType: string
  readonly payload: unknown
  readonly meta?: unknown
}

export const random = (seed: number) => {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
  const below = (limit: number): number => Math.floor(next() * limit)
  const pick = <A>(values: ReadonlyArray<A>): A => values[below(values.length)]!
  const hex = (digits: number): string => Array.from({ length: digits }, () => below(16).toString(16)).join("")
  return { next, below, pick, hex, between: (low: number, high: number) => low + below(high - low + 1) }
}

type Random = ReturnType<typeof random>

const vocabulary = (source: Random): ReadonlyArray<string> => {
  const syllables = "ka lo mi ren tas vor el qui dan so pre un ble ter ash gin ow fir cu nel".split(" ")
  return Array.from(
    { length: 6_000 },
    () => Array.from({ length: source.between(1, 4) }, () => source.pick(syllables)).join("")
  )
}

/** Zipf-like: a few words carry most of the text, as in any language. */
const prose = (source: Random, words: ReadonlyArray<string>, count: number): string =>
  Array.from({ length: count }, () => words[Math.floor(words.length ** source.next()) - 1] ?? words[0]!).join(" ")

const code = (source: Random, words: ReadonlyArray<string>, lines: number): string =>
  Array.from({ length: lines }, () =>
    source.pick([
      () => `const ${source.pick(words)} = await ctx.call("read", { path: "src/${source.pick(words)}.ts" })`,
      () =>
        `if (${source.pick(words)}.${source.pick(words)} !== ${source.below(4_000)}) throw new Error("${
          source.pick(words)
        }")`,
      () => `  return ${source.pick(words)}.map((${source.pick(words)}) => ${source.pick(words)}(${source.below(90)}))`,
      () => `// ${prose(source, words, 8)}`
    ])()).join("\n")

export interface AgentOptions {
  readonly seed: number
  readonly runs: number
  readonly turns: number
  readonly startAt?: number
}

export function* agent(options: AgentOptions): Generator<Event> {
  const source = random(options.seed)
  const words = vocabulary(source)
  const host = "synthetic-host-engine"
  let at = options.startAt ?? 1_790_000_000_000
  const wait = (low: number, high: number): number => at += source.between(low, high)
  for (let run = 0; run < options.runs; run++) {
    const runId = `run-${source.hex(8)}-${source.hex(4)}-${source.hex(4)}-${source.hex(4)}-${source.hex(12)}`
    const lineage = { lineageId: `smithers-journal-lineage/v1:["${runId}"]` }
    const observation = {
      createdAtMs: at,
      executionId: runId,
      flowName: "synthetic/agent",
      lineageId: runId,
      parentRunId: null,
      roundOrdinal: 0,
      treeVersion: 1,
      waiting: null
    }
    let trail = 0
    const engine = (eventType: string, producer: string, payload: unknown, meta: unknown = lineage): Event => ({
      at,
      runId,
      sourceId: `${host}${producer}`,
      ...(producer === "" ? {} : { sourceSeq: 0 }),
      eventType,
      payload,
      meta
    })
    const agentEvent = (kind: string, payload: unknown): Event => ({
      at,
      runId,
      sourceId: `agent/${runId}/trace`,
      sourceSeq: trail++,
      eventType: `control.agent.${kind}`,
      payload,
      meta: {}
    })
    for (
      const [decision, status] of [["created", "pending"], ["claimed-and-activated", "running"], ["resumed", "running"]]
    ) {
      wait(2, 20)
      yield engine("flows.engine.run-decision", "", {
        decision,
        executionFact: { baseline: "created", observation: { ...observation, status }, version: 1 },
        owner: {
          hostId: "synthetic-host",
          nonce: `${source.hex(8)}-${source.hex(4)}-${source.hex(4)}-${source.hex(4)}-${source.hex(12)}`,
          pid: 4242
        }
      })
    }
    let printed = prose(source, words, 60)
    let reply = ""
    let systemDigest = source.hex(64)
    for (let frame = 0; frame < options.turns; frame++) {
      const key = source.hex(64)
      const attemptMeta = { cacheKey: key, ...lineage }
      wait(3, 40)
      yield engine("flows.engine.node-scheduled", `/node/frame.${frame}/1`, {
        action: "agent/frame",
        attempt: 1,
        kind: "ActionCall",
        nodeId: `frame.${frame}`
      })
      yield engine("flows.engine.attempt-started", `:attempt:${key}:1:started`, {
        attempt: 1,
        runId,
        stepKeyDigest: key,
        tier: "sealed"
      }, attemptMeta)
      yield agentEvent("turn-opened", { contextDigest: source.hex(64), seat: "synthetic-seat" })
      const messages = [...(reply === "" ? [] : [{ role: "assistant", text: reply }]), { role: "user", text: printed }]
      if (source.below(40) === 0) systemDigest = source.hex(64)
      yield agentEvent("model-requested", {
        attempt: 1,
        frame,
        messages,
        messagesDigest: source.hex(64),
        modelId: "synthetic-model",
        params: { maxOutputTokens: 8_000 },
        paramsDigest: "0".repeat(63) + "1",
        prefixCount: frame * 2,
        prefixDigest: source.hex(64),
        purpose: "frame",
        scope: `${runId}/session`,
        seat: "synthetic-seat",
        systemDigest,
        toolCount: 0
      })
      wait(1_500, 45_000)
      const cell = code(source, words, source.between(4, 30))
      reply = `${prose(source, words, source.between(15, 160))}\n\n${cell}`
      yield agentEvent("model-settled", {
        attempt: 1,
        durationMillis: source.between(1_500, 45_000),
        frame,
        purpose: "frame",
        scope: `${runId}/session`,
        text: reply,
        usage: {
          cachedInputTokens: source.below(90_000),
          inputTokens: source.below(120_000),
          outputTokens: source.below(3_000)
        }
      })
      yield agentEvent("cell-produced", { digest: source.hex(64), language: "typescript", text: cell })
      const outputs: Array<string> = []
      for (let call = source.between(1, 4); call > 0; call--) {
        const callId = `cell-call-v1:${source.hex(64)}`
        const flowName = source.pick(["read", "write", "bash", "search"])
        const path = `src/${source.pick(words)}/${source.pick(words)}.ts`
        yield agentEvent("cell-call-started", { callId, flowName, input: { path, query: prose(source, words, 3) } })
        wait(5, 9_000)
        const value = source.pick([
          () => code(source, words, source.between(2, 60)),
          () => prose(source, words, source.between(3, 90))
        ])()
        outputs.push(value.slice(0, 1_500))
        yield agentEvent("cell-call-settled", {
          callId,
          durationMillis: source.between(5, 9_000),
          flowName,
          outcome: source.below(12) === 0 ? "failure" : "success",
          value
        })
      }
      printed = outputs.join("\n")
      yield agentEvent("cell-printed", { cell: frame, text: printed })
      yield agentEvent("cell-settled", {
        outcome: { _tag: "settled", transition: { _tag: "continue" } },
        work: { calls: outputs.length, kind: "read" }
      })
      if (source.below(3) === 0) {
        yield agentEvent("mutation-observed", { digest: source.hex(40), files: [`src/${source.pick(words)}.ts`] })
      }
      yield {
        at,
        runId,
        sourceId: `${host}/log`,
        eventType: "telemetry.log",
        payload: { level: "Info", message: `frame ${frame} settled`, spans: {}, stepKeyDigest: key },
        meta: {}
      }
      yield engine("flows.engine.attempt-finished", `:attempt:${key}:1:finished`, {
        attempt: 1,
        runId,
        state: "succeeded",
        stepKeyDigest: key
      }, attemptMeta)
      yield engine("flows.engine.node-settled", `/node/frame.${frame}/1/settled`, {
        action: "agent/frame",
        attempts: 1,
        nodeId: `frame.${frame}`,
        outcome: "built",
        result: { bytes: reply.length, preview: reply.slice(0, 400), truncated: true },
        stepKeyDigests: [key]
      })
    }
    wait(5, 60)
    yield engine("flows.engine.run-decision", "", {
      decision: "transitioned",
      executionFact: {
        baseline: "legacy",
        observation: { ...observation, finishedAtMs: at, status: "completed" },
        version: 1
      },
      status: "completed"
    })
    wait(1_000, 900_000)
  }
}

export function* noise(
  options: { readonly seed: number; readonly events: number; readonly bytes: number }
): Generator<Event> {
  const source = random(options.seed)
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  let at = 1_790_000_000_000
  for (let event = 0; event < options.events; event++) {
    at += source.between(1, 5_000)
    const blob = Array.from({ length: options.bytes }, () => alphabet[source.below(64)]).join("")
    yield { at, runId: "run-noise-0001", sourceId: "noise", eventType: "noise.blob", payload: { blob }, meta: {} }
  }
}
