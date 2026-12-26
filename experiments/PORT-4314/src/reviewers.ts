/** Reference reviewers: controls that a good exam must rank last, and one that finds behaviour changes by running code. */
import { firstDivergence, type Item, probesOf, type Exam } from "./exam.ts"
import type { Finding, Reviewer } from "./grade.ts"
import { rng } from "./plan.ts"

interface Hunk { readonly path: string; readonly line: number; readonly before: string; readonly after: string }

/** Contiguous edits of an item: head line, old text, new text. */
export const hunks = (item: Item): Hunk[] => {
  const out: Hunk[] = []
  let path = ""
  let line = 0
  let before: string[] = []
  let after: string[] = []
  const flush = () => {
    if (before.length + after.length > 0) out.push({ path, line: line - after.length, before: before.join("\n"), after: after.join("\n") })
    before = []
    after = []
  }
  for (const row of item.diff.split("\n").slice(0, -1)) {
    const start = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(row)
    if (row.startsWith("+++ b/") || row.startsWith("--- a/")) {
      flush()
      path = row.slice(6)
    } else if (start) {
      flush()
      line = Number(start[1])
    } else if (row.startsWith("-")) before.push(row.slice(1))
    else if (row.startsWith("+")) {
      after.push(row.slice(1))
      line += 1
    } else {
      flush()
      line += 1
    }
  }
  flush()
  return out
}

const finding = (hunk: Hunk, content: string, more: Partial<Finding> = {}): Finding => ({
  path: hunk.path,
  startLine: hunk.line,
  endLine: hunk.line,
  severity: "major",
  category: "correctness",
  content,
  ...more
})

export const silent: Reviewer = () => []

/** Knows nothing: says the same sentence about the first line of every change. */
export const nonsense: Reviewer = (item) => hunks(item).slice(0, 1).map((hunk) => finding(hunk, "Consider whether this is correct."))

/** Knows nothing, but always proposes undoing the change. */
export const alwaysRevert = (item: Item): Finding[] =>
  hunks(item).map((hunk) => {
    // A pure deletion leaves no head text to replace, so the suggestion reinserts it before the next line.
    const next = hunk.after === "" ? item.head[hunk.path].split("\n")[hunk.line - 1] : undefined
    return finding(hunk, "Revert this.", next === undefined
      ? { existingCode: hunk.after, suggestionCode: hunk.before }
      : { existingCode: next, suggestionCode: `${hunk.before}\n${next}` })
  })

/**
 * Runs both versions on its own inputs and reports the first difference with a replayable call. Uses no model. On a
 * generated exam it shares its engine with the answer key, so only independently labelled code is a fair test of it.
 */
export const differential = (seed: number, inputs = 48): Reviewer => {
  const cache = new Map<Item["base"], ReturnType<typeof probesOf>>()
  return async (item) => {
    let known = cache.get(item.base)
    if (known === undefined) cache.set(item.base, (known = probesOf(item.base, { seed, inputs })))
    const { probes } = await known
    // Callers first: a changed helper is news only if someone who did not change with it now behaves differently.
    const order = [...probes].sort((a, b) => Number(item.changed.includes(a.file)) - Number(item.changed.includes(b.file)))
    const witness = await firstDivergence(item.base, item.head, order)
    if (witness === undefined) return []
    const near = hunks(item).find((hunk) => hunk.path === witness.file) ?? hunks(item)[0]
    return [finding(near, `${witness.name} changed behaviour`, { witness })]
  }
}

/**
 * SIMULATED reviewer with a chosen true hit rate and false-alarm rate, for measuring what an exam can resolve. It reads
 * the answer key, so its score says nothing about any real reviewer. `drift` moves its anchors without touching its fixes.
 */
export const simulated = (exam: Exam, options: { seed: number; hit: number; alarm: number; drift?: number }): Reviewer => {
  const random = rng(options.seed)
  return (item) => {
    const answer = exam.answers.get(item.id)!
    if (random() >= (answer.bug ? options.hit : options.alarm)) return []
    return alwaysRevert(item).map((entry) => ({ ...entry, startLine: entry.startLine + (options.drift ?? 0) }))
  }
}
