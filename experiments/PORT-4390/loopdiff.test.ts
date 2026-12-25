import { afterAll, beforeAll, expect, test } from "bun:test"
import { join } from "node:path"
import { documented, harmless } from "./known.ts"
import { findings, Loop, Pair, shrink, sweep } from "./loopdiff.ts"
import { faults } from "./mutate.ts"
import { apply, type Edit } from "./overlay.ts"
import { fromJournal, generate, plainHost, recorded, type Scenario, smaller } from "./scenario.ts"
import { compare, isBehaviour, type Trace } from "./trace.ts"

const base = process.env["SMITHERS_BASE"]!
const fixtures = join(base, "packages/smithers/agent/harness/test/fixtures/r97Journals.json")
/** `LOOP_FAULT=<id from known.ts>` seeds that fault under the version the tests take for unchanged. */
const seeded = documented(base).filter((change) => change.id === process.env["LOOP_FAULT"]).map((change) => change.edit)
const edit = (id: string): ReadonlyArray<Edit> => [...documented(base), ...harmless(base)].filter((change) => change.id === id).map((change) => change.edit)

let loop: Loop
beforeAll(() => { loop = new Loop(base, seeded) })
afterAll(() => loop.stop())
const against = async <A>(id: string, use: (pair: Pair) => Promise<A>): Promise<A> => {
  const pair = new Pair({ root: base }, { root: base, edits: edit(id) }, 1)
  try { return await use(pair) } finally { pair.stop() }
}

/** Reproduce, fix, check again, answer: the shape a good run has. */
const good: Scenario = {
  id: "good", entry: "agent", task: "Fix the cart total.", host: { ...plainHost, observes: true },
  turns: [
    { fences: [[{ op: "call", flow: "bash", input: { command: "pytest tests" }, check: true }]] },
    { fences: [[{ op: "call", flow: "edit", input: { path: "src/cart.py", text: "mkfix" } }, { op: "call", flow: "bash", input: { command: "pytest tests" }, check: true }]] },
    { fences: [[{ op: "done", text: "Fixed the total; pytest tests passes." }]] }
  ]
}

test("a seed is a run: the same one gives the same scenario, another one another", () => {
  expect(generate(7)).toEqual(generate(7))
  expect(generate(7)).not.toEqual({ ...generate(8), id: "gen-7" })
})

test("the loop does what the script says: the calls, the answer, and the check it saw pass", async () => {
  const trace = await loop.run(good)
  expect(trace.outcome).toEqual({ answer: "Fixed the total; pytest tests passes." })
  expect(trace.calls).toEqual([
    `bash {"command":"pytest tests"} -> exit 1`, `edit {"path":"src/cart.py","text":"mkfix"} -> exit -`, `bash {"command":"pytest tests"} -> exit 0`
  ])
  expect(trace.prompts.length).toBe(3)
  expect(trace.steps.map((step) => step.tag)).toContain("sufficiency-observed")
}, 60_000)

/** A search that finds nothing exits 1; the run then reads the same file and answers. */
const searches = (isCheck: boolean): Scenario => ({
  ...good, turns: [
    { fences: [[{ op: "call", flow: "bash", input: { command: "grep -n total src/cart.py" }, check: isCheck }, { op: "call", flow: "bash", input: { command: "cat src/cart.py" } }]] },
    { fences: [[{ op: "done", text: "Nothing to rename." }]] }
  ]
})

test("a finished answer is not held for a search that found nothing (#3994)", async () => {
  const trace = await loop.run(searches(false))
  expect(trace.outcome).toEqual({ answer: "Nothing to rename." })
  expect(trace.steps.map((step) => step.tag)).not.toContain("unresolved-demanded")
}, 60_000)

test("the same command does hold the answer when the run declared it as its check", async () => {
  const trace = await loop.run(searches(true))
  expect(trace.steps.map((step) => step.tag)).toContain("unresolved-demanded")
}, 60_000)

test("a version compared with itself shows nothing, down to the last byte of every prompt", async () => {
  await against("none", async (pair) => {
    const scenarios = [...Array.from({ length: 12 }, (_, index) => generate(index + 500)), ...recorded(fixtures).slice(0, 4)]
    const [old, now] = await Promise.all([sweep(pair.old, scenarios), sweep(pair.now, scenarios)])
    expect(old.filter((trace) => trace.crashed !== undefined)).toEqual([])
    expect(old.flatMap((trace, index) => compare(trace, now[index]!))).toEqual([])
  })
}, 120_000)

test("a seeded incident is found and shrinks to a run a person can read", async () => {
  await against("any-check-holds", async (pair) => {
    const scenarios = Array.from({ length: 12 }, (_, index) => generate(index + 60))
    const shared = await pair.shared()
    const [old, now] = await Promise.all([sweep(pair.old, scenarios), sweep(pair.now, scenarios)])
    const { found } = findings(scenarios, old, now, shared)
    const finding = found.find((one) => isBehaviour(one.kind) && one.cause.includes("unresolved-demanded new"))
    expect(finding).toBeDefined()
    const { scenario } = await shrink(pair, finding!, shared)
    const size = (one: Scenario): number => one.turns.reduce((sum, turn) => sum + ("fences" in turn ? turn.fences.flat().length : 1), 0)
    expect(size(scenario)).toBeLessThanOrEqual(4)
    const [before, after] = await Promise.all([pair.old[0]!.run(scenario), pair.now[0]!.run(scenario)])
    expect(compare(before, after, shared).map((difference) => difference.cause)).toContain(finding!.cause)
  })
}, 300_000)

test("another wording is listed and is not a behaviour change", async () => {
  await against("raise-sentence", async (pair) => {
    const throws: Scenario = { ...good, turns: [{ fences: [[{ op: "throw", text: "boom" }]] }] }
    const kinds = compare(await pair.old[0]!.run(throws), await pair.now[0]!.run(throws)).map((difference) => difference.kind)
    expect(kinds).toEqual(["wording"])
  })
}, 60_000)

test("a run read back out of the journal rows its host wrote replays to the same calls, controls and answer", async () => {
  for (const scenario of [good, generate(2), generate(11), generate(18)]) {
    const { raw, ...first } = await loop.run(scenario, true)
    const replayed = await loop.run(fromJournal(scenario.id, scenario.task, scenario.host, raw.journal))
    expect(replayed.outcome).toEqual(first.outcome)
    expect(replayed.calls).toEqual(first.calls)
    expect(replayed.steps.map((step) => step.tag)).toEqual(first.steps.map((step) => step.tag))
  }
}, 120_000)

test("recorded runs replay every call they recorded, unless this loop lets them answer sooner", async () => {
  let whole = 0
  for (const scenario of recorded(fixtures).slice(0, 10)) {
    const trace = await loop.run(scenario)
    const isWhole = trace.steps.filter((step) => step.tag === "cell-call-settled").length === scenario.tape!.answers.length
    if (isWhole) whole++
    else expect(trace.prompts.length).toBeLessThan(scenario.turns.length)
  }
  expect(whole).toBeGreaterThanOrEqual(8)
}, 60_000)

test("every smaller run is smaller", () => {
  const size = (scenario: Scenario): number => JSON.stringify([scenario.turns, scenario.host]).length
  const scenario = generate(18)
  const candidates = [...smaller(scenario)]
  expect(candidates.length).toBeGreaterThan(5)
  for (const candidate of candidates) expect(JSON.stringify(candidate)).not.toBe(JSON.stringify(scenario))
  expect(candidates.filter((candidate) => size(candidate) > size(scenario) + 12)).toEqual([])
})

const trace = (change: Partial<Trace>): Trace => ({
  id: "t", outcome: { answer: "yes" }, calls: ["read"], steps: [{ tag: "resolved", facts: { frame: 1 } }],
  prompts: [{ added: 3, marks: { mk1: 1 }, chars: 1000, kept: 1, system: "s", systemChars: 100, text: "a", lines: "a" }], ...change
})
const prompt = trace({}).prompts[0]!

test("each kind of change is told apart", () => {
  const kind = (change: Partial<Trace>): string | undefined => compare(trace({}), trace(change))[0]?.kind
  expect(kind({})).toBeUndefined()
  expect(kind({ outcome: { failure: "HarnessError:read_only_cap" } })).toBe("answer")
  expect(kind({ calls: ["read", "read"] })).toBe("work")
  expect(kind({ steps: [] })).toBe("control")
  expect(kind({ prompts: [{ ...prompt, marks: {}, text: "b" }] })).toBe("told")
  expect(kind({ prompts: [{ ...prompt, text: "b" }] })).toBe("told")
  expect(kind({ prompts: [{ ...prompt, chars: 2000, text: "b", lines: "b" }] })).toBe("bill")
  expect(kind({ prompts: [{ ...prompt, system: "other" }] })).toBe("teaching")
  expect(kind({ prompts: [{ ...prompt, chars: 1010, text: "b", lines: "b" }] })).toBe("wording")
  expect(kind({ crashed: "gone" } as Partial<Trace>)).toBe("answer")
})

test("an edit that no longer applies, or applies twice, stops the run", () => {
  expect(() => apply("a b", { file: "f", find: "c", replace: "d" })).toThrow("exactly once")
  expect(() => apply("a a", { file: "f", find: "a", replace: "d" })).toThrow("exactly once")
  expect(apply("a b", { file: "f", find: "a", replace: "$&" })).toBe("$& b")
})

test("seeded faults are drawn by seed, and each names one place", () => {
  expect(faults(base, 3, 20)).toEqual(faults(base, 3, 20))
  expect(faults(base, 3, 20).map((fault) => fault.id)).not.toEqual(faults(base, 4, 20).map((fault) => fault.id))
})
