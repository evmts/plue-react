/**
 * Bounded NDJSON observer that streams planned and live target status for the
 * local and Cloud run viewer without exposing command text, logs or secrets.
 *
 * @since 1.0.0-rc.24
 */

import { closeSync, openSync, writeSync } from "node:fs"
import { performance } from "node:perf_hooks"
import type { Reporter } from "../Reporter.ts"

/**
 * Optional, bounded observer for the live CI view. Readers ignore a partial
 * final line. Never pass command text, log output, keys, paths or free-form
 * diagnostics across this boundary. Only the execution receipt judges success.
 *
 * @category reporting
 * @since 1.0.0-rc.24
 */
export const withRunView = (base: Reporter, path: string | undefined): Reporter => {
  if (!path) return base
  let fd: number | undefined
  try {
    fd = openSync(path, "wx", 0o600)
  } catch {
    return base
  }
  const end = () => {
    if (fd === undefined) return
    try {
      closeSync(fd)
    } catch {
      // An observer failure cannot change the run.
    }
    fd = undefined
  }
  const start = performance.now()
  let bytes = 0
  const send = (event: object) => {
    if (fd === undefined) return
    try {
      const data = Buffer.from(JSON.stringify({ at: Math.round(performance.now() - start), ...event }) + "\n")
      bytes += data.length
      if (bytes > 524288 || writeSync(fd, data) !== data.length) end()
    } catch {
      end()
    }
  }
  return {
    ...base,
    begin(run) {
      base.begin(run)
      send({ plan: run.targets.map((row) => ({ label: row.label, needs: "needs" in row ? row.needs : undefined })) })
    },
    targetStarted(label) {
      base.targetStarted(label)
      send({ label, status: "running" })
    },
    targetFinished(row) {
      base.targetFinished(row)
      const reason = row.status === "cancelled" ?
        "Cancelled" :
        row.notStored ?
        "Result could not be stored" :
        row.notReused ?
        "Recorded inputs changed" :
        row.blockedBy
        ? "Upstream check failed"
        : undefined
      send({
        label: row.label,
        status: row.status === "cancelled" ? "skipped" : row.status,
        durationMs: Math.round(row.durationMs),
        reason
      })
    },
    close() {
      end()
      base.close()
    }
  }
}
