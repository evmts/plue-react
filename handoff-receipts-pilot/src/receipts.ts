/**
 * Handoff receipts: a read-only view over Smithers engine journal entries.
 *
 * One receipt per run in a session: who took control and from whom, which
 * files that run recorded changing, and what it still waits on. Nothing is
 * inferred. A fact the journal does not hold is `undefined` or listed as
 * unconfirmed, never guessed.
 */

/** The fields this view reads from a journal entry (`@smthrs/journal` JournalEvent.Entry). */
export interface Entry {
  readonly runId: string
  readonly seq: number
  readonly emittedAtMs: number
  readonly eventType: string
  readonly payload: unknown
}

export interface Waiting {
  readonly reason: string
  readonly question?: string | undefined
}

export interface Receipt {
  readonly runId: string
  readonly agent: string
  readonly parentId?: string | undefined
  /** The agent that handed control over; undefined for the session's root. */
  readonly from?: string | undefined
  readonly tookControlAtMs: number
  readonly status: string
  /** Files in a bundle whose copy-back into the workspace was recorded. */
  readonly saved: ReadonlyArray<string>
  /** Files in a bundle with no recorded copy-back. */
  readonly unconfirmed: ReadonlyArray<string>
  readonly waiting?: Waiting | undefined
}

type Json = Readonly<Record<string, unknown>>
const record = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {}
const text = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined

/** Unwraps the control journal's `control.engine.event` envelope; native entries pass through. */
export const fromControl = (
  rows: ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>
): ReadonlyArray<Entry> => {
  const latest = new Map<string, number>()
  const native = rows.flatMap((row) => {
    const event = record(row.payload)
    if (row.kind !== "control.engine.event" || event.version !== 1) return []
    if (
      typeof event.executionId !== "string" || typeof event.generation !== "number" ||
      typeof event.sequence !== "number" || typeof event.emittedAtMs !== "number" || typeof event.eventType !== "string"
    ) return []
    latest.set(event.executionId, Math.max(latest.get(event.executionId) ?? 0, event.generation))
    return [{
      generation: event.generation,
      entry: {
        runId: event.executionId,
        seq: event.sequence,
        emittedAtMs: event.emittedAtMs,
        eventType: event.eventType,
        payload: event.payload
      }
    }]
  })
  // A rewound run is journaled again under a higher generation; the older one no longer happened.
  return native.filter((row) => row.generation === latest.get(row.entry.runId)).map((row) => row.entry)
}

interface Bundle {
  readonly paths: ReadonlyArray<string>
  settled: boolean
}
interface Run {
  readonly runId: string
  agent: string
  parentId: string | undefined
  readonly at: number
  status: string
  waiting: Waiting | undefined
  readonly bundles: Map<string, Bundle>
}

const terminal = new Set(["completed", "failed", "cancelled"])

const waitingOf = (value: unknown): Waiting | undefined => {
  const wait = record(value)
  const reason = text(wait.reason)
  if (reason === undefined) return undefined
  const request = record(wait.request)
  return { reason, question: text(request.prompt) ?? text(request.question) }
}

/** Folds a session's engine entries into receipts, in the order control was taken. */
export const receipts = (entries: ReadonlyArray<Entry>): ReadonlyArray<Receipt> => {
  const runs = new Map<string, Run>()
  const settledFirst = new Set<string>()
  const seen = new Set<string>()
  // Sequence orders one run; time orders runs against each other. Never compare sequences across runs.
  const byRun = [...entries].sort((a, b) => a.runId === b.runId ? a.seq - b.seq : a.runId < b.runId ? -1 : 1)
  for (const entry of byRun) {
    const id = JSON.stringify([entry.runId, entry.seq])
    if (seen.has(id)) continue
    seen.add(id)
    const payload = record(entry.payload)
    if (entry.eventType === "flows.engine.run-decision" || entry.eventType === "flows.engine.interrupted") {
      const observed = record(record(payload.executionFact).observation)
      if (payload.decision === "created") {
        const agent = text(record(payload.state).flowName) ?? text(observed.flowName)
        if (agent !== undefined && !runs.has(entry.runId)) {
          runs.set(entry.runId, {
            runId: entry.runId,
            agent,
            parentId: text(payload.parentExecutionId) ?? text(observed.parentRunId),
            at: entry.emittedAtMs,
            status: "pending",
            waiting: undefined,
            bundles: new Map()
          })
        }
      }
      const run = runs.get(entry.runId)
      const status = text(observed.status)
      if (run !== undefined && status !== undefined) {
        run.status = status
        run.waiting = terminal.has(status) ? undefined : waitingOf(observed.waiting)
      }
      continue
    }
    const run = runs.get(entry.runId)
    const identity = text(payload.bundleIdentity)
    if (run === undefined || identity === undefined) continue
    // A bundle is matched within its own attempt: a retry may propose identical bytes.
    const key = JSON.stringify([entry.runId, payload.stepKeyDigest, payload.attempt, identity])
    if (entry.eventType === "flows.engine.diff-bundle-captured") {
      const paths = Array.isArray(payload.changedPaths)
        ? payload.changedPaths.filter((path): path is string => typeof path === "string")
        : []
      run.bundles.set(key, { paths, settled: settledFirst.has(key) })
    } else if (entry.eventType === "flows.engine.copy-back-settled") {
      const bundle = run.bundles.get(key)
      if (bundle === undefined) settledFirst.add(key)
      else bundle.settled = true
    }
  }
  return [...runs.values()].sort((a, b) => a.at - b.at || (a.runId < b.runId ? -1 : 1)).map((run) => {
    const paths = (settled: boolean) =>
      [...new Set([...run.bundles.values()].filter((bundle) => bundle.settled === settled).flatMap((b) => b.paths))]
    const saved = paths(true)
    return {
      runId: run.runId,
      agent: run.agent,
      parentId: run.parentId,
      from: run.parentId === undefined ? undefined : runs.get(run.parentId)?.agent ?? run.parentId,
      tookControlAtMs: run.at,
      status: run.status,
      saved,
      unconfirmed: paths(false).filter((path) => !saved.includes(path)),
      waiting: run.waiting
    }
  })
}

/** `+mm:ss` since the session's first entry. */
export const offset = (at: number, start: number): string => {
  const seconds = Math.max(0, Math.round((at - start) / 1000))
  return `+${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`
}

/** Journaled text may hold terminal controls; print them as spaces, on one line. */
export const safe = (value: string): string => value.replace(/[\p{Cc}\p{Cf}]/gu, " ")

/** Handoffs only: the root run opens the session, it does not take control from anyone. */
export const render = (all: ReadonlyArray<Receipt>): string => {
  const start = all[0]?.tookControlAtMs ?? 0
  return all.filter((receipt) => receipt.from !== undefined).map((receipt, index) => {
    const files = [
      ...receipt.saved.map((path) => `saved ${safe(path)}`),
      ...receipt.unconfirmed.map((path) => `unconfirmed ${safe(path)}`)
    ]
    const waiting = receipt.waiting === undefined
      ? "nothing"
      : safe([receipt.waiting.reason, receipt.waiting.question].filter((part) => part !== undefined).join(": "))
    return [
      `${index + 1}. ${safe(receipt.agent)} took control from ${safe(receipt.from!)}  ${
        offset(receipt.tookControlAtMs, start)
      }`,
      `   Status   ${safe(receipt.status)}`,
      `   Changed  ${files.length === 0 ? "no file change recorded" : files.join("\n            ")}`,
      `   Waiting  ${waiting}`
    ].join("\n")
  }).join("\n\n")
}
