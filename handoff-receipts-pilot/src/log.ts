/**
 * The comparison arm: the same journal entries as a chronological log.
 *
 * Smithers' own human log line (`Forensics.eventLine`) cuts a bridged engine
 * record to 80 characters, which hides file paths. Testing receipts against
 * that would be unfair, so this log prints every fact a receipt can show, in
 * full, on the line of the entry that recorded it.
 */
import { type Entry, offset, safe } from "./receipts.ts"

type Json = Readonly<Record<string, unknown>>
const record = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {}

export const log = (entries: ReadonlyArray<Entry>): string => {
  const ordered = [...entries].sort((a, b) =>
    a.emittedAtMs - b.emittedAtMs || (a.runId === b.runId ? a.seq - b.seq : a.runId < b.runId ? -1 : 1)
  )
  const names = new Map<string, string>()
  for (const entry of ordered) {
    const name = record(record(entry.payload).state).flowName
    if (typeof name === "string" && !names.has(entry.runId)) names.set(entry.runId, name)
  }
  const name = (runId: unknown) => names.get(String(runId)) ?? String(runId)
  const start = ordered[0]?.emittedAtMs ?? 0
  return ordered.map((entry) => {
    const payload = record(entry.payload)
    const observed = record(record(payload.executionFact).observation)
    const waiting = record(observed.waiting)
    const request = record(waiting.request)
    const facts: Array<[string, unknown]> = [
      ["decision", payload.decision],
      ["parent", payload.parentExecutionId === undefined ? undefined : name(payload.parentExecutionId)],
      ["status", observed.status ?? payload.status],
      ["waiting", waiting.reason],
      ["question", request.prompt ?? request.question],
      ["action", payload.action],
      ["attempt", payload.attempt],
      ["state", typeof payload.state === "string" ? payload.state : undefined],
      ["outcome", payload.outcome],
      ["bundle", typeof payload.bundleIdentity === "string" ? payload.bundleIdentity.replace(/^key1_/, "").slice(0, 8) : undefined],
      ["changedPaths", payload.changedPaths]
    ]
    const shown = facts.filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(",") : String(value)}`)
    return safe(
      `[${offset(entry.emittedAtMs, start)}] ${name(entry.runId)}  ${
        entry.eventType.replace(/^flows\.engine\./, "")
      }  ${shown.join(" ")}`.trimEnd()
    )
  }).join("\n")
}
