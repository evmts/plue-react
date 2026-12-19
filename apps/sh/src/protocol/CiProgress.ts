import type { CiResult } from "./CiRun.ts"

const reasons = new Set(["Cancelled", "Result could not be stored", "Recorded inputs changed", "Upstream check failed"])
const valid = (s: unknown): s is string => typeof s === "string" && s.length <= 160 && /^\/\/[A-Za-z0-9_.@+\/-]*:[A-Za-z0-9_.@+\/-]+$/.test(s)
export const maxProgressBytes = 512 * 1024

/** Fold complete lines of the optional CLI journal. Only a projection is retained.
 * Guest progress cannot determine a verdict or affect scheduling.
 */
export function progress(text: string, initial?: ReadonlyArray<CiResult>): CiResult[] | undefined {
  if (text.length > maxProgressBytes) return
  const seen = new Map<string, CiResult>()
  let edges = 0
  if (initial) {
    for (const row of initial) {
      seen.set(row.label, row)
      edges += row.needs?.length ?? 0
    }
  }
  try {
    for (const line of text.slice(0, text.lastIndexOf("\n") + 1).split("\n")) {
      if (!line) continue
      const event = JSON.parse(line)
      if (Array.isArray(event.plan)) {
        for (const { label, needs } of event.plan) {
          if (!valid(label) || (needs !== undefined && (!Array.isArray(needs) || !needs.every(valid)))) return
          const prevEdges = seen.get(label)?.needs?.length ?? 0
          if (needs !== undefined) edges += needs.length - prevEdges
          if (edges > 8192 || (!seen.has(label) && seen.size >= 2000)) return
          seen.set(label, { ...(seen.get(label) ?? { label, status: "waiting" }), ...(needs ? { needs } : {}) })
        }
        continue
      }
      const { label, status, durationMs, reason } = event
      if (!valid(label) || !["running", "hit", "ran", "failed", "skipped"].includes(status)) return
      if (!seen.has(label) && seen.size >= 2000) return
      seen.set(label, {
        ...seen.get(label), label, status,
        ...(Number.isFinite(durationMs) && durationMs >= 0 && durationMs <= 86400000 ? { durationMs } : {}),
        ...(reasons.has(reason) ? { reason } : {}),
      })
    }
  } catch { return }
  return seen.size ? [...seen.values()] : undefined
}
