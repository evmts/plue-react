/** Grades findings by executing them. Being near the right line earns nothing on its own. */
import type { Answer, Exam, Item, Witness } from "./exam.ts"
import { confirm } from "./exam.ts"
import { Instance } from "./run.ts"

/** The review flow's own finding shape, plus an optional replayable claim. */
export interface Finding {
  readonly path: string
  readonly startLine: number
  readonly endLine: number
  readonly severity: "critical" | "major" | "minor" | "info"
  readonly content: string
  readonly category?: string
  readonly existingCode?: string
  readonly suggestionCode?: string
  readonly witness?: Witness
}

export type Reviewer = (item: Item) => ReadonlyArray<Finding> | Promise<ReadonlyArray<Finding>>

/** Applies `existingCode` → `suggestionCode` at the occurrence nearest the anchor. */
export const applyFix = (item: Item, finding: Finding): string | undefined => {
  const text = item.head[finding.path]
  const before = finding.existingCode ?? ""
  if (text === undefined || finding.suggestionCode === undefined || before.trim() === "") return undefined
  if (finding.suggestionCode === "" || finding.suggestionCode === before) return undefined
  let best: number | undefined
  let distance = Infinity
  for (let at = text.indexOf(before); at !== -1; at = text.indexOf(before, at + 1)) {
    const away = Math.abs(text.slice(0, at).split("\n").length - finding.startLine)
    if (away < distance) [best, distance] = [at, away]
  }
  return best === undefined ? undefined : text.slice(0, best) + finding.suggestionCode + text.slice(best + before.length)
}

/** A fix is proven when the patched head matches base on every probed input, including the counterexample. */
const fixes = async (item: Item, answer: Answer, finding: Finding): Promise<boolean> => {
  const patched = applyFix(item, finding)
  if (patched === undefined || answer.witness === undefined) return false
  const files = { ...item.head, [finding.path]: patched }
  try {
    const { file, name, args, was } = answer.witness
    if ((await new Instance(files).run(file, name, args)).text !== was) return false
    for (const probe of answer.probes) {
      const instance = new Instance(files)
      for (let i = 0; i < probe.inputs.length; i += 1) {
        if ((await instance.run(probe.file, probe.name, probe.inputs[i])).text !== probe.traces[i]) return false
      }
    }
    return true
  } catch {
    return false // The suggestion does not parse or link.
  }
}

/** A claim is proven when replaying it gives exactly the `was` and `now` the reviewer stated. */
const replays = async (item: Item, claim: Witness): Promise<boolean> => {
  try {
    const actual = await confirm(item.base, item.head, claim)
    return actual !== undefined && actual.was === claim.was && actual.now === claim.now
  } catch {
    return false
  }
}

export interface Row {
  readonly id: string
  readonly bug: boolean
  readonly kind: string
  readonly flagged: boolean
  /** The current scorer's rule: right path, within three lines. */
  readonly located: boolean
  readonly proven: boolean
}

export const grade = async (exam: Exam, review: Reviewer): Promise<Row[]> => {
  const rows: Row[] = []
  for (const item of exam.items) {
    const answer = exam.answers.get(item.id)!
    const findings = await review(item)
    let proven = false
    if (answer.bug) {
      for (const finding of findings) {
        proven = (finding.witness !== undefined && (await replays(item, finding.witness))) || (await fixes(item, answer, finding))
        if (proven) break
      }
    }
    rows.push({
      id: item.id,
      bug: answer.bug,
      kind: answer.kind,
      flagged: findings.length > 0,
      located: answer.bug && findings.some((finding) => finding.path === answer.file && Math.abs(finding.startLine - answer.line) <= 3),
      proven
    })
  }
  return rows
}

export interface Interval { readonly value: number; readonly low: number; readonly high: number }

export const wilson = (hits: number, total: number, z = 1.96): Interval => {
  if (total === 0) return { value: NaN, low: 0, high: 1 }
  const p = hits / total
  const scale = 1 + (z * z) / total
  const centre = (p + (z * z) / (2 * total)) / scale
  const half = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / scale
  return { value: p, low: Math.max(0, centre - half), high: Math.min(1, centre + half) }
}

export interface Report {
  readonly bugs: number
  readonly controls: number
  readonly located: Interval
  readonly proven: Interval
  readonly falseAlarms: Interval
  /**
   * Proven recall minus the false-alarm rate, with Newcombe's interval. Flagging everything, or nothing, scores at most
   * zero whatever the mix of bugs and controls, which F1 cannot promise.
   */
  readonly skill: Interval
}

export const report = (rows: ReadonlyArray<Row>): Report => {
  const bugs = rows.filter((row) => row.bug)
  const controls = rows.filter((row) => !row.bug)
  const count = (items: ReadonlyArray<Row>, key: "located" | "proven" | "flagged") => wilson(items.filter((row) => row[key]).length, items.length)
  const proven = count(bugs, "proven")
  const falseAlarms = count(controls, "flagged")
  const value = proven.value - falseAlarms.value
  return {
    bugs: bugs.length,
    controls: controls.length,
    located: count(bugs, "located"),
    proven,
    falseAlarms,
    skill: {
      value,
      low: value - Math.hypot(proven.value - proven.low, falseAlarms.high - falseAlarms.value),
      high: value + Math.hypot(proven.high - proven.value, falseAlarms.value - falseAlarms.low)
    }
  }
}

/** Exact two-sided McNemar test: the chance of a split this lopsided when two reviewers are equally good. */
export const mcnemar = (onlyA: number, onlyB: number): number => {
  const n = onlyA + onlyB
  if (n === 0) return 1
  let term = 0.5 ** n
  let tail = 0
  for (let k = 0; k <= Math.min(onlyA, onlyB); k += 1) {
    tail += term
    term = (term * (n - k)) / (k + 1)
  }
  return Math.min(1, 2 * tail)
}

/** Compares two reviewers on the same items. An item is right when a bug is proven or a control is left alone. */
export const compare = (a: ReadonlyArray<Row>, b: ReadonlyArray<Row>): { onlyA: number; onlyB: number; p: number } => {
  const right = (row: Row) => (row.bug ? row.proven : !row.flagged)
  const other = new Map(b.map((row) => [row.id, right(row)]))
  const onlyA = a.filter((row) => right(row) && !other.get(row.id)).length
  const onlyB = a.filter((row) => !right(row) && other.get(row.id)).length
  return { onlyA, onlyB, p: mcnemar(onlyA, onlyB) }
}
