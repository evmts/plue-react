/**
 * The observable side effects of `flow.vibe`: one line per action body that
 * really ran, and the two faults the parent process injects.
 */
import { appendFileSync } from "node:fs"

/**
 * Records that a step's body ran, then kills this process if the parent asked for a crash there.
 *
 * @throws {never}
 */
export const note = (step: string): void => {
  appendFileSync(process.env.SEAM_LEDGER!, `${step}\n`)
  if (process.env.SEAM_CRASH === step) process.kill(process.pid, "SIGKILL")
}

/**
 * The total an untyped upstream reports: a string when the parent asks for corrupt data, behind a type that lies.
 *
 * @throws {never}
 */
export const reported = (total: number): number =>
  process.env.SEAM_CORRUPT === "1" ? String(total) as unknown as number : total
