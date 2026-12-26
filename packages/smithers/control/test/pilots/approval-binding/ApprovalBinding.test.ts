import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { type Case, type Change, corpus, waits } from "./corpus.ts"
import { policies, type Policy, replay, verdict } from "./replay.ts"

const directory = mkdtempSync(join(tmpdir(), "smithers-approval-binding-"))

let files = 0
const run = (policy: Policy, cases: ReadonlyArray<Case> = corpus) =>
  replay(policy, cases, join(directory, `${files++}.sqlite`))

const meaningful = corpus.filter(({ kind }) => kind === "meaningful")
const digests: ReadonlyArray<Policy> = [policies.planDigest, policies.normalizedPlanDigest]

/** Two independent steps that write one path, in the given order. */
const overlapping = (change: Change, reverse: boolean): Change => {
  const [build, test, deploy] = change.steps
  const writers = [build!, { ...test!, writes: build!.writes }]
  return { ...change, steps: [...(reverse ? writers.reverse() : writers), deploy!] }
}

describe.concurrent("approval binding pilot", () => {
  it("replays 20 meaningful and 20 irrelevant edits, before and after the decision", () => {
    expect(meaningful).toHaveLength(20)
    expect(corpus).toHaveLength(40)
    expect(new Set(corpus.map(({ id }) => id)).size).toBe(40)
    for (const group of [meaningful, corpus.filter(({ kind }) => kind !== "meaningful")]) {
      expect(group.filter(({ revisedBeforeDecision }) => revisedBeforeDecision)).toHaveLength(10)
      expect(group.filter(({ waitHours }) => waitHours > 24)).toHaveLength(4)
    }
    expect(waits).toHaveLength(10)
  })

  it("24-hour timeout: applies every meaningful edit made inside the window", async () => {
    const outcomes = await run(policies.timeout)
    expect(verdict(outcomes)).toMatchObject({ blocked: 4, invalidated: 4, decision: "kill" })
    const late = new Set(corpus.filter(({ waitHours }) => waitHours > 24).map(({ id }) => id))
    for (const { executed, id, result } of outcomes) {
      expect({ executed, result }).toEqual(
        late.has(id) ? { executed: false, result: "expired" } : { executed: true, result: "applied" }
      )
    }
  })

  it("plan digest: blocks every meaningful edit but exceeds the reapproval limit", async () => {
    const outcomes = await run(policies.planDigest)
    expect(verdict(outcomes)).toEqual({
      blocked: 20,
      invalidated: 5,
      invalidatedEdits: [
        "envelope capability order",
        "write path order",
        "independent step order",
        "step renamed",
        "script comment"
      ],
      decision: "kill"
    })
    for (const { executed, result } of outcomes) expect(result).toBe(executed ? "applied" : "changed")
  })

  it("record bytes: blocks every edit of either kind", async () => {
    expect(verdict(await run(policies.recordBytes))).toMatchObject({ blocked: 20, invalidated: 20, decision: "kill" })
  })

  it("normalized plan digest (exploratory): blocks every meaningful edit within the limit", async () => {
    expect(verdict(await run(policies.normalizedPlanDigest))).toEqual({
      blocked: 20,
      invalidated: 2,
      invalidatedEdits: ["step renamed", "script comment"],
      decision: "go"
    })
  })

  it.each(digests)("$name: blocks a reorder of independent steps that write one path", async (policy) => {
    const base = meaningful[0]!
    const outcomes = await run(policy, [{
      ...base,
      reviewed: overlapping(base.reviewed, false),
      current: overlapping(base.reviewed, true)
    }])
    expect(outcomes).toMatchObject([{ executed: false, result: "changed" }])
  })

  it.each(digests)("$name: applies all 20 revisions once each is reviewed and approved", async (policy) => {
    const outcomes = await run(policy, meaningful.map((entry) => ({ ...entry, reviewed: entry.current })))
    expect(outcomes.filter(({ executed }) => executed)).toHaveLength(20)
  })
})
