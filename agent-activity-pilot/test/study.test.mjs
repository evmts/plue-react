import assert from "node:assert/strict"
import { test } from "node:test"
import { basicPolicy, groupedPolicy, simulate } from "../src/announcer.mjs"
import { quizFor } from "../src/quiz.mjs"
import { decide, PARTICIPANTS, planFor, problemsWith } from "../src/study.mjs"
import { FORMS, makeTrace, TRACE_MS, TRACE_NAMES } from "../src/traces.mjs"

/** Made-up answer files that test the scorer. They are not results. */
const fake = (participant, wrong) => ({
  schema: 1, participant, automated: false, speed: 1, screenReader: "test fixture",
  parts: planFor(participant).map((part) => {
    const answers = {}
    for (const { id, answer, options } of quizFor(part.trace, part.form)) {
      answers[id] = wrong[part.policy]-- > 0 ? options.find((option) => option !== answer) : answer
    }
    return { ...part, answers, focus: [] }
  }),
})
const five = (basic, grouped) => PARTICIPANTS.map((id) => fake(id, { basic, grouped }))

test("five answerable questions a trace, each with its answer among distinct options", () => {
  for (const trace of TRACE_NAMES) for (const form of FORMS) {
    const quiz = quizFor(trace, form)
    assert.equal(quiz.length, 5)
    for (const { options, answer } of quiz) {
      assert.ok(options.includes(answer) && options.length >= 3)
      assert.equal(new Set(options).size, options.length)
    }
  }
})

test("both policies say what the questions ask, so neither is set up to lose", () => {
  for (const trace of TRACE_NAMES) for (const form of FORMS) for (const policy of [basicPolicy(), groupedPolicy()]) {
    const told = simulate(makeTrace(trace, form), policy, TRACE_MS).map(({ text }) => text).join(" ")
    const [first, why, requests, finished, waiting] = quizFor(trace, form)
    assert.ok(told.includes(`${first.answer} failed`))
    assert.ok(told.includes(why.answer))
    assert.equal(told.split("needs you").length - 1, Number(requests.answer))
    assert.match(told, new RegExp(`Done: [^.]*${finished.answer}|${finished.answer} done`))
    assert.ok(told.lastIndexOf(`${waiting.answer} needs you`) > told.lastIndexOf(`${waiting.answer} approved`))
  }
})

test("each person gets every trace with both policies, in different names", () => {
  for (const participant of PARTICIPANTS) {
    const plan = planFor(participant)
    for (const trace of TRACE_NAMES) {
      const [one, two] = plan.filter((part) => part.trace === trace)
      assert.notEqual(one.policy, two.policy)
      assert.notEqual(one.form, two.form)
    }
  }
})

test("no sessions is not a result", () => {
  assert.equal(decide([]).verdict, "NOT_RUN")
  assert.equal(decide(five(4, 0).slice(1)).verdict, "NOT_RUN")
})

test("automated, sped-up, unfinished and repeated sessions don't count", () => {
  const good = fake("P1", { basic: 0, grouped: 0 })
  assert.deepEqual(problemsWith(good), [])
  assert.deepEqual(problemsWith({ ...good, automated: true }), ["driven by automation"])
  assert.deepEqual(problemsWith({ ...good, speed: 60 }), ["not run in real time"])
  assert.deepEqual(problemsWith({ ...good, parts: good.parts.slice(1) }), ["unfinished"])
  assert.deepEqual(problemsWith({ ...good, parts: good.parts.with(0, { ...good.parts[0], answers: {} }) }), ["part 1 has blank answers"])
  assert.throws(() => decide([good, good]), /same participant/)
})

test("go, kill and the ground between", () => {
  assert.equal(decide(five(4, 2)).verdict, "GO") // 11 and 13
  assert.equal(decide(five(3, 2)).verdict, "KILL") // within one answer
  assert.equal(decide(five(6, 3)).verdict, "INCONCLUSIVE") // gains 3, but 12 of 15
  const moved = five(4, 2)
  moved[0].parts.find(({ policy }) => policy === "grouped").focus = [{ cause: "agent" }]
  assert.equal(decide(moved).verdict, "INCONCLUSIVE")
})
