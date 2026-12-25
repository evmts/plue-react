/** Random plans and random edits of them, small enough to compile by the hundred. */
import type * as KeyMaterial from "@smthrs/plan/KeyMaterial"
import * as fc from "fast-check"
import { type Step, uncaptured } from "./Harness.ts"

interface Seed {
  readonly body: number
  readonly refs: ReadonlyArray<number>
  readonly pending: ReadonlyArray<number>
  readonly write: number
  readonly read: number
  readonly priority: number
  readonly lane: boolean
  readonly tier: boolean
  readonly literal: unknown
  readonly closure: boolean
}

/** Few bodies and paths, so equal keys, conflicts and inferred edges are common. */
const seed: fc.Arbitrary<Seed> = fc.record({
  body: fc.nat(3),
  refs: fc.uniqueArray(fc.nat(30), { maxLength: 2 }),
  pending: fc.uniqueArray(fc.nat(30), { maxLength: 1 }),
  write: fc.nat(12),
  read: fc.nat(12),
  priority: fc.nat(2),
  lane: fc.boolean(),
  tier: fc.nat(9).map((roll) => roll === 0),
  literal: fc.option(fc.jsonValue({ maxDepth: 2 }), { nil: undefined, freq: 3 }),
  closure: fc.boolean()
})

const stepOf = (id: string, from: Seed, earlier: ReadonlyArray<string>): Step => {
  const pick = (choices: ReadonlyArray<number>) =>
    earlier.length === 0 ? [] : [...new Set(choices.map((choice) => earlier[choice % earlier.length]!))]
  return {
    id,
    body: from.closure ? uncaptured(`source${from.body}`, "first") : { action: from.body },
    inputs: from.literal === undefined ? [] : [{ _tag: "Literal", value: from.literal } satisfies KeyMaterial.InputRef],
    from: pick(from.refs),
    after: pick(from.pending),
    writes: from.write < 3 ? [`out/${from.write}`] : [],
    reads: from.read < 3 ? [`src/${from.read}`] : [],
    priority: from.priority,
    tier: from.tier ? "compensable" : "sealed",
    conflict: from.lane ? "lane" : "serialize"
  }
}

export const steps = (minLength: number, maxLength: number): fc.Arbitrary<ReadonlyArray<Step>> =>
  fc.array(seed, { minLength, maxLength }).map((seeds) =>
    seeds.reduce<ReadonlyArray<Step>>(
      (built, from, index) => [...built, stepOf(`n${index}`, from, built.map((step) => step.id))],
      []
    )
  )

type Edit =
  | { readonly kind: "body" | "reissue" | "priority" | "remove" | "rename" | "swap"; readonly at: number }
  | { readonly kind: "insert" | "replace"; readonly at: number; readonly seed: Seed }

export const edits: fc.Arbitrary<ReadonlyArray<Edit>> = fc.array(
  fc.oneof(
    fc.record({ kind: fc.constantFrom("body", "reissue", "priority", "remove", "rename", "swap"), at: fc.nat(40) }),
    fc.record({ kind: fc.constantFrom("insert", "replace"), at: fc.nat(40), seed })
  ),
  { maxLength: 4 }
)

const renameIn = (list: ReadonlyArray<Step>, rename: (id: string) => string | undefined): ReadonlyArray<Step> => {
  const names = (ids: ReadonlyArray<string> | undefined) => (ids ?? []).flatMap((id) => rename(id) ?? [])
  return list.map((step) => ({ ...step, from: names(step.from), after: names(step.after) }))
}

/** Applies edits that keep every reference pointing at an earlier step. */
export const apply = (original: ReadonlyArray<Step>, changes: ReadonlyArray<Edit>): ReadonlyArray<Step> =>
  changes.reduce((list, change, order) => {
    const at = list.length === 0 ? 0 : change.at % list.length
    const target = list[at]
    if (change.kind === "insert" || target === undefined) {
      if (!("seed" in change)) return list
      return [...list.slice(0, at), stepOf(`new${order}`, change.seed, list.slice(0, at).map((step) => step.id)), ...list.slice(at)]
    }
    switch (change.kind) {
      case "body":
        return list.map((step, index) => index === at ? { ...step, body: { action: `edited${order}` } } : step)
      case "reissue": {
        const source = (target.body as { continuation?: { resumeDigest: string } }).continuation?.resumeDigest
        if (source === undefined) return list
        return list.map((step, index) => index === at ? { ...step, body: uncaptured(source, `again${order}`) } : step)
      }
      case "priority":
        return list.map((step, index) => index === at ? { ...step, priority: (step.priority ?? 0) + 1 } : step)
      case "replace":
        return list.map((step, index) =>
          index === at ? stepOf(step.id, change.seed, list.slice(0, at).map((other) => other.id)) : step
        )
      case "remove":
        return renameIn(list.filter((_, index) => index !== at), (id) => id === target.id ? undefined : id)
      case "rename":
        return renameIn(list, (id) => id === target.id ? `${id}'` : id).map((step, index) =>
          index === at ? { ...step, id: `${step.id}'` } : step
        )
      case "swap": {
        const next = list[at + 1]
        if (next === undefined || [...next.from ?? [], ...next.after ?? []].includes(target.id)) return list
        return [...list.slice(0, at), next, target, ...list.slice(at + 2)]
      }
    }
  }, original)
