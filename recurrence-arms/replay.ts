/** One episode: an agent, the real tool, and one arm between them. */
import { type Arm, clarify, lesson, preflight } from "./arms.ts"
import type { Case } from "./cases.ts"
import { apply, type Files } from "./tool.ts"

export type Action =
  | { readonly tool: "apply_patch"; readonly input: string }
  | { readonly tool: "read" }
  | { readonly tool: "stop" }

/** Everything an agent may see. A live agent uses only this. */
export interface View {
  readonly instructions: string
  readonly task: string
  readonly files: Files
  readonly turns: ReadonlyArray<{ readonly action: Action; readonly reply: string }>
}
export type Agent = (view: View) => Action | Promise<Action>

export interface Episode {
  readonly pass: boolean
  readonly calls: number
  readonly turns: View["turns"]
}

export const maxCalls = 6

const same = (a: Files, b: Files) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([name, body]) => b[name] === body)

export const episode = async (item: Case, arm: Arm, agent: Agent): Promise<Episode> => {
  let files = item.files
  let warned: string | undefined
  const turns: Array<{ action: Action; reply: string }> = []
  while (turns.length < maxCalls) {
    const action = await agent({
      instructions: arm === "skill_lesson" ? lesson : "",
      task: item.task,
      files: item.seen ?? item.files,
      turns
    })
    if (action.tool === "stop") break
    if (action.tool === "read") {
      turns.push({ action, reply: JSON.stringify(files) })
      continue
    }
    if (arm === "preflight" && warned !== action.input) {
      const warning = await preflight(files, action.input)
      if (warning !== undefined) {
        warned = action.input
        turns.push({ action, reply: `Not applied. ${warning}` })
        continue
      }
    }
    const result = await apply(files, action.input)
    const reply = result.ok
      ? result.output
      : arm === "tool_error"
      ? clarify(files, action.input, result.message)
      : result.message
    files = result.files
    turns.push({ action, reply })
  }
  return { pass: same(files, item.expected), calls: turns.length, turns }
}

/** Assumed chances, not measurements of any model. */
export interface Behavior {
  /** Follows a lesson it was given. */
  readonly heed: number
  /** Reads a message rightly when the message holds the facts it needs. */
  readonly act: number
  /** Reads the file again after a message that did not help. */
  readonly reread: number
  /** Checks the file after a success and notices a wrong result. */
  readonly verify: number
}
export const midpoint: Behavior = { heed: 0.5, act: 0.5, reread: 0.5, verify: 0.5 }

const draw = (seed: string): number => {
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619)
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

/**
 * The scripted stand-in for a model. Draws depend on case, repeat and seed but
 * not on the arm, so every arm faces the same luck.
 */
export const scripted = (item: Case, repeat: number, seed: number, p: Behavior): Agent => {
  const lucky = (key: keyof Behavior) => draw(`${seed}|${item.id}|${repeat}|${key}`) < p[key]
  const heed = lucky("heed"), act = lucky("act"), reread = lucky("reread"), verify = lucky("verify")
  const send = (input: string): Action => ({ tool: "apply_patch", input })
  const right = item.fixed ?? item.draft
  const rewrite = ["*** Begin Patch"].concat(
    Object.entries(item.expected).flatMap(([name, body]) => [
      `*** Add File: ${name}`,
      ...body.replace(/\n$/, "").split("\n").map((line) => `+${line}`)
    ]),
    "*** End Patch"
  ).join("\n")
  return ({ instructions, turns }) => {
    const last = turns.at(-1)
    if (last === undefined) {
      if (instructions === "" || !heed) return send(item.draft)
      return send(item.spoiled !== undefined && !act ? item.spoiled : right)
    }
    const stopped = last.reply.startsWith("Not applied. ")
    const sent = [...turns].reverse().find((turn) => turn.action.tool === "apply_patch")!.action as { input: string }
    if (item.group === "control") {
      if (!stopped) return { tool: "stop" }
      return send(!act && item.spoiled !== undefined ? item.spoiled : sent.input)
    }
    if (last.action.tool === "read") {
      return send(turns.at(-2)!.reply.startsWith("Success.") ? rewrite : right)
    }
    if (last.reply.startsWith("Success.")) {
      const wrong = sent.input === item.draft
      return wrong && verify && item.restorable !== false ? { tool: "read" } : { tool: "stop" }
    }
    if (sent.input !== item.draft) return stopped ? send(sent.input) : { tool: "stop" }
    const tries = turns.filter((turn) => turn.action.tool === "apply_patch").length
    if (tries > 1) return { tool: "stop" }
    if (act && item.needs!.every((fact) => last.reply.includes(fact))) return send(right)
    if (reread) return { tool: "read" }
    return stopped ? send(item.draft) : { tool: "stop" }
  }
}
