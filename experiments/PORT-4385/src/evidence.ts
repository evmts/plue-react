/**
 * Evidence: which lines a remembered claim was read from, and what those lines
 * say now.
 *
 * `capture` turns a quoted range into anchors when a claim is written. `check`
 * finds each anchor again in the current files and answers one of four things:
 * the claim is `current`, it was `changed` (with the claim rewritten when the
 * edit says how), its subject is `gone`, or it is `unverified`.
 *
 * Everything here is pure text work with no dependency, no parser for any one
 * language and no model call, so it runs the same in Node, Bun, a browser or a
 * Worker. A file is read through the caller's `Files`.
 */

/** One token: a word, or a single other character. */
interface Token {
  /** Normalized for comparison: quote style and digit separators are dropped. */
  readonly text: string
  readonly start: number
  readonly end: number
  readonly word: boolean
  /** A number, or a token inside a string literal. */
  readonly literal: boolean
  /** Ordinal of the string literal this token is in, or -1. */
  readonly string: number
  /** Inside a comment, where an edit changes nothing a program does. */
  readonly comment: boolean
}

/** Lines a claim rests on, stored beside the claim. */
export interface Anchor {
  readonly path: string
  /** The statement the claim is about, exactly as it was quoted. */
  readonly core: string
  /** The word that names the statement's subject. */
  readonly head: string
  /** The lines the statement sat inside, nearest first, by indentation. */
  readonly trail: ReadonlyArray<string>
  /** Whether the statement includes the whole block it opens, or stops at the block's first line. */
  readonly block: boolean
  /** Whether the quote stopped before the statement did, so what follows it is unknown. */
  readonly cut: boolean
}

export interface Quote {
  readonly path: string
  readonly quote: string
}

/** What the caller's file system answers. */
export interface Files {
  /** The file's text, or `undefined` when no such file exists. Throws when it cannot be read. */
  readonly read: (path: string) => string | undefined
  /** Other files that may be `path` under a new name, best guess first. */
  readonly successors: (path: string) => ReadonlyArray<string>
  /** Files with a line that starts by naming `word`, when the caller keeps such an index. */
  readonly naming?: ((word: string) => ReadonlyArray<string>) | undefined
}

export type Check =
  | { readonly status: "current"; readonly path: string }
  | {
    readonly status: "changed"
    readonly path: string
    /** The statement as it reads now. */
    readonly now: string
    /** The claim rewritten to match, when the edit determines it. */
    readonly text?: string
  }
  | { readonly status: "gone"; readonly path: string }
  | { readonly status: "unverified"; readonly path: string; readonly reason: string }

const wordPattern = /[@#]?[\p{L}\p{N}_$]+(?:[.\-/:@+#][\p{L}\p{N}_$]+)*|[^\s]/gu
const isWord = /[\p{L}\p{N}_$]/u
const digits = /^\d[\d_]*$/
/** English words every claim uses. They choose neither the statement nor its subject. */
const filler = new Set("a an and are as at be by for from in is it its of on or that the this those to with".split(" "))
/** Words that introduce a statement in common languages and never name one. */
const introducing = new Set(
  ("abstract async class const def default enum export extern final fn func function impl import interface let mod " +
    "mut namespace override private protected pub public readonly return static struct type val var").split(" ")
)

const tokenize = (source: string): Array<Token> => {
  const tokens: Array<Token> = []
  let open = ""
  let string = -1
  let strings = 0
  let last = 0
  let comment: "" | "line" | "block" = ""
  for (const match of source.matchAll(wordPattern)) {
    const [raw] = match
    const start = match.index
    const wrapped = last === 0 || source.slice(last, start).includes("\n")
    // A plain quote never spans lines, so an apostrophe in prose costs one line at most.
    if (wrapped && open !== "`") [open, string] = ["", -1]
    if (wrapped && comment === "line") comment = ""
    if (open === "" && comment === "") {
      const two = source.slice(start, start + 2)
      if (two === "/*" || (wrapped && raw === "*")) comment = two === "/*" ? "block" : "line"
      else if (two === "//" || (raw === "#" && /\s/.test(source[start + 1] ?? " "))) comment = "line"
    }
    const ended = comment === "block" && raw === "/" && source[start - 1] === "*" && source[start + 1] !== "*"
    last = start + raw.length
    if (comment !== "") {
      const word = isWord.test(raw)
      tokens.push({ text: raw, start, end: last, word, literal: false, string: -1, comment: true })
      if (ended) comment = ""
      continue
    }
    // An escaped quote belongs to the string; its backslash is only how the file writes it.
    const escaped = open !== "" && source[start - 1] === "\\" && source[start - 2] !== "\\"
    if (raw === "\\" && open !== "" && /["'`]/.test(source[last] ?? "")) continue
    if (!escaped && (open === "" ? /^["'`]$/.test(raw) : open === raw)) {
      if (open === "") [open, string] = [raw, strings++]
      else open = ""
      tokens.push({ text: "\"", start, end: last, word: false, literal: false, string: -1, comment: false })
      if (open === "") string = -1
      continue
    }
    if (raw === ";") continue
    const word = isWord.test(raw)
    const numeric = /^\d/.test(raw)
    tokens.push({
      text: digits.test(raw) ? raw.replaceAll("_", "") : raw,
      start,
      end: last,
      word,
      literal: string >= 0 || numeric,
      string,
      comment: false
    })
  }
  // A comma before a closing bracket, or at either end, is only formatting.
  return tokens.filter((token, index) => {
    if (token.text !== "," || token.string >= 0) return true
    const next = tokens[index + 1]
    return index > 0 && next !== undefined && !/^[)\]}]$/.test(next.text)
  })
}

/** The words of a claim, as whole words and as their joined parts. */
const wordsOf = (text: string) => {
  const whole = new Set<string>()
  const parts = new Set<string>()
  for (const token of tokenize(text)) {
    if (!token.word) continue
    whole.add(token.text)
    for (const part of token.text.split(/[.\-/:@+#]/)) if (part.length > 2) parts.add(part)
  }
  return { whole, parts }
}
type Words = ReturnType<typeof wordsOf>

const mentioned = (token: Token, words: Words): boolean =>
  token.word && (words.whole.has(token.text) || words.parts.has(token.text) ||
    token.text.split(/[.\-/:@+#]/).some((part) => part.length > 2 && words.whole.has(part)))

const indentOf = (line: string): number => line.length - line.trimStart().length
const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" }

/** Pushes and pops the brackets of one line on `stack`, and counts how often it empties. */
const nest = (stack: Array<string>, line: string): number => {
  const tokens = tokenize(line)
  let emptied = 0
  const pop = () => {
    stack.pop()
    if (stack.length === 0) emptied++
  }
  // Angle brackets count only where a formatter breaks a line on them; elsewhere they may be comparisons.
  if (tokens[0]?.text === ">" && stack.at(-1) === "<") pop()
  for (const { comment, string, text } of tokens) {
    if (comment || string >= 0) continue
    if (text === "(" || text === "[" || text === "{") stack.push(text)
    else if (text in pairs && stack.at(-1) === pairs[text]) pop()
  }
  const last = tokens.at(-1)
  if (last?.text === "<" && tokens.at(-2)?.end === last.start) stack.push("<")
  return emptied
}

/**
 * The statement that starts on line `from`: through the line that closes every
 * bracket it opens. `header` is where it could stop instead, after the first
 * line that leaves only a block's brace open.
 */
const statement = (lines: ReadonlyArray<string>, from: number) => {
  const stack: Array<string> = []
  let header = -1
  for (let index = from; index < Math.min(lines.length, from + 80); index++) {
    nest(stack, lines[index]!)
    // A line that ends in `=` has its value on the next one.
    if (stack.length === 0 && /[^=!<>]=\s*$/.test(lines[index]!)) continue
    if (stack.length === 0) return { end: index + 1, header: header < 0 ? index + 1 : header, closed: true }
    if (header < 0 && stack.every((bracket) => bracket === "{")) header = index + 1
  }
  return { end: Math.min(lines.length, from + 80), header: header < 0 ? from + 1 : header, closed: false }
}

/** Where a statement of `height` quoted lines that closed `groups` outer brackets has closed as many again. */
const reach = (lines: ReadonlyArray<string>, from: number, height: number, groups: number): number => {
  const stack: Array<string> = []
  let closed = 0
  for (let index = from; index < lines.length; index++) {
    closed += nest(stack, lines[index]!)
    if (index + 1 >= from + height && closed >= groups) return index + 1
  }
  return lines.length
}

/** The lines `at` sits inside: each is the nearest line above with less indentation. */
const trailOf = (lines: ReadonlyArray<string>, at: number): Array<string> => {
  const trail: Array<string> = []
  let indent = indentOf(lines[at]!)
  for (let index = at - 1; index >= 0 && indent > 0 && trail.length < 3; index--) {
    const line = lines[index]!
    if (line.trim() === "" || indentOf(line) >= indent) continue
    indent = indentOf(line)
    trail.push(line.trim())
  }
  return trail
}

/** The first word of a statement that could name what it is about. */
const subjectOf = (tokens: ReadonlyArray<Token>): string | undefined =>
  tokens.find((token) => token.word && !token.comment && !introducing.has(token.text) && !filler.has(token.text))?.text

const headOf = (tokens: ReadonlyArray<Token>, words: Words): string | undefined => {
  const code = tokens.some((token) => token.word && !token.comment) ? tokens.filter((token) => !token.comment) : tokens
  const named = code.filter((token) => token.word && !introducing.has(token.text) && !filler.has(token.text))
  const naming = named.filter((token) => !/^\d/.test(token.text))
  return (naming.find((token) => words.whole.has(token.text)) ?? named.find((token) => words.whole.has(token.text)) ??
    naming[0] ?? named[0])?.text
}

export class EvidenceError extends Error {
  readonly code: "evidence_not_found" | "evidence_ambiguous" | "evidence_path" | "evidence_empty"
  constructor(code: EvidenceError["code"], message: string) {
    super(message)
    this.code = code
  }
}

/** A repository-relative path with no way out of the repository. */
export const safePath = (path: string): boolean =>
  path !== "" && !path.startsWith("/") && !/[\\\0]/.test(path) && !/^[A-Za-z]:/.test(path) &&
  path.split("/").every((part) => part !== ".." && part !== "." && part !== "")

/**
 * Anchors a claim to the lines it was read from. A quote the file does not
 * hold is refused, so a claim cannot cite something its author never read. So
 * is one the file holds twice, because the two may part ways later.
 */
export const capture = (text: string, quotes: ReadonlyArray<Quote>, files: Pick<Files, "read">): Array<Anchor> => {
  const words = wordsOf(text)
  return quotes.flatMap(({ path, quote }) => {
    if (!safePath(path)) throw new EvidenceError("evidence_path", `Not a path inside the repository: ${path}`)
    const source = files.read(path)
    const wanted = tokenize(quote)
    if (wanted.length === 0) throw new EvidenceError("evidence_empty", `An empty quote of ${path} proves nothing.`)
    const places = source === undefined ? [] : locateExact(source, quote.trim(), wanted)
    const found = places[0]
    if (source === undefined || found === undefined) {
      throw new EvidenceError("evidence_not_found", `${path} does not hold the quoted lines.`)
    }
    if (places.length > 1) {
      const at = places.map((place) => lineOf(source, place.start) + 1).join(", ")
      throw new EvidenceError(
        "evidence_ambiguous",
        `${path} holds the quoted lines at ${at}. Quote the lines above too.`
      )
    }
    const lines = source.split("\n")
    const first = lineOf(source, found.start)
    const last = lineOf(source, found.end) + 1
    const counts = new Map<string, number>()
    for (const token of tokenize(source)) counts.set(token.text, (counts.get(token.text) ?? 0) + 1)
    const weigh = (from: number, end: number): number => {
      const seen = new Set<string>()
      let weight = 0
      for (const token of tokenize(lines.slice(from, end).join("\n"))) {
        if (seen.has(token.text) || filler.has(token.text) || !mentioned(token, words)) continue
        seen.add(token.text)
        weight += (token.comment ? 0.1 : 1) / (counts.get(token.text) ?? 1)
      }
      return weight
    }
    // Split the quote into statements and keep the ones the claim talks about.
    const groups: Array<Range> = []
    const split = (from: number, to: number) => {
      while (from < to) {
        const { closed, end, header } = statement(lines, from)
        const whole = { from, end, block: true, cut: false }
        if (header === end && end <= to) groups.push({ ...whole, weight: weigh(from, end) })
        else if (closed && end <= to && allSaid(header, end - 1)) groups.push({ ...whole, weight: weigh(from, end) })
        else {
          const stop = Math.min(header, to)
          groups.push({ from, end: stop, block: false, cut: header > to, weight: weigh(from, stop) })
          from = stop
          continue
        }
        from = end
      }
    }
    // A claim that names everything in a block is about the block, so a new entry matters.
    const allSaid = (from: number, to: number): boolean => {
      let said = 0
      for (; from < to; said++) {
        const { end } = statement(lines, from)
        if (weigh(from, Math.min(end, to)) === 0) return false
        from = end
      }
      return said > 1
    }
    split(first, last)
    // A statement whose subject the claim names in full is what it is about; its neighbours are not.
    const named = groups.filter((group) => {
      const subject = subjectOf(tokenize(lines.slice(group.from, group.end).join("\n")))
      return subject !== undefined && words.whole.has(subject)
    })
    const heaviest = Math.max(...(named.length > 0 ? named : groups).map((group) => group.weight))
    // A claim that shares no word with its quote rests on all of it.
    const kept = heaviest === 0
      ? [{ from: first, end: last, block: true, cut: false, weight: 0 }]
      : (named.length > 0 ? named : groups).filter((group) => group.weight >= heaviest / 2)
    return kept.flatMap((group): Array<Anchor> => {
      const core = lines.slice(group.from, group.end).join("\n")
      const head = headOf(tokenize(core), words)
      const { block, cut } = group
      return head === undefined ? [] : [{ path, core, head, trail: trailOf(lines, group.from), block, cut }]
    })
  })
}

interface Range {
  readonly from: number
  readonly end: number
  readonly block: boolean
  readonly cut: boolean
  readonly weight: number
}

const lineOf = (source: string, offset: number): number => {
  let line = 0
  for (let at = source.indexOf("\n"); at >= 0 && at < offset; at = source.indexOf("\n", at + 1)) line++
  return line
}

/** Every place `source` holds `quote`: letter for letter, or else token for token. */
const locateExact = (source: string, quote: string, wanted: ReadonlyArray<Token>) => {
  const places: Array<{ readonly start: number; readonly end: number }> = []
  for (let at = source.indexOf(quote); at >= 0; at = source.indexOf(quote, at + 1)) {
    // `depth = 3` is not a quote of `depth = 32`.
    if (standsAlone(source, at, quote.length)) places.push({ start: at, end: at + quote.length })
  }
  if (places.length > 0) return places
  const tokens = tokenize(source)
  const raw = wanted.map((token) => token.text)
  outer: for (let at = 0; at + raw.length <= tokens.length; at++) {
    for (let index = 0; index < raw.length; index++) if (tokens[at + index]!.text !== raw[index]) continue outer
    places.push({ start: tokens[at]!.start, end: tokens[at + raw.length - 1]!.end })
  }
  return places
}

/** Whether the `length` characters at `at` neither begin nor end inside a longer word. */
const standsAlone = (text: string, at: number, length: number): boolean => {
  const [first, last] = [text[at] ?? " ", text[at + length - 1] ?? " "]
  const [before, after] = [text[at - 1] ?? " ", text.slice(at + length, at + length + 2)]
  if (isWord.test(first) && isWord.test(before)) return false
  if (isWord.test(first) && /[.\-/:@+#]/.test(before) && isWord.test(text[at - 2] ?? " ")) return false
  return !(isWord.test(last) && /^[\p{L}\p{N}_$]|^[.\-/:@+#][\p{L}\p{N}_$]/u.test(after))
}

/** A run of tokens that differs: `[aFrom, aTo)` in the old text became `[bFrom, bTo)` in the new. */
interface Hunk {
  readonly aFrom: number
  readonly aTo: number
  readonly bFrom: number
  readonly bTo: number
}

/** A longest-common-subsequence diff of two short token lists. */
const diff = (
  a: ReadonlyArray<Token>,
  b: ReadonlyArray<Token>
): { readonly hunks: Array<Hunk>; readonly same: number } => {
  const width = b.length + 1
  const table = new Uint16Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = a[i]!.text === b[j]!.text
        ? table[(i + 1) * width + j + 1]! + 1
        : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!)
    }
  }
  const hunks: Array<Hunk> = []
  let [i, j] = [0, 0]
  let [aFrom, bFrom] = [0, 0]
  const flush = () => {
    if (i > aFrom || j > bFrom) hunks.push({ aFrom, aTo: i, bFrom, bTo: j })
  }
  while (i < a.length && j < b.length) {
    if (a[i]!.text === b[j]!.text) {
      flush()
      i++
      j++
      aFrom = i
      bFrom = j
    } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) i++
    else j++
  }
  i = a.length
  j = b.length
  flush()
  return { hunks, same: table[0]! }
}

const limit = 1200

/** How alike two trails are, from 0 to 1, by the words of their nearest lines. */
const trailLikeness = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): number => {
  if (left.length === 0 && right.length === 0) return 1
  if (left.length === 0 || right.length === 0) return 0
  const words = (line: string) =>
    new Set(tokenize(line).filter((token) => token.word && !introducing.has(token.text)).map((token) => token.text))
  const [a, b] = [words(left[0]!), words(right[0]!)]
  if (a.size === 0 && b.size === 0) return 1
  let shared = 0
  for (const word of a) if (b.has(word)) shared++
  return shared / Math.max(a.size, b.size)
}

interface Found {
  readonly score: number
  readonly region: string
  readonly now: ReadonlyArray<Token>
  readonly hunks: ReadonlyArray<Hunk>
  readonly trail: number
}

/** Whether `source` holds the word that names the anchor's subject at all. */
const names = (source: string, anchor: Anchor): boolean =>
  source.includes(anchor.head) || source.includes(anchor.head.replaceAll("_", ""))

/** The place in `source` that best reads as `anchor`'s statement today. */
const locate = (source: string, anchor: Anchor, core: ReadonlyArray<Token>): Found | undefined => {
  if (!names(source, anchor)) return undefined
  const lines = source.split("\n")
  const at = core.findIndex((token) => token.text === anchor.head)
  const headLine = lineOf(anchor.core, core[at]!.start)
  const height = anchor.core.split("\n").length
  const stack: Array<string> = []
  const groups = anchor.core.split("\n").reduce((closed, line) => closed + nest(stack, line), 0)
  const opens = core.some((token) => token.text === "{" && token.string < 0 && !token.comment)
  let best: Found | undefined
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    if (!line.includes(anchor.head) && !digits.test(anchor.head)) continue
    const heads = tokenize(line).filter((token) => token.text === anchor.head)
    const from = index - headLine
    if (heads.length === 0 || from < 0) continue
    const extent = statement(lines, from)
    const end = anchor.block && opens ? extent.end : extent.header
    const region = lines.slice(from, anchor.cut ? Math.min(end, reach(lines, from, height, groups)) : end).join("\n")
    const now = tokenize(region)
    if (now.length > limit || core.length > limit) continue
    const { hunks, same } = diff(core, now)
    const likeness = (2 * same) / (core.length + now.length)
    const position = now.findIndex((token) => token.text === anchor.head)
    const seated = core[at - 1]?.text === now[position - 1]?.text && core[at + 1]?.text === now[position + 1]?.text
    if (!seated && likeness < 0.5) continue
    const trail = trailLikeness(anchor.trail, trailOf(lines, from))
    const score = 0.5 * likeness + 0.3 * trail + (seated ? 0.2 : 0)
    if (best === undefined || score > best.score) best = { score, region, now, hunks, trail }
  }
  return best
}

const rawOf = (source: string, tokens: ReadonlyArray<Token>, from: number, to: number): string =>
  from >= to ? "" : source.slice(tokens[from]!.start, tokens[to - 1]!.end)

/** Replaces `old` with `next` in `text` when `old` stands there exactly once as whole words. */
const replaceOnce = (text: string, old: string, next: string): string | undefined => {
  if (old === "") return undefined
  let at = -1
  for (let from = text.indexOf(old); from >= 0; from = text.indexOf(old, from + 1)) {
    if (!standsAlone(text, from, old.length)) continue
    if (at >= 0) return undefined
    at = from
  }
  return at < 0 ? undefined : text.slice(0, at) + next + text.slice(at + old.length)
}

interface Enumeration {
  readonly bracket: string
  readonly items: Array<string>
  /** Indexes of the tokens that open and close it. */
  readonly open: number
  close: number
  /** Whether an element is itself a structure, so the items do not say it all. */
  nested: boolean
}

/** The first word, or the whole string, of each comma-separated element in each bracket group. */
const enumerations = (source: string, tokens: ReadonlyArray<Token>): Array<Enumeration> => {
  const done: Array<Enumeration> = []
  const stack: Array<Enumeration & { fresh: boolean; angles: number }> = []
  let strings = -1
  tokens.forEach((token, index) => {
    if (token.comment) return
    const top = stack.at(-1)
    if (token.string < 0 && (token.text === "(" || token.text === "[" || token.text === "{")) {
      if (top?.fresh === true) [top.fresh, top.nested] = [false, true]
      stack.push({ bracket: token.text, items: [], open: index, close: index, nested: false, fresh: true, angles: 0 })
    } else if (token.string < 0 && token.text in pairs) {
      const closed = stack.pop()
      if (closed !== undefined && (closed.items.length > 0 || closed.nested)) {
        closed.close = index
        done.push(closed)
      }
    } else if (top !== undefined && token.text === "<" && tokens[index - 1]?.end === token.start) top.angles++
    else if (top !== undefined && top.angles > 0 && token.text === ">" && tokens[index - 1]?.text !== "=") top.angles--
    else if (top !== undefined && token.string < 0 && token.text === ",") top.fresh = top.angles === 0
    else if (top?.fresh === true && (token.word || token.string >= 0)) {
      if (token.string >= 0) {
        if (token.string === strings) return
        strings = token.string
        let end = index
        while (tokens[end + 1]?.string === token.string) end++
        top.items.push(rawOf(source, tokens, index, end + 1))
      } else top.items.push(token.text)
      top.fresh = false
    }
  })
  return done
}

/** The content of one string literal, as the program reads it when that is simple to tell. */
const stringAt = (source: string, tokens: ReadonlyArray<Token>, string: number): string => {
  const from = tokens.findIndex((token) => token.string === string)
  if (from < 0) return ""
  let to = from
  while (tokens[to]?.string === string) to++
  const raw = rawOf(source, tokens, from, to)
  return raw.replace(/\\(["'`\\])/g, "$1")
}

const stringCount = (tokens: ReadonlyArray<Token>) =>
  new Set(tokens.map((token) => token.string).filter((n) => n >= 0)).size

/** Rewrites the claim for every hunk that contradicts it, or answers `undefined` when one cannot be. */
const rewrite = (
  text: string,
  anchor: Anchor,
  core: ReadonlyArray<Token>,
  found: Found,
  hunks: ReadonlyArray<Hunk>
): string | undefined => {
  const [before, after] = [enumerations(anchor.core, core), enumerations(found.region, found.now)]
  let result = text
  const done = new Set<string>()
  let replaced: (Enumeration & { readonly words: ReadonlySet<string> }) | undefined
  for (const hunk of hunks) {
    const string = core.slice(hunk.aFrom, hunk.aTo).find((token) => token.string >= 0)?.string ??
      found.now.slice(hunk.bFrom, hunk.bTo).find((token) => token.string >= 0)?.string ?? -1
    // A list the claim spells out in full is replaced as a list.
    const listed = before.findIndex(({ bracket, items }, index) =>
      items.length > 1 && after[index]?.bracket === bracket && replaceOnce(result, items.join(", "), "") !== undefined
    )
    if (listed >= 0 && (before[listed]!.nested || after[listed]!.nested)) return undefined
    if (replaced !== undefined) {
      // The new list already covers an edit of its elements. An edit of anything else must still be made.
      const { close, open, words } = replaced
      const inside = hunk.aFrom > open && hunk.aTo <= close
      const says = wordsOf(result).whole
      const removed = core.slice(hunk.aFrom, hunk.aTo).filter((token) => token.word && says.has(token.text))
      if (inside && removed.every((token) => words.has(token.text))) continue
    }
    if (replaced === undefined && listed >= 0 && before.length === after.length) {
      const next = replaceOnce(result, before[listed]!.items.join(", "), after[listed]!.items.join(", "))
      if (next === undefined || next === result) return undefined
      result = next
      const words = wordsOf([...before[listed]!.items, ...after[listed]!.items].join(" ")).whole
      replaced = { ...before[listed]!, words }
      continue
    }
    if (string >= 0 && stringCount(core) === stringCount(found.now)) {
      if (done.has(`string ${string}`)) continue
      const [old, now] = [stringAt(anchor.core, core, string), stringAt(found.region, found.now, string)]
      // A template's holes are filled in when the program runs, so it states no value.
      if (now.includes("${") && !old.includes("${")) return undefined
      const next = now === "" ? undefined : replaceOnce(result, old, now)
      if (next !== undefined) {
        result = next
        done.add(`string ${string}`)
        continue
      }
    }
    const [old, now] = [
      rawOf(anchor.core, core, hunk.aFrom, hunk.aTo),
      rawOf(found.region, found.now, hunk.bFrom, hunk.bTo)
    ]
    // A value that became an expression or a structure is not a value to state.
    const literal = (tokens: ReadonlyArray<Token>) => tokens.some((token) => token.literal)
    const structured = (tokens: ReadonlyArray<Token>) =>
      tokens.some((token) => token.string < 0 && !token.comment && /^[()[\]{}]$/.test(token.text))
    const [removed, added] = [core.slice(hunk.aFrom, hunk.aTo), found.now.slice(hunk.bFrom, hunk.bTo)]
    if (now === "" || structured(added) || (literal(removed) && !literal(added))) return undefined
    const next = replaceOnce(result, old, now) ??
      (removed.length === 1 && added.length === 1 ? replaceOnce(result, removed[0]!.text, added[0]!.text) : undefined)
    if (next === undefined) return undefined
    result = next
  }
  return result
}

/** The hunks that touch something the claim says. */
const contradictions = (
  core: ReadonlyArray<Token>,
  now: ReadonlyArray<Token>,
  hunks: ReadonlyArray<Hunk>,
  words: Words,
  cut: boolean
): Array<Hunk> => {
  // The claim names a word once; later uses of it in the statement are the code's business.
  const seen = new Set<string>()
  const said = core.map((token) => {
    if (token.comment || !mentioned(token, words) || seen.has(token.text)) return false
    seen.add(token.text)
    return true
  })
  const prose = core.every((token) => token.comment)
  const silent = !said.includes(true)
  return hunks.filter((hunk) => {
    const removed = core.slice(hunk.aFrom, hunk.aTo)
    const added = now.slice(hunk.bFrom, hunk.bTo)
    if (!prose && [...removed, ...added].every((token) => token.comment)) return false
    // Past the end of a quote cut short, new text is only text that was never quoted.
    if (cut && hunk.aFrom === core.length) return false
    if (silent) return true
    if (removed.some((token, index) => said[hunk.aFrom + index] || token.literal)) return true
    if (added.some((token) => token.literal)) return true
    // A new element in a list, or a word between two words the claim says.
    if (added.some((token) => token.text === ",") && !removed.some((token) => token.text === ",")) return true
    return removed.length === 0 && added.some((token) => token.word) && said[hunk.aFrom - 1] === true &&
      said[hunk.aFrom] === true
  })
}

const settle = (
  text: string,
  words: Words,
  anchor: Anchor,
  core: ReadonlyArray<Token>,
  found: Found,
  path: string,
  renamed: boolean
): Check => {
  const against = contradictions(core, found.now, found.hunks, words, anchor.cut)
  // The same words inside something else are not the same statement.
  const elsewhere = anchor.trail.length > 0 && found.trail === 0
  if (against.length === 0 && !elsewhere) return { status: "current", path }
  const now = found.region.trim()
  // Moved to a file of another name and edited too: show it, but do not vouch for a rewrite.
  const rewritten = elsewhere || renamed ? undefined : rewrite(text, anchor, core, found, against)
  return { status: "changed", path, now, ...(rewritten === undefined || rewritten === text ? {} : { text: rewritten }) }
}

const order = { gone: 0, unverified: 1, changed: 2, current: 3 } as const

/** What a claim's evidence says now. The weakest anchor decides. */
export const check = (text: string, anchors: ReadonlyArray<Anchor>, files: Files): Check => {
  if (anchors.length === 0) return { status: "unverified", path: "", reason: "no evidence" }
  const words = wordsOf(text)
  const cores = new Map(anchors.map((anchor) => [anchor, tokenize(anchor.core)]))
  const verdicts: Array<Check> = []
  let current = text
  const byPath = Map.groupBy(anchors, (anchor) => anchor.path)
  for (const [path, group] of byPath) {
    const all = (candidate: string): Array<Found> | undefined => {
      const source = files.read(candidate)
      if (source === undefined || !group.every((anchor) => names(source, anchor))) return undefined
      const found = group.map((anchor) => locate(source, anchor, cores.get(anchor)!))
      return found.every((place) => place !== undefined) ? found : undefined
    }
    let at = path
    let renamed = false
    let found: Array<Found> | undefined
    try {
      found = all(path)
      if (found === undefined) {
        const elsewhere = (candidates: ReadonlyArray<string>, floor: number) => {
          let best = floor
          let tied = false
          for (const candidate of candidates) {
            if (candidate === path) continue
            const places = all(candidate)
            if (places === undefined) continue
            const score = Math.min(...places.map((place) => place.score))
            if (score === best) tied = true
            if (score <= best) continue
            ;[best, tied, found, at] = [score, false, places, candidate]
          }
          if (tied) found = undefined
        }
        elsewhere(files.successors(path), 0.6)
        if (found === undefined) {
          renamed = true
          elsewhere(files.naming?.(group[0]!.head) ?? [], 0.7)
        }
      }
    } catch (cause) {
      return { status: "unverified", path, reason: cause instanceof Error ? cause.message : String(cause) }
    }
    if (found === undefined) return { status: "gone", path }
    group.forEach((anchor, index) => {
      const [core, place] = [cores.get(anchor)!, found![index]!]
      const alone = settle(text, words, anchor, core, place, at, renamed)
      // Two anchors may ask for the same edit of the claim. It is made once.
      const same = alone.status === "changed" && alone.text !== undefined && alone.text === current
      const verdict = same ? alone : settle(current, words, anchor, core, place, at, renamed)
      if (verdict.status === "changed" && verdict.text !== undefined) current = verdict.text
      verdicts.push(verdict)
    })
  }
  const weakest = verdicts.reduce((a, b) => order[b.status] < order[a.status] ? b : a)
  if (weakest.status !== "changed") return weakest
  const changed = verdicts.filter((verdict) => verdict.status === "changed")
  const { text: _, ...rest } = weakest
  return changed.every((verdict) => verdict.text !== undefined) ? { ...rest, text: current } : rest
}
