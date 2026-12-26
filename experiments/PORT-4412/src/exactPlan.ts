/**
 * Approach B, part 3: the published, unmodified `Plan.compile` running with the
 * exact analysis.
 *
 * The compiler reads its overlap predicate and candidate index from an Effect
 * `Context.Reference`. A reference is found by its key, so providing the same
 * key swaps the analysis with no fork, no patch and no change to step keys.
 */
import type * as FileSet from "@smthrs/plan/FileSet"
import type * as Plan from "@smthrs/plan/Plan"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as PathIndex from "./pathIndex.ts"
import { overlaps, witness } from "./pathLanguage.ts"

interface Analysis {
  readonly candidates: typeof PathIndex.make
  readonly overlaps: (left: FileSet.Entry, right: FileSet.Entry) => boolean
}

const Analysis = Context.Reference<Analysis>("@smthrs/plan/internal/ConflictAnnotation/Analysis", {
  defaultValue: () => {
    throw new Error("the exact analysis must be provided")
  }
})

/** Runs any `@smthrs/plan` effect (`compile`, `append`, `verify`, a scheduler run) under the exact analysis. */
export const withExactAnalysis = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, Analysis, { candidates: PathIndex.make, overlaps })

export interface Collision {
  readonly later: string
  readonly earlier: string
  readonly path: string
}

const produced = (node: Plan.PlanNode): ReadonlyArray<FileSet.Entry> => [
  ...flatten(node.effects.writes),
  ...node.effects.removes ?? []
]
const flatten = (entries: ReadonlyArray<FileSet.Declaration>): ReadonlyArray<FileSet.Entry> =>
  entries.flatMap((entry) => typeof entry !== "string" && entry._tag === "Filegroup" ? entry.entries : [entry])

/** One concrete shared path for each ordering edge the analysis inferred. */
export const explain = (plan: Plan.Plan): ReadonlyArray<Collision> => {
  const nodes = new Map(plan.nodes.map((node) => [node.id, node]))
  return plan.nodes.flatMap((node) => {
    const declared = new Set(node.material.inputs.flatMap((input) => input._tag === "Literal" ? [] : [input.from]))
    return node.dependsOn.filter((id) => !declared.has(id)).flatMap((id) => {
      const touches = [...produced(node), ...flatten(node.effects.reads)]
      for (const output of produced(nodes.get(id)!)) {
        for (const entry of touches) {
          const path = witness(entry, output)
          if (path !== undefined) return [{ later: node.id, earlier: id, path }]
        }
      }
      return []
    })
  })
}
