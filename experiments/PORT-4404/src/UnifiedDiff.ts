/** Line diffs: the Git-format patch `Jj.diff` answers with, and the three-way merge `Jj.revert` needs. */
import { isUtf8 } from "node:buffer"

/** A run of lines replaced: `[aStart, aEnd)` of the old side by `[bStart, bEnd)` of the new one. */
export interface Change {
  readonly aStart: number
  readonly aEnd: number
  readonly bStart: number
  readonly bEnd: number
}

/** Edits past which a minimal script is not worth its cost and the differing middle is replaced whole. */
const EDIT_LIMIT = 1500

export const splitLines = (content: string): Array<string> => content.match(/[^\n]*\n|[^\n]+$/g) ?? []

/** The changed runs between two files: a shortest edit script, found greedily after trimming the common ends. */
export const changes = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): Array<Change> => {
  let head = 0, aEnd = a.length, bEnd = b.length
  while (head < aEnd && head < bEnd && a[head] === b[head]) head++
  while (aEnd > head && bEnd > head && a[aEnd - 1] === b[bEnd - 1]) aEnd--, bEnd--
  const n = aEnd - head, m = bEnd - head
  if (n === 0 && m === 0) return []
  const whole = [{ aStart: head, aEnd, bStart: head, bEnd }]
  if (n === 0 || m === 0) return whole
  const ids = new Map<string, number>()
  const number = (line: string): number => ids.get(line) ?? (ids.set(line, ids.size), ids.size - 1)
  const left = Int32Array.from({ length: n }, (_, i) => number(a[head + i]!))
  const right = Int32Array.from({ length: m }, (_, i) => number(b[head + i]!))
  const limit = Math.min(n + m, EDIT_LIMIT)
  // furthest[k + limit + 1] is the furthest x reached on diagonal k; each round's row is kept to walk back along.
  const furthest = new Int32Array(2 * limit + 3)
  const rounds: Array<Int32Array> = []
  let edits = -1
  for (let d = 0; d <= limit && edits < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      const at = k + limit + 1
      let x = k === -d || (k !== d && furthest[at - 1]! < furthest[at + 1]!) ? furthest[at + 1]! : furthest[at - 1]! + 1
      while (x < n && x - k < m && left[x] === right[x - k]) x++
      furthest[at] = x
      if (x >= n && x - k >= m) {
        edits = d
        break
      }
    }
    rounds.push(furthest.slice(limit + 1 - d, limit + 2 + d))
  }
  if (edits < 0) return whole
  const found: Array<Change> = []
  let x = n, y = m
  for (let d = edits; d > 0; d--) {
    const row = rounds[d - 1]!, at = (k: number): number => Math.abs(k) > d - 1 ? -1 : row[k + d - 1]!
    const k = x - y
    const inserted = k === -d || (k !== d && at(k - 1) < at(k + 1))
    const fromX = at(inserted ? k + 1 : k - 1), fromY = fromX - (inserted ? k + 1 : k - 1)
    const next = found[0]
    const step = {
      aStart: head + fromX,
      aEnd: head + fromX + (inserted ? 0 : 1),
      bStart: head + fromY,
      bEnd: head + fromY + (inserted ? 1 : 0)
    }
    if (next !== undefined && next.aStart === step.aEnd && next.bStart === step.bEnd) {
      found[0] = { ...next, aStart: step.aStart, bStart: step.bStart }
    } else found.unshift(step)
    x = fromX
    y = fromY
  }
  return found
}

const CONTEXT = 3
const lineNumber = (start: number, length: number): number => length === 0 ? start : start + 1

const hunks = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): string => {
  const out: Array<string> = []
  const line = (sigil: string, content: string) =>
    out.push(sigil, content.endsWith("\n") ? content : `${content}\n\\ No newline at end of file\n`)
  const all = changes(a, b)
  for (let first = 0; first < all.length;) {
    let last = first
    while (last + 1 < all.length && all[last + 1]!.aStart - all[last]!.aEnd <= 2 * CONTEXT) last++
    const lead = Math.min(CONTEXT, all[first]!.aStart), tail = Math.min(CONTEXT, a.length - all[last]!.aEnd)
    const aStart = all[first]!.aStart - lead, bStart = all[first]!.bStart - lead
    const aLength = all[last]!.aEnd + tail - aStart, bLength = all[last]!.bEnd + tail - bStart
    out.push(`@@ -${lineNumber(aStart, aLength)},${aLength} +${lineNumber(bStart, bLength)},${bLength} @@\n`)
    let at = aStart
    for (const change of all.slice(first, last + 1)) {
      while (at < change.aStart) line(" ", a[at++]!)
      while (at < change.aEnd) line("-", a[at++]!)
      for (let i = change.bStart; i < change.bEnd; i++) line("+", b[i]!)
    }
    while (at < aStart + aLength) line(" ", a[at++]!)
    first = last + 1
  }
  return out.join("")
}

const ESCAPES: Record<string, string> = {
  "\x07": "\\a", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\v": "\\v", "\f": "\\f", "\r": "\\r",
  "\"": "\\\"", "\\": "\\\\"
}
const octal = (character: string): string =>
  [...Buffer.from(character)].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join("")
/** Quotes a path as Git does, so a file name holding a newline cannot forge a header. */
export const quotePath = (path: string): string =>
  /[\x00-\x1f\x7f-\x9f"\\]/.test(path)
    ? `"${path.replace(/[\x00-\x1f\x7f-\x9f"\\]/g, (character) => ESCAPES[character] ?? octal(character))}"`
    : path

export interface Side {
  readonly mode: string
  readonly oid: string
  readonly content: Buffer
}
const isText = (content: Buffer): boolean => !content.subarray(0, 8000).includes(0) && isUtf8(content)
const abbreviate = (side: Side | undefined): string => (side?.oid ?? "0".repeat(40)).slice(0, 10)

/** One file's section of a Git-format patch. */
export const filePatch = (path: string, before: Side | undefined, after: Side | undefined): string => {
  let out = `diff --git ${quotePath(`a/${path}`)} ${quotePath(`b/${path}`)}\n`
  const index = `index ${abbreviate(before)}..${abbreviate(after)}`
  if (before === undefined) out += `new file mode ${after!.mode}\n${index}\n`
  else if (after === undefined) out += `deleted file mode ${before.mode}\n${index}\n`
  else if (before.mode !== after.mode) {
    out += `old mode ${before.mode}\nnew mode ${after.mode}\n${before.oid === after.oid ? "" : `${index}\n`}`
  } else out += `${index} ${before.mode}\n`
  const old = before?.content ?? Buffer.alloc(0), now = after?.content ?? Buffer.alloc(0)
  if (old.equals(now)) return out
  const from = before === undefined ? "/dev/null" : quotePath(`a/${path}`)
  const to = after === undefined ? "/dev/null" : quotePath(`b/${path}`)
  return isText(old) && isText(now)
    ? `${out}--- ${from}\n+++ ${to}\n${hunks(splitLines(old.toString("utf8")), splitLines(now.toString("utf8")))}`
    : `${out}Binary files ${from} and ${to} differ\n`
}

/** Applies `base` to `theirs` onto `ours`; `undefined` when both sides changed the same lines differently. */
export const merge = (base: Buffer, ours: Buffer, theirs: Buffer): Buffer | undefined => {
  if (![base, ours, theirs].every(isText)) return undefined
  const linesOf = (side: Buffer): Array<string> => splitLines(side.toString("utf8"))
  const o = linesOf(base), a = linesOf(ours), b = linesOf(theirs)
  const mine = changes(o, a), yours = changes(o, b)
  const out: Array<string> = []
  let at = 0
  while (mine.length > 0 || yours.length > 0) {
    const start = Math.min(mine[0]?.aStart ?? Infinity, yours[0]?.aStart ?? Infinity)
    const left: Array<Change> = [], right: Array<Change> = []
    let end = start
    // Changes that touch each other settle together, so an edit beside another never merges silently.
    for (let grew = true; grew;) {
      grew = false
      for (const [queue, taken] of [[mine, left], [yours, right]] as const) {
        while (queue.length > 0 && queue[0]!.aStart <= end) {
          end = Math.max(end, queue[0]!.aEnd)
          taken.push(queue.shift()!)
          grew = true
        }
      }
    }
    const replaced = (side: ReadonlyArray<string>, taken: ReadonlyArray<Change>): string => {
      let text = "", from = start
      for (const change of taken) {
        text += o.slice(from, change.aStart).join("") + side.slice(change.bStart, change.bEnd).join("")
        from = change.aEnd
      }
      return text + o.slice(from, end).join("")
    }
    const one = replaced(a, left), other = replaced(b, right)
    if (left.length > 0 && right.length > 0 && one !== other) return undefined
    out.push(o.slice(at, start).join(""), left.length > 0 ? one : other)
    at = end
  }
  return Buffer.from(out.join("") + o.slice(at).join(""))
}
