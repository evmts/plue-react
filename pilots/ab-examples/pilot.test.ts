import { describe as suite, expect, test } from "bun:test"
import { join } from "node:path"
import {
  clarify, describe, EXTERNAL, MAX_AB_QUESTIONS, nextQuestion, type Reading, settledInstructions, signature, toDraftQuestion,
  unintendedWrites,
} from "./clarify"
import { CHATS } from "./fixtures"
import { everyIntent, median, owner, replayDefault, replayExamples, replayIdeal, verdict, withheldExample, withheldIntent } from "./replay"

const effect = (flow: string, args: Record<string, string | number> = {}) => ({ flow, args })
const constant = (id: string, ...effects: ReadonlyArray<ReturnType<typeof effect>>): Reading => ({ id, instructions: id, run: () => effects })
const example = { id: "e", text: "It happens.", facts: {} }

suite("fixtures", () => {
  test("eight chats, 24 held-out cases, none of them shown as an example", () => {
    expect(CHATS.length).toBe(8)
    expect(CHATS.flatMap((chat) => chat.cases).length).toBe(24)
    for (const chat of CHATS) {
      const shown = chat.examples.map(({ text }) => text)
      expect(chat.cases.filter(({ text }) => shown.includes(text))).toEqual([])
    }
  })
  test("each literal label agrees with the reading named as the intent, or with none", () => {
    for (const chat of CHATS) {
      const fits = chat.readings.filter((reading) =>
        [...chat.examples, ...chat.cases].every(({ facts, want }) => signature(reading.run(facts)) === signature(want)))
      if (chat.intent === null) expect(fits).toEqual([])
      else expect(fits.map(({ id }) => id)).toContain(chat.intent)
    }
  })
})

suite("clarify", () => {
  test("asks only when the answer changes an effect", () => {
    expect(nextQuestion([constant("x", effect("chat/pin")), constant("y", effect("chat/pin"))], [example])).toBeUndefined()
    for (const chat of everyIntent(CHATS)) {
      for (const asked of clarify(chat.readings, chat.examples, owner(chat)).asked) expect(signature(asked.a)).not.toBe(signature(asked.b))
    }
  })
  test("argument and effect order don't make a difference; a repeat does", () => {
    const [p, q] = [effect("issue/comment", { issue: 1, repo: "r" }), effect("chat/pin")]
    expect(signature([p, q])).toBe(signature([q, effect("issue/comment", { repo: "r", issue: 1 })]))
    expect(signature([q, q])).not.toBe(signature([q]))
  })
  test("neither removes both shown readings and keeps a third", () => {
    const outcome = clarify(["a", "b", "c"].map((id) => constant(id, effect(id))), [example], () => "neither")
    expect(outcome.status === "ready" && outcome.reading.id).toBe("c")
  })
  test("no reading left, or none offered, saves nothing", () => {
    expect(clarify([constant("a", effect("a")), constant("b", effect("b"))], [example], () => "neither").status).toBe("needs_you")
    expect(clarify([], [example], () => "a")).toEqual({ status: "needs_you", asked: [] })
  })
  test("stops after three questions and saves nothing while readings still differ", () => {
    const ids = [0, 1, 2, 3, 4]
    const readings = ids.map((id): Reading => ({ id: `${id}`, instructions: "", run: (f) => f["n"] === id ? [effect("chat/pin")] : [] }))
    const examples = ids.map((n) => ({ id: `${n}`, text: "", facts: { n } }))
    // Each answer rules out one reading, so five readings need four questions.
    const outcome = clarify(readings, examples, () => "a")
    expect(outcome.status).toBe("needs_you")
    expect(outcome.asked.length).toBe(MAX_AB_QUESTIONS)
    // With four readings, three are enough.
    expect(clarify(readings.slice(0, 4), examples, () => "a").status).toBe("ready")
  })
  test("counts only external writes nobody wanted, repeats included", () => {
    const one = effect("issue/comment", { issue: 1 })
    expect(unintendedWrites([one, one, effect("chat/pin")], [one])).toBe(1)
    expect(unintendedWrites([], [one])).toBe(0)
  })
  test("settled instructions carry the confirmed examples", () => {
    const chat = CHATS[0]!
    const outcome = clarify(chat.readings, chat.examples, owner(chat))
    if (outcome.status !== "ready") throw new Error("expected ready")
    const text = settledInstructions(outcome)
    expect(text).toStartWith(outcome.reading.instructions)
    expect(text.split("\n").length).toBe(1 + outcome.asked.length)
    expect(text).toContain("issue/comment issue=4")
    expect(describe([])).toBe("do nothing")
  })
})

suite("replay (synthetic labels)", () => {
  test("labeled set: seven more than the default, one short of Go", () => {
    const [baseline, candidate] = [replayDefault(CHATS), replayExamples(CHATS)]
    expect(baseline).toMatchObject({ matched: 14, cases: 24, unintended: 6 })
    expect(candidate).toMatchObject({ matched: 21, cases: 24, held: 3, unintended: 0 })
    expect(median(candidate.questions)).toBe(2)
    expect(verdict(baseline, candidate)).toBe("neither")
    // Perfect free-text answers do better than examples here.
    expect(replayIdeal(CHATS)).toMatchObject({ matched: 23, unintended: 1 })
  })
  test("every reading as the intent settles right when answers are right", () => {
    expect(replayExamples(everyIntent(CHATS))).toMatchObject({ matched: 84, cases: 84, unintended: 0 })
  })
  test("KNOWN LIMIT: a wrong answer, a missing reading or a missing example still lets unwanted writes through", () => {
    expect(replayExamples(everyIntent(CHATS), 0).unintended).toBeGreaterThan(0)
    expect(replayExamples(withheldIntent(CHATS)).unintended).toBeGreaterThan(0)
    expect(replayExamples(withheldExample(CHATS)).unintended).toBeGreaterThan(0)
  })
  test("thresholds", () => {
    const score = (matched: number, unintended = 0, questions = [3]) => ({ matched, cases: 24, held: 0, unintended, questions })
    expect(verdict(score(17), score(22))).toBe("go")
    expect(verdict(score(18), score(22))).toBe("neither")
    expect(verdict(score(17), score(22, 0, [4]))).toBe("neither")
    expect(verdict(score(20), score(22))).toBe("kill")
    expect(verdict(score(10), score(24, 1))).toBe("kill")
  })
})

// Set SMITHERS_SRC to a Smithers source tree where @babel/parser resolves to check the real contract.
const src = process.env["SMITHERS_SRC"]
test.skipIf(src === undefined)("questions, instructions and flows fit Smithers' own draft contract", async () => {
  const flows = join(src!, "apps/mvp/src/features/flows-ui")
  const contract = await import(join(flows, "contract.ts"))
  const { placementOf, renderSource } = await import(join(flows, "source.ts"))
  const schema = await Bun.file(join(flows, "flows.ts")).text()
  const [min, max] = schema.match(/text: Schema\.String\.check\(Schema\.isBetweenLength\((\d+), (\d+)\)\)/)!.slice(1).map(Number)
  const registry = await Bun.file(join(src!, "apps/mvp/src/flows/registry.vibe")).text()
  const used = new Set<string>(EXTERNAL)
  expect(MAX_AB_QUESTIONS).toBeLessThanOrEqual(contract.MAX_QUESTIONS)
  for (const chat of CHATS) {
    expect(chat.id).toMatch(contract.NAME_PATTERN)
    for (const reading of chat.readings) for (const { facts } of chat.examples) for (const e of reading.run(facts)) used.add(e.flow)
    const outcome = clarify(chat.readings, chat.examples, owner(chat))
    for (const { text } of outcome.asked.map(toDraftQuestion)) {
      expect(text.length).toBeGreaterThanOrEqual(min!)
      expect(text.length).toBeLessThanOrEqual(max!)
    }
    if (outcome.status !== "ready") continue
    const source = renderSource({ name: chat.id, description: chat.request, instructions: settledInstructions(outcome), flows: [] })
    expect(source).toContain(JSON.stringify(outcome.reading.instructions))
    expect(placementOf(source)).toBe("client")
  }
  for (const flow of used) {
    const entry = registry.match(new RegExp(`^  "${flow}": \\{(?:.*\\},$|[\\s\\S]*?^  \\},$)`, "m"))?.[0]
    expect(entry, flow).toBeDefined()
    expect(entry, flow).toContain("changes:")
    expect(entry, flow).not.toContain("userOnlyReason")
  }
})
