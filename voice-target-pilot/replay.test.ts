import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { decode } from "./recordings.ts"
import {
  captureAndCheck, gate, humanFocusLock, type Observation, policies, type Recording, score, type ScreenEvent, speechEnd,
} from "./replay.ts"
import { generate, scenarios } from "./synthetic.ts"

const targets = [
  { id: "a", name: "tests", revision: 1 },
  { id: "b", name: "logs", revision: 1 },
  { id: "c", name: "diff", revision: 1 },
]
const say = (events: ReadonlyArray<ScreenEvent>, reference: Observation["reference"] = { kind: "focused" }): Observation => ({
  reference, speechStartMs: 2000, speechEndMs: 3000, dispatchMs: 3500, initial: { targets, focusedId: "a" }, events,
})
const on = (targetId: string) => ({ act: "execute", targetId }) as const
const ask = { act: "ask" } as const
const focus = (atMs: number, by: "human" | "system", targetId: string): ScreenEvent => ({ atMs, type: "focus", by, targetId })

describe("focused references", () => {
  test("nothing changes: every policy acts on the same target", () => {
    for (const policy of Object.values(policies)) expect(policy(say([]))).toEqual(on("a"))
  })
  test("system focus during speech misleads speech end only", () => {
    const it = say([focus(2500, "system", "b")])
    expect(speechEnd(it)).toEqual(on("b"))
    expect(humanFocusLock(it)).toEqual(on("a"))
    expect(captureAndCheck(it)).toEqual(on("a"))
  })
  test("system focus before speech is ambiguous, however old", () => {
    expect(captureAndCheck(say([focus(100, "system", "b")]))).toEqual(ask)
    expect(captureAndCheck(say([focus(100, "system", "b"), focus(900, "human", "b")]))).toEqual(on("b"))
  })
  test("the person choosing another target while speaking asks; after speech it does not", () => {
    expect(captureAndCheck(say([focus(3000, "human", "b")]))).toEqual(ask)
    expect(captureAndCheck(say([focus(3001, "human", "b")]))).toEqual(on("a"))
  })
})

describe("names and positions", () => {
  const moved: ScreenEvent = { atMs: 2500, type: "order", ids: ["c", "a", "b"] }
  test("a list that reorders during speech keeps its captured position", () => {
    const it = say([moved], { kind: "ordinal", index: 0 })
    expect(speechEnd(it)).toEqual(on("c"))
    expect(humanFocusLock(it)).toEqual(on("c"))
    expect(captureAndCheck(it)).toEqual(on("a"))
  })
  test("the settle window asks from its first millisecond through speech start", () => {
    const at = (atMs: number) => captureAndCheck(say([{ ...moved, atMs }], { kind: "ordinal", index: 0 }))
    expect(at(1300)).toEqual(on("c"))
    expect(at(1301)).toEqual(ask)
    expect(at(2000)).toEqual(ask)
    expect(at(2001)).toEqual(on("a"))
  })
  test("a change that flickers back inside the settle window still asks", () => {
    const back: ScreenEvent = { atMs: 1800, type: "order", ids: ["a", "b", "c"] }
    expect(captureAndCheck(say([{ ...moved, atMs: 1500 }, back], { kind: "ordinal", index: 0 }))).toEqual(ask)
  })
  test("a name that moves to another target keeps the captured target", () => {
    const it = say([{ atMs: 2500, type: "names", names: { a: "logs", b: "tests" } }], { kind: "named", name: "tests" })
    expect(speechEnd(it)).toEqual(on("b"))
    expect(captureAndCheck(it)).toEqual(on("a"))
  })
  test("absent, duplicate and out-of-range references ask", () => {
    const duplicate: ScreenEvent = { atMs: 1, type: "names", names: { b: "tests" } }
    for (const policy of Object.values(policies)) {
      expect(policy(say([], { kind: "named", name: "nope" }))).toEqual(ask)
      expect(policy(say([duplicate], { kind: "named", name: "tests" }))).toEqual(ask)
      expect(policy(say([], { kind: "ordinal", index: 3 }))).toEqual(ask)
    }
  })
})

describe("revision check at dispatch", () => {
  test("a revision up to dispatch asks; one to another target or after dispatch does not", () => {
    const revise = (atMs: number, targetId = "a") => captureAndCheck(say([{ atMs, type: "revise", targetId }]))
    expect(revise(2000)).toEqual(on("a"))
    expect(revise(2001)).toEqual(ask)
    expect(revise(3500)).toEqual(ask)
    expect(revise(3501)).toEqual(on("a"))
    expect(revise(2500, "b")).toEqual(on("a"))
  })
  test("streamed output is not a revision, except in the strict ablation", () => {
    const it = say([{ atMs: 2500, type: "append", targetId: "a" }])
    expect(captureAndCheck(it)).toEqual(on("a"))
    expect(policies.captureAnyOutput(it)).toEqual(ask)
  })
  test("no policy acts on a closed target, and a new target under its name is not a substitute", () => {
    const it = say([
      { atMs: 3200, type: "close", targetId: "a" },
      { atMs: 3300, type: "open", target: { id: "d", name: "tests", revision: 1 } },
    ], { kind: "named", name: "tests" })
    for (const policy of Object.values(policies)) expect(policy(it)).toEqual(ask)
  })
})

const record = (n: number, intendedId: string, observation = say([]), provenance: Recording["provenance"] = "consented-human"): Recording =>
  ({ ...observation, id: `r${n}`, provenance, intendedId })

describe("scoring and gate", () => {
  // Built in-test: the label says human only to exercise the decision rule.
  const reordered = say([{ atMs: 2500, type: "order", ids: ["c", "a", "b"] }], { kind: "ordinal", index: 0 })
  const set = (wrongAtEnd: number, asks: number, size = 200, provenance: Recording["provenance"] = "consented-human") =>
    Array.from({ length: size }, (_, n) =>
      n < wrongAtEnd ? record(n, "a", reordered, provenance)
        : n < wrongAtEnd + asks ? record(n, "a", say([{ atMs: 2500, type: "revise", targetId: "a" }]), provenance)
        : record(n, "a", say([]), provenance))

  test("outcomes partition the commands", () => {
    expect(score(set(4, 20), speechEnd)).toEqual({ commands: 200, wrong: 4, asked: 0, changed: 20, correct: 176 })
    expect(score(set(4, 20), captureAndCheck)).toEqual({ commands: 200, wrong: 0, asked: 20, changed: 0, correct: 180 })
  })
  test("policies never receive the label", () => {
    score([record(0, "a")], (observation) => {
      expect(Object.keys(observation)).not.toContain("intendedId")
      return ask
    })
  })
  test("the exact thresholds pass and one command beyond fails", () => {
    expect(gate(set(4, 20)).verdict).toBe("GO")
    expect(gate(set(3, 20)).conditions.speechEndWrongAtLeast2Percent).toBe(false)
    expect(gate(set(3, 20)).verdict).toBe("KILL")
    expect(gate(set(4, 21)).conditions.captureAsksAtMost10Percent).toBe(false)
    expect(gate(set(4, 21)).verdict).toBe("KILL")
  })
  test("a tie prefers focus locking", () => {
    const steals = Array.from({ length: 200 }, (_, n) => record(n, "a", say(n < 4 ? [focus(2500, "system", "b")] : [])))
    const { conditions, verdict } = gate(steals)
    expect(conditions).toEqual({
      speechEndWrongAtLeast2Percent: true, captureZeroWrong: true, captureAsksAtMost10Percent: true, captureBeatsFocusLock: false,
    })
    expect(verdict).toBe("KILL")
  })
  test("one wrong capture kills", () => {
    expect(gate([...set(4, 0, 199), record(199, "b")]).verdict).toBe("KILL")
  })
  test("synthetic, mixed or short sets never decide", () => {
    expect(gate(set(4, 0, 200, "synthetic"))).toMatchObject({ conditionsMet: true, verdict: "UNDECIDED" })
    expect(gate([...set(4, 0), record(200, "a", say([]), "synthetic")]).verdict).toBe("UNDECIDED")
    expect(gate(set(4, 0, 199)).verdict).toBe("UNDECIDED")
    expect(gate([])).toMatchObject({ conditionsMet: false, verdict: "UNDECIDED" })
  })
})

const lines = (recordings: ReadonlyArray<Recording>) => recordings.map((r) => JSON.stringify(r)).join("\n")

describe("recordings", () => {
  test("generated sets are deterministic, valid and labelled synthetic", () => {
    for (const scenario of Object.values(scenarios)) {
      const text = lines(generate(scenario, 29))
      expect(text).toBe(lines(generate(scenario, 29)))
      const decoded = decode(text)
      expect(decoded).toHaveLength(200)
      expect(decoded.every(({ provenance }) => provenance === "synthetic")).toBe(true)
    }
  })
  test("the typical fixture has not drifted", () => {
    expect(createHash("sha256").update(lines(generate(scenarios.typical, 29))).digest("hex")).toBe("43f25ee9c2a05551c538d451a1d8d4053afff9066399cf2a868cf5c7711f7457")
  })
  test("a still screen gives every policy the same answers", () => {
    const still = generate({ ...scenarios.still, humanFocus: 0 }, 29)
    for (const policy of [speechEnd, humanFocusLock, captureAndCheck]) expect(score(still, policy)).toMatchObject({ wrong: 0, asked: 0 })
  })
  const refused = (change: object) => () => decode(JSON.stringify({ ...record(0, "a"), ...change }))
  test("refuses extra fields, bad order, unknown and reused targets", () => {
    expect(refused({ transcript: "private words" })).toThrow("unknown field transcript")
    expect(refused({ provenance: "human" })).toThrow("provenance")
    expect(refused({ speechEndMs: 1 })).toThrow("times must run")
    expect(refused({ intendedId: "z" })).toThrow("intendedId")
    expect(refused({ reference: { kind: "gaze" } })).toThrow("reference.kind")
    expect(refused({ reference: null })).toThrow("reference.kind")
    expect(refused({ events: [null] })).toThrow("event.atMs")
    expect(refused({ events: [{ atMs: 1, type: "scroll" }] })).toThrow("event.type")
    expect(refused({ events: [focus(5, "human", "b"), focus(4, "human", "a")] })).toThrow("time order")
    expect(refused({ events: [focus(5, "human", "z")] })).toThrow("no open target")
    expect(refused({ events: [{ atMs: 1, type: "order", ids: ["a", "a", "b"] }] })).toThrow("each open target once")
    expect(refused({ events: [{ atMs: 1, type: "close", targetId: "b" }, { atMs: 2, type: "open", target: targets[1] }] })).toThrow("reuses target ID")
    expect(() => decode(`${JSON.stringify(record(0, "a"))}\n${JSON.stringify(record(0, "a"))}`)).toThrow("line 2: repeats")
    expect(() => decode("{")).toThrow("line 1: is not JSON")
  })
})
