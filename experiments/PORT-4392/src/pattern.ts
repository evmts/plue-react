/**
 * The search grammar as a lazily built DFA, plus the literal text every match
 * must contain.
 *
 * `LinearRegex` in std simulates its NFA one character at a time. This engine
 * keeps the same guarantee (no backtracking, work linear in the input) and
 * remembers each set of NFA states it meets, so a character costs one table
 * lookup. It takes patterns `SearchContract.validatePattern` already accepted.
 */

type Term =
  | { readonly kind: "atom"; readonly source: string }
  | { readonly kind: "sequence" | "choice"; readonly terms: ReadonlyArray<Term> }
  | { readonly kind: "repeat"; readonly term: Term; readonly min: number; readonly max: number }

/** What a file must contain to hold a match. `any` constrains nothing. */
export type Need =
  | { readonly kind: "any" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "all" | "one"; readonly needs: ReadonlyArray<Need> }

const ANY: Need = { kind: "any" }

/** Whether something that answers `has` for each text could hold a match. */
export const satisfies = (need: Need, has: (text: string) => boolean): boolean =>
  need.kind === "any" || (need.kind === "text"
    ? has(need.text)
    : need.kind === "all"
    ? need.needs.every((part) => satisfies(part, has))
    : need.needs.some((part) => satisfies(part, has)))

const parse = (pattern: string): Term => {
  let at = 0
  const choice = (): Term => {
    const branches: Array<Term> = []
    let terms: Array<Term> = []
    while (at < pattern.length && pattern[at] !== ")") {
      if (pattern[at] === "|") {
        at++
        branches.push({ kind: "sequence", terms })
        terms = []
        continue
      }
      terms.push(quantified(single()))
    }
    branches.push({ kind: "sequence", terms })
    return branches.length === 1 ? branches[0]! : { kind: "choice", terms: branches }
  }
  const single = (): Term => {
    const from = at++
    if (pattern[from] === "(") {
      const inner = choice()
      at++
      return inner
    }
    if (pattern[from] === "\\") at++
    if (pattern[from] === "[") {
      while (pattern[at] !== "]") at += pattern[at] === "\\" ? 2 : 1
      at++
    }
    return { kind: "atom", source: pattern.slice(from, at) }
  }
  const quantified = (term: Term): Term => {
    const count = /^(?:[*+?]|\{(\d+)(,?)(\d*)\})/.exec(pattern.slice(at, at + 16))
    if (count === null) return term
    at += count[0].length
    if (pattern[at] === "?") at++
    if (count[0] === "*") return { kind: "repeat", term, min: 0, max: Infinity }
    if (count[0] === "+") return { kind: "repeat", term, min: 1, max: Infinity }
    if (count[0] === "?") return { kind: "repeat", term, min: 0, max: 1 }
    const min = Number(count[1])
    const max = count[2] === "" ? min : count[3] === "" ? Infinity : Number(count[3])
    return { kind: "repeat", term, min, max }
  }
  return choice()
}

const MAX_EXACT = 16

const all = (needs: ReadonlyArray<Need>): Need => {
  const kept = needs.filter((need) => need.kind !== "any")
  return kept.length === 0 ? ANY : kept.length === 1 ? kept[0]! : { kind: "all", needs: kept }
}
const one = (needs: ReadonlyArray<Need>): Need =>
  needs.some((need) => need.kind === "any") ? ANY : needs.length === 1 ? needs[0]! : { kind: "one", needs }
const oneOf = (texts: ReadonlyArray<string>): Need =>
  one(texts.map((text): Need => text === "" ? ANY : { kind: "text", text }))

/** Either the few strings a term can match, or only what any match contains. */
interface Shape {
  readonly exact: ReadonlyArray<string> | undefined
  readonly need: Need
}

const shapeOf = (term: Term): Shape => {
  switch (term.kind) {
    case "atom": {
      const source = term.source
      if (source === "^" || source === "$") return { exact: [""], need: ANY }
      if (source === ".") return { exact: undefined, need: ANY }
      if (source[0] === "[") {
        if (source[1] === "^") return { exact: undefined, need: ANY }
        const members: Array<string> = []
        const expression = new RegExp(source, "u")
        for (let code = 0x20; code < 0x7f && members.length <= 4; code++) {
          if (expression.test(String.fromCharCode(code))) members.push(String.fromCharCode(code))
        }
        return members.length <= 4 ? { exact: members, need: ANY } : { exact: undefined, need: ANY }
      }
      return { exact: [source[0] === "\\" ? source[1]! : source], need: ANY }
    }
    case "sequence": {
      const needs: Array<Need> = []
      let run: ReadonlyArray<string> = [""]
      let whole = true
      for (const child of term.terms) {
        const shape = shapeOf(child)
        needs.push(shape.need)
        const next = shape.exact
        if (next !== undefined && run.length * next.length <= MAX_EXACT) {
          run = run.flatMap((head) => next.map((tail) => head + tail))
          continue
        }
        needs.push(oneOf(run))
        whole = false
        run = next ?? [""]
      }
      return whole ? { exact: run, need: all(needs) } : { exact: undefined, need: all([...needs, oneOf(run)]) }
    }
    case "choice": {
      const shapes = term.terms.map(shapeOf)
      const exact = shapes.every((shape) => shape.exact !== undefined)
        ? shapes.flatMap((shape) => shape.exact!)
        : undefined
      if (exact !== undefined && exact.length <= MAX_EXACT) return { exact, need: ANY }
      return { exact: undefined, need: one(shapes.map(needOf)) }
    }
    case "repeat": {
      const shape = shapeOf(term.term)
      if (term.min === 0) {
        return term.max === 1 && shape.exact !== undefined && shape.exact.length < MAX_EXACT
          ? { exact: [...shape.exact, ""], need: ANY }
          : { exact: undefined, need: ANY }
      }
      if (term.min === 1 && term.max === 1) return shape
      return { exact: undefined, need: needOf(shape) }
    }
  }
}
const needOf = (shape: Shape): Need => shape.exact === undefined ? shape.need : all([shape.need, oneOf(shape.exact)])

/** The longest text every match holds, when one text is required outright. */
const anchorOf = (need: Need): string => {
  if (need.kind === "text") return need.text
  if (need.kind !== "all") return ""
  return need.needs.map(anchorOf).reduce((best, text) => text.length > best.length ? text : best, "")
}

const MAX_STATES = 2048
const UNKNOWN = -1

/** A compiled pattern. `visit` receives each matching line in order. */
export interface Pattern {
  readonly need: Need
  readonly insensitive: boolean
  /**
   * Reports the lines of `text` that match, by 1-based number and by the
   * offsets of the line without its newline. Returns the count. `visit` stops
   * the scan by answering `false`.
   */
  readonly lines: (text: string, visit: (line: number, start: number, end: number) => boolean) => number
}

export const compile = (source: string, options: { fixed: boolean; insensitive: boolean }): Pattern => {
  const insensitive = options.insensitive
  const tree: Term = options.fixed
    ? { kind: "sequence", terms: Array.from(source, (character) => ({ kind: "atom", source: `\\${character}` })) }
    : parse(source)
  const need = needOf(shapeOf(tree))

  // NFA, built from the end so every state knows its successor.
  const atoms: Array<RegExp> = []
  const atomIds = new Map<string, number>()
  const kinds: Array<"accept" | "atom" | "start" | "end" | "split"> = ["accept"]
  const atomOf: Array<number> = [-1]
  const nexts: Array<Array<number>> = [[]]
  const state = (kind: typeof kinds[number], next: Array<number>, atom = -1): number => {
    kinds.push(kind)
    nexts.push(next)
    atomOf.push(atom)
    return kinds.length - 1
  }
  const build = (term: Term, next: number): number => {
    switch (term.kind) {
      case "atom": {
        if (term.source === "^") return state("start", [next])
        if (term.source === "$") return state("end", [next])
        let atom = atomIds.get(term.source)
        if (atom === undefined) {
          // Identity escapes of non-syntax characters are errors under `u`.
          const plain = term.source === "."
            ? "[^\\n]"
            : options.fixed
            ? term.source.slice(1).replace(/[\\^$.*+?()[\]{}|/]/, "\\$&")
            : term.source
          atom = atoms.push(new RegExp(plain, insensitive ? "iu" : "u")) - 1
          atomIds.set(term.source, atom)
        }
        return state("atom", [next], atom)
      }
      case "sequence":
        return term.terms.reduceRight((head, child) => build(child, head), next)
      case "choice":
        return state("split", term.terms.map((child) => build(child, next)))
      case "repeat": {
        let head = next
        if (term.max === Infinity) {
          const loop = state("split", [next])
          nexts[loop]!.push(build(term.term, loop))
          head = loop
        } else {
          for (let extra = term.min; extra < term.max; extra++) head = state("split", [next, build(term.term, head)])
        }
        for (let index = 0; index < term.min; index++) head = build(term.term, head)
        return head
      }
    }
  }
  const entry = build(tree, 0)

  // Characters no atom tells apart share a class, and a transition per class.
  const asciiClass = new Int32Array(128).fill(UNKNOWN)
  const otherClass = new Map<number, number>()
  const classIds = new Map<string, number>()
  const classAtoms: Array<ReadonlyArray<boolean>> = []
  const classify = (point: number): number => {
    const character = String.fromCodePoint(point)
    const tests = atoms.map((atom) => atom.test(character))
    const key = tests.map(Number).join("")
    let id = classIds.get(key)
    if (id === undefined) {
      id = classAtoms.push(tests) - 1
      classIds.set(key, id)
    }
    if (point < 128) asciiClass[point] = id
    else otherClass.set(point, id)
    return id
  }
  for (let point = 0; point < 128; point++) classify(point)

  let stride = classAtoms.length + 4
  let table = new Int32Array(0)
  let sets: Array<ReadonlyArray<number>> = []
  let accepts: Array<boolean> = []
  let endAccepts: Array<boolean> = []
  let ids = new Map<string, number>()
  const seen = new Int32Array(kinds.length)
  let generation = 0
  const close = (from: ReadonlyArray<number>, atStart: boolean, atEnd: boolean) => {
    generation++
    const pending = [...from]
    const set: Array<number> = []
    let accept = false
    while (pending.length > 0) {
      const id = pending.pop()!
      if (seen[id] === generation) continue
      seen[id] = generation
      const kind = kinds[id]!
      if (kind === "accept") accept = true
      else if (kind === "atom") set.push(id)
      else if (kind === "split" || (kind === "start" && atStart) || (kind === "end" && atEnd)) {
        pending.push(...nexts[id]!)
      }
    }
    return { accept, set: set.sort((left, right) => left - right) }
  }
  const intern = (from: ReadonlyArray<number>, atStart: boolean): number => {
    const { accept, set } = close(from, atStart, false)
    const endAccept = accept || close(from, atStart, true).accept
    const key = `${accept ? 1 : 0}${endAccept ? 1 : 0}:${set.join(",")}`
    const known = ids.get(key)
    if (known !== undefined) return known
    const id = sets.push(set) - 1
    accepts.push(accept)
    endAccepts.push(endAccept)
    ids.set(key, id)
    if (sets.length * stride > table.length) {
      const grown = new Int32Array(Math.max(64 * stride, table.length * 2)).fill(UNKNOWN)
      grown.set(table)
      table = grown
    }
    return id
  }
  const reset = (): void => {
    table = new Int32Array(0)
    sets = []
    accepts = []
    endAccepts = []
    ids = new Map()
    intern([entry], true)
  }
  reset()
  /** Fills one transition. Past the cap every state but the two in use is dropped. */
  const step = (from: number, characterClass: number): number => {
    const tests = classAtoms[characterClass]!
    const moved = sets[from]!.filter((id) => tests[atomOf[id]!]).map((id) => nexts[id]![0]!)
    const full = sets.length >= MAX_STATES || characterClass >= stride
    if (full) {
      if (characterClass >= stride) stride = classAtoms.length * 2
      reset()
      return intern([...moved, entry], false)
    }
    const to = intern([...moved, entry], false)
    table[from * stride + characterClass] = to
    return to
  }

  /** Whether `text[from, to)`, which holds no line break, contains a match. */
  const contains = (text: string, from: number, to: number): boolean => {
    let current = 0
    if (accepts[0]) return true
    for (let index = from; index < to; index++) {
      let point = text.charCodeAt(index)
      let characterClass: number
      if (point < 128) characterClass = asciiClass[point]!
      else {
        if (point >= 0xd800 && point < 0xdc00 && index + 1 < to) {
          point = text.codePointAt(index)!
          if (point > 0xffff) index++
        }
        characterClass = otherClass.get(point) ?? classify(point)
      }
      const next = characterClass < stride ? table[current * stride + characterClass]! : UNKNOWN
      current = next === UNKNOWN ? step(current, characterClass) : next
      if (accepts[current]) return true
    }
    return endAccepts[current]!
  }
  const anchor = insensitive ? "" : anchorOf(need)
  const literal = tree.kind === "sequence" && anchor.length > 0 && anchor.length === tree.terms.length &&
    tree.terms.every((term) => term.kind === "atom" && !/^[.^$[]/.test(term.source))
  const lines: Pattern["lines"] = (text, visit) => {
    let count = 0
    let line = 1
    let start = 0
    // The next carriage return at or after the line, so no line looks past its own.
    let carriage = text.indexOf("\r")
    /** One line. A carriage return inside it splits it, as in `rg --crlf`. */
    const matches = (from: number, to: number): boolean => {
      if (literal) return true
      while (carriage >= 0 && carriage < from) carriage = text.indexOf("\r", from)
      let head = from
      while (carriage >= 0 && carriage < to) {
        if (contains(text, head, carriage)) return true
        head = carriage + 1
        carriage = text.indexOf("\r", head)
      }
      return contains(text, head, to)
    }
    while (start < text.length) {
      if (anchor !== "") {
        const at = text.indexOf(anchor, start)
        if (at < 0) break
        // Count the lines skipped, and land on the one that holds the text.
        for (let next = text.indexOf("\n", start); next >= 0 && next < at; next = text.indexOf("\n", start)) {
          line++
          start = next + 1
        }
      }
      const newline = text.indexOf("\n", start)
      const last = newline < 0
      const raw = last ? text.length : newline
      const end = !last && raw > start && text.charCodeAt(raw - 1) === 13 ? raw - 1 : raw
      if (matches(start, end)) {
        count++
        if (!visit(line, start, end)) break
      }
      if (last) break
      line++
      start = newline + 1
    }
    return count
  }
  return { need, insensitive, lines }
}
