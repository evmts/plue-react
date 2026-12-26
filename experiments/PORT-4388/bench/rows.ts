/** Seeded rows of the host's `core/agent-runs` query, and a seeded stream of changes to them. */

/** One agent run, as `apps/mvp`'s `AGENT_RUN_ROW` declares it. */
export type Run = {
  readonly key: string
  readonly repoId: string
  readonly agent: string
  readonly generation: number
  readonly runId: string | null
  readonly number: number | null
  readonly title: string | null
  readonly runner: string | null
  readonly accountLabel: string | null
  readonly state: "queued" | "working" | "stalled" | "stopping" | "stopped" | "failed" | "done" | "retried"
  readonly reason: string | null
  readonly queuedAt: string
  readonly claimedAt: string | null
  readonly firstEventAt: string | null
  readonly lastEventAt: string | null
  readonly activityAt: string | null
  readonly endedAt: string | null
  readonly contextTokens: number | null
  readonly costUsd: number | null
  readonly transcriptBytes: number | null
}

/** The instant every run of the bench is drawn at. */
export const now = Date.parse("2026-12-25T12:00:00Z")

/** A small seeded generator: the same seed gives the same numbers everywhere. */
export const random = (seed: number): (() => number) => {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 4_294_967_296
  }
}

const pick = <A>(next: () => number, values: ReadonlyArray<A>): A => values[Math.floor(next() * values.length)]!

const agents = ["builder", "reviewer", "curator", "tester", "porter", "writer"]
const verbs = ["Fix", "Add", "Port", "Test", "Speed up", "Document", "Remove", "Split"]
const things = ["login", "sync engine", "queue", "wiki", "file tree", "release gate", "run page", "search", "billing"]
const details = ["on Safari", "after a crash", "for guests", "offline", "with 2 tabs", "in dark mode", "at boot"]
const live = ["queued", "working", "stalled", "stopping"] as const
const ended = ["done", "done", "done", "done", "done", "failed", "stopped", "retried"] as const

const iso = (ms: number): string => new Date(ms).toISOString()

/** The `index`th run ever queued: higher is newer. */
export const run = (index: number, count: number, next: () => number): Run => {
  const age = Math.max(1, count - index) * 47_000 + Math.floor(next() * 40_000)
  const queued = now - age
  const active = age < 6 * 3_600_000 && next() < 0.3
  const state = active ? pick(next, live) : pick(next, ended)
  const claimed = state === "queued" ? null : queued + Math.floor(next() * 30_000)
  const last = claimed === null ? null : Math.min(now - 500, claimed + Math.floor(next() * 7_200_000))
  const bare = next() < 0.05
  return {
    key: `run-${String(index).padStart(7, "0")}`,
    repoId: "github/acme/widgets",
    agent: pick(next, agents),
    generation: 1 + Math.floor(next() * 3),
    runId: claimed === null ? null : `r${index}`,
    number: bare ? null : 1 + index,
    title: bare ? null : `${pick(next, verbs)} the ${pick(next, things)} ${pick(next, details)}`,
    runner: claimed === null ? null : `runner-${1 + Math.floor(next() * 24)}`,
    accountLabel: next() < 0.5 ? null : `team-${1 + Math.floor(next() * 4)}`,
    state,
    reason: state === "failed" ? pick(next, ["tests", "timeout", "conflict"]) : null,
    queuedAt: iso(queued),
    claimedAt: claimed === null ? null : iso(claimed),
    firstEventAt: claimed === null ? null : iso(claimed + 900),
    lastEventAt: last === null ? null : iso(last),
    activityAt: last === null ? null : iso(last),
    endedAt: active || last === null ? null : iso(last),
    contextTokens: claimed === null ? null : Math.floor(next() * 1_400_000),
    costUsd: claimed === null || next() < 0.2 ? null : Math.round(next() * 900) / 100,
    transcriptBytes: claimed === null ? null : Math.floor(next() * 4_000_000)
  }
}

/** `count` runs, newest first, as the host's query lists them. */
export const runs = (count: number, seed = 4388): ReadonlyArray<Run> => {
  const next = random(seed)
  const rows: Array<Run> = []
  for (let index = 0; index < count; index++) rows.push(run(index, count, next))
  return rows.reverse()
}

/**
 * The next snapshot: `changes` rows report progress, change state, arrive or
 * leave. Unchanged rows keep their object, as `Host.Live` promises.
 */
export const step = (rows: ReadonlyArray<Run>, changes: number, next: () => number): ReadonlyArray<Run> => {
  const out = [...rows]
  for (let index = 0; index < changes; index++) {
    const kind = next()
    if (kind < 0.1 || out.length === 0) {
      const newest = 1 + out.reduce((most, row) => Math.max(most, Number(row.key.slice(4))), 0)
      out.unshift({ ...run(newest, newest + 1, next), key: `run-${String(newest).padStart(7, "0")}` })
      continue
    }
    const at = Math.floor(next() * out.length)
    if (kind < 0.2) {
      out.splice(at, 1)
      continue
    }
    const row = out[at]!
    out[at] =
      kind < 0.7
        ? { ...row, contextTokens: (row.contextTokens ?? 0) + 512, lastEventAt: iso(now - Math.floor(next() * 5000)) }
        : { ...row, state: pick(next, [...live, ...ended]) }
  }
  return out
}
