/**
 * Bounded test file summaries shared by the live observer and discarded attempts.
 *
 * @since 1.0.0
 */

import { createHash } from "node:crypto"
import type * as Executor from "../Executor.ts"

/**
 * Prefix used by the observer for failures outside its retained lines.
 * @category diagnostics
 * @since 1.0.0
 */
export const omittedPrefix = "… failed test files in omitted output: "

/**
 * Marker for the first omitted location for each validated failing file.
 * @category diagnostics
 * @since 1.0.0
 */
export const framePrefix = "… first omitted test frame: "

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
  // Bounded by the same 32 names and 1500 path characters as the file list.
  const frames = new Map<string, string>()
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
    if (frames.size < names.size) {
      const frame = /^❯ +([^\s:]+):([1-9]\d{0,7}):([1-9]\d{0,7})\s*$/.exec(row)
      if (frame) {
        const name = frame[1]!.replaceAll("\\", "/")
        if (names.has(name) && !frames.has(name)) frames.set(name, name + ":" + frame[2] + ":" + frame[3])
        return
      }
    }
    const match = /^(FAIL|❯) +(\S+)(?=\s)/.exec(row)
    if (!match) return
    if (match[1] === "❯" && !/^ +\(\d+ tests? \| [1-9]\d* failed\b/.test(row.slice(match[0].length))) return
    addPath(match[2]!)
  }
  const summary = () => [...names, ...(full ? ["…"] : [])].join(", ")
  return { add, addPath, first: () => names.values().next().value, frames: () => frames.values(), summary }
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
  // The portable key still names the first file across both pipes. A location
  // must match a failure on its own pipe, including after output folding.
  const pipes = { stdout: make(), stderr: make() }
  let frame: string | undefined
  let discardedCase: Executor.TargetReport["discardedCase"]
  for (const [stream, line] of output) {
    const row = line.trim()
    const matrix = /^(?:AggregateError: )?Storage matrix failed \((postgres|sqlite)\) — /.exec(row)
    const start = matrix?.[0] ?? (row.startsWith(omittedPrefix) ? omittedPrefix : undefined)
    if (start === undefined) {
      files.add(line)
      if (frame === undefined) {
        const pipe = pipes[stream]
        if (row.startsWith(framePrefix)) {
          // A tool can imitate the prefix. Never let its payload introduce a
          // new failing file through the Vitest suite-header parser.
          const location = row.slice(framePrefix.length)
          if (!/\s/.test(location)) pipe.add("❯ " + location)
        } else {
          pipe.add(line)
        }
        frame = pipe.frames().next().value
      }
      continue
    }
    const [paths, detail] = row.slice(start.length).split(" · ", 2)
    const list = paths!.replace(/ \(\+\d+ more\)$/, "")
    for (const name of list.split(", ")) {
      files.addPath(name)
      if (frame === undefined) pipes[stream].addPath(name)
    }
    // The storage runner numbers the files in this row, independently of
    // Vitest output on either pipe. Only associate its first case when the
    // corresponding path is the one that will supply the portable key.
    const backend = matrix?.[1]
    if (
      !discardedCase && (backend === "postgres" || backend === "sqlite") && detail &&
      list.split(", ", 1)[0] === files.first()
    ) {
      const position =
        /^file 1 case ([1-9]\d{0,5}) of ([1-9]\d{0,5}) \((assertion|timeout|failure)(?:, (\d{1,8})ms)?\)(?:, |$)/
          .exec(detail)
      if (position && Number(position[1]) <= Number(position[2])) {
        const ms = Number(position[4])
        if (ms >= 86_400_000) continue
        discardedCase = {
          backend,
          index: Number(position[1]),
          total: Number(position[2]),
          reason: position[3] as "assertion" | "timeout" | "failure",
          ...(position[4] === undefined ? {} : { ms })
        }
      }
    }
  }
  // Never put a tool-provided path or test title in a portable receipt.
  const first = files.first()
  return {
    summary: files.summary(),
    ...(discardedCase === undefined ? {} : { discardedCase }),
    ...(frame === undefined ? {} : { frame }),
    key: first === undefined ? undefined : createHash("sha256").update(first).digest("hex")
  }
}

type MatrixCase = NonNullable<Executor.TargetReport["discardedCase"]>

/**
 * Project only the position and bounded diagnostic. Older producers only
 * supplied a position. A bad timer never hides a known failure category.
 * @category diagnostics
 * @since 1.0.0
 */
export const portableCase = ({ backend, index, ms, reason, total }: MatrixCase): MatrixCase => {
  const position = { backend, index, total }
  if (reason !== "assertion" && reason !== "timeout" && reason !== "failure") return position
  if (ms === undefined || !Number.isInteger(ms) || ms < 0 || ms >= 86_400_000) return { ...position, reason }
  return { ...position, reason, ms }
}

/**
 * Format the first discarded case for the runner's failure summary.
 * @category diagnostics
 * @since 1.0.0
 */
export const caseSummary = (item: MatrixCase): string => {
  const { backend, index, ms, reason, total } = portableCase(item)
  const position = backend + " case " + index + " of " + total
  if (reason === undefined) return position
  return position + " (" + reason + (ms === undefined ? "" : ", " + ms + "ms") + ")"
}

/**
 * The formatted list for existing callers. Raw paths and frames
 * stay local. Receipts carry the file key and optional bounded case.
 * @category diagnostics
 * @since 1.0.0
 */
export const fromAttempt = (output: ReadonlyArray<readonly ["stdout" | "stderr", string]>): string =>
  attemptDetails(output).summary
