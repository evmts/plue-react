import { readVerdict } from "./checks.mjs"

// A typed condition is an ordinary instruction with an ordinary output token.
// Scope checks, duplication, subflows, links and imports need no second path.
const grammar = /^{{([a-zA-Z0-9_-]+)}} (?:verdict is (pass|fail)|score is (at least|below) (100|[1-9]?\d))$/

export function parseCondition(text) {
  const match = grammar.exec(text.trim())
  if (!match) return
  const [, key, verdict, op, score] = match
  return verdict ? { key, pin: "verdict", value: verdict } : { key, pin: "score", op, value: Number(score) }
}

export function formatCondition({ key, pin, op = "at least", value }) {
  const text = "{{" + key + "}} " + (pin === "verdict"
    ? "verdict is " + (value ?? "pass") : "score is " + op + " " + (value ?? 80))
  if (!parseCondition(text)) throw new Error("Choose a verdict of pass or fail, or a whole score from 0 to 100.")
  return text
}

export function meets(condition, values) {
  const result = Object.hasOwn(values, condition.key) ? readVerdict(values[condition.key]) : undefined
  if (!result) throw new Error("The connected evaluation has no verdict.")
  if (condition.pin === "verdict") return result.passed === (condition.value === "pass")
  return condition.op === "below" ? result.score < condition.value : result.score >= condition.value
}

// What a person reads on the canvas in place of the token.
export const conditionLabel = ({ pin, op, value }, name) => pin === "verdict"
  ? name + (value === "pass" ? " passes" : " fails") : `${name} score ${op === "below" ? "<" : "≥"} ${value}`

export const scored =step => step.kind === "eval" || step.kind === "suite"
export const decides = step => step.kind === "repeat" || (step.kind === "branch" && step.lists.length === 2)
