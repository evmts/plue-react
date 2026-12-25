/** One run as the framed app draws it, its dates parsed once. */
import type { Run } from "../rows.ts"

export interface Shown {
  readonly key: string
  readonly text: string
  readonly order: number
  readonly queued: number
  readonly cells: (now: number) => ReadonlyArray<string>
}

const order: Readonly<Record<string, number>> = { stalled: 0, queued: 1, stopping: 2, working: 3 }
const words: Readonly<Record<string, string>> = {
  stalled: "Stalled",
  queued: "Waiting",
  stopping: "Stopping",
  working: "Working",
  failed: "Failed",
  stopped: "Stopped",
  done: "Done",
  retried: "Retried"
}
const at = (iso: string | null): number | undefined => (iso === null ? undefined : Date.parse(iso))

const duration = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000)
  const hours = Math.floor(minutes / 60)
  return hours >= 24
    ? `${Math.floor(hours / 24)}d${String(hours % 24).padStart(2, "0")}h`
    : `${hours}h${String(minutes % 60).padStart(2, "0")}m`
}
const date = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" })
const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
const ago = (ms: number, then: number): string => {
  if (ms < 1000) return "just now"
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s ago`
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`
  if (ms >= 86_400_000) return `${date.format(then)}, ${time.format(then)}`
  const minutes = Math.floor((ms % 3_600_000) / 60_000)
  return `${Math.floor(ms / 3_600_000)}h${minutes === 0 ? "" : ` ${minutes}m`} ago`
}
const tokens = (count: number): string =>
  count >= 1_000_000
    ? `${(count / 1_000_000).toFixed(1)}M`
    : count >= 1000
      ? `${Math.round(count / 1000)}k`
      : `${count}`

export const shownOf = (run: Run): Shown => {
  const queued = at(run.queuedAt)!
  const start = at(run.claimedAt) ?? queued
  const end = at(run.endedAt)
  const last = at(run.lastEventAt)
  const usage = [
    ...(run.contextTokens === null ? [] : [`${tokens(run.contextTokens)} tok`]),
    ...(run.costUsd === null ? [] : [`$${run.costUsd.toFixed(2)}`])
  ].join(" · ")
  const label = run.number === null ? run.agent : `T${run.number} ${run.title ?? ""}`.trim()
  return {
    key: run.key,
    text: `${label}\n${run.agent}\n${run.runner ?? ""}`.toLowerCase(),
    order: order[run.state] ?? 4,
    queued,
    cells: (now) => [
      label,
      run.agent,
      run.runner ?? "-",
      run.accountLabel ?? "-",
      duration((end ?? now) - start),
      last === undefined ? "-" : ago(now - last, last),
      usage === "" ? "unreported" : usage,
      run.reason === null ? words[run.state]! : `${words[run.state]} · ${run.reason}`
    ]
  }
}
