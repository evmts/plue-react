import type { FailureCode, RunEvent, RunSource } from "../contract.ts"

/**
 * One thing a run produced, in the order it came: what the agent said, a call it made, or an answer it hadn't already
 * said. A call's `result` is null until the agent gives one.
 */
export type Entry =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "output"; readonly text: string }
  | {
    readonly kind: "call"
    readonly call: string
    readonly name: string
    readonly input: string
    readonly result: { readonly ok: boolean; readonly output: string } | null
  }

/** What the page knows of its one run, folded from the runner's events. */
export interface RunState {
  readonly status: "idle" | "running" | "done" | "failed" | "cancelled"
  readonly id: string | null
  readonly source: RunSource
  readonly prompt: string | null
  /** True once the runner said `started`. Until then only an end is in order. */
  readonly started: boolean
  readonly entries: ReadonlyArray<Entry>
  readonly failure: FailureCode | null
}

/** No run yet. */
export const idle: RunState = { status: "idle", id: null, source: "demo", prompt: null, started: false, entries: [], failure: null }

/** A run the visitor asked for. It is running from the press, before the runner answers. */
export const begin = (request: { readonly id: string; readonly prompt: string }, source: RunSource): RunState => ({
  ...idle,
  status: "running",
  id: request.id,
  source,
  prompt: request.prompt
})

const fail = (state: RunState, failure: FailureCode): RunState => ({ ...state, status: "failed", failure })

/** `entries` with `entry` in place of the one at `index`, or after them all when there is none there. */
const put = (entries: ReadonlyArray<Entry>, index: number, entry: Entry): ReadonlyArray<Entry> => {
  const next = [...entries]
  next[index === -1 ? entries.length : index] = entry
  return next
}

/**
 * Adds one event to the run.
 *
 * Only the running run listens: an event of another run, or one after the end, returns the same state. An event the
 * contract does not allow at that point ends the run as `protocol`. A repeated `call` or `result` replaces the one
 * before it, because an agent may refine a call it already announced.
 */
export const reduce = (state: RunState, event: RunEvent): RunState => {
  if (state.status !== "running" || event.id !== state.id) return state
  if (event.type === "failed") return fail(state, event.code)
  if (event.type === "cancelled") return { ...state, status: "cancelled" }
  if (event.type === "started") {
    return state.started || event.source !== state.source ? fail(state, "protocol") : { ...state, started: true }
  }
  if (!state.started) return fail(state, "protocol")

  const { entries } = state
  switch (event.type) {
    case "text": {
      const last = entries.at(-1)
      return last?.kind === "text"
        ? { ...state, entries: put(entries, entries.length - 1, { kind: "text", text: last.text + event.text }) }
        : { ...state, entries: [...entries, { kind: "text", text: event.text }] }
    }
    case "call": {
      const index = entries.findIndex((entry) => entry.kind === "call" && entry.call === event.call)
      const known = entries[index]
      const result = known?.kind === "call" ? known.result : null
      return {
        ...state,
        entries: put(entries, index, { kind: "call", call: event.call, name: event.name, input: event.input, result })
      }
    }
    case "result": {
      const index = entries.findIndex((entry) => entry.kind === "call" && entry.call === event.call)
      const known = entries[index]
      if (known?.kind !== "call") return fail(state, "protocol")
      return { ...state, entries: put(entries, index, { ...known, result: { ok: event.ok, output: event.output } }) }
    }
    case "done": {
      const said = entries.map((entry) => entry.kind === "text" ? entry.text : "").join("").trimEnd()
      const known = said.endsWith(event.output.trim())
      return { ...state, status: "done", entries: known ? entries : [...entries, { kind: "output", text: event.output }] }
    }
  }
}
