// Line search over a whole repository held in memory. Text is kept as long strings, so a literal search is the
// engine's own substring scan. ASCII files are kept apart from the rest: V8 stores them at one byte a character.
import { SnapshotError } from "./protocol.ts"

export interface SourceFile {
  readonly path: string
  readonly bytes: Uint8Array
}

export interface Query {
  readonly pattern: string
  /** `pattern` is a JavaScript regular expression, matched within one line. Default false: a literal. */
  readonly regex?: boolean | undefined
  readonly ignoreCase?: boolean | undefined
  /** Default: every match. */
  readonly maxMatches?: number | undefined
}

export interface Match {
  readonly path: string
  /** From 1. */
  readonly line: number
  readonly text: string
}

interface Block {
  readonly text: string
  /** Each file's place in path order, and where its text starts. */
  readonly files: ReadonlyArray<{ readonly order: number; readonly path: string; readonly start: number }>
}

const BLOCK_BYTES = 32 * 1024 * 1024
/** Git's rule for a binary file: a NUL in its first 8000 bytes. */
const isBinary = (bytes: Uint8Array): boolean => bytes.subarray(0, 8000).includes(0)
const isAscii = (bytes: Uint8Array): boolean => {
  for (let i = 0; i < bytes.length; i++) if (bytes[i]! > 127) return false
  return true
}

export class Corpus {
  readonly #blocks: ReadonlyArray<Block>

  /** `files` in path order. Binary files are left out. */
  constructor(files: Iterable<SourceFile>) {
    const blocks: Array<Block> = []
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true })
    const open = [true, false].map(() => ({ text: "", files: [] as Array<Block["files"][number]> }))
    let order = 0
    for (const { bytes, path } of files) {
      const place = order++
      if (bytes.length === 0 || isBinary(bytes)) continue
      const target = open[isAscii(bytes) ? 0 : 1]!
      if (target.text.length > 0 && target.text.length + bytes.length > BLOCK_BYTES) {
        blocks.push({ text: target.text, files: target.files })
        target.text = ""
        target.files = []
      }
      const text = decoder.decode(bytes)
      target.files.push({ order: place, path, start: target.text.length })
      target.text += text.endsWith("\n") ? text : `${text}\n`
    }
    for (const { files, text } of open) if (files.length > 0) blocks.push({ text, files })
    this.#blocks = blocks
    // Flatten the concatenations now, not during the first search.
    for (const { text } of blocks) text.indexOf("\u0000")
  }

  search(query: Query): { readonly matches: ReadonlyArray<Match>; readonly truncated: boolean } {
    const { ignoreCase = false, maxMatches = Infinity, pattern, regex = false } = query
    if (pattern === "" || /[\r\n]/.test(pattern)) {
      throw new SnapshotError("invalid_argument", "a pattern is one nonempty line")
    }
    let find = (text: string, from: number): number => text.indexOf(pattern, from)
    let test: RegExp | undefined
    if (regex) {
      try {
        test = new RegExp(pattern, ignoreCase ? "iu" : "u")
      } catch {
        throw new SnapshotError("invalid_argument", "not a regular expression")
      }
    } else if (ignoreCase) {
      const literal = new RegExp(pattern.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&"), "giu")
      find = (text, from) => {
        literal.lastIndex = from
        return literal.exec(text)?.index ?? -1
      }
    }

    const found: Array<Match & { readonly order: number }> = []
    for (const { files, text } of this.#blocks) {
      let file = 0
      let line = 1
      /** Where counting has reached: the start of `line` of `files[file]`. */
      let counted = 0
      const add = (start: number, end: number) => {
        while (file + 1 < files.length && files[file + 1]!.start <= start) {
          counted = files[++file]!.start
          line = 1
        }
        for (let next = text.indexOf("\n", counted); next < start && next >= 0; next = text.indexOf("\n", counted)) {
          counted = next + 1
          line++
        }
        found.push({ order: files[file]!.order, path: files[file]!.path, line, text: text.slice(start, end) })
      }
      // Blocks interleave in path order, so a limit is applied after merging; each block needs at most limit + 1.
      const stop = found.length + maxMatches + 1
      if (test !== undefined) {
        for (let start = 0; start < text.length && found.length < stop;) {
          const end = text.indexOf("\n", start)
          if (test.test(text.slice(start, end))) add(start, end)
          start = end + 1
        }
      } else {
        for (let at = find(text, 0); at >= 0 && found.length < stop;) {
          const end = text.indexOf("\n", at)
          add(text.lastIndexOf("\n", at) + 1, end)
          at = find(text, end + 1)
        }
      }
    }
    // Sorting is stable, so lines stay in order within a file.
    found.sort((a, b) => a.order - b.order)
    return {
      matches: found.slice(0, maxMatches).map(({ line, path, text }) => ({ path, line, text })),
      truncated: found.length > maxMatches
    }
  }
}
