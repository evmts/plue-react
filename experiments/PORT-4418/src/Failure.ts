/**
 * What the engine's own rows say about one settled run, read the same way by
 * the cause index and by the plain SQL it is compared with.
 *
 * Only facts the engine already bounded and redacted are read: the run's
 * recorded `failure` (`@smthrs/engine-store` `RunState.Failure`). A run kept
 * before that field existed has only its raw cause, which can hold anything,
 * so it is reduced to `RunInspection.codeOf`'s closed code and no text.
 */

import { RunInspection } from "@smthrs/engine-store"
import * as Redaction from "@smthrs/journal/Redaction"
import * as Fingerprint from "./Fingerprint.ts"

/** The facts a host may turn into facets: never kept, only what `of` returns is. */
export interface RunFacts {
  readonly flow: string
  readonly door: string
  readonly actor: string
  /** The run's payload as stored, encoded and unredacted. */
  readonly payload: unknown
}

/**
 * Names a host gives its runs so failures can be compared with the runs that
 * worked: a region, a model, a repository. A pure function of the run. Return
 * few distinct values and nothing secret; each value is redacted and cut to
 * 200 characters before it is kept.
 */
export interface Facets {
  /** Change it with `of`: an index built under another version is rebuilt. */
  readonly version: string
  readonly of: (run: RunFacts) => Readonly<Record<string, string>>
}

/** A failure with its occurrence masked out, as `Fingerprint.consolidate` takes it. */
export type Problem = Fingerprint.Shape

const parse = (text: string | null): unknown => {
  if (text === null) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const field = (value: unknown, key: string): string | undefined => {
  const member = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined
  return typeof member === "string" ? member : undefined
}

/** The problem a failed run had. `failure` and `cause` are the JSON members `$.failure` and `$.result.exit.cause`. */
export const problemOf = (failure: string | null, cause: string | null): Problem => {
  const recorded = parse(failure)
  const tag = field(recorded, "tag")
  return tag === undefined
    ? { action: "", tag: RunInspection.codeOf(parse(cause)), text: "" }
    : { action: field(recorded, "action") ?? "", tag, text: Fingerprint.shapeOf(field(recorded, "message") ?? "") }
}

const clean = (value: string): string => String(Redaction.redactDiagnostic(value)).slice(0, 200)

/** One run's facets, sorted by name. `origin` and `payload` are the JSON members of the run's state. */
export const facetsOf = (
  facets: Facets | undefined,
  flow: string,
  origin: string | null,
  payload: string | null
): ReadonlyArray<readonly [facet: string, value: string]> => {
  const from = parse(origin)
  const door = field(from, "door") ?? "unknown"
  const actor = field(from, "actor") ?? "unknown"
  const named = facets === undefined ? {} : facets.of({ flow, door, actor, payload: parse(payload) })
  return Object.entries({ ...named, door, actor })
    .map(([facet, value]) => [facet, clean(value)] as const)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
}

/** How much more common a facet value is among a problem's runs than among all runs of the same flows. */
export interface Difference {
  readonly facet: string
  readonly value: string
  /** Of the problem's runs, the fraction with this value. */
  readonly share: number
  /** The fraction expected if the problem did not care: each flow's own rate, weighted by the problem's runs of it. */
  readonly expected: number
  /** The G statistic of that gap; chance alone exceeds 10.83 once in a thousand comparisons. */
  readonly strength: number
}

/** The strength below which a difference is not reported. */
export const minimumStrength = 10.83

/**
 * Compares a problem's runs with every settled run of the same flows, flow by
 * flow, so a facet that only tells the flows apart scores nothing.
 */
export const differences = (
  /** `[flow, facet, value, runs]` of the problem; facet `""` holds each flow's total. */
  problem: ReadonlyArray<readonly [string, string, string, number]>,
  /** The same for every settled run. */
  settled: ReadonlyArray<readonly [string, string, string, number]>
): ReadonlyArray<Difference> => {
  const key = (...parts: ReadonlyArray<string>) => parts.join("\u0000")
  const all = new Map(settled.map(([flow, facet, value, runs]) => [key(flow, facet, value), runs]))
  const totals = problem.filter(([, facet]) => facet === "")
  const runs = totals.reduce((sum, [, , , count]) => sum + count, 0)
  const values = new Map<string, { facet: string; value: string; runs: number }>()
  for (const [, facet, value, count] of problem) {
    if (facet === "") continue
    const name = key(facet, value)
    const seen = values.get(name)
    if (seen === undefined) values.set(name, { facet, value, runs: count })
    else seen.runs += count
  }
  const found: Array<Difference> = []
  for (const { facet, runs: count, value } of values.values()) {
    const share = count / runs
    let expected = 0
    for (const [flow, , , ofFlow] of totals) {
      expected += (ofFlow / runs) * ((all.get(key(flow, facet, value)) ?? 0) / (all.get(key(flow, "", "")) ?? 1))
    }
    if (share <= expected) continue
    const rest = share === 1 ? 0 : (1 - share) * Math.log((1 - share) / (1 - expected))
    const strength = 2 * runs * (share * Math.log(share / expected) + rest)
    if (strength >= minimumStrength) found.push({ facet, value, share, expected, strength })
  }
  return found.sort((left, right) =>
    right.strength - left.strength || (left.facet + left.value < right.facet + right.value ? -1 : 1))
}
