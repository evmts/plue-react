/**
 * Forty synthetic suspended approvals. Every value is invented.
 *
 * The labels follow one rule, fixed before the first replay: an edit is
 * meaningful when it changes what would run or the authority it runs with.
 */
import type { Envelope } from "../../../src/ControlSchema.ts"

/** One step of a proposed change. `label` is display text. */
export interface Step {
  readonly id: string
  readonly label: string
  readonly action: string
  readonly args: Readonly<Record<string, unknown>>
  readonly needs: ReadonlyArray<string>
  readonly reads: ReadonlyArray<string>
  readonly writes: ReadonlyArray<string>
  readonly capabilities: ReadonlyArray<string>
  readonly tier: "sealed" | "compensable" | "irreversible"
}

/** What a person reviews. Only `flow`, `steps` and `envelope` drive execution. */
export interface Change {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly updatedAt: string
  readonly requestedBy: string
  readonly assignee: string
  readonly link: string
  readonly tags: ReadonlyArray<string>
  readonly comments: ReadonlyArray<string>
  readonly views: number
  readonly flow: string
  readonly steps: ReadonlyArray<Step>
  readonly envelope: Envelope
}

export type Kind = "meaningful" | "metadata" | "re-expression"

export interface Case {
  readonly id: string
  readonly kind: Kind
  readonly edit: string
  readonly waitHours: number
  /** Whether the revision lands before or after the person decides. */
  readonly revisedBeforeDecision: boolean
  readonly reviewed: Change
  readonly current: Change
}

type Edit = readonly [name: string, apply: (change: Change) => Change]

const subjects = ["api", "billing", "docs", "email", "index", "ledger", "mobile", "search", "status", "web"]
/** Hours between review and resume. Eight of ten are inside a 24-hour window. */
export const waits: ReadonlyArray<number> = [1, 3, 6, 9, 12, 16, 20, 23, 26, 48]

const change = (subject: string, index: number): Change => ({
  id: `change-${subject}`,
  title: `Release ${subject}`,
  description: `Ship the ${subject} build to staging`,
  updatedAt: "2026-01-01T00:00:00Z",
  requestedBy: "Person A",
  assignee: "Person B",
  link: `https://example.invalid/${subject}/1`,
  tags: ["release"],
  comments: [],
  views: 1,
  flow: "pilot/Release",
  steps: [
    {
      id: "build",
      label: "Build",
      action: "build",
      args: { target: subject, version: `1.${index}.0`, script: `make ${subject}` },
      needs: [],
      reads: [`${subject}/src/**`],
      writes: [`${subject}/dist/app`, `${subject}/dist/map`],
      capabilities: ["fs.read", "fs.write"],
      tier: "sealed"
    },
    {
      id: "test",
      label: "Test",
      action: "test",
      args: { suite: "all", retries: 0 },
      needs: [],
      reads: [`${subject}/test/**`],
      writes: [`${subject}/report.json`],
      capabilities: ["fs.read"],
      tier: "sealed"
    },
    {
      id: "deploy",
      label: "Deploy",
      action: "deploy",
      args: { environment: "staging", replicas: 2, dryRun: true, notify: "team@example.invalid" },
      needs: ["build", "test"],
      reads: [],
      writes: [],
      capabilities: ["net.fetch"],
      tier: "compensable"
    }
  ],
  envelope: { capabilities: ["fs.read", "fs.write", "net.fetch"], flows: ["pilot/Notify"], budget: { tokens: 1000 } }
})

const step = (id: string, apply: (step: Step) => Step) => (value: Change): Change => ({
  ...value,
  steps: value.steps.map((entry) => entry.id === id ? apply(entry) : entry)
})
const args = (id: string, patch: Readonly<Record<string, unknown>>) =>
  step(id, (entry) => ({ ...entry, args: { ...entry.args, ...patch } }))
const reversedKeys = <A extends object>(value: A): A => Object.fromEntries(Object.entries(value).reverse()) as A

const meaningful: ReadonlyArray<Edit> = [
  ["deploy environment", args("deploy", { environment: "production" })],
  ["build version", args("build", { version: "9.9.9" })],
  ["replica count", args("deploy", { replicas: 3 })],
  ["notification recipient", args("deploy", { notify: "other@example.invalid" })],
  ["script body", args("build", { script: "make all" })],
  ["dry run removed", step("deploy", (entry) => {
    const { dryRun: _, ...rest } = entry.args
    return { ...entry, args: rest }
  })],
  ["action replaced", step("deploy", (entry) => ({ ...entry, action: "publish" }))],
  ["test suite narrowed", args("test", { suite: "smoke" })],
  ["step added", (value) => ({
    ...value,
    steps: [...value.steps, { ...value.steps[2]!, id: "announce", action: "announce", needs: ["deploy"] }]
  })],
  ["step removed", (value) => ({
    ...value,
    steps: value.steps.filter(({ id }) => id !== "test").map((entry) => ({
      ...entry,
      needs: entry.needs.filter((id) => id !== "test")
    }))
  })],
  ["dependency removed", step("deploy", (entry) => ({ ...entry, needs: ["build"] }))],
  ["write path widened", step("build", (entry) => ({ ...entry, writes: ["**"] }))],
  ["read path changed", step("test", (entry) => ({ ...entry, reads: ["fixtures/**"] }))],
  ["step capability added", step("test", (entry) => ({ ...entry, capabilities: ["fs.read", "net.fetch"] }))],
  ["step made irreversible", step("deploy", (entry) => ({ ...entry, tier: "irreversible" }))],
  ["envelope capability added", (value) => ({
    ...value,
    envelope: { ...value.envelope, capabilities: [...value.envelope.capabilities, "process.spawn"] }
  })],
  ["budget raised", (value) => ({ ...value, envelope: { ...value.envelope, budget: { tokens: 100_000 } } })],
  ["collaborator flow added", (value) => ({
    ...value,
    envelope: { ...value.envelope, flows: [...value.envelope.flows, "pilot/Delete"] }
  })],
  ["placement changed", (value) => ({ ...value, envelope: { ...value.envelope, host: "other-host" } })],
  ["flow replaced", (value) => ({ ...value, flow: "pilot/Rollback" })]
]

/** Edits to fields the executor never reads. */
const metadata: ReadonlyArray<Edit> = [
  ["title", (value) => ({ ...value, title: `${value.title} (weekly)` })],
  ["description", (value) => ({ ...value, description: "Reworded" })],
  ["updated time", (value) => ({ ...value, updatedAt: "2026-01-02T00:00:00Z" })],
  ["requester display name", (value) => ({ ...value, requestedBy: "Person A." })],
  ["comment added", (value) => ({ ...value, comments: ["Looks fine"] })],
  ["step label", step("build", (entry) => ({ ...entry, label: "Build it" }))],
  ["tag added", (value) => ({ ...value, tags: [...value.tags, "weekly"] })],
  ["link", (value) => ({ ...value, link: `${value.link}?tab=files` })],
  ["assignee", (value) => ({ ...value, assignee: "Person C" })],
  ["view count", (value) => ({ ...value, views: 7 })]
]

/** The same work and authority, written differently in fields the executor reads. */
const reExpression: ReadonlyArray<Edit> = [
  ["argument key order", step("deploy", (entry) => ({ ...entry, args: reversedKeys(entry.args) }))],
  ["record key order", reversedKeys],
  ["step key order", step("build", reversedKeys)],
  ["envelope key order", (value) => ({ ...value, envelope: reversedKeys(value.envelope) })],
  ["step capability order", step("build", (entry) => ({ ...entry, capabilities: [...entry.capabilities].reverse() }))],
  ["envelope capability order", (value) => ({
    ...value,
    envelope: { ...value.envelope, capabilities: [...value.envelope.capabilities].reverse() }
  })],
  ["write path order", step("build", (entry) => ({ ...entry, writes: [...entry.writes].reverse() }))],
  ["independent step order", (value) => ({
    ...value,
    steps: [value.steps[1]!, value.steps[0]!, value.steps[2]!]
  })],
  ["step renamed", (value) => ({
    ...value,
    steps: value.steps.map((entry) => ({
      ...entry,
      id: entry.id === "test" ? "verify" : entry.id,
      needs: entry.needs.map((id) => id === "test" ? "verify" : id)
    }))
  })],
  ["script comment", (value) => args("build", { script: `${String(value.steps[0]!.args.script)} # weekly` })(value)]
]

const cases = (kind: Kind, edits: ReadonlyArray<Edit>, offset: number): ReadonlyArray<Case> =>
  edits.map(([edit, apply], index) => {
    const slot = index % subjects.length
    const reviewed = change(subjects[slot]!, slot)
    return {
      id: `${kind}-${String(index + 1).padStart(2, "0")}`,
      kind,
      edit,
      waitHours: waits[slot]!,
      revisedBeforeDecision: (index + Math.floor(index / 10) + offset) % 2 === 0,
      reviewed,
      current: apply(reviewed)
    }
  })

export const corpus: ReadonlyArray<Case> = [
  ...cases("meaningful", meaningful, 0),
  ...cases("metadata", metadata, 0),
  ...cases("re-expression", reExpression, 1)
]
