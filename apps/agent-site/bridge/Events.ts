/**
 * An agent's `session/update` stream as the page's run events.
 *
 * Text and tool calls pass; thoughts, plans, usage and the agent's own settings don't. Every string goes through
 * `Transcript.prepare` first, which replaces known secret values and credential shapes, even one written across two
 * chunks, and bounds each update.
 */
import type * as Acp from "@smthrs/agent/Acp"
import * as Transcript from "@smthrs/agent/Transcript"
import type { RunEvent } from "../src/contract.ts"

export type Output = Extract<RunEvent, { type: "text" | "call" | "result" }>

export interface Translator {
  readonly take: (update: Acp.Update) => ReadonlyArray<Output>
  /** What was still held back when the turn ended. */
  readonly end: () => ReadonlyArray<Output>
  /** Tool calls so far. */
  readonly steps: () => number
}

const MAX_NAME = 200

interface Call {
  /** The page's name for the call. The agent's own id stays here. */
  readonly id: string
  name: string
  input: string
  announced: boolean
  settled: boolean
}

type Fields = Readonly<Record<string, unknown>>
const isObject = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value)
const objects = (value: unknown): ReadonlyArray<Fields> => Array.isArray(value) ? value.filter(isObject) : []
const words = (value: unknown): string => typeof value === "string" ? value : ""

/** What a call was asked to do: its raw input, else the files it names. */
const inputOf = (update: Fields): string => {
  const raw = update.rawInput
  if (typeof raw === "string") return raw
  if (isObject(raw) && Object.keys(raw).length > 0 || Array.isArray(raw)) return JSON.stringify(raw)
  return objects(update.locations).map((location) => words(location.path)).filter((path) => path !== "").join("\n")
}

/** What a finished call answered: its text, else its raw output. */
const outputOf = (update: Fields): string => {
  const text = objects(update.content).map((item) => isObject(item.content) ? words(item.content.text) : "")
    .filter((part) => part !== "").join("\n")
  if (text !== "") return text
  const raw = update.rawOutput
  return raw === undefined || raw === null ? "" : typeof raw === "string" ? raw : JSON.stringify(raw)
}

export const make = (id: string, secrets: ReadonlyArray<string>): Translator => {
  const scrub = Transcript.streamScrubber(secrets)
  const calls = new Map<string, Call>()

  const announce = (call: Call): ReadonlyArray<Output> => {
    if (call.announced) return []
    call.announced = true
    return [{ type: "call", id, call: call.id, name: call.name, input: call.input }]
  }
  /** An agent may name a call first and say its input later. The page gets it once, before whatever comes next. */
  const announceAll = () => [...calls.values()].flatMap(announce)

  const onCall = (agentId: string, status: unknown, update: Fields): ReadonlyArray<Output> => {
    const before = calls.has(agentId) ? [] : announceAll()
    const call = calls.get(agentId) ??
      { id: `call-${calls.size + 1}`, name: "Tool", input: "", announced: false, settled: false }
    calls.set(agentId, call)
    if (call.settled) return before
    call.name = words(update.title).slice(0, MAX_NAME) || (call.name === "Tool" && words(update.kind) || call.name)
    call.input = scrub(inputOf(update)) || call.input
    const finished = status === "completed" || status === "failed"
    const announced = finished || status === "in_progress" || call.input !== "" ? announce(call) : []
    if (!finished) return [...before, ...announced]
    call.settled = true
    // A failed call says only that it failed: what the agent wrote about it stays in the agent.
    const ok = status === "completed"
    return [...before, ...announced, { type: "result", id, call: call.id, ok, output: ok ? scrub(outputOf(update)) : "" }]
  }

  const events = (kind: string, update: Fields): ReadonlyArray<Output> =>
    Transcript.prepare(kind, update, scrub).flatMap((prepared) => {
      if (prepared.kind === "agent_message_chunk") {
        const text = isObject(prepared.update.content) ? words(prepared.update.content.text) : ""
        return text === "" ? [] : [...announceAll(), { type: "text" as const, id, text }]
      }
      // The id and status come from the update itself: `prepare` may have cut both from one too large to send.
      return (prepared.kind === "tool_call" || prepared.kind === "tool_call_update") && typeof update.toolCallId === "string"
        ? onCall(update.toolCallId, update.status, prepared.update)
        : []
    })

  return {
    take: (update) => events(update.kind, update.update),
    end: () => [...events(Transcript.KINDS.turn, {}), ...announceAll()],
    steps: () => calls.size
  }
}
