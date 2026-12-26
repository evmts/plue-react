/** One file's matches, rendered exactly as `PortableSearch` renders them. */
import { type GrepInput, type GrepLine, type GrepMatch, Grouping, PortableSearch, Text } from "./base.ts"
import type { Pattern } from "./pattern.ts"
import { compile, satisfies } from "./pattern.ts"

/** Compiles the pattern a normalized grep names. */
export const patternOf = (input: Pick<GrepInput, "pattern" | "fixedStrings" | "ignoreCase" | "smartCase">): Pattern =>
  compile(input.pattern, {
    fixed: input.fixedStrings,
    insensitive: input.ignoreCase || (input.smartCase && !/[A-Z]/.test(input.pattern))
  })

/** Whether `bytes` lack a text every match needs, which settles the file without decoding it. */
export const cannotMatch = (pattern: Pattern, bytes: Uint8Array): boolean => {
  if (pattern.insensitive) return false
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)
  return !satisfies(pattern.need, (text) => buffer.includes(text))
}

/** Whether the original counts the file as binary: a NUL byte, or a line past its bound. */
export const isBinary = (bytes: Uint8Array, text: () => string): boolean => {
  if (bytes.includes(0)) return true
  if (bytes.length <= PortableSearch.MAX_LINE_UNITS) return false
  const source = text()
  for (let start = 0; start < source.length;) {
    const newline = source.indexOf("\n", start)
    const end = newline < 0 ? source.length : newline
    if (end - start > PortableSearch.MAX_LINE_UNITS) return true
    start = end + 1
  }
  return false
}

const preview = (line: string): string => {
  let units = 0
  let points = 0
  for (const character of line) {
    if (points++ === 500) break
    units += character.length
  }
  return Text.truncateBytes(line.slice(0, units), 500, { keep: "head" }).text
}

export interface FileMatches {
  readonly count: number
  readonly matches: ReadonlyArray<GrepMatch>
}

/** Counts every matching line and renders the first `remaining` of them. */
export const scan = (
  pattern: Pattern,
  input: GrepInput,
  file: string,
  text: string,
  remaining: number
): FileMatches => {
  const cap = input.filesWithMatches ? 1 : input.maxCount ?? Infinity
  let count = 0
  // One more than fits: the first hit left out still owns the context nearest it.
  const kept: Array<{ readonly line: number; readonly start: number; readonly end: number }> = []
  pattern.lines(text, (line, start, end) => {
    count++
    if (kept.length <= remaining) kept.push({ line, start, end })
    return count < cap
  })
  if (count === 0 || input.filesWithMatches || remaining <= 0) return { count, matches: [] }
  const rows = new Map<number, GrepLine>()
  const row = (line: number, start: number, end: number, kind: GrepLine["kind"]): void => {
    if (kind === "match" || !rows.has(line)) rows.set(line, { file, line, text: preview(text.slice(start, end)), kind })
  }
  const lineEnd = (start: number): { readonly end: number; readonly next: number } => {
    const newline = text.indexOf("\n", start)
    if (newline < 0) return { end: text.length, next: text.length }
    return { end: newline > start && text.charCodeAt(newline - 1) === 13 ? newline - 1 : newline, next: newline + 1 }
  }
  for (const hit of kept) {
    let start = hit.start
    for (let back = 1; back <= input.beforeContext && start > 0; back++) {
      const previous = start < 2 ? 0 : text.lastIndexOf("\n", start - 2) + 1
      row(hit.line - back, previous, lineEnd(previous).end, "context")
      start = previous
    }
    let next = lineEnd(hit.start).next
    for (let ahead = 1; ahead <= input.afterContext && next < text.length; ahead++) {
      const line = lineEnd(next)
      row(hit.line + ahead, next, line.end, "context")
      next = line.next
    }
  }
  for (const hit of kept) row(hit.line, hit.start, hit.end, "match")
  const grouped = Grouping.group([...rows.values()].sort((left, right) => left.line - right.line)).slice(0, remaining)
  if (!input.symbols) return { count, matches: grouped }
  return { count, matches: Grouping.annotate(grouped, new Map([[file, Grouping.sourceLines(text)]])) }
}
