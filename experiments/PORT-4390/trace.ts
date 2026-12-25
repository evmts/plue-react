/**
 * What one run did, reduced to what a person or a bill could notice, and the
 * comparison of two such runs. A run is compared with the same run under
 * another version of the loop, so nothing here says what is right: it says
 * what changed, how much it matters, and where it first shows.
 */
import { sha } from "./scenario.ts"

/** Worst first. `answer` to `bill` are behaviour; a changed default, instruction or phrase is listed but fails nothing by itself. */
export const kinds = ["answer", "work", "control", "told", "bill", "setting", "teaching", "wording"] as const
export type Kind = typeof kinds[number]
export const isBehaviour = (kind: Kind): boolean => kinds.indexOf(kind) < kinds.indexOf("setting")

export interface Prompt {
  /** Non-blank lines this request adds to the one before it. */
  readonly added: number
  /** How often each planted word appears: what the model can still read. */
  readonly marks: { readonly [mark: string]: number }
  readonly chars: number
  /** How much of the previous request is a prefix of this one, which is what a provider cache can reuse. */
  readonly kept: number
  readonly system: string
  readonly systemChars: number
  readonly text: string
  /** The same lines in any order have the same value here. */
  readonly lines: string
}
export interface Step { readonly tag: string; readonly facts: { readonly [key: string]: string | number | boolean } }
export interface Trace {
  readonly id: string
  readonly crashed?: string
  readonly outcome: { readonly answer?: unknown; readonly failure?: string }
  readonly calls: ReadonlyArray<string>
  readonly steps: ReadonlyArray<Step>
  readonly prompts: ReadonlyArray<Prompt>
}
export interface Difference {
  readonly kind: Kind
  /** Differences that share a cause usually share this. */
  readonly cause: string
  readonly detail: string
}

/** Timing, identities and money vary between two runs of one version, or name the text rather than the behaviour. */
const isDuration = /[a-z]Ms$/
const volatile = /millis|time|timing|digest|latency|cost|usage|token|scope|session|identity|^id$|callId|cell$|ref$|request|message|note|summary|text|^eventType$|params/i
/** Read elsewhere in the trace, or written by the background supervisor, whose events race the loop's own. */
const unreported = new Set(["model-requested", "model-delta", "model-settled", "turn-opened", "supervisor-unjudged", "supervisor-settled", "supervisor-memory-failed"])

const facts = (value: unknown, path: string, into: Record<string, string | number | boolean>, depth: number): void => {
  if (typeof value === "number" || typeof value === "boolean") into[path] = value
  else if (typeof value === "string") {
    if (/^[\w@:./-]{1,60}$/.test(value) && !/[0-9a-f]{16}/.test(value)) into[path] = value
  } else if (Array.isArray(value)) {
    into[`${path}#`] = value.length
    if (depth > 0) value.slice(0, 4).forEach((item, index) => facts(item, `${path}.${index}`, into, depth - 1))
  } else if (value !== null && typeof value === "object" && depth > 0) {
    for (const [key, item] of Object.entries(value)) if (!volatile.test(key) && !isDuration.test(key)) facts(item, path === "" ? key : `${path}.${key}`, into, depth - 1)
  }
}

const commonPrefix = (left: string, right: string): number => {
  let low = 0
  let high = Math.min(left.length, right.length)
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (left.startsWith(right.slice(0, middle))) low = middle
    else high = middle - 1
  }
  return low
}

export const project = (ran: {
  readonly id: string
  readonly outcome: Trace["outcome"]
  readonly calls: ReadonlyArray<string>
  readonly events: ReadonlyArray<{ readonly _tag: string }>
  readonly requests: ReadonlyArray<{ readonly system: string; readonly messages: ReadonlyArray<string> }>
}): Trace => {
  const steps = ran.events.filter((event) => !unreported.has(event._tag)).map((event): Step => {
    const into: Record<string, string | number | boolean> = {}
    facts({ ...event }, "", into, 3)
    delete into["_tag"]
    return { tag: event._tag, facts: into }
  })
  const whole = ran.requests.map(({ messages, system }) => `${system}\n${messages.join("\n")}`)
  const prompts = ran.requests.map(({ messages, system }, index): Prompt => {
    const before = ran.requests[index - 1]?.messages ?? []
    let same = 0
    while (same < before.length && before[same] === messages[same]) same++
    const marks: Record<string, number> = {}
    for (const [mark] of whole[index]!.matchAll(/mk[0-9a-z]+/g)) marks[mark] = (marks[mark] ?? 0) + 1
    return {
      added: messages.slice(same).join("\n").split("\n").filter((line) => line.trim() !== "").length,
      marks,
      chars: whole[index]!.length,
      kept: index === 0 ? 1 : Math.round(commonPrefix(whole[index - 1]!, whole[index]!) / whole[index - 1]!.length * 1000) / 1000,
      system: sha(system),
      systemChars: system.length,
      text: sha(messages.join("\u0000")),
      lines: sha(messages.join("\n").split("\n").sort().join("\n"))
    }
  })
  return { id: ran.id, outcome: ran.outcome, calls: ran.calls, steps, prompts }
}

const show = (value: unknown): string => {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "nothing"
  return text.length > 160 ? `${text.slice(0, 157)}...` : text
}
const ended = (trace: Trace): string => trace.outcome.failure ?? `answer ${show(trace.outcome.answer)}`

/**
 * The differences between one scenario's two runs, worst first; none means the
 * runs are the same to the last byte of every prompt. `shared` holds the event
 * kinds both versions can report: a kind only one side has is a vocabulary
 * change, not a behaviour change.
 */
export const compare = (old: Trace, now: Trace, shared?: ReadonlySet<string>): ReadonlyArray<Difference> => {
  const found: Array<Difference> = []
  if (old.crashed !== undefined || now.crashed !== undefined) {
    if (old.crashed !== undefined && now.crashed !== undefined) return []
    return [{ kind: "answer", cause: `crash ${old.crashed === undefined ? "appears" : "gone"}`, detail: old.crashed ?? now.crashed! }]
  }
  if (JSON.stringify(old.outcome) !== JSON.stringify(now.outcome)) {
    const side = (trace: Trace): string => trace.outcome.failure ?? "answers"
    found.push({ kind: "answer", cause: side(old) === side(now) ? "another answer" : `${side(old)} -> ${side(now)}`, detail: `${ended(old)} -> ${ended(now)}` })
  }
  const firstCall = Array.from({ length: Math.max(old.calls.length, now.calls.length) }, (_, index) => index).find((index) => old.calls[index] !== now.calls[index])
  if (firstCall !== undefined) {
    found.push({ kind: "work", cause: old.calls.length === now.calls.length ? "a call changed" : old.calls.length < now.calls.length ? "extra calls" : "missing calls", detail: `call ${firstCall + 1}: ${show(old.calls[firstCall])} -> ${show(now.calls[firstCall])}` })
  }
  if (old.prompts.length !== now.prompts.length) {
    found.push({ kind: "work", cause: old.prompts.length < now.prompts.length ? "extra model calls" : "fewer model calls", detail: `${old.prompts.length} model calls -> ${now.prompts.length}` })
  }
  const known = (trace: Trace): ReadonlyArray<Step> => shared === undefined ? trace.steps : trace.steps.filter((step) => shared.has(step.tag))
  const armed = (trace: Trace): Step["facts"] => trace.steps.find((step) => step.tag === "discipline-armed")?.facts ?? {}
  for (const [key, value] of Object.entries(armed(old))) {
    const next = armed(now)[key]
    if (next !== undefined && next !== value) found.push({ kind: "setting", cause: `${key} ${value} -> ${next}`, detail: `the loop's own default for ${key}` })
  }
  const later = (trace: Trace): ReadonlyArray<Step> => known(trace).filter((step) => step.tag !== "discipline-armed")
  const [before, after] = [later(old), later(now)]
  for (let index = 0; index < Math.max(before.length, after.length); index++) {
    const [left, right] = [before[index], after[index]]
    if (left?.tag !== right?.tag) {
      // Name the control that came or went, not the event it displaced.
      const count = (steps: ReadonlyArray<Step>, tag: string | undefined): number => steps.filter((step) => step.tag === tag).length
      const gone = left !== undefined && count(after, left.tag) < count(before, left.tag)
      found.push({ kind: "control", cause: gone ? `${left.tag} gone` : right !== undefined ? `${right.tag} new` : `${left?.tag} gone`, detail: `step ${index + 1}: ${left?.tag ?? "end"} -> ${right?.tag ?? "end"}` })
      break
    }
    // Only facts both versions report: a new field is not a new behaviour.
    const key = Object.keys(left!.facts).find((name) => name in right!.facts && left!.facts[name] !== right!.facts[name])
    if (key !== undefined) {
      found.push({ kind: "control", cause: `${left!.tag} ${key.replace(/\.\d+/g, "")}`, detail: `step ${index + 1}, ${left!.tag} ${key}: ${left!.facts[key]} -> ${right!.facts[key]}` })
      break
    }
  }
  const both = Math.min(old.prompts.length, now.prompts.length)
  for (let index = 0; index < both; index++) {
    const [left, right] = [old.prompts[index]!, now.prompts[index]!]
    if (left.text === right.text) continue
    const mark = [...new Set([...Object.keys(left.marks), ...Object.keys(right.marks)])].find((name) => (left.marks[name] ?? 0) !== (right.marks[name] ?? 0))
    if (mark !== undefined) {
      const [had, has] = [left.marks[mark] ?? 0, right.marks[mark] ?? 0]
      found.push({ kind: "told", cause: has < had ? "output lost" : "output repeated", detail: `model call ${index + 1}: "${mark}" appears ${had} -> ${has} times` })
    } else if (left.added !== right.added) {
      found.push({ kind: "told", cause: right.added < left.added ? "lines removed" : "lines added", detail: `model call ${index + 1}: ${left.added} new lines -> ${right.added}` })
    } else if (left.lines === right.lines) {
      // A model answers the last thing it read, so the order of the same words is part of what it is told.
      found.push({ kind: "told", cause: "same lines, another order", detail: `model call ${index + 1}` })
    } else continue
    break
  }
  const size = (trace: Trace): number => trace.prompts.slice(0, both).reduce((sum, prompt) => sum + prompt.chars - prompt.systemChars, 0)
  const uncached = Array.from({ length: both }, (_, index) => index).find((index) => Math.abs(old.prompts[index]!.kept - now.prompts[index]!.kept) > 0.02)
  if (uncached !== undefined) {
    found.push({ kind: "bill", cause: now.prompts[uncached]!.kept < old.prompts[uncached]!.kept ? "cached prefix broken" : "cached prefix longer", detail: `model call ${uncached + 1} reuses ${old.prompts[uncached]!.kept * 100}% of the one before -> ${now.prompts[uncached]!.kept * 100}%` })
  } else if (Math.abs(size(now) - size(old)) > 0.05 * size(old)) {
    found.push({ kind: "bill", cause: size(now) > size(old) ? "bigger prompts" : "smaller prompts", detail: `${size(old)} transcript characters -> ${size(now)}` })
  }
  if (both > 0 && old.prompts[0]!.system !== now.prompts[0]!.system) {
    found.push({ kind: "teaching", cause: "system prompt", detail: `${old.prompts[0]!.systemChars} characters -> ${now.prompts[0]!.systemChars}` })
  }
  if (found.length === 0 && old.prompts.some((prompt, index) => prompt.text !== now.prompts[index]!.text)) {
    found.push({ kind: "wording", cause: "same facts, other words", detail: `model call ${old.prompts.findIndex((prompt, index) => prompt.text !== now.prompts[index]!.text) + 1}` })
  }
  // A different ending or call is an effect; the control that came or went first is its cause.
  const control = found.find((difference) => difference.kind === "control")
  return found
    .map((difference) => control !== undefined && (difference.kind === "answer" || difference.kind === "work") ? { ...difference, cause: `${difference.cause}, after ${control.cause}` } : difference)
    .sort((left, right) => kinds.indexOf(left.kind) - kinds.indexOf(right.kind))
}
