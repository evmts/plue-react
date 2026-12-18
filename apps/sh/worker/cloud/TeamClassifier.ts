import { createHash } from "node:crypto"
import type { Sql } from "./Cache.ts"
import { logCloudOutcome } from "../RequestTelemetry.ts"

// One compact model per paid team and repository predicts which CI targets fail.
// It only orders checks. Every required check still runs, so a wrong model costs time, never a result.
// The host derives the scope and the run id. A model holds target labels and numbers only.

export interface TeamClassifierRow { readonly label: string; readonly status: string; readonly durationMs: number }
type Entry = readonly [fail: number, ran: number, costMs: number, last: number]
interface Model { n: number; runs: string[]; targets: Map<string, Entry> }

const MAX_ROWS = 2000 // a larger batch is ignored
const MAX_TARGETS = 256 // labels kept per scope
const MAX_ADMITTED = 32 // new labels one run can add
const MAX_RUNS = 128 // run ids remembered per scope
const MAX_HINTS = 100 // PackageRunner reads at most 100 labels
const MAX_HINT_CHARS = 12_000
const MAX_DURATION_MS = 86_400_000
const DECAY = 0.85 // per observation of a target, so recent results dominate
const IDLE = 0.98 // per scope run, so stale evidence fades
const PRIOR_FAIL = 0.5 // smoothing: a target with no history fails one time in six
const PRIOR_RAN = 3
const MIN_EVIDENCE = 0.5 // decayed failures needed before a target is prioritized
const MIN_PROBABILITY = 0.15
const FORGET = 0.05 // decayed failures below which a target is dropped
const LABEL = /^[\x21-\x7e]{1,160}$/ // one printable token: safe in a newline-separated environment value

const opaque = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256
const amount = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= Number.MAX_SAFE_INTEGER
const round = (value: number) => Math.round(value * 1e4) / 1e4
const fade = (model: Model, last: number) => IDLE ** Math.max(0, model.n - last)

export function teamClassifier(sql: Sql) {
  sql.exec("CREATE TABLE IF NOT EXISTS cloud_ci_classifier (scope TEXT PRIMARY KEY, model TEXT NOT NULL)")

  // A model that does not decode is treated as empty, so the scope relearns instead of failing.
  const load = (scope: string): Model => {
    const model: Model = { n: 0, runs: [], targets: new Map() }
    const text = sql.exec("SELECT model FROM cloud_ci_classifier WHERE scope=?", scope).toArray()[0]?.model
    if (typeof text !== "string") return model
    try {
      const raw = JSON.parse(text) as { v?: unknown; n?: unknown; runs?: unknown; t?: unknown } | null
      if (raw?.v !== 1 || !amount(raw.n) || !Array.isArray(raw.runs) || !Array.isArray(raw.t)) return model
      for (const entry of raw.t.slice(0, MAX_TARGETS) as unknown[]) {
        if (!Array.isArray(entry)) continue
        const [label, fail, ran, cost, last] = entry as unknown[]
        if (typeof label === "string" && LABEL.test(label) && amount(fail) && amount(ran) && amount(cost) && amount(last)) {
          model.targets.set(label, [fail, ran, cost, last])
        }
      }
      model.n = raw.n
      model.runs = (raw.runs as unknown[]).filter((run): run is string => typeof run === "string").slice(-MAX_RUNS)
    } catch {
      model.targets.clear()
    }
    return model
  }

  return {
    /** The targets most likely to fail, best first: a scheduling hint that never removes a check. */
    priorities(scope: string): string[] {
      if (!opaque(scope)) return []
      let model: Model
      try { model = load(scope) } catch { logCloudOutcome("ci_learning", "optional_failure"); return [] } // a hint must never stop CI
      const ranked: { label: string; score: number }[] = []
      for (const [label, [fail, ran, cost, last]] of model.targets) {
        const weight = fade(model, last)
        const probability = (fail * weight + PRIOR_FAIL) / (ran * weight + PRIOR_RAN)
        if (fail * weight < MIN_EVIDENCE || probability < MIN_PROBABILITY) continue
        // A cheap likely failure is found sooner; cost only breaks near ties.
        ranked.push({ label, score: probability / (1 + Math.log10(1 + cost / 1000)) })
      }
      ranked.sort((a, b) => b.score - a.score || (a.label < b.label ? -1 : 1))
      const hints: string[] = []
      let size = 0
      for (const { label } of ranked.slice(0, MAX_HINTS)) {
        size += label.length + 1
        if (size > MAX_HINT_CHARS) break
        hints.push(label)
      }
      return hints
    },

    /** Learns one finished CI run. A repeated run id, or a batch that cannot be trusted, changes nothing. */
    observe(scope: string, runId: string, rows: readonly TeamClassifierRow[]): void {
      if (!opaque(scope) || !opaque(runId) || !Array.isArray(rows) || rows.length === 0 || rows.length > MAX_ROWS) return
      const seen = new Map<string, { failed: boolean; ms: number }>()
      for (const row of rows as readonly unknown[]) {
        if (typeof row !== "object" || row === null) return
        const { label, status, durationMs } = row as { label?: unknown; status?: unknown; durationMs?: unknown }
        if (typeof label !== "string" || !LABEL.test(label) || typeof status !== "string") return
        if (!amount(durationMs) || durationMs > MAX_DURATION_MS) return
        if (status !== "ran" && status !== "failed") continue // cache hits and skips say nothing about the target
        const failed = status === "failed"
        const old = seen.get(label)
        if (old && old.failed !== failed) return // one target with two outcomes cannot be decided
        seen.set(label, { failed, ms: Math.max(old?.ms ?? 0, durationMs) })
      }
      let failures = 0
      for (const { failed } of seen.values()) if (failed) failures += 1
      // When most targets fail the cause is the base or the machine, which ranks nothing.
      if (seen.size === 0 || (seen.size >= 4 && failures * 2 > seen.size)) return
      const model = load(scope)
      const run = createHash("sha256").update(runId).digest("base64url").slice(0, 16)
      if (model.runs.includes(run)) return
      model.n += 1
      let admitted = 0
      for (const [label, { failed, ms }] of [...seen].sort(([a], [b]) => (a < b ? -1 : 1))) {
        const old = model.targets.get(label)
        if (!old) {
          // A target is tracked from its first failure, so passing targets cost no storage.
          if (failed && admitted < MAX_ADMITTED) { admitted += 1; model.targets.set(label, [1, 1, ms, model.n]) }
          continue
        }
        const weight = DECAY * fade(model, old[3])
        model.targets.set(label, [old[0] * weight + (failed ? 1 : 0), old[1] * weight + 1, old[2] * 0.7 + ms * 0.3, model.n])
      }
      const kept = [...model.targets]
        .map(([label, entry]) => ({ label, entry, evidence: entry[0] * fade(model, entry[3]) }))
        .filter(({ evidence }) => evidence >= FORGET)
        .sort((a, b) => b.evidence - a.evidence || (a.label < b.label ? -1 : 1))
        .slice(0, MAX_TARGETS)
      const text = JSON.stringify({
        v: 1,
        n: model.n,
        runs: [...model.runs, run].slice(-MAX_RUNS),
        t: kept.map(({ label, entry }) => [label, round(entry[0]), round(entry[1]), Math.round(entry[2]), entry[3]]),
      })
      // The run id and what it taught land in one statement, so a retry or a crash cannot count a run twice.
      sql.exec("INSERT INTO cloud_ci_classifier (scope,model) VALUES (?,?) ON CONFLICT(scope) DO UPDATE SET model=excluded.model", scope, text)
    },
  }
}
