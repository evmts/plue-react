import { describe, expect, it } from "vitest"
import { FailureCode, type RunEvent } from "../../src/contract.ts"
import { LOCAL_LIMITS } from "../../src/limits.ts"
import { begin, idle, reduce, type RunState } from "../../src/ui/run.ts"

const id = "run-2"
const asked = begin({ id, prompt: "Total the orders." }, "demo")
const fold = (state: RunState, ...events: ReadonlyArray<RunEvent>) => events.reduce(reduce, state)

const started: RunEvent = { type: "started", id, source: "demo" }
const text = (words: string): RunEvent => ({ type: "text", id, text: words })
const call = (name: string, input = "{}", key = name): RunEvent => ({ type: "call", id, call: key, name, input })
const result = (key: string, output: string, ok = true): RunEvent => ({ type: "result", id, call: key, ok, output })
const done = (output = ""): RunEvent => ({ type: "done", id, output })
const failed = (code: FailureCode): RunEvent => ({ type: "failed", id, code, retryable: false })
const cancelled: RunEvent = { type: "cancelled", id }

const running = fold(asked, started)
const middle: ReadonlyArray<RunEvent> = [started, text("a"), call("read"), result("read", "b"), done("c")]

describe("a run in order", () => {
  it("is running from the press, before the runner answers", () => {
    expect(asked).toEqual({ status: "running", id, source: "demo", prompt: "Total the orders.", started: false, entries: [], failure: null })
    expect(running).toEqual({ ...asked, started: true })
  })

  it("keeps what the agent said and did in the order it came", () => {
    const state = fold(running, text("I'll "), text("look."), call("read", "{\"path\":\"a\"}"), result("read", "one"), text("One."), done("One."))
    expect(state.status).toBe("done")
    expect(state.failure).toBeNull()
    expect(state.entries).toEqual([
      { kind: "text", text: "I'll look." },
      { kind: "call", call: "read", name: "read", input: "{\"path\":\"a\"}", result: { ok: true, output: "one" } },
      { kind: "text", text: "One." }
    ])
  })

  it("gives each result to its own call when calls overlap", () => {
    const state = fold(running, call("a"), call("b"), result("b", "second", false), result("a", "first"))
    expect(state.entries).toMatchObject([
      { call: "a", result: { ok: true, output: "first" } },
      { call: "b", result: { ok: false, output: "second" } }
    ])
  })

  it("lets an agent refine a call in place, and keeps its result", () => {
    const state = fold(running, call("read", "", "1"), text("…"), result("1", "part"), call("read a.md", "{\"path\":\"a.md\"}", "1"), result("1", "all"))
    expect(state.entries).toEqual([
      { kind: "call", call: "1", name: "read a.md", input: "{\"path\":\"a.md\"}", result: { ok: true, output: "all" } },
      { kind: "text", text: "…" }
    ])
    expect(fold(running, call("read"), result("read", "part"), call("read", "{}")).entries).toMatchObject([{ result: { output: "part" } }])
  })

  it("never changes a state it already gave out", () => {
    const before = fold(running, text("a"), call("read"))
    const copy = structuredClone(before)
    fold(before, text("b"), result("read", "c"), done("d"))
    expect(before).toEqual(copy)
  })
})

describe("the answer", () => {
  it("is not said twice when the runner streamed it", () => {
    expect(fold(running, text("It is "), text("Friday.\n"), done("It is Friday.")).entries).toEqual([{ kind: "text", text: "It is Friday.\n" }])
    expect(fold(running, text("It "), call("read"), text("is Friday."), done("It is Friday.")).entries).toHaveLength(3)
  })

  it("is added when the runner gives it only at the end", () => {
    expect(fold(running, text("Reading."), done("{\"day\":\"Friday\"}")).entries).toEqual([
      { kind: "text", text: "Reading." },
      { kind: "output", text: "{\"day\":\"Friday\"}" }
    ])
    expect(fold(running, done("Friday")).entries).toEqual([{ kind: "output", text: "Friday" }])
  })

  it("may be empty", () => {
    expect(fold(running, done(" \n"))).toEqual({ ...running, status: "done" })
  })
})

describe("the end", () => {
  it.each(FailureCode.literals)("keeps the code %s", (code) => {
    expect(fold(running, text("a"), failed(code))).toEqual({ ...running, status: "failed", failure: code, entries: [{ kind: "text", text: "a" }] })
  })

  it("may come before the start: a runner can refuse, and a visitor can stop, at once", () => {
    expect(fold(asked, failed("limit_input"))).toMatchObject({ status: "failed", failure: "limit_input" })
    expect(fold(asked, cancelled)).toMatchObject({ status: "cancelled", failure: null })
  })

  it("comes once: nothing after it counts, whichever end came first", () => {
    for (const end of [done("x"), failed("agent_failed"), cancelled]) {
      const over = fold(running, end)
      for (const late of [...middle, failed("limit_time"), cancelled]) expect(reduce(over, late)).toBe(over)
    }
  })

  it("belongs to whoever got there first when the visitor stops a run as it finishes", () => {
    expect(fold(running, text("a"), cancelled, done("a")).status).toBe("cancelled")
    expect(fold(running, text("a"), done("a"), cancelled).status).toBe("done")
    expect(fold(running, cancelled, failed("bridge_lost"))).toMatchObject({ status: "cancelled", failure: null })
    expect(fold(running, failed("bridge_lost"), cancelled)).toMatchObject({ status: "failed", failure: "bridge_lost" })
  })
})

describe("another run's events", () => {
  it.each([...middle, failed("limit_time"), cancelled].map((event) => [event.type, event] as const))("ignores a late %s", (_, event) => {
    const late = { ...event, id: "run-1" }
    expect(reduce(asked, late)).toBe(asked)
    expect(reduce(running, late)).toBe(running)
  })

  it("ignores everything while there is no run", () => {
    for (const event of middle) expect(reduce(idle, event)).toBe(idle)
  })
})

describe("events out of order", () => {
  it.each(middle.slice(1).map((event) => [event.type, event] as const))("ends a run whose first event is %s", (_, event) => {
    expect(reduce(asked, event)).toEqual({ ...asked, status: "failed", failure: "protocol" })
  })

  it("ends a run that starts twice, or as another source", () => {
    expect(fold(running, text("a"), started)).toMatchObject({ status: "failed", failure: "protocol", entries: [{ text: "a" }] })
    expect(reduce(asked, { ...started, source: "local" })).toMatchObject({ status: "failed", failure: "protocol", started: false })
  })

  it("ends a run with a result for a call nobody made", () => {
    expect(fold(running, call("a"), result("b", "x"))).toMatchObject({ status: "failed", failure: "protocol", entries: [{ call: "a", result: null }] })
  })
})

describe("large output", () => {
  it("keeps every character of a run at its output limit, in small pieces", () => {
    const piece = "0123456789abcde\n"
    let state = running
    for (let index = 0; index < LOCAL_LIMITS.outputBytes / piece.length; index++) state = reduce(state, text(piece))
    expect(state.entries).toHaveLength(1)
    expect(state.entries[0]).toEqual({ kind: "text", text: piece.repeat(LOCAL_LIMITS.outputBytes / piece.length) })
  })

  it("keeps as many calls as a run may make", () => {
    let state = running
    for (let index = 0; index < LOCAL_LIMITS.steps; index++) state = fold(state, call("read", String(index), String(index)), result(String(index), "x"))
    expect(state.entries).toHaveLength(LOCAL_LIMITS.steps)
    expect(state.entries.at(-1)).toMatchObject({ input: String(LOCAL_LIMITS.steps - 1), result: { output: "x" } })
  })
})
