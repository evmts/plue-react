/**
 * Bounded, redacted live views of subprocess output; captured results stay untouched.
 * @since 1.0.0
 */

import * as Redaction from "@smthrs/journal/Redaction"
import { createHash } from "node:crypto"
import { StringDecoder } from "node:string_decoder"
import { stripVTControlCharacters } from "node:util"
import * as Environment from "./Environment.ts"
import * as FailedTestFiles from "./internal/FailedTestFiles.ts"

/**
 * A per-process observer, with independent UTF-8 decoders for the two pipes.
 * @category models
 * @since 1.0.0
 */
export interface Observer {
  readonly onStdout: (chunk: Uint8Array) => void
  readonly onStderr: (chunk: Uint8Array) => void
  readonly close: () => void
}

/**
 * Shared progress-only redaction with the diagnostic rules, including known
 * values from credential-named variables.
 * @category constructors
 * @since 1.0.0
 */
export const redactor = (
  environment?: Readonly<Record<string, string | undefined>>,
  sensitiveNames?: ReadonlyArray<string>
): (text: string) => string => {
  const known = knownSecrets(environment, sensitiveNames)
  return (text) => {
    let clean = strip(text)
    if (known !== undefined) clean = clean.replace(known, "[REDACTED]")
    return String(Redaction.redactDiagnostic(clean))
  }
}

/** Strips terminal controls other than tab and newline. */
const strip = (text: string): string =>
  stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")

// The values of credential-named variables, as one pattern that matches the
// longest first.
const knownSecrets = (
  environment: Readonly<Record<string, string | undefined>> = Environment.ambientEnvironment(),
  sensitiveNames: ReadonlyArray<string> = []
): RegExp | undefined => {
  const sensitive = new Set(sensitiveNames)
  // These are documented process/mode switches, despite their credential-like
  // suffixes. An explicit sensitiveNames entry still overrides this list.
  const publicConfiguration = new Set(["CLAUDE_CODE_CHILD_SESSION", "SMITHERS_OPENAI_AUTH"])
  const values = [
    ...new Set(
      Object.entries(environment)
        .filter(([name, value]) =>
          value !== undefined && value !== "" &&
          (sensitive.has(name) || (!publicConfiguration.has(name) && Redaction.isSensitiveKey(name)))
        )
        .flatMap(([, value]) => [value!, ...value!.split(/\r?\n/).filter((part) => part !== "")])
    )
  ]
    .sort((left, right) => right.length - left.length)
  // Replace once so a short real secret cannot rewrite another secret's
  // replacement marker. Short credentials remain protected, even in tokens.
  return values.length === 0
    ? undefined
    : new RegExp(values.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g")
}

// Only accept complete, already redacted Vitest file rows. Retain bounded
// relative paths and milliseconds, never test titles, diagnostics or source.
const fileTiming = (line: string) => {
  const row = line.trim()
  if (!row.endsWith("ms")) return
  const match =
    /^[✓❯] +(\S{1,240}) +\(\d+ tests?(?: \| \d+ (?:failed|skipped|todo|expected fail))*\) +([1-9]\d{3,8})ms$/.exec(
      row
    )
  if (!match) return
  const path = match[1]!.replaceAll("\\", "/")
  if (path.includes("..") || !/^(?:tests?|src)\/[\w./-]+\.(?:test|spec)\.(?:[cm]?[jt]sx?|vibe)$/.test(path)) return
  const ms = Number(match[2])
  return { path, ms }
}

const slowFiles = () => {
  const top: Array<{ path: string; ms: number }> = []
  const add = (line: string) => {
    const sample = fileTiming(line)
    if (!sample) return
    const { path, ms } = sample
    const previous = top.find((file) => file.path === path)
    if (previous) previous.ms = Math.max(previous.ms, ms)
    else top.push({ path, ms })
    top.sort((a, b) => b.ms - a.ms)
    if (top.length > 5) top.pop()
  }
  return { add, summary: () => top.map(({ path, ms }) => `${path} ${ms}ms`).join(", ") }
}

// Istanbul's text table can clip both labels and ranges. Preserve the dots
// so a partial location cannot be mistaken for a complete file and line.
const coverageGaps = () => {
  const gaps = new Set<string>()
  const add = (line: string) => {
    if (gaps.size >= 5 || !line.includes("|")) return
    const cells = line.trim().split("|").map((cell) => cell.trim())
    if (cells.length !== 6) return
    const file = cells[0]!
    const missing = cells[5]!
    if (file.length > 96 || !/^(?:\.\.\.)?[\w-]+(?:\.[\w-]+)*\.(?:[cm]?[jt]sx?|vibe)$/.test(file)) return
    if (
      missing.length > 80 ||
      !/^(?:\.\.\.)?[1-9]\d{0,6}(?:-[1-9]\d{0,6})?(?:,[1-9]\d{0,6}(?:-[1-9]\d{0,6})?)*$/.test(missing)
    ) return
    const percentages = cells.slice(1, 5)
    if (
      !percentages.every((value) => /^(?:100|\d{1,2}(?:\.\d{1,2})?)$/.test(value)) ||
      percentages.every((value) => value === "100")
    ) return
    gaps.add(`${file}:${missing}`)
  }
  return { add, summary: () => [...gaps].join(", ") }
}

/**
 * Complete lines are redacted before truncation or display, including split secrets
 * and values spanning lines (a PEM block, a `util.inspect` concatenation).
 * The shared line redactor bounds an overlong line and shows only
 * `Redaction.omittedLine` for it.
 *
 * The first `maximumLines` lines (200) are written as they arrive. Past them,
 * the newest `lastLines` lines (80) are kept, redacted the same way, and
 * written when the observer closes, after a line that counts those left out:
 * a tool's last lines, where a test runner prints its failures and coverage
 * shortfall, always end its live view.
 * @category constructors
 * @since 1.0.0
 */
export const make = (options: {
  readonly write: (stream: "stdout" | "stderr", text: string) => void
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined
  readonly sensitiveNames?: ReadonlyArray<string> | undefined
  readonly maximumLines?: number | undefined
  readonly lastLines?: number | undefined
  /** Deliver only a package-relative path digest and the reported file time, once on close. */
  readonly onSlowestTest?: ((sample: { readonly key: string; readonly ms: number }) => void) | undefined
}): Observer => {
  const known = knownSecrets(options.environment, options.sensitiveNames)
  // Known values are a rule of the line redactor, so a value split across
  // chunks is still matched on its whole line.
  const rules = known === undefined
    ? Redaction.diagnosticRules
    : [{ id: "known-secret", pattern: known }, ...Redaction.diagnosticRules]
  const maximumLines = options.maximumLines ?? 200
  const lastLines = options.lastLines ?? 80
  let longest: ReturnType<typeof fileTiming>
  let printed = 0
  let closed = false
  // The newest lines past the limit, in the order they arrived, and how many older ones were let go.
  const last: Array<readonly ["stdout" | "stderr", string]> = []
  const failures = { stdout: FailedTestFiles.make(), stderr: FailedTestFiles.make() }
  const timings = { stdout: slowFiles(), stderr: slowFiles() }
  const coverage = { stdout: coverageGaps(), stderr: coverageGaps() }
  let unseen = 0
  const emit = (stream: "stdout" | "stderr", redacted: () => ReadonlyArray<string>): void => {
    try {
      for (const clean of redacted()) {
        if (options.onSlowestTest) {
          const sample = fileTiming(clean)
          if (sample && (!longest || sample.ms > longest.ms)) longest = sample
        }
        const text = `${clean.slice(0, 1600)}${clean.length > 1600 ? " …" : ""}\n`
        // A writer that feeds output back in can move `printed` while this batch prints.
        if (printed < maximumLines) {
          printed += 1
          options.write(stream, text)
          continue
        }
        if (printed === maximumLines) {
          printed += 1
          options.write(stream, "… live output limit reached; captured task output is unchanged\n")
        }
        last.push([stream, text])
        if (last.length > lastLines) {
          const [pipe, dropped] = last.shift()!
          failures[pipe].add(dropped)
          timings[pipe].add(dropped)
          coverage[pipe].add(dropped)
          unseen += 1
        }
      }
    } catch {
      // Progress observers cannot alter process success or captured output.
    }
  }
  const pipe = (stream: "stdout" | "stderr") => {
    const decoder = new StringDecoder("utf8")
    // The redactor owns the line still arriving: it holds a value that spans
    // lines until it closes and bounds an overlong line itself.
    const redactor = Redaction.lineRedactor(rules)
    // Color codes can straddle writes, even in the middle of a known secret.
    // Carry only an unfinished CSI prefix, bounded independently on each pipe.
    let pending = ""
    const consume = (text: string, final = false): void => {
      const joined = pending + text
      pending = final ? "" : /\u001b(?:\[[0-9;:?]{0,62})?$/.exec(joined.slice(-64))?.[0] ?? ""
      const segments = strip(joined.slice(0, joined.length - pending.length)).split("\n")
      const last = segments.pop()!
      for (const segment of segments) emit(stream, () => redactor.line(segment))
      if (last !== "") redactor.part(last)
    }
    return {
      write: (chunk: Uint8Array) => {
        if (!closed) consume(decoder.write(chunk))
      },
      close: () => {
        consume(decoder.end(), true)
        emit(stream, redactor.flush)
      }
    }
  }
  const stdout = pipe("stdout")
  const stderr = pipe("stderr")
  return {
    onStdout: stdout.write,
    onStderr: stderr.write,
    close: () => {
      if (closed) return
      closed = true
      stdout.close()
      stderr.close()
      if (longest) {
        try {
          options.onSlowestTest!({ key: createHash("sha256").update(longest.path).digest("hex"), ms: longest.ms })
        } catch {
          // A timing listener cannot change the verdict or suppress the remaining output.
        }
      }
      const kept = last.splice(0)
      const first = kept[0]
      try {
        if (first !== undefined && unseen > 0) {
          for (const stream of ["stdout", "stderr"] as const) {
            const slow = timings[stream].summary()
            if (slow !== "") {
              try {
                options.write(stream, `… slowest omitted test files: ${slow}\n`)
              } catch {
                // A timing hint must never hide a failure summary.
              }
            }
            const gaps = coverage[stream].summary()
            if (gaps !== "") {
              try {
                options.write(stream, `… omitted coverage gaps: ${gaps}\n`)
              } catch {
                // Keep reporting failures and the tail even if this hint could not be written.
              }
            }
            const files = failures[stream].summary()
            if (files === "") continue
            try {
              options.write(stream, `${FailedTestFiles.omittedPrefix}${files}\n`)
            } catch {
              // A closed pipe must not suppress the other pipe's summary or the tail.
            }
            for (const frame of failures[stream].frames()) {
              try {
                options.write(stream, `${FailedTestFiles.framePrefix}${frame}\n`)
              } catch {
                // A closed writer cannot suppress the other pipe or the tail.
              }
            }
          }
          options.write(first[0], `… ${unseen} more lines not shown; the last ${kept.length} follow\n`)
        }
        for (const [stream, text] of kept) options.write(stream, text)
      } catch {
        // Progress observers cannot alter process success or captured output.
      }
    }
  }
}
