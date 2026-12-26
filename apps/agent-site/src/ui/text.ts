/** A stretch of an agent's text: prose, or what it put between code fences. */
export interface Part {
  readonly code: boolean
  readonly text: string
}

/**
 * Splits text at its code fences, so a program reads as one. An open fence runs to the end, as it does while text
 * streams in. Nothing else of Markdown is read, and blank stretches are left out.
 */
export const split = (text: string): ReadonlyArray<Part> =>
  text.split(/^```[\w+#.-]*[ \t]*(?:\n|$)/m).flatMap((stretch, index) => {
    const code = index % 2 === 1
    const trimmed = code ? stretch.trimEnd() : stretch.trim()
    return trimmed === "" ? [] : [{ code, text: trimmed }]
  })
