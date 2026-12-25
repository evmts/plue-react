/**
 * Approach B, part 1: decide exactly whether two file declarations can share a
 * path, and name one such path.
 *
 * Today `FileSet.overlaps` answers `true` for every glob/glob and glob/tree
 * pair. This module keeps that function's safety contract (`false` proves no
 * path belongs to both, under the package's own `folded` spelling, and
 * exclusions never rule a pair out) and makes `true` mean something: there is a
 * concrete path both declarations select.
 *
 * A declaration is a list of patterns, a pattern is a list of segments, and a
 * segment is a literal, a wildcard, or `**`. Two patterns intersect exactly
 * when their product automaton reaches its end, so the cost is the product of
 * two segment counts and there is no backtracking.
 */
import * as FileSet from "@smthrs/plan/FileSet"

interface Literal {
  readonly kind: "literal"
  /** The folded text, which is what is compared. */
  readonly text: string
  /** The author's spelling, which is what a person is shown. */
  readonly raw: string
}
interface Wildcard {
  readonly kind: "wildcard"
  readonly prefix: string
  readonly chunks: ReadonlyArray<string>
  readonly suffix: string
  readonly raw: { readonly prefix: string; readonly chunks: ReadonlyArray<string>; readonly suffix: string }
  readonly id: string
}
/** Zero or more whole segments. */
interface Deep {
  readonly kind: "deep"
}
export type Segment = Literal | Wildcard | Deep
export type Pattern = ReadonlyArray<Segment>

const deep: Deep = { kind: "deep" }

const literal = (raw: string, text: string): Literal => ({ kind: "literal", raw, text })

const wildcard = (raw: string, text: string): Wildcard => {
  const folded = text.split(/\*+/)
  const spelled = raw.split(/\*+/)
  return {
    kind: "wildcard",
    prefix: folded[0]!,
    chunks: folded.slice(1, -1),
    suffix: folded[folded.length - 1]!,
    raw: { prefix: spelled[0]!, chunks: spelled.slice(1, -1), suffix: spelled[spelled.length - 1]! },
    id: folded.join("*")
  }
}

const literals = (path: string): Array<Segment> => {
  const raw = FileSet.canonical(path).split("/")
  return FileSet.folded(path).split("/").map((text, index) => literal(raw[index]!, text))
}

const compileGlobPattern = (pattern: string): Pattern => {
  const raw = FileSet.canonical(pattern).split("/")
  const folded = FileSet.folded(pattern).split("/")
  const segments: Array<Segment> = []
  for (let index = 0; index < folded.length; index++) {
    const text = folded[index]!
    if (text === "**") {
      // A trailing `**` needs at least one segment: `src/**` is not `src`.
      if (index === folded.length - 1) segments.push(wildcard("*", "*"))
      // Adjacent `**` accept the same paths as one.
      if (segments[segments.length - 1] !== deep) segments.push(deep)
    } else segments.push(text.includes("*") ? wildcard(raw[index]!, text) : literal(raw[index]!, text))
  }
  return segments
}

const objects = new WeakMap<object, ReadonlyArray<Pattern>>()
const strings = new Map<string, ReadonlyArray<Pattern>>()

/** The patterns of one declaration. A plain string is one literal path, even one holding `*`. */
export const compile = (entry: FileSet.Entry): ReadonlyArray<Pattern> => {
  if (typeof entry === "string") {
    const cached = strings.get(entry)
    if (cached !== undefined) return cached
    const compiled = [literals(entry)]
    // Bound what one process retains across unique declarations.
    if (strings.size >= 65_536) strings.clear()
    strings.set(entry, compiled)
    return compiled
  }
  const cached = objects.get(entry)
  if (cached !== undefined) return cached
  const compiled = entry._tag === "TreeArtifact"
    ? [[...literals(entry.path), deep]]
    : entry.include.map(compileGlobPattern)
  objects.set(entry, compiled)
  return compiled
}

const matchesText = (segment: Wildcard, text: string): boolean => {
  const end = text.length - segment.suffix.length
  if (segment.prefix.length > end || !text.startsWith(segment.prefix) || !text.endsWith(segment.suffix)) return false
  let position = segment.prefix.length
  for (const chunk of segment.chunks) {
    const found = text.indexOf(chunk, position)
    if (found === -1 || found + chunk.length > end) return false
    position = found + chunk.length
  }
  return true
}

/**
 * Whether two single segments share a name. Two wildcards do exactly when one
 * prefix extends the other and one suffix extends the other: everything between
 * can be laid end to end.
 */
export const segmentsMeet = (left: Literal | Wildcard, right: Literal | Wildcard): boolean => {
  if (left.kind === "literal") return right.kind === "literal" ? left.text === right.text : matchesText(right, left.text)
  if (right.kind === "literal") return matchesText(left, right.text)
  return (left.prefix.startsWith(right.prefix) || right.prefix.startsWith(left.prefix)) &&
    (left.suffix.endsWith(right.suffix) || right.suffix.endsWith(left.suffix))
}

/** One name both segments accept, in the author's spelling where there is one. */
const sharedName = (left: Segment, right: Segment): string => {
  if (left.kind === "literal") return left.raw
  if (right.kind === "literal") return right.raw
  const sides = [left, right].filter((side) => side.kind === "wildcard")
  const longest = (field: "prefix" | "suffix") =>
    sides.reduce((best, side) => side[field].length > best[field].length ? side : best).raw[field]
  const name = longest("prefix") + sides.flatMap((side) => side.raw.chunks).join("") + longest("suffix")
  // A path segment is never empty, `.` or `..`.
  return name === "" || name === "." || name === ".." ? `${longest("prefix")}any${longest("suffix")}` : name
}

/** A path both patterns accept, or `undefined` when there is none. */
export const intersect = (left: Pattern, right: Pattern): string | undefined => {
  const width = right.length + 1
  const start = 0
  const goal = left.length * width + right.length
  const from = new Map<number, { readonly state: number; readonly name: string | undefined }>()
  const queue = [start]
  const visit = (state: number, next: number, name: string | undefined) => {
    if (next === start || from.has(next)) return
    from.set(next, { state, name })
    queue.push(next)
  }
  for (let head = 0; head < queue.length; head++) {
    const state = queue[head]!
    if (state === goal) {
      const names: Array<string> = []
      for (let at = state; at !== start;) {
        const step = from.get(at)!
        if (step.name !== undefined) names.push(step.name)
        at = step.state
      }
      return names.reverse().join("/")
    }
    const l = left[Math.floor(state / width)]
    const r = right[state % width]
    if (l?.kind === "deep") visit(state, state + width, undefined)
    if (r?.kind === "deep") visit(state, state + 1, undefined)
    if (l === undefined || r === undefined) continue
    if (l.kind === "deep") {
      if (r.kind !== "deep") visit(state, state + 1, sharedName(r, r))
    } else if (r.kind === "deep") visit(state, state + width, sharedName(l, l))
    else if (segmentsMeet(l, r)) visit(state, state + width + 1, sharedName(l, r))
  }
  return undefined
}

/** A concrete path both declarations select, before exclusions, or `undefined` when they are disjoint. */
export const witness = (left: FileSet.Entry, right: FileSet.Entry): string | undefined => {
  for (const l of compile(left)) {
    for (const r of compile(right)) {
      const path = intersect(l, r)
      if (path !== undefined) return path
    }
  }
  return undefined
}

/** A drop-in for `FileSet.overlaps` with the same safety contract. */
export const overlaps = (left: FileSet.Entry, right: FileSet.Entry): boolean => witness(left, right) !== undefined
