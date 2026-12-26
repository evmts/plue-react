/**
 * Splits JSON text into its shape (punctuation and member names) and its leaves (raw value lexemes), so the
 * thousands of events that share one shape store that shape once and their values as columns.
 *
 * Nothing is parsed or re-encoded: a leaf is a slice of the original text, so joining gives back the same bytes,
 * including number spellings such as `1e3` that `JSON.parse` would normalize.
 */

/** Stands for one leaf inside a shape. JSON text cannot contain a raw NUL, so it never collides. */
export const hole = "\u0000"

export interface Split {
  readonly shape: string
  readonly leaves: ReadonlyArray<string>
}

const quote = 34
const backslash = 92
const colon = 58

/** Structural characters and whitespace belong to the shape; anything else starts a leaf. */
const structural = (code: number): boolean =>
  code === 123 || code === 125 || code === 91 || code === 93 || code === 44 || code === colon ||
  code === 32 || code === 10 || code === 13 || code === 9

/** Undefined when the text is not something this scanner can split, and the caller then stores it whole. */
export const split = (text: string): Split | undefined => {
  const leaves: Array<string> = []
  let shape = ""
  let kept = 0
  let at = 0
  while (at < text.length) {
    const code = text.charCodeAt(at)
    if (structural(code)) {
      at++
      continue
    }
    const start = at
    if (code === quote) {
      at++
      while (at < text.length && text.charCodeAt(at) !== quote) {
        if (text.charCodeAt(at) < 32) return undefined
        at += text.charCodeAt(at) === backslash ? 2 : 1
      }
      if (at >= text.length) return undefined
      at++
      if (text.charCodeAt(at) === colon) continue
    } else {
      while (at < text.length && !structural(text.charCodeAt(at)) && text.charCodeAt(at) !== quote) {
        if (text.charCodeAt(at) < 32) return undefined
        at++
      }
    }
    shape += text.slice(kept, start) + hole
    leaves.push(text.slice(start, at))
    kept = at
  }
  shape += text.slice(kept)
  return { shape, leaves }
}

export const join = (parts: ReadonlyArray<string>, leaf: (index: number) => string): string => {
  let text = parts[0]!
  for (let index = 1; index < parts.length; index++) text += leaf(index - 1) + parts[index]!
  return text
}
