/** The same agent on both sides, so the only right answers are SHIP and UNDECIDED. */
import { agent, draw } from "./fake.ts"
import { comparison as changed } from "./better-tone.ts"

const behave = (id: string) => agent((name, nth) => draw(id, name, nth) < (/screenshot|timezone/.test(name) ? 0.6 : 0.99) ? "right" : "wrong")

export const comparison = { ...changed, next: { id: "prompt-v1-again", executor: behave("again") }, old: { id: "prompt-v1", executor: behave("v1") } }
