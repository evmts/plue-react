/**
 * The runnable part of a reply that is still arriving.
 *
 * The harness's own extractor and compiler decide what a cell is and what it
 * compiles to, so this module only decides where to cut: at the last complete
 * line, with an open fence closed. A cut that does not compile, in the middle
 * of a multi-line statement for example, keeps the last one that did.
 */
import type * as Cell from "@smthrs/harness/Cell"
import type * as Sandbox from "@smthrs/harness/Sandbox"

/** The two harness functions the cut is judged by. */
export interface Judge {
  readonly extract: typeof Cell.extract
  readonly compile: typeof Sandbox.compile
}

/** Follows one reply as it streams in. */
export const follow = (judge: Judge) => {
  let text = ""
  let cut = 0
  let program: string | undefined
  return {
    /** Adds text; returns the program when a longer one became runnable. */
    push: (delta: string): string | undefined => {
      text += delta
      const line = text.lastIndexOf("\n") + 1
      if (line <= cut) return undefined
      cut = line
      const arrived = text.slice(0, line)
      let extracted = judge.extract(arrived)
      if (extracted._tag === "Failure") {
        if (extracted.failure.code !== "output_truncated") return undefined
        extracted = judge.extract(`${arrived}\`\`\`\n`)
        if (extracted._tag === "Failure") return undefined
      }
      const compiled = judge.compile(extracted.success.source)
      if (typeof compiled !== "string" || compiled === program || compiled.trim() === "") return undefined
      program = compiled
      return program
    },
    get program() {
      return program
    }
  }
}
