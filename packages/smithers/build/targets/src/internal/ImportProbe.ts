/**
 * Runs and decodes the bounded Node import-resolution probe protocol.
 * @since 1.0.0
 */

import { type ChildProcess, execFile } from "node:child_process"

/**
 * One successful resolution, absent optional preload, or failed probe.
 * @since 1.0.0
 * @private
 */
export type Answer =
  | { readonly kind: "resolved"; readonly url: string }
  | { readonly kind: "missing" }
  | { readonly kind: "failed"; readonly detail: string }

/**
 * Validates the probe status/output pair without silently dropping an unresolved failure.
 * @since 1.0.0
 * @private
 */
export const parse = (error: Error | null, stdout: string, stderr: string): Answer => {
  if (error === null && stdout.startsWith("resolved ")) {
    return { kind: "resolved", url: stdout.slice("resolved ".length) }
  }
  if (error === null && stdout === "missing") return { kind: "missing" }
  const reason = error?.message ?? `unexpected probe output ${JSON.stringify(stdout)}`
  return { kind: "failed", detail: reason + (stderr === "" ? "" : `\n${stderr}`) }
}

/**
 * The probe that asks Node where `--import` would load one specifier from its
 * working directory: `resolved <url>`, or `missing` when no package there
 * provides it.
 */
const importProbe = [
  "try { process.stdout.write(`resolved ${import.meta.resolve(process.argv[1])}`) }",
  "catch (cause) {",
  "  if (cause?.code !== \"ERR_MODULE_NOT_FOUND\" && cause?.code !== \"ERR_PACKAGE_PATH_NOT_EXPORTED\") throw cause",
  "  process.stdout.write(\"missing\")",
  "}"
].join("\n")

/**
 * Resolves a preload in a fresh Node process with the target's working directory.
 * @since 1.0.0
 * @private
 */
export const start = (
  specifier: string,
  cwd: string,
  env: Record<string, string>,
  done: (answer: Answer) => void
): ChildProcess => {
  const child = execFile(
    process.execPath,
    ["--input-type=module", "--eval", importProbe, specifier],
    { cwd, encoding: "utf8", env, windowsHide: true },
    (error, stdout, stderr) => {
      clearTimeout(deadline)
      done(parse(error, stdout, stderr))
    }
  )
  // execFile's built-in timeout destroys both pipes before signalling the
  // child. If the event loop stalls, the probe may already have exited 0
  // with its answer still in the pipe. Keep draining it in either case.
  const deadline = setTimeout(() => child.kill(), 60_000)
  return child
}
