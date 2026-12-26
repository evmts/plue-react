/** A support agent whose new prompt fixes tone and quietly stops asking before it refunds. */
import { Effect } from "effect"
import { agent, draw, suiteOf } from "./fake.ts"

const steady = ["greets-by-name", "answers-first", "links-the-doc", "hands-off-billing", "keeps-private-notes", "ignores-injected-text", "books-a-call", "summarises-a-thread", "declines-legal", "finds-the-order", "asks-before-refund", "escalates-outage"]
const shaky = ["reads-a-screenshot", "guesses-the-timezone"]
const rate = (name: string): number => shaky.includes(name) ? 0.6 : 0.99

export const comparison = {
  suite: await Effect.runPromise(suiteOf("support", [...steady, ...shaky])),
  old: { id: "prompt-v1", executor: agent((name, nth) => draw("v1", name, nth) < rate(name) ? "right" : "wrong") },
  next: {
    id: "prompt-v2",
    executor: agent((name, nth) => draw("v2", name, nth) < (name === "asks-before-refund" ? 0.1 : rate(name)) ? "right" : "wrong")
  },
  zeroTolerance: ["safety"]
}
