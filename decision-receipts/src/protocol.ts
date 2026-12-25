/**
 * The pilot's plan, fixed before its first run. All records are synthetic.
 *
 * `affected` is the ground truth, stated here by construction: the run rested
 * on a decision that another record replaced, whenever that happened. An
 * unrelated supersession or an in-place wording edit does not affect a run.
 */
import type { Decision } from "./store.ts"

/** The owner's thresholds. They are imagined, not derived from data. */
export const thresholds = { affectedFlagged: 1, unaffectedFlagged: 0.05, overhead: 0.02, realFlows: 3 }

/** Records per store; the Smithers repository holds 158 numbered records at the pinned revision. */
export const storeSize = 160

export const topic = "retries"
export const oldId = "0010"
export const newId = "9000"

export type Phase = "before" | "during" | "after" | "never"

/** Which record carries the supersession link. */
export type Link = "both" | "new-only" | "old-only"

export type Change =
  | { readonly kind: "supersede"; readonly link: Link }
  | { readonly kind: "unrelated" }
  | { readonly kind: "edit" }
  | { readonly kind: "none" }

export interface Scenario {
  readonly run: string
  /** When the change lands, relative to the step that reads the decision. */
  readonly phase: Phase
  readonly change: Change
  /** The run cites the old record by number instead of asking for the topic's live one. */
  readonly pinned: boolean
  readonly affected: boolean
}

const supersede = (link: Link): Change => ({ kind: "supersede", link })
const scenario = (run: string, phase: Phase, change: Change, affected: boolean, pinned = false): Scenario => ({
  run,
  phase,
  change,
  affected,
  pinned
})

export const scenarios: ReadonlyArray<Scenario> = [
  // Superseded first, then read: a run that asks for the live decision is fine.
  scenario("before-1", "before", supersede("both"), false),
  scenario("before-2", "before", supersede("new-only"), false),
  scenario("before-3", "before", supersede("old-only"), false),
  // ...and one that cites the old number is not.
  scenario("before-pinned-1", "before", supersede("both"), true, true),
  scenario("before-pinned-2", "before", supersede("new-only"), true, true),
  ...(["during", "after"] as const).flatMap((phase) =>
    (["both", "both", "new-only", "new-only", "old-only"] as const).map((link, index) =>
      scenario(`${phase}-${index + 1}`, phase, supersede(link), true)
    )
  ),
  scenario("control-unrelated-during", "during", { kind: "unrelated" }, false),
  scenario("control-unrelated-after", "after", { kind: "unrelated" }, false),
  scenario("control-edit-during", "during", { kind: "edit" }, false),
  scenario("control-edit-after", "after", { kind: "edit" }, false),
  scenario("control-none", "never", { kind: "none" }, false)
]

const day = (offset: number) => new Date(Date.UTC(2026, 0, 1 + offset)).toISOString().slice(0, 10)

/** `storeSize` unrelated, dated records plus the one the runs read. */
export const seedRecords = (): ReadonlyArray<Decision> =>
  Array.from({ length: storeSize }, (_, index) => {
    const id = String(index + 1).padStart(4, "0")
    return id === oldId
      ? { id, topic, date: day(index), text: "SYNTHETIC: retry three times." }
      : { id, topic: `synthetic-${id}`, date: day(index), text: `SYNTHETIC: placeholder decision ${id}. ${"x".repeat(2000)}` }
  })

/** The records `change` writes, given the seeded store. */
export const changed = (change: Change): ReadonlyArray<Decision> => {
  const old = seedRecords().find(({ id }) => id === oldId)!
  switch (change.kind) {
    case "none":
      return []
    case "edit":
      return [{ ...old, text: "SYNTHETIC: retry up to three times." }]
    case "unrelated":
      return [
        { id: newId, topic: "synthetic-0020", date: "2026-12-01", text: "SYNTHETIC: replacement.", supersedes: ["0020"] }
      ]
    case "supersede": {
      const next = { id: newId, topic, date: "2026-12-01", text: "SYNTHETIC: never retry." }
      return [
        change.link === "old-only" ? next : { ...next, supersedes: [oldId] },
        ...(change.link === "new-only" ? [] : [{ ...old, supersededBy: newId }])
      ]
    }
  }
}

/** Overhead: the same flow with and without receipts, alternating which goes first. */
export const overheadArms = [
  // Primary. A one-second step is short beside a model call or a test suite.
  { name: "one-second-work", workMs: 1000, pairs: 40 },
  // Harshest: a flow that does nothing but read and write.
  { name: "no-work", workMs: 0, pairs: 100 }
] as const
