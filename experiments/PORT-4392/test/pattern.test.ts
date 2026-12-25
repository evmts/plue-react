import assert from "node:assert/strict"
import { test } from "node:test"
import { Contract, LinearRegex } from "../src/base.ts"
import { compile, satisfies } from "../src/pattern.ts"
import { random } from "./support.ts"

/** The original engine over the original's own line rules. */
const reference = (pattern: string, insensitive: boolean, text: string): ReadonlyArray<number> => {
  const engine = LinearRegex.compile(pattern, insensitive)
  const lines = text.split("\n")
  const last = lines.pop()!
  const rows = lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line)
  if (last !== "") rows.push(last)
  return rows.flatMap((row, index) =>
    row.split("\r").some((segment) => {
      const run = engine.test(segment)
      for (;;) {
        const step = run.next()
        if (step.done === true) return step.value
      }
    })
      ? [index + 1]
      : []
  )
}
const subject = (pattern: string, insensitive: boolean, text: string): ReadonlyArray<number> => {
  const found: Array<number> = []
  compile(pattern, { fixed: false, insensitive }).lines(text, (line) => found.push(line) > 0)
  return found
}

const pick = <A>(next: () => number, from: ReadonlyArray<A>): A => from[Math.floor(next() * from.length)]!
const generate = (next: () => number, depth: number): string => {
  const branches = Array.from({ length: next() < 0.2 ? 2 : 1 }, () =>
    Array.from({ length: 1 + Math.floor(next() * 4) }, () => {
      const roll = next()
      if (roll < 0.08) return pick(next, ["^", "$"])
      const unit = roll < 0.25 && depth > 0
        ? `(${generate(next, depth - 1)})`
        : pick(next, ["a", "b", "k", "s", "ab", ".", "[ab]", "[^a]", "[a-c]", "\\.", "\\$", "K", " "])
      return unit + (next() < 0.35 ? pick(next, ["*", "+", "?", "{2}", "{1,3}", "{0,2}", "*?", "{2,}"]) : "")
    }).join(""))
  return branches.join("|")
}

test("agrees with the original engine on generated patterns and text", () => {
  const next = random(4392)
  const plain = ["a", "b", "c", "k", "s", "K", "S", ".", "$", " ", "\n", "\n", "\r", "\r\n"]
  const alphabet = [...plain, "é", "😀", "\u212a", "\u017f"]
  let checked = 0
  let matched = 0
  for (let round = 0; round < 6_000; round++) {
    const pattern = generate(next, 2)
    if (Contract.validatePattern(pattern, false) !== undefined) continue
    const text = Array.from({ length: Math.floor(next() * 40) }, () => pick(next, alphabet)).join("")
    const insensitive = next() < 0.4
    const expected = reference(pattern, insensitive, text)
    assert.deepEqual(subject(pattern, insensitive, text), expected, JSON.stringify({ pattern, insensitive, text }))
    checked++
    if (expected.length > 0) matched++
    // What the pattern is said to need must be in every text it matches.
    if (expected.length > 0 && !insensitive) {
      const { need } = compile(pattern, { fixed: false, insensitive })
      assert.ok(satisfies(need, (part) => text.includes(part)), JSON.stringify({ pattern, text, need }))
    }
  }
  assert.ok(checked > 4_000 && matched > 1_000, `${checked} checked, ${matched} matched`)
})

test("agrees on literals, which take another path", () => {
  const next = random(7)
  for (let round = 0; round < 2_000; round++) {
    const length = 1 + Math.floor(next() * 3)
    const literal = Array.from({ length }, () => pick(next, ["a", "b", ".", "(", "\\", "$"])).join("")
    const text = Array.from({ length: 30 }, () => pick(next, ["a", "b", ".", "(", "\\", "$", "\n", "\r\n"])).join("")
    const found: Array<number> = []
    compile(literal, { fixed: true, insensitive: false }).lines(text, (line) => found.push(line) > 0)
    const escaped = literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    assert.deepEqual(found, reference(escaped, false, text), JSON.stringify({ literal, text }))
  }
})

test("names what a match needs", () => {
  const need = (pattern: string) => compile(pattern, { fixed: false, insensitive: false }).need
  assert.deepEqual(need("validatePattern"), { kind: "text", text: "validatePattern" })
  assert.deepEqual(need("[0-9]+px"), { kind: "text", text: "px" })
  assert.deepEqual(need("[a-z]+"), { kind: "any" })
  assert.deepEqual(need("a*|b"), { kind: "any" })
  assert.deepEqual(need("colou?r"), {
    kind: "one",
    needs: [{ kind: "text", text: "colour" }, { kind: "text", text: "color" }]
  })
})

test("work stays linear where a backtracking engine explodes", () => {
  const text = `${"a".repeat(200_000)}b`
  const started = performance.now()
  assert.deepEqual(subject("(a+)+$", false, text), [])
  assert.deepEqual(subject("(a|aa|aaa)+c", false, text), [])
  assert.ok(performance.now() - started < 2_000)
})

test("survives more states than it keeps", () => {
  // Remembering which of the last 12 characters were `a` takes 2^12 states.
  const next = random(12)
  const text = Array.from({ length: 30_000 }, () => next() < 0.5 ? "a" : "b").join("")
  assert.deepEqual(subject("a.{12}c", false, text), [])
  assert.deepEqual(subject("a.{12}c", false, `${text}a${"b".repeat(12)}c`), [1])
})
