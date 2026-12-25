/**
 * Bounded test file summaries shared by the live observer and discarded attempts.
 *
 * @since 1.0.0
 */

import { createHash } from "node:crypto"

/**
 * Prefix used by the observer for failures outside its retained lines.
 * @category diagnostics
 * @since 1.0.0
 */
export const omittedPrefix = "… failed test files in omitted output: "

/**
 * Keep relative test paths from redacted Vitest rows. Never copy an
 * assertion, title or entire discarded line into a diagnostic.
 * @category diagnostics
 * @since 1.0.0
 */
export const make = () => {
  const names = new Set<string>()
  let size = 0
  let full = false
  let firstFrame: string | undefined
  const addPath = (path: string) => {
    if (full) return
    const name = path.replaceAll("\\", "/")
    if (!/^(?:tests?|src)\/[\w./-]+\.(?:test|spec)\.(?:[cm]?[jt]sx?|vibe)$/.test(name)) return
    if (name.includes("..") || names.has(name)) return
    size += name.length + 2
    if (names.size >= 32 || size > 1500) full = true
    else names.add(name)
  }
  const add = (line: string) => {
    const row = line.trimStart()
    if (firstFrame === undefined) {
      const frame = /^❯ +([^\s:]+):([1-9]\d{0,7}):([1-9]\d{0,7})\s*$/.exec(row)
      if (frame) {
        const name = frame[1]!.replaceAll("\\", "/")
        if (names.has(name)) firstFrame = name + ":" + frame[2] + ":" + frame[3]
        return
      }
    }
    const match = /^(FAIL|❯) +(\S+)(?=\s)/.exec(row)
    if (!match) return
    if (match[1] === "❯" && !/^ +\(\d+ tests? \| [1-9]\d* failed\b/.test(row.slice(match[0].length))) return
    addPath(match[2]!)
  }
  const summary = () => [...names, ...(full ? ["…"] : [])].join(", ")
  return { add, addPath, first: () => names.values().next().value, frame: () => firstFrame, summary }
}

/**
 * A failed attempt is buffered until the fallback supplies the verdict.
 * Its middle may already have been folded by OutputStream. Validate those
 * names just like ordinary rows because a tool can print the same prefix.
 * @category diagnostics
 * @since 1.0.0
 */
export const attemptDetails = (output: ReadonlyArray<readonly ["stdout" | "stderr", string]>) => {
  const files = make()
  for (const [, line] of output) {
    const row = line.trim()
    const matrix = /^(?:AggregateError: )?Storage matrix failed \((?:postgres|sqlite)\) — /.exec(row)
    const start = matrix?.[0] ?? (row.startsWith(omittedPrefix) ? omittedPrefix : undefined)
    if (start === undefined) {
      files.add(line)
      continue
    }
    const list = row.slice(start.length).split(" · ", 1)[0]!.replace(/ \(\+\d+ more\)$/, "")
    for (const name of list.split(", ")) files.addPath(name)
  }
  // Never put a tool-provided path or test title in a portable receipt.
  const first = files.first()
  return {
    summary: files.summary(),
    key: first === undefined ? undefined : createHash("sha256").update(first).digest("hex")
  }
}

/**
 * The formatted list for existing callers. Only the separate key from
 * `attemptDetails` may cross the portable receipt boundary.
 * @category diagnostics
 * @since 1.0.0
 */
export const fromAttempt = (output: ReadonlyArray<readonly ["stdout" | "stderr", string]>): string =>
  attemptDetails(output).summary
