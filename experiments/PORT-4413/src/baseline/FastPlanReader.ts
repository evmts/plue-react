/**
 * The best improvement found on the current stack: same tables, same rows,
 * same keys and digests, read several times faster.
 *
 * Profiling the shipped `PlanStore.get` puts most of its time in
 * `@smthrs/canonical`'s built-in detection, which throws and catches about
 * fourteen `TypeError`s for every plain object it hashes. Rows read back from
 * `node_json` come from `JSON.parse`, so they cannot hold a built-in, and
 * hashing them needs none of those probes.
 *
 * This reader keeps the shipped schema decode and the shipped conflict
 * analysis and replaces only key derivation. It accepts a plan when every
 * check passes. Anything else goes to the shipped `get`, which owns the
 * verdict and its error, so the fast path can only ever agree with it.
 */
import * as PlanStore from "@smthrs/plan-store/PlanStore"
import * as FileSet from "@smthrs/plan/FileSet"
import * as KeyMaterial from "@smthrs/plan/KeyMaterial"
import * as Plan from "@smthrs/plan/Plan"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SqlClient from "effect/sql/SqlClient"
import { canonical, encodeText } from "../internal/Codec.ts"

/** The plan package's own conflict analysis, which its export map keeps private. */
type Annotate = (nodes: ReadonlyArray<Plan.PlanNode>) => Effect.Effect<{
  readonly conflicts: ReadonlyMap<string, ReadonlyArray<Plan.ConflictAnnotation>>
  readonly ordering: ReadonlyMap<string, ReadonlyArray<string>>
}, unknown>

const conflictAnalysis = new URL("./internal/ConflictAnnotation.js", import.meta.resolve("@smthrs/plan/Plan"))

const normalized = (values: ReadonlyArray<string>) =>
  [...new Set(values.map((value) => value.normalize("NFC")))].sort()

const decodeNode = Schema.decodeUnknownEffect(Schema.fromJsonString(Plan.PlanNode))

interface Row {
  readonly flow: string
  readonly base_digest: string
  readonly digest: string
  readonly generation: number
  readonly node_json: string | null
}

export const make = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const digests = yield* Digest.Digest
  const store = yield* PlanStore.PlanStore
  const { annotate } = yield* Effect.promise(() =>
    import(conflictAnalysis.href) as Promise<{ readonly annotate: Annotate }>
  )
  const derive = (material: unknown) =>
    Effect.map(digests.digestHex(Digest.sha256, encodeText(canonical(material))), (hex) => `key1_${hex}`)

  const keyOf = (node: Plan.PlanNode, keys: ReadonlyMap<string, string>) => {
    const { material } = node
    const identity = {
      body: {
        version: material.version,
        declaration: material.body,
        nondeterministic: material.nondeterministic,
        effects: node.effects,
        placement: material.placement
      },
      inputs: Object.fromEntries(material.inputs.map((input, index) => {
        if (input._tag === "Literal") return [index, { kind: "literal", value: input.value }]
        const reference = input._tag === "Pending" ? "pending" : input.path.length > 0 ? "ref-projected" : "ref"
        return [index, {
          kind: "digest",
          digest: keys.get(input.from),
          reference,
          ...(reference === "ref-projected" && input._tag === "Ref" ? { path: input.path } : {})
        }]
      })),
      layers: normalized(material.layers),
      capabilities: { declared: normalized(material.capabilities) }
    }
    return derive(
      material.kind === "sealed"
        ? { kind: "content", ...identity }
        : { kind: "plan-declaration", tier: material.kind, ...identity }
    )
  }

  const digestOf = (planId: string, flow: string, nodes: ReadonlyArray<Plan.PlanNode>) =>
    derive({
      kind: "content",
      body: { kind: "plan", planId, flow },
      inputs: {
        nodes: {
          kind: "literal",
          value: nodes.map(({ generation: _generation, material: _material, ...approved }) => approved)
        }
      },
      layers: [],
      capabilities: {}
    })

  /** The plan when every check passes, and nothing when any does not. */
  const verify = Effect.fnUntraced(function*(planId: string, rows: ReadonlyArray<Row>) {
    const row = rows[0]!
    const nodes = yield* Effect.forEach(
      rows.filter((entry) => entry.node_json !== null),
      (entry) => decodeNode(entry.node_json)
    )
    if (nodes.length > Plan.maximumPlanNodes) return undefined
    const keys = new Map<string, string>()
    let previous = 0
    for (const node of nodes) {
      if (keys.has(node.id) || node.generation < previous || node.generation > previous + 1) return undefined
      const removes = node.effects.removes ?? []
      if (removes.length > 0) {
        const writes = FileSet.expand(node.effects.writes)
        if (removes.some((removal) => writes.some((entry) => FileSet.overlaps(entry, removal)))) return undefined
      }
      // The compiler records material order, so every reference points back.
      if (KeyMaterial.dependencies(node.material).some((dependency) => !keys.has(dependency))) return undefined
      if ((yield* keyOf(node, keys)) !== node.key) return undefined
      keys.set(node.id, node.key)
      previous = node.generation
    }
    if (previous !== Number(row.generation)) return undefined
    const { conflicts, ordering } = yield* annotate(
      nodes.map((node) => ({ ...node, dependsOn: KeyMaterial.dependencies(node.material), conflicts: [] }))
    )
    for (const node of nodes) {
      const dependsOn = [...KeyMaterial.dependencies(node.material), ...(ordering.get(node.id) ?? [])]
      if (
        canonical(node.dependsOn) !== canonical(dependsOn) ||
        canonical(node.conflicts) !== canonical(conflicts.get(node.id) ?? []) ||
        canonical(node.material.effects ?? null) !== canonical(node.effects)
      ) return undefined
    }
    const base = yield* digestOf(planId, row.flow, nodes.filter((node) => node.generation === 0))
    const digest = previous === 0 ? base : yield* digestOf(planId, row.flow, nodes)
    if (base !== row.base_digest || digest !== row.digest) return undefined
    return {
      planId,
      flow: row.flow,
      generation: previous,
      baseDigest: base as Plan.Plan["baseDigest"],
      digest: digest as Plan.Plan["digest"],
      nodes
    } satisfies Plan.Plan
  })

  const get: PlanStore.Service["get"] = Effect.fn("FastPlanReader.get")(function*(planId) {
    const rows = yield* sql<Row>`
      SELECT p.flow, p.base_digest, p.digest, p.generation, n.node_json
      FROM flows_plans p LEFT JOIN flows_plan_nodes n ON n.plan_id = p.plan_id
      WHERE p.plan_id = ${planId} ORDER BY n.ordinal
    `.pipe(Effect.orElseSucceed((): ReadonlyArray<Row> => []))
    if (rows.length === 0) return yield* store.get(planId)
    const plan = yield* verify(planId, rows).pipe(Effect.orElseSucceed(() => undefined))
    return plan === undefined ? yield* store.get(planId) : Option.some(plan)
  })

  return { get }
})
