/**
 * Deterministic graph tests in the mould of Skyframe's `GraphTester`: a graph
 * is declared as data, compiled, and asserted on. Nothing here touches a
 * clock, a filesystem, or a network:
 * makes that a law, and a test that needed any of them would be evidence the
 * law was broken.
 */
import { describe, expect, it } from "@effect/vitest"
import { StoredKey } from "@smthrs/keys"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import * as FastCheck from "fast-check"
import { effectProperty } from "../../../../repo-targets/test-utils/effect-property.mjs"
import * as FileSet from "../src/FileSet.ts"
import { Analysis } from "../src/internal/ConflictAnnotation.ts"
import * as EffectCandidates from "../src/internal/EffectCandidates.ts"
import * as KeyMaterial from "../src/KeyMaterial.ts"
import * as Plan from "../src/Plan.ts"
import * as PlanDiff from "../src/PlanDiff.ts"
import * as Planned from "../src/Planned.ts"
import * as StepKey from "../src/StepKey.ts"
import { compile, draft, effects } from "../src/test/PlanFixtures.ts"
import { withCrypto, withCryptoFailure } from "./Crypto.ts"
import { params } from "./FastCheckParams.ts"

const prop = effectProperty(it.effect)

const keyOf = (plan: Plan.Plan, id: string) => plan.nodes.find((node) => node.id === id)!.key

const propertyParams = params(100)

const draftSpec = FastCheck.tuple(
  FastCheck.jsonValue({ stringUnit: "grapheme" }),
  FastCheck.integer({ min: -100, max: 100 }),
  FastCheck.constantFrom<Plan.PlanNode["kind"]>("step", "agent", "merge"),
  FastCheck.constantFrom<Plan.PairStrategy>("serialize", "lane", "fail"),
  FastCheck.constantFrom<Plan.RuntimeStrategy>("delay-rebase", "stop-merge")
)

describe("Plan.compile", () => {
  it.effect("retains an undefined literal and its key through persisted plan JSON", () =>
    Effect.gen(function*() {
      const before = yield* withCrypto(compile([
        draft("void", { inputs: [{ _tag: "Literal", value: undefined }] })
      ]))
      const json = JSON.stringify(before)
      const after = Schema.decodeUnknownSync(Schema.fromJsonString(Plan.Plan))(json)
      expect(after).toEqual(before)
      expect(Object.hasOwn(after.nodes[0]!.material.inputs[0]!, "value")).toBe(true)
      expect(yield* withCrypto(Plan.verify(after))).toEqual(before)
    }))

  it("yields during dense writer inference so interruption can stop the pass", async () => {
    const controller = new AbortController()
    let comparisons = 0
    const result = await Effect.runPromiseExit(
      withCrypto(compile(
        Array.from({ length: 400 }, (_, index) => draft(`dense-${index}`, { writes: ["shared"] }))
      )).pipe(Effect.provideService(Analysis, {
        candidates: EffectCandidates.make,
        overlaps: (left, right) => {
          if (++comparisons === 1) queueMicrotask(() => controller.abort())
          return FileSet.overlaps(left, right)
        }
      })),
      { signal: controller.signal }
    )
    expect(Exit.hasInterrupts(result)).toBe(true)
    expect(comparisons).toBeGreaterThan(0)
    expect(comparisons).toBeLessThan(5_000)
  })

  // The edge and conflict counts pin the work; the wall clock is only a hang
  // guard. About 2.6 s of CPU stretches past the package's 30 s default on a
  // saturated runner, so this case gets its own ceiling.
  it.effect(
    "completes 400 overlapping writers with the existing conflict and edge order",
    () =>
      Effect.gen(function*() {
        const plan = yield* withCrypto(compile(
          Array.from({ length: 400 }, (_, index) => draft(`dense-${index}`, { writes: ["shared"] }))
        ))
        // Approval digest captured from the original ascending conflict pass.
        expect(plan.digest).toBe("key1_5b86940214d53ada9bcc937b4c346610b5e458f2d967534b8f2bb01b32ea50d0")
        expect(plan.nodes.reduce((total, node) => total + node.dependsOn.length, 0)).toBe(79_800)
        expect(plan.nodes[399]!.dependsOn).toEqual(plan.nodes.slice(0, 399).map((node) => node.id))
        expect(plan.nodes.every((node) => node.conflicts.length === 399)).toBe(true)
      }),
    120_000
  )

  it.effect("refuses dense lane annotations at the candidate-pair budget", () =>
    Effect.gen(function*() {
      const failure = yield* withCryptoFailure(compile(
        Array.from({ length: 710 }, (_, index) =>
          draft(`lane-${index}`, { writes: ["shared"], conflictStrategy: "lane" }))
      ))
      expect(failure).toMatchObject({ code: "graph_too_large", message: expect.stringContaining("work budget") })
    }))

  it.effect("refuses excessive overlap work below the candidate-pair budget", () =>
    Effect.gen(function*() {
      const writes = Array.from({ length: 3_200 }, (_, index) => `out/${index}`)
      const failure = yield* withCryptoFailure(compile([draft("a", { writes }), draft("b", { writes })]))
      expect(failure).toMatchObject({ code: "graph_too_large", message: expect.stringContaining("work budget") })
      const readerFailure = yield* withCryptoFailure(compile([
        draft("reader", { reads: writes }),
        draft("writer", { writes })
      ]))
      expect(readerFailure).toMatchObject({ code: "graph_too_large" })
    }))

  it.effect("preserves explicit version ordering through a long converging dependency graph", () =>
    Effect.gen(function*() {
      const chain = Array.from({ length: 2_100 }, (_, index) =>
        draft(`version-${index}`, {
          inputs: [{ _tag: "Pending", from: index === 0 ? "reader" : `version-${index - 1}` }]
        }))
      const plan = yield* withCrypto(compile([
        draft("reader", { reads: ["source"] }),
        ...chain,
        draft("writer", {
          writes: ["source"],
          inputs: [{ _tag: "Pending", from: "version-2098" }, { _tag: "Pending", from: "version-2099" }]
        })
      ]))
      expect(plan.nodes[0]!.dependsOn).toEqual([])
      expect(plan.nodes.at(-1)!.dependsOn).toEqual(["version-2098", "version-2099"])
    }))

  it.effect("updates a wide set of cached descendants after reader inference", () =>
    Effect.gen(function*() {
      const children = Array.from({ length: 2_100 }, (_, index) =>
        draft(`child-${index}`, {
          inputs: [{ _tag: "Pending", from: "parent" }],
          writes: [`out/${index}`]
        }))
      const plan = yield* withCrypto(compile([
        {
          ...draft("parent"),
          effects: { reads: ["source"], writes: [{ _tag: "TreeArtifact", path: "out" }], boundaryMode: "hard" }
        },
        ...children,
        draft("producer", { writes: ["source"] })
      ]))
      expect(plan.nodes[0]!.dependsOn).toEqual(["producer"])
      expect(plan.nodes.slice(1, -1).every((node) => node.dependsOn.length === 1 && node.dependsOn[0] === "parent"))
        .toBe(true)
    }))

  it.effect("refreshes cached descendants after inferring a reader dependency", () =>
    Effect.gen(function*() {
      const plan = yield* withCrypto(compile([
        draft("parent", { reads: ["source"], writes: ["shared"] }),
        draft("child", {
          inputs: [{ _tag: "Pending", from: "parent" }],
          reads: ["source"],
          writes: ["shared"]
        }),
        draft("producer", { writes: ["source"] })
      ]))
      expect(plan.nodes.map((node) => node.dependsOn)).toEqual([["producer"], ["parent"], []])
      expect(yield* withCrypto(Plan.verify(JSON.parse(JSON.stringify(plan))))).toEqual(plan)
    }))

  it.effect("builds one candidate index when verifying hundreds of writer generations", () =>
    Effect.gen(function*() {
      // Generation is outside the approval projection. Distinct producers
      // have the same edges/annotations whether compiled together or appended.
      const flat = yield* withCrypto(compile(
        Array.from({ length: 401 }, (_, index) => draft(`history-${index}`, { writes: [`out/${index}`] }))
      ))
      const base = yield* withCrypto(compile([draft("history-0", { writes: ["out/0"] })]))
      const imported = JSON.parse(JSON.stringify(flat))
      imported.baseDigest = base.digest
      imported.generation = 400
      imported.nodes.forEach((node: { generation: number }, index: number) => {
        node.generation = index
      })
      let indexes = 0
      const verified = yield* withCrypto(Plan.verify(imported)).pipe(Effect.provideService(Analysis, {
        candidates: (produced) => {
          indexes++
          return EffectCandidates.make(produced)
        },
        overlaps: FileSet.overlaps
      }))
      expect(verified).toEqual(imported)
      expect(indexes).toBe(1)
    }))

  it.effect("orders topologically, keys every node, and defaults its annotations", () =>
    Effect.gen(function*() {
      const plan = yield* withCrypto(compile([
        draft("late", { inputs: [{ _tag: "Ref", from: "early", path: [] }] }),
        draft("early")
      ]))
      // Transient key views must never escape into a plan sent to a worker.
      expect(structuredClone(plan)).toEqual(plan)
      expect(plan.nodes.map((node) => node.id)).toEqual(["early", "late"])
      expect(plan.nodes.every((node) => node.key.startsWith("key1_"))).toBe(true)
      expect(plan.nodes[0]).toMatchObject({ kind: "step", priority: 0, strategy: "serialize", runtime: "delay-rebase" })
      expect(plan.digest).toBe(plan.baseDigest)
      expect(plan.generation).toBe(0)
    }))

  it.effect("captures draft data before the lazy effect runs and freezes the compiled plan", () =>
    Effect.gen(function*() {
      const body = { x: 1 }
      const writes = ["shared.txt"]
      const pending = compile([
        draft("first", { body, writes }),
        draft("second", { writes: ["shared.txt"] })
      ], "immutable")

      body.x = 2
      writes[0] = "changed-before-run.txt"
      const plan = yield* withCrypto(pending)
      const key = plan.nodes[0]!.key
      const digest = plan.digest

      body.x = 3
      writes[0] = "changed-after-run.txt"

      expect(plan.nodes[0]!.material.body).toEqual({ x: 1 })
      expect(plan.nodes[0]!.effects.writes).toEqual(["shared.txt"])
      expect(plan.nodes[0]!.key).toBe(key)
      expect(plan.digest).toBe(digest)
      expect(Object.isFrozen(plan)).toBe(true)
      expect(Object.isFrozen(plan.nodes)).toBe(true)
      for (const node of plan.nodes) {
        expect(Object.isFrozen(node)).toBe(true)
        expect(Object.isFrozen(node.dependsOn)).toBe(true)
        expect(Object.isFrozen(node.conflicts)).toBe(true)
        for (const conflict of node.conflicts) {
          expect(Object.isFrozen(conflict)).toBe(true)
          expect(Object.isFrozen(conflict.paths)).toBe(true)
        }
      }
      expect(() => {
        ;(plan.nodes[0] as unknown as { id: string }).id = "rewritten"
      }).toThrow(TypeError)
    }))

  it.effect("mirrors a cyclic toJSON value and preserves shared references", () =>
    Effect.gen(function*() {
      const shared = { value: 1 }
      const cyclic: { value: number; self?: unknown; readonly toJSON: () => { readonly value: number } } = {
        value: 2,
        toJSON() {
          return { value: this.value }
        }
      }
      cyclic.self = cyclic

      const plan = yield* withCrypto(compile([draft("node", {
        body: { cyclic, left: shared, right: shared }
      })]))
      const body = plan.nodes[0]!.material.body as {
        cyclic: { value: number }
        left: { value: number }
        right: { value: number }
      }

      expect(body.cyclic).toEqual({ value: 2 })
      expect(body.cyclic).not.toBe(cyclic)
      expect(body.left).not.toBe(shared)
      expect(body.left).toBe(body.right)
      expect(Object.isFrozen(body)).toBe(true)
      expect(Object.isFrozen(body.cyclic)).toBe(true)
      expect(Object.isFrozen(body.left)).toBe(true)
    }))

  it.effect("stores a frozen Date mirror without letting caller mutation move keyed material", () =>
    Effect.gen(function*() {
      const date = new Date(0)
      const node = draft("node", { body: date })
      const expectedKey = yield* withCrypto(StepKey.fromKeyMaterial({
        ...node.material,
        effects: node.effects
      }, {}))
      const plan = yield* withCrypto(compile([node]))
      const stored = plan.nodes[0]!.material.body
      const digest = plan.digest

      expect(stored).toBe("1970-01-01T00:00:00.000Z")
      expect(stored).not.toBe(date)
      expect(Object.isFrozen(stored)).toBe(true)
      expect(plan.nodes[0]!.key).toBe(expectedKey)

      date.setTime(86_400_000)
      expect(plan.nodes[0]!.material.body).toBe("1970-01-01T00:00:00.000Z")
      expect(plan.digest).toBe(digest)
      const changed = yield* withCrypto(compile([draft("node", { body: new Date(86_400_000) })]))
      expect(changed.nodes[0]!.key).not.toBe(plan.nodes[0]!.key)
    }))

  it.effect("stores frozen URL and custom toJSON mirrors under their original keys", () =>
    Effect.gen(function*() {
      class CustomJson {
        readonly value: number
        constructor(value: number) {
          this.value = value
        }
        readonly toJSON = () => ({ value: this.value })
      }

      const url = new URL("https://example.test/original")
      const custom = new CustomJson(1)
      const nodes = [draft("url", { body: url }), draft("custom", { body: custom })]
      const expectedKeys = yield* Effect.forEach(nodes, (node) =>
        withCrypto(StepKey.fromKeyMaterial({ ...node.material, effects: node.effects }, {})))
      const plan = yield* withCrypto(compile(nodes))
      const digest = plan.digest

      expect(plan.nodes[0]!.material.body).toBe("https://example.test/original")
      expect(plan.nodes[0]!.material.body).not.toBe(url)
      expect(Object.isFrozen(plan.nodes[0]!.material.body)).toBe(true)
      expect(plan.nodes[1]!.material.body).toEqual({ value: 1 })
      expect(plan.nodes[1]!.material.body).not.toBe(custom)
      expect(Object.isFrozen(plan.nodes[1]!.material.body)).toBe(true)
      expect(plan.nodes.map((node) =>
        node.key
      )).toEqual(expectedKeys)

      url.pathname = "/changed"
      ;(custom as { value: number }).value = 2
      expect(plan.nodes[0]!.material.body).toBe("https://example.test/original")
      expect(plan.nodes[1]!.material.body).toEqual({ value: 1 })
      expect(plan.digest).toBe(digest)
    }))

  it.effect("refuses unsupported material prototypes without exposing their values", () =>
    Effect.gen(function*() {
      class Unsupported {
        readonly credential: string
        constructor(credential: string) {
          this.credential = credential
        }
      }
      const failure = yield* withCryptoFailure(
        compile([draft("class-node", { body: { hidden: new Unsupported("TOP-SECRET-CLASS") } })])
      )

      expect(failure).toMatchObject({ code: "invalid_node" })
      expect((failure as Plan.PlanError).message).toContain("Node class-node")
      expect((failure as Plan.PlanError).message).toContain("$.body.hidden")
      expect((failure as Plan.PlanError).message).not.toContain("TOP-SECRET-CLASS")
    }))

  it.effect("refuses appended material accessors without invoking or exposing them", () =>
    Effect.gen(function*() {
      const base = yield* withCrypto(compile([draft("root")]))
      let calls = 0
      const body = Object.defineProperty({}, "credential", {
        enumerable: true,
        get: () => {
          calls++
          return "TOP-SECRET-ACCESSOR"
        }
      })
      const failure = yield* withCryptoFailure(Plan.append(base, [draft("accessor-node", { body })]))

      expect(failure).toMatchObject({ code: "invalid_node" })
      expect((failure as Plan.PlanError).message).toContain("Node accessor-node")
      expect((failure as Plan.PlanError).message).toContain("$.body.credential")
      expect((failure as Plan.PlanError).message).not.toContain("TOP-SECRET-ACCESSOR")
      expect(calls).toBe(0)
    }))

  it.effect("maps a throwing toJSON to a redacted typed material error", () =>
    Effect.gen(function*() {
      const body = {
        toJSON(): never {
          throw new Error("TOP-SECRET-TO-JSON")
        }
      }
      const failure = yield* withCryptoFailure(compile([draft("throwing-node", { body })]))

      expect(failure).toMatchObject({
        code: "invalid_node",
        message: "Node throwing-node has invalid material payload at $"
      })
      expect((failure as Plan.PlanError).message).not.toContain("TOP-SECRET-TO-JSON")
    }))

  it.effect("keeps planned proxies on the canonical serializer's refusal path", () =>
    Effect.gen(function*() {
      const failure = yield* withCryptoFailure(
        compile([draft("planned-node", { body: { result: Planned.make("upstream") } })])
      )

      expect(failure).toMatchObject({ _tag: "SchemaError" })
      expect(failure.message).toContain("canonicalization_failed")
    }))

  it.effect("pins recursive-compatible ordering for a non-trivial graph", () =>
    Effect.gen(function*() {
      const plan = yield* withCrypto(compile([
        draft("final", {
          inputs: [
            { _tag: "Ref", from: "left", path: [] },
            { _tag: "Ref", from: "right", path: [] }
          ]
        }),
        draft("right", { inputs: [{ _tag: "Ref", from: "root", path: [] }] }),
        draft("independent"),
        draft("left", { inputs: [{ _tag: "Ref", from: "root", path: [] }] }),
        draft("root")
      ]))

      expect(plan.nodes.map((node) => node.id)).toEqual(["root", "left", "right", "final", "independent"])
    }))

  it.effect(
    "compiles a 10,000-node Ref chain in both declaration orders without native recursion",
    () =>
      Effect.gen(function*() {
        const size = Plan.maximumPlanNodes
        const ids = Array.from({ length: size }, (_, index) => `chain-${index}`)
        const nodes = ids.map((id, index) =>
          draft(id, {
            inputs: index === 0 ? [] : [{ _tag: "Ref", from: ids[index - 1]!, path: [] }]
          })
        )
        const forward = yield* withCrypto(compile(nodes, "large-forward"))
        const reverse = yield* withCrypto(compile([...nodes].reverse(), "large-reverse"))

        expect(forward.nodes.map((node) => node.id)).toEqual(ids)
        expect(reverse.nodes.map((node) => node.id)).toEqual(ids)
        const overflow = yield* withCryptoFailure(Plan.append(forward, [draft("chain-overflow")]))
        expect(overflow).toMatchObject({
          code: "graph_too_large",
          message: `A plan may contain at most ${Plan.maximumPlanNodes} nodes, received ${Plan.maximumPlanNodes + 1}`
        })
      }),
    // Measured 5.7s on the developer machine and roughly seven times that on a
    // two-core runner, against vitest's 30s default: five times the headroom
    // here and none there, so it timed out on CI while passing locally. The
    // budget is explicit rather than inherited, and generous enough that only
    // a real complexity regression in `Plan.compile` can reach it.
    120_000
  )

  it.effect("refuses a graph above the documented node bound before quadratic analysis", () =>
    Effect.gen(function*() {
      const nodes = Array.from({ length: Plan.maximumPlanNodes + 1 }, (_, index) => draft(`wide-${index}`))
      const failure = yield* withCryptoFailure(compile(nodes, "too-large"))
      expect(failure).toMatchObject({
        code: "graph_too_large",
        message: `A plan may contain at most ${Plan.maximumPlanNodes} nodes, received ${Plan.maximumPlanNodes + 1}`
      })
    }))

  it.effect("re-keys the dependent cone and nothing else when a leaf's declaration changes", () =>
    Effect.gen(function*() {
      const before = yield* withCrypto(compile([
        draft("source", { body: { seed: 1 } }),
        draft("derived", { inputs: [{ _tag: "Ref", from: "source", path: [] }] }),
        draft("sibling")
      ]))
      const after = yield* withCrypto(compile([
        draft("source", { body: { seed: 2 } }),
        draft("derived", { inputs: [{ _tag: "Ref", from: "source", path: [] }] }),
        draft("sibling")
      ]))
      expect(keyOf(after, "source")).not.toBe(keyOf(before, "source"))
      expect(keyOf(after, "derived")).not.toBe(keyOf(before, "derived"))
      expect(keyOf(after, "sibling")).toBe(keyOf(before, "sibling"))
      expect(after.digest).not.toBe(before.digest)
    }))

  it.effect("renaming a node changes no key — ids are lookup addresses, never hashed", () =>
    Effect.gen(function*() {
      const left = yield* withCrypto(compile([draft("a"), draft("b", { inputs: [{ _tag: "Pending", from: "a" }] })]))
      const right = yield* withCrypto(compile([
        draft("renamed", { body: { action: "a" } }),
        draft("b", { inputs: [{ _tag: "Pending", from: "renamed" }] })
      ]))
      expect(keyOf(right, "b")).toBe(keyOf(left, "b"))
    }))

  it.effect("serializes overlapping writers in declaration order without re-keying them", () =>
    Effect.gen(function*() {
      const disjoint = yield* withCrypto(compile([
        draft("first", { writes: ["log"] }),
        draft("second", { writes: ["out"] })
      ]))
      const plan = yield* withCrypto(compile([
        draft("first", { writes: ["out", "log"] }),
        draft("second", { writes: ["out"] })
      ]))
      const second = plan.nodes.find((node) => node.id === "second")!
      expect(second.dependsOn).toEqual(["first"])
      expect(second.conflicts).toEqual([{
        with: "first",
        paths: ["out"],
        strategy: "serialize",
        runtime: "delay-rebase"
      }])
      expect(plan.nodes[0]!.conflicts).toEqual([{
        with: "second",
        paths: ["out"],
        strategy: "serialize",
        runtime: "delay-rebase"
      }])
      // The ordering edge is not key material: a serialized node computes the
      // same result, so it must keep its cache hit.
      expect(keyOf(plan, "second")).toBe(keyOf(disjoint, "second"))
    }))

  it.effect("serializes canonically equivalent Unicode writer paths", () =>
    Effect.gen(function*() {
      const nfc = "caf\u00e9.txt"
      const nfd = nfc.normalize("NFD")
      const plan = yield* withCrypto(compile([
        draft("composed", { writes: [nfc] }),
        draft("decomposed", { writes: [nfd] })
      ]))

      expect(plan.nodes[0]!.conflicts).toMatchObject([{ with: "decomposed", paths: [nfc] }])
      expect(plan.nodes[1]).toMatchObject({
        dependsOn: ["composed"],
        conflicts: [{ with: "composed", paths: [nfc] }]
      })
    }))

  it.effect("uses conservative pattern overlap for conflicts and reader-after-writer edges", () =>
    Effect.gen(function*() {
      const writer: Plan.NodeDraft = {
        ...draft("a-tree-writer"),
        effects: {
          reads: [],
          writes: [{ _tag: "TreeArtifact", path: "dist" }],
          boundaryMode: "hard"
        }
      }
      const globWriter: Plan.NodeDraft = {
        ...draft("z-glob-writer"),
        effects: {
          reads: [],
          writes: [{ _tag: "Glob", include: ["dist/**/*.js"] }],
          boundaryMode: "hard"
        }
      }
      const reader: Plan.NodeDraft = {
        ...draft("reader"),
        effects: {
          reads: [{ _tag: "Glob", include: ["dist/**"] }],
          writes: [],
          boundaryMode: "hard"
        }
      }
      const plan = yield* withCrypto(compile([writer, globWriter, reader]))
      expect(plan.nodes.find((node) => node.id === "z-glob-writer")!.dependsOn).toEqual(["a-tree-writer"])
      expect(plan.nodes.find((node) => node.id === "reader")!.dependsOn).toEqual([
        "a-tree-writer",
        "z-glob-writer"
      ])
    }))

  it.effect("names a glob when a conservative glob conflict is serialized", () =>
    Effect.gen(function*() {
      const pattern = { _tag: "Glob" as const, include: ["dist/**"] as const }
      const patterned = (id: string): Plan.NodeDraft => ({
        ...draft(id),
        effects: { reads: [], writes: [pattern], boundaryMode: "hard" }
      })
      const plan = yield* withCrypto(compile([
        patterned("a-pattern"),
        patterned("b-pattern")
      ]))
      expect(plan.nodes[0]!.conflicts[0]!.paths).toEqual(["dist/**"])
    }))

  it.effect("gives both writers lane annotations when either asks for a lane", () =>
    Effect.gen(function*() {
      const plan = yield* withCrypto(compile([
        draft("first", { writes: ["out"] }),
        draft("second", { writes: ["out"], conflictStrategy: "lane", runtimeStrategy: "stop-merge" })
      ]))
      expect(plan.nodes.map((node) => node.conflicts[0]?.strategy)).toEqual(["lane", "lane"])
      expect(plan.nodes.map((node) => node.conflicts[0]?.runtime)).toEqual(["stop-merge", "stop-merge"])
      // A lane pair gains no ordering edge — the lanes run concurrently.
      expect(plan.nodes.find((node) => node.id === "second")!.dependsOn).toEqual([])
    }))

  it.effect("refuses an overlap a declaration promised could not happen", () =>
    Effect.gen(function*() {
      const failure = yield* withCryptoFailure(compile([
        draft("first", { writes: ["out"], conflictStrategy: "fail" }),
        draft("second", { writes: ["out"] })
      ]))
      expect(failure).toMatchObject({
        code: "overlap_forbidden",
        message: "Nodes first and second both write out"
      })
    }))

  it.effect("uses newly inferred edges when deciding whether later writers are already ordered", () =>
    Effect.gen(function*() {
      const plan = yield* withCrypto(compile([
        draft("A", { writes: ["f.txt", "h.txt"] }),
        draft("B", { writes: ["f.txt"] }),
        draft("C", { writes: ["h.txt"], inputs: [{ _tag: "Ref", from: "B", path: [] }] })
      ]))

      expect(plan.nodes.find((node) => node.id === "A")!.conflicts).toMatchObject([{ with: "B" }])
      expect(plan.nodes.find((node) => node.id === "B")).toMatchObject({
        dependsOn: ["A"],
        conflicts: [{ with: "A" }]
      })
      expect(plan.nodes.find((node) => node.id === "C")).toMatchObject({ dependsOn: ["B"], conflicts: [] })
    }))

  it.effect("does not fail a writer already ordered through a newly inferred intermediate edge", () =>
    Effect.gen(function*() {
      const plan = yield* withCrypto(compile([
        draft("A", { writes: ["f.txt", "h.txt"] }),
        draft("B", { writes: ["f.txt"] }),
        draft("C", {
          writes: ["h.txt"],
          inputs: [{ _tag: "Ref", from: "B", path: [] }],
          conflictStrategy: "fail"
        })
      ]))

      expect(plan.nodes.find((node) => node.id === "C")).toMatchObject({ dependsOn: ["B"], conflicts: [] })
    }))

  it.effect("does not call writers a dependency path already orders a conflict", () =>
    Effect.gen(function*() {
      const plan = yield* withCrypto(compile([
        draft("first", { writes: ["out"] }),
        draft("middle", { inputs: [{ _tag: "Ref", from: "first", path: [] }] }),
        draft("second", { writes: ["out"], inputs: [{ _tag: "Ref", from: "middle", path: [] }] })
      ]))
      expect(plan.nodes.flatMap((node) => node.conflicts)).toEqual([])
    }))

  it.effect("rejects a cycle, an unknown dependency, and a duplicate id", () =>
    Effect.gen(function*() {
      expect(
        yield* withCryptoFailure(compile([
          draft("a", { inputs: [{ _tag: "Ref", from: "b", path: [] }] }),
          draft("b", { inputs: [{ _tag: "Ref", from: "a", path: [] }] })
        ]))
      ).toMatchObject({ code: "cycle" })
      expect(yield* withCryptoFailure(compile([draft("a", { inputs: [{ _tag: "Pending", from: "ghost" }] })])))
        .toMatchObject({ code: "unknown_dependency" })
      expect(yield* withCryptoFailure(compile([draft("a"), draft("a")]))).toMatchObject({ code: "duplicate_node" })
    }))

  it.effect("treats __proto__ as an ordinary node id and dependency address", () =>
    Effect.gen(function*() {
      const plan = yield* withCrypto(compile([
        draft("__proto__"),
        draft("consumer", { inputs: [{ _tag: "Ref", from: "__proto__", path: [] }] })
      ]))

      expect(plan.nodes.map((node) => node.id)).toEqual(["__proto__", "consumer"])
      expect(plan.nodes[1]!.dependsOn).toEqual(["__proto__"])
      expect(plan.nodes.every((node) => node.key.startsWith("key1_"))).toBe(true)
    }))
})

describe("Plan approval digest", () => {
  it.effect("moves for runtime and conflict strategy changes without moving node keys", () =>
    Effect.gen(function*() {
      const baseline = yield* withCrypto(compile([draft("node")]))
      const runtime = yield* withCrypto(compile([draft("node", { runtimeStrategy: "stop-merge" })]))
      const conflict = yield* withCrypto(compile([draft("node", { conflictStrategy: "fail" })]))

      expect(runtime.digest).not.toBe(baseline.digest)
      expect(runtime.baseDigest).not.toBe(baseline.baseDigest)
      expect(conflict.digest).not.toBe(baseline.digest)
      expect(conflict.baseDigest).not.toBe(baseline.baseDigest)
      expect(runtime.nodes[0]!.key).toBe(baseline.nodes[0]!.key)
      expect(conflict.nodes[0]!.key).toBe(baseline.nodes[0]!.key)
    }))

  it.effect("moves for every independently settable NodeDraft field", () =>
    Effect.gen(function*() {
      const original = draft("node")
      const baseline = yield* withCrypto(compile([original]))
      // Deliberately non-semantic allow-list: excess material properties
      // outside the KeyMaterial schema. Admission strips them before hashing.
      const variants: ReadonlyArray<readonly [string, Plan.NodeDraft]> = [
        ["id", { ...original, id: "renamed" }],
        ["material", { ...original, material: { ...original.material, body: { action: "changed" } } }],
        ["effects", { ...original, effects: { ...original.effects, reads: ["input.txt"] } }],
        ["kind", { ...original, kind: "agent" }],
        ["priority", { ...original, priority: 1 }],
        ["conflictStrategy", { ...original, conflictStrategy: "fail" }],
        ["runtimeStrategy", { ...original, runtimeStrategy: "stop-merge" }]
      ]
      const moved: Array<readonly [string, boolean]> = []
      for (const [field, variant] of variants) {
        const changed = yield* withCrypto(compile([variant]))
        moved.push([field, changed.digest !== baseline.digest])
      }

      expect(moved).toEqual(variants.map(([field]) => [field, true]))
    }))
})

describe("Plan.append", () => {
  it.effect("preserves material ordinals and inferred dependencies across appended generations", () =>
    Effect.gen(function*() {
      const base = yield* withCrypto(compile([
        draft("reader", { reads: ["out"] }),
        draft("writer", { writes: ["out"] })
      ]))
      const grown = yield* withCrypto(Plan.append(base, [
        draft("next-reader", { reads: ["next-out"] }),
        draft("next-writer", { writes: ["next-out"], inputs: [{ _tag: "Pending", from: "reader" }] })
      ]))
      expect(grown.nodes.map((node) => node.id)).toEqual(["reader", "writer", "next-reader", "next-writer"])
      expect(grown.nodes[0]).toBe(base.nodes[0])
      expect(grown.nodes[1]).toBe(base.nodes[1])
      expect(Plan.generationNodes(grown).map((node) => node.dependsOn)).toEqual([["next-writer"], ["reader"]])
      expect(grown.baseDigest).toBe(base.baseDigest)
      expect(yield* withCrypto(Plan.verify(JSON.parse(JSON.stringify(grown))))).toEqual(grown)
    }))

  it.effect("charges an append the effect-analysis budget of every generation verify replays", () =>
    Effect.gen(function*() {
      const paths = (count: number) => Array.from({ length: count }, (_, index) => `out/${index}`)
      // Comparing two writers costs the product of their path counts:
      // 2,800 * 2,800 = 7,840,000 work units for the first generation.
      const base = yield* withCrypto(
        compile([draft("a", { writes: paths(2_800) }), draft("b", { writes: paths(2_800) })])
      )
      // 2 * 2,800 * 600 = 3,360,000 more fits 10,000,000 alone; the plan
      // `verify` replays, at 11,200,000, does not.
      const failure = yield* withCryptoFailure(Plan.append(base, [draft("over", { writes: paths(600) })]))
      expect(failure).toMatchObject({ code: "graph_too_large", message: expect.stringContaining("work budget") })
      // 2 * 2,800 * 200 = 1,120,000 keeps the whole plan under the budget, so it reads back.
      const grown = yield* withCrypto(Plan.append(base, [draft("under", { writes: paths(200) })]))
      expect(yield* withCrypto(Plan.verify(JSON.parse(JSON.stringify(grown))))).toEqual(grown)
    }))

  it.effect("counts a frozen generation's inferred edges toward reachability", () =>
    Effect.gen(function*() {
      const base = yield* withCrypto(compile([
        draft("A", { writes: ["f.txt", "h.txt"] }),
        draft("B", { writes: ["f.txt"] })
      ]))
      const grown = yield* withCrypto(Plan.append(base, [
        draft("C", { writes: ["h.txt"], inputs: [{ _tag: "Ref", from: "B", path: [] }] })
      ]))

      expect(grown.nodes.slice(0, 2)).toEqual(base.nodes)
      expect(grown.nodes[2]).toMatchObject({ dependsOn: ["B"], conflicts: [] })
    }))

  it.effect("lands a reader-after-writer edge on the new node only", () =>
    Effect.gen(function*() {
      const base = yield* withCrypto(compile([draft("recorded-reader", { reads: ["out"] })]))
      const grown = yield* withCrypto(Plan.append(base, [draft("late-writer", { writes: ["out"] })]))
      // The frozen node's row is never rewritten, so it gains no edge.
      expect(grown.nodes[0]).toEqual(base.nodes[0])
      expect(grown.nodes[1]!.dependsOn).toEqual([])

      const writerFirst = yield* withCrypto(compile([draft("recorded-writer", { writes: ["out"] })]))
      const withReader = yield* withCrypto(
        Plan.append(writerFirst, [draft("late-reader", { reads: ["out"] })])
      )
      expect(withReader.nodes[0]).toEqual(writerFirst.nodes[0])
      expect(withReader.nodes[1]!.dependsOn).toEqual(["recorded-writer"])
    }))

  it.effect("accepts a new writer that depends on a frozen reader of its output", () =>
    Effect.gen(function*() {
      // The recorded reader already ran and its key covers the bytes it
      // measured. A producer elaborated after it preserves that explicit
      // sequence, just as compilation within one generation does.
      const base = yield* withCrypto(compile([draft("recorded-reader", { reads: ["out"] })]))
      const grown = yield* withCrypto(Plan.append(base, [
        draft("late-writer", { writes: ["out"], inputs: [{ _tag: "Ref", from: "recorded-reader", path: [] }] })
      ]))
      expect(grown.nodes[0]).toEqual(base.nodes[0])
      expect(grown.nodes[1]!.dependsOn).toEqual(["recorded-reader"])
    }))

  it.effect("preserves explicit version ordering inside an appended generation and verifies its history", () =>
    Effect.gen(function*() {
      const base = yield* withCrypto(compile([draft("initial", { writes: ["out"] })]))
      const grown = yield* withCrypto(Plan.append(base, [
        draft("reader", { reads: ["out"], inputs: [{ _tag: "Pending", from: "initial" }] }),
        draft("writer", { writes: ["out"], inputs: [{ _tag: "Pending", from: "reader" }] })
      ]))
      expect(grown.nodes[0]).toBe(base.nodes[0])
      expect(grown.nodes.slice(1).map((node) => [node.id, node.dependsOn])).toEqual([
        ["reader", ["initial"]],
        ["writer", ["reader"]]
      ])
      expect(yield* withCrypto(Plan.verify(JSON.parse(JSON.stringify(grown))))).toEqual(grown)
    }))

  it.effect("grows the plan without rewriting a single recorded node", () =>
    Effect.gen(function*() {
      const base = yield* withCrypto(compile([draft("root", { writes: ["out"] })]))
      const grown = yield* withCrypto(
        Plan.append(base, [draft("child", { inputs: [{ _tag: "Ref", from: "root", path: [] }] })])
      )
      expect(grown.nodes[0]).toBe(base.nodes[0])
      expect(grown.generation).toBe(1)
      expect(grown.baseDigest).toBe(base.baseDigest)
      expect(grown.digest).not.toBe(base.digest)
      expect(Plan.generationNodes(grown).map((node) => node.id)).toEqual(["child"])
      expect(grown.nodes[1]!.generation).toBe(1)
      expect(Object.isFrozen(grown)).toBe(true)
      expect(Object.isFrozen(grown.nodes)).toBe(true)
      expect(grown.nodes.every(Object.isFrozen)).toBe(true)
      expect(grown.nodes.every((node) => Object.isFrozen(node.dependsOn) && Object.isFrozen(node.conflicts)))
        .toBe(true)
    }))

  it.effect("captures appended draft data before the lazy effect runs", () =>
    Effect.gen(function*() {
      const base = yield* withCrypto(compile([draft("root")]))
      const body = { x: 1 }
      const writes = ["late.txt"]
      const pending = Plan.append(base, [draft("late", { body, writes })])

      body.x = 2
      writes[0] = "changed-before-run.txt"
      const grown = yield* withCrypto(pending)
      const appended = grown.nodes[1]!
      const key = appended.key
      const digest = grown.digest

      body.x = 3
      writes[0] = "changed-after-run.txt"

      expect(appended.material.body).toEqual({ x: 1 })
      expect(appended.effects.writes).toEqual(["late.txt"])
      expect(appended.key).toBe(key)
      expect(grown.digest).toBe(digest)
      expect(grown.nodes[0]).toBe(base.nodes[0])
    }))

  it.effect("captures a frozen caller-built plan before the lazy effect runs", () =>
    Effect.gen(function*() {
      const compiled = yield* withCrypto(compile([draft("root")]))
      const forged = Object.freeze({ ...compiled, nodes: [...compiled.nodes] })
      const pending = Plan.append(
        forged,
        [draft("child", { inputs: [{ _tag: "Ref", from: "root", path: [] }] })]
      )
      ;(forged.nodes as Array<Plan.PlanNode>).length = 0
      const grown = yield* withCrypto(pending)

      expect(grown.nodes.map((node) => node.id)).toEqual(["root", "child"])
      expect(grown.nodes[1]!.dependsOn).toEqual(["root"])
    }))

  it.effect("refuses an empty append without minting a generation", () =>
    Effect.gen(function*() {
      const base = yield* withCrypto(compile([draft("root")], "empty-append"))
      const failure = yield* withCryptoFailure(Plan.append(base, []))

      expect(failure).toMatchObject({
        code: "invalid_node",
        message: `Plan ${base.planId} append requires at least one draft`
      })
    }))

  it.effect("annotates a conflict discovered during elaboration on the new node only", () =>
    Effect.gen(function*() {
      const base = yield* withCrypto(compile([draft("root", { writes: ["out"] })]))
      const grown = yield* withCrypto(Plan.append(base, [draft("late", { writes: ["out"] })]))
      expect(grown.nodes[0]!.conflicts).toEqual([])
      expect(grown.nodes[1]!.conflicts).toEqual([{
        with: "root",
        paths: ["out"],
        strategy: "serialize",
        runtime: "delay-rebase"
      }])
      expect(grown.nodes[1]!.dependsOn).toEqual(["root"])
    }))

  it.effect("refuses to append a node id the plan already holds", () =>
    Effect.gen(function*() {
      const base = yield* withCrypto(compile([draft("root")]))
      expect(yield* withCryptoFailure(Plan.append(base, [draft("root")]))).toMatchObject({ code: "duplicate_node" })
    }))
})

describe("Plan admission", () => {
  prop(
    "every successful compile and append result decodes through the Plan schema",
    [
      FastCheck.array(draftSpec, { minLength: 1, maxLength: 5 }),
      FastCheck.array(draftSpec, { minLength: 1, maxLength: 5 })
    ],
    ([baseSpecs, appendedSpecs]) =>
      Effect.gen(function*() {
        const fromSpecs = (prefix: string, specs: typeof baseSpecs) =>
          specs.map(([body, priority, kind, conflictStrategy, runtimeStrategy], index) =>
            draft(`${prefix}-${index}`, { body, priority, kind, conflictStrategy, runtimeStrategy })
          )
        const base = yield* withCrypto(compile(fromSpecs("base", baseSpecs), "schema-property"))
        const grown = yield* withCrypto(Plan.append(base, fromSpecs("append", appendedSpecs)))

        expect(yield* Schema.decodeUnknownEffect(Plan.Plan)(base)).toEqual(base)
        expect(yield* Schema.decodeUnknownEffect(Plan.Plan)(grown)).toEqual(grown)
      }),
    { fastCheck: propertyParams }
  )

  it.effect("refuses empty and non-string plan identifiers with exact errors", () =>
    Effect.gen(function*() {
      const emptyPlanId = yield* withCryptoFailure(Plan.compile({ planId: "", flow: "flow", nodes: [] }))
      expect(emptyPlanId).toMatchObject({
        code: "invalid_node",
        message: "Plan option planId must be a non-empty string"
      })

      const nonStringPlanId = yield* withCryptoFailure(
        Plan.compile({ planId: 1 as unknown as string, flow: "flow", nodes: [] })
      )
      expect(nonStringPlanId).toMatchObject({
        code: "invalid_node",
        message: "Plan option planId must be a non-empty string"
      })
    }))

  it.effect("refuses empty and non-string flow identifiers with exact errors", () =>
    Effect.gen(function*() {
      const emptyFlow = yield* withCryptoFailure(Plan.compile({ planId: "plan", flow: "", nodes: [] }))
      expect(emptyFlow).toMatchObject({
        code: "invalid_node",
        message: "Plan option flow must be a non-empty string"
      })

      const nonStringFlow = yield* withCryptoFailure(
        Plan.compile({ planId: "plan", flow: 1 as unknown as string, nodes: [] })
      )
      expect(nonStringFlow).toMatchObject({
        code: "invalid_node",
        message: "Plan option flow must be a non-empty string"
      })
    }))

  it.effect("validates an incoming plan's identifiers before append graph work", () =>
    Effect.gen(function*() {
      const base = yield* withCrypto(compile([draft("base")]))
      const planIdFailure = yield* withCryptoFailure(Plan.append({ ...base, planId: "" }, [draft("next")]))
      expect(planIdFailure).toMatchObject({
        code: "invalid_node",
        message: "Plan option planId must be a non-empty string"
      })
      const flowFailure = yield* withCryptoFailure(Plan.append({ ...base, flow: "" }, [draft("next")]))
      expect(flowFailure).toMatchObject({
        code: "invalid_node",
        message: "Plan option flow must be a non-empty string"
      })
    }))

  it.effect("refuses an empty node id with its exact error", () =>
    Effect.gen(function*() {
      const failure = yield* withCryptoFailure(compile([draft("")]))
      expect(failure).toMatchObject({
        code: "invalid_node",
        message: "Node id must be a non-empty string, received \"\""
      })

      const nonString = yield* withCryptoFailure(compile([{ ...draft("node"), id: 1 as unknown as string }]))
      expect(nonString).toMatchObject({
        code: "invalid_node",
        message: "Node id must be a non-empty string, received 1"
      })
    }))

  it.effect("refuses fractional and unsafe priorities with exact errors", () =>
    Effect.gen(function*() {
      const fractional = yield* withCryptoFailure(compile([draft("node", { priority: 1.5 })]))
      expect(fractional).toMatchObject({
        code: "invalid_node",
        message: "Node node priority must be a safe integer, received 1.5"
      })
      const unsafe = yield* withCryptoFailure(
        compile([draft("node", { priority: Number.MAX_SAFE_INTEGER + 1 })])
      )
      expect(unsafe).toMatchObject({
        code: "invalid_node",
        message: "Node node priority must be a safe integer, received 9007199254740992"
      })
    }))

  it.effect("decodes malformed effects into exact typed node errors", () =>
    Effect.gen(function*() {
      const malformed = (value: unknown) => compile([{ ...draft("node"), effects: value as Plan.NodeEffects }])
      const notObject = yield* withCryptoFailure(malformed(1))
      const readsNotArray = yield* withCryptoFailure(malformed({
        reads: 1,
        writes: [],
        boundaryMode: "hard"
      }))
      const missing = yield* withCryptoFailure(malformed(undefined))
      const unknownWrite = yield* withCryptoFailure(malformed({
        reads: [],
        writes: [{ _tag: "Wat" }],
        boundaryMode: "hard"
      }))
      const invalidBoundary = yield* withCryptoFailure(malformed({
        reads: [],
        writes: [],
        boundaryMode: "weird"
      }))

      expect(notObject).toMatchObject({
        code: "invalid_node",
        message: "Node node has invalid effects: Expected object"
      })
      expect(readsNotArray).toMatchObject({
        code: "invalid_node",
        message: "Node node has invalid effects: Expected array\n  at [\"reads\"]"
      })
      expect(missing).toMatchObject({
        code: "invalid_node",
        message: "Node node has invalid effects: Expected object"
      })
      expect(unknownWrite).toMatchObject({
        code: "invalid_node",
        message:
          "Node node has invalid effects: Expected string | { readonly \"_tag\": \"Glob\", ... } | { readonly \"_tag\": \"TreeArtifact\", ... }\n  at [\"writes\"][0]"
      })
      expect(invalidBoundary).toMatchObject({
        code: "invalid_node",
        message: "Node node has invalid effects: Expected \"hard\" | \"expected\"\n  at [\"boundaryMode\"]"
      })
    }))

  it.effect("refuses an invalid node kind with an exact typed error", () =>
    Effect.gen(function*() {
      const failure = yield* withCryptoFailure(compile([{
        ...draft("node"),
        kind: "banana" as unknown as Plan.PlanNode["kind"]
      }]))

      expect(failure).toMatchObject({
        code: "invalid_node",
        message: "Node node kind must be step, agent, or merge, received \"banana\""
      })
    }))

  it.effect("refuses an invalid conflict strategy before overlap analysis", () =>
    Effect.gen(function*() {
      const failure = yield* withCryptoFailure(compile([
        draft("first", { writes: ["shared"] }),
        {
          ...draft("node", { writes: ["shared"] }),
          conflictStrategy: "fali" as unknown as Plan.PairStrategy
        }
      ]))

      expect(failure).toMatchObject({
        code: "invalid_node",
        message: "Node node conflictStrategy must be serialize, lane, or fail, received \"fali\""
      })
    }))

  it.effect("refuses an invalid runtime strategy with an exact typed error", () =>
    Effect.gen(function*() {
      const failure = yield* withCryptoFailure(compile([{
        ...draft("node"),
        runtimeStrategy: "junk" as unknown as Plan.RuntimeStrategy
      }]))

      expect(failure).toMatchObject({
        code: "invalid_node",
        message: "Node node runtimeStrategy must be delay-rebase or stop-merge, received \"junk\""
      })
    }))

  it.effect("strips excess effect fields during draft admission", () =>
    Effect.gen(function*() {
      const plan = yield* withCrypto(compile([{
        ...draft("node"),
        effects: {
          reads: [],
          writes: [],
          boundaryMode: "hard",
          futureField: "ignored"
        } as unknown as Plan.NodeEffects
      }]))

      expect("futureField" in plan.nodes[0]!.effects).toBe(false)
    }))

  it.effect("bounds a validation message that names an extremely long node id", () =>
    Effect.gen(function*() {
      const failure = yield* withCryptoFailure(compile([{
        ...draft("x".repeat(100_000)),
        kind: "banana" as unknown as Plan.PlanNode["kind"]
      }]))

      expect(failure).toMatchObject({ code: "invalid_node" })
      expect((failure as Plan.PlanError).message.length).toBeLessThan(1_000)
    }))

  it.effect("refuses a speculative material version with its schema path", () =>
    Effect.gen(function*() {
      const node = draft("node")
      const material = { ...node.material, version: "flows/key-material/v3" }
      const failure = yield* withCryptoFailure(compile([{
        ...node,
        material: material as unknown as KeyMaterial.KeyMaterial
      }]))
      expect(failure).toMatchObject({
        code: "invalid_node",
        message: "Node node has invalid material: Expected \"flows/key-material/v2\"\n  at [\"version\"]"
      })
    }))

  it.effect("refuses a malformed material input with its schema path", () =>
    Effect.gen(function*() {
      const node = draft("node")
      const material = { ...node.material, inputs: [{ _tag: "Ref", from: "", path: [] }] }
      const failure = yield* withCryptoFailure(compile([{
        ...node,
        material: material as unknown as KeyMaterial.KeyMaterial
      }]))
      expect(failure).toMatchObject({
        code: "invalid_node",
        message:
          "Node node has invalid material: Expected a value with a length of at least 1\n  at [\"inputs\"][0][\"from\"]"
      })
    }))

  it.effect("never embeds invalid material payloads in admission errors", () =>
    Effect.gen(function*() {
      const node = draft("secret-node")
      const failure = yield* withCryptoFailure(compile([{
        ...node,
        material: {
          ...node.material,
          kind: "banana",
          body: { token: "TOP-SECRET-123" }
        } as unknown as KeyMaterial.KeyMaterial
      }]))

      expect(failure).toMatchObject({ code: "invalid_node" })
      expect((failure as Plan.PlanError).message).toContain("Node secret-node has invalid material:")
      expect((failure as Plan.PlanError).message).toContain("at [")
      expect((failure as Plan.PlanError).message).not.toContain("TOP-SECRET-123")
    }))

  it.effect("accepts and strips excess material fields while snapshotting schema arrays", () =>
    Effect.gen(function*() {
      const node = draft("node")
      const inputs = [...node.material.inputs]
      const material = { ...node.material, inputs, futureField: { ignored: true } }
      const plan = yield* withCrypto(compile([{
        ...node,
        material: material as unknown as KeyMaterial.KeyMaterial
      }]))

      expect("futureField" in plan.nodes[0]!.material).toBe(false)
      expect(plan.nodes[0]!.material.inputs).not.toBe(inputs)
    }))
})

describe("PlanDiff.diff", () => {
  it.effect("keys every decoded effect field and attributes each move to effects", () =>
    Effect.gen(function*() {
      const unchanged = draft("node")
      const before = yield* withCrypto(compile([unchanged]))
      const declarations: ReadonlyArray<Plan.NodeEffects> = [
        { reads: ["input"], writes: [], boundaryMode: "hard" },
        { reads: [], writes: ["output"], boundaryMode: "hard" },
        { reads: [], writes: [], removes: ["stale"], boundaryMode: "hard" },
        { reads: [], writes: [], boundaryMode: "expected" }
      ]
      const keys = [before.nodes[0]!.key]
      for (const effects of declarations) {
        const after = yield* withCrypto(compile([{ ...unchanged, effects }]))
        keys.push(after.nodes[0]!.key)
        expect(PlanDiff.diff(before, after).rekeyed[0]!.changed).toEqual(["effects"])
      }

      expect(new Set(keys).size).toBe(keys.length)
    }))

  it.effect("overrides caller material effects with the decoded declaration", () =>
    Effect.gen(function*() {
      const node = draft("node", { reads: ["input"], writes: ["output"] })
      const plan = yield* withCrypto(compile([{
        ...node,
        material: { ...node.material, effects: { caller: "wrong" } }
      }]))

      expect(plan.nodes[0]!.material.effects).toEqual(node.effects)
      expect(plan.nodes[0]!.material.effects).toBe(plan.nodes[0]!.effects)
    }))

  it.effect("reports added, removed, unchanged, and re-keyed nodes with attribution", () =>
    Effect.gen(function*() {
      const before = yield* withCrypto(compile([
        draft("source", { body: { seed: 1 } }),
        draft("derived", { inputs: [{ _tag: "Pending", from: "source" }] }),
        draft("dropped")
      ]))
      const after = yield* withCrypto(compile([
        draft("source", { body: { seed: 2 } }),
        draft("derived", { inputs: [{ _tag: "Pending", from: "source" }] }),
        draft("fresh")
      ]))
      const result = PlanDiff.diff(before, after)
      expect(result.added).toEqual(["fresh"])
      expect(result.removed).toEqual(["dropped"])
      expect(result.unchanged).toEqual([])
      expect(result.rekeyed.map((entry) => entry.id).sort()).toEqual(["derived", "source"])
      expect(result.rekeyed.find((entry) => entry.id === "source")!.changed).toEqual(["body"])
      // The dependent re-keyed because its upstream did, and the report says so.
      expect(result.rekeyed.find((entry) => entry.id === "derived")!.changed).toEqual(["input[0]"])
    }))

  it.effect("attributes every declaration field that can move a key", () =>
    Effect.gen(function*() {
      const material = (
        overrides: Partial<KeyMaterial.KeyMaterial>,
        declaredEffects: Plan.NodeEffects = effects([], [])
      ): Plan.NodeDraft => ({
        id: "node",
        material: {
          version: KeyMaterial.version,
          kind: "sealed",
          body: 1,
          inputs: [{ _tag: "Literal", value: 1 }],
          layers: ["a"],
          capabilities: ["fs:read"],
          effects: { net: false },
          ...overrides
        },
        effects: declaredEffects
      })
      const before = yield* withCrypto(compile([material({})]))
      const after = yield* withCrypto(compile([
        material({
          kind: "irreversible",
          body: 2,
          nondeterministic: true,
          layers: ["b"],
          capabilities: ["fs:write"],
          effects: { net: true },
          placement: { host: "other" },
          inputs: [{ _tag: "Literal", value: 2 }, { _tag: "Literal", value: 3 }]
        }, { reads: ["input"], writes: [], boundaryMode: "expected" })
      ]))
      expect(PlanDiff.diff(before, after).rekeyed[0]!.changed).toEqual([
        "kind",
        "body",
        "nondeterministic",
        "effects",
        "placement",
        "input[0]",
        "input[1]",
        "layers",
        "capabilities"
      ])
    }))

  it.effect("attributes every hashed material field when it moves by itself", () =>
    Effect.gen(function*() {
      const material = (
        overrides: Partial<KeyMaterial.KeyMaterial> = {},
        declaredEffects: Plan.NodeEffects = effects([], [])
      ): Plan.NodeDraft => ({
        id: "node",
        material: {
          version: KeyMaterial.version,
          kind: "sealed",
          body: 1,
          inputs: [{ _tag: "Literal", value: 1 }],
          layers: ["a"],
          capabilities: ["fs:read"],
          effects: { net: false },
          placement: { host: "a" },
          ...overrides
        },
        effects: declaredEffects
      })
      const before = yield* withCrypto(compile([material()]))
      const cases: ReadonlyArray<
        readonly [string, Partial<KeyMaterial.KeyMaterial>, Plan.NodeEffects?]
      > = [
        ["kind", { kind: "irreversible" }],
        ["body", { body: 2 }],
        ["nondeterministic", { nondeterministic: true }],
        ["effects", {}, { reads: ["input"], writes: [], boundaryMode: "expected" }],
        ["placement", { placement: { host: "b" } }],
        ["input[0]", { inputs: [{ _tag: "Literal", value: 2 }] }],
        ["layers", { layers: ["b"] }],
        ["capabilities", { capabilities: ["fs:write"] }]
      ]
      const attributions: Array<readonly [string, ReadonlyArray<string>]> = []
      for (const [field, overrides, declaredEffects] of cases) {
        const after = yield* withCrypto(compile([material(overrides, declaredEffects)]))
        attributions.push([field, PlanDiff.diff(before, after).rekeyed[0]!.changed])
      }

      expect(attributions).toEqual(cases.map(([field]) => [field, [field]]))
    }))

  it.effect("attributes a tier-only change to kind for every effect-tier pair", () =>
    Effect.gen(function*() {
      const tiered = (
        id: string,
        kind: KeyMaterial.KeyMaterial["kind"],
        inputs: ReadonlyArray<KeyMaterial.InputRef> = []
      ): Plan.NodeDraft => ({
        id,
        material: {
          version: KeyMaterial.version,
          kind,
          body: { action: id },
          inputs: [...inputs],
          layers: [],
          capabilities: []
        },
        effects: effects([], [])
      })
      const tiers: ReadonlyArray<KeyMaterial.KeyMaterial["kind"]> = ["sealed", "compensable", "irreversible"]
      for (const from of tiers) {
        for (const to of tiers) {
          if (from === to) continue
          const before = yield* withCrypto(compile([tiered("node", from)]))
          const after = yield* withCrypto(compile([tiered("node", to)]))
          expect(PlanDiff.diff(before, after).rekeyed[0]!.changed).toEqual(["kind"])
        }
      }
      // A dependent of a tier-changed node still blames the input position
      // that references it; its own unchanged tier is not attributed.
      const before = yield* withCrypto(compile([
        tiered("source", "sealed"),
        tiered("derived", "compensable", [{ _tag: "Ref", from: "source", path: [] }])
      ]))
      const after = yield* withCrypto(compile([
        tiered("source", "irreversible"),
        tiered("derived", "compensable", [{ _tag: "Ref", from: "source", path: [] }])
      ]))
      const result = PlanDiff.diff(before, after)
      expect(result.rekeyed.find((entry) => entry.id === "source")!.changed).toEqual(["kind"])
      expect(result.rekeyed.find((entry) => entry.id === "derived")!.changed).toEqual(["input[0]"])
    }))

  it.effect("matches a step whose positional id moved by its key, so an insert reports one added step (#3905)", () =>
    Effect.gen(function*() {
      const before = yield* withCrypto(compile([
        draft("step-0", { body: { action: "lint" } }),
        draft("step-1", { body: { action: "test" } })
      ]))
      // A step inserted first shifts every positional id by one; the keys of
      // the two existing steps do not move.
      const after = yield* withCrypto(compile([
        draft("step-0", { body: { action: "format" } }),
        draft("step-1", { body: { action: "lint" } }),
        draft("step-2", { body: { action: "test" } })
      ]))
      expect(keyOf(after, "step-1")).toBe(keyOf(before, "step-0"))
      expect(PlanDiff.diff(before, after)).toEqual({
        added: ["step-0"],
        removed: [],
        rekeyed: [],
        unchanged: ["step-1", "step-2"]
      })
      // Removing the first step again is the mirror image: one removal, named
      // by the id it had in the previous plan.
      expect(PlanDiff.diff(after, before)).toEqual({
        added: [],
        removed: ["step-0"],
        rekeyed: [],
        unchanged: ["step-0", "step-1"]
      })
    }))

  it.effect("pairs moved steps that share a key one to one, in plan order", () =>
    Effect.gen(function*() {
      const before = yield* withCrypto(compile([
        draft("old-0", { body: { action: "lint" } }),
        draft("old-1", { body: { action: "lint" } })
      ]))
      const after = yield* withCrypto(compile([
        draft("new-0", { body: { action: "lint" } }),
        draft("new-1", { body: { action: "lint" } }),
        draft("new-2", { body: { action: "lint" } })
      ]))
      expect(PlanDiff.diff(before, after)).toEqual({
        added: ["new-2"],
        removed: [],
        rekeyed: [],
        unchanged: ["new-0", "new-1"]
      })
    }))

  it.effect("prefers the same id over a key match elsewhere, and still re-keys a same-id edit", () =>
    Effect.gen(function*() {
      const before = yield* withCrypto(compile([
        draft("a", { body: { action: "same" } }),
        draft("b", { body: { action: "old" } })
      ]))
      const after = yield* withCrypto(compile([
        draft("a", { body: { action: "same" } }),
        draft("b", { body: { action: "new" } })
      ]))
      const result = PlanDiff.diff(before, after)
      expect(result.unchanged).toEqual(["a"])
      expect(result.rekeyed.map((entry) => [entry.id, entry.changed])).toEqual([["b", ["body"]]])
      expect(result.added).toEqual([])
      expect(result.removed).toEqual([])
    }))

  it.effect("says nothing changed when nothing did", () =>
    Effect.gen(function*() {
      const plan = yield* withCrypto(compile([draft("only")]))
      expect(PlanDiff.diff(plan, plan)).toEqual({ added: [], removed: [], rekeyed: [], unchanged: ["only"] })
    }))

  it.effect("reports a material version bump as its own attribution", () =>
    Effect.gen(function*() {
      const before = yield* withCrypto(compile([draft("node")]))
      const after: Plan.Plan = {
        ...before,
        nodes: [{
          ...before.nodes[0]!,
          key: Schema.decodeUnknownSync(StoredKey)(`key1_${"0".repeat(64)}`),
          material: {
            ...before.nodes[0]!.material,
            version: "flows/key-material/v3" as KeyMaterial.KeyMaterial["version"]
          }
        }]
      }
      expect(PlanDiff.diff(before, after).rekeyed[0]!.changed).toEqual(["version"])
    }))

  it.effect("does not blame an unchanged upstream reference for a local edit", () =>
    Effect.gen(function*() {
      const graph = (body: unknown) => [
        draft("source"),
        draft("derived", { body, inputs: [{ _tag: "Ref", from: "source", path: [] }] })
      ]
      // Two-key bodies declared in opposite orders: the attribution report is
      // order-insensitive, so only the value change is blamed.
      const before = yield* withCrypto(compile(graph({ v: 1, w: 0 })))
      const after = yield* withCrypto(compile(graph({ w: 0, v: 2 })))
      expect(PlanDiff.diff(before, after).rekeyed).toEqual([
        { id: "derived", from: keyOf(before, "derived"), to: keyOf(after, "derived"), changed: ["body"] }
      ])
    }))

  it.effect("compares structurally rather than by key order", () =>
    Effect.gen(function*() {
      const node = (body: unknown): Plan.NodeDraft => ({
        id: "node",
        material: {
          version: KeyMaterial.version,
          kind: "sealed",
          body,
          inputs: [],
          layers: [],
          capabilities: []
        },
        effects: effects([], [])
      })
      const before = yield* withCrypto(compile([node({ a: 1, b: [1, "x", null] })]))
      const reordered = yield* withCrypto(compile([node({ b: [1, "x", null], a: 1 })]))
      expect(PlanDiff.diff(before, reordered).unchanged).toEqual(["node"])
    }))

  it.effect("projects Date bodies before attributing a hand-built rekey", () =>
    Effect.gen(function*() {
      const compiled = yield* withCrypto(compile([draft("node")]))
      const before: Plan.Plan = {
        ...compiled,
        nodes: [{
          ...compiled.nodes[0]!,
          material: { ...compiled.nodes[0]!.material, body: new Date(0) }
        }]
      }
      const after: Plan.Plan = {
        ...before,
        nodes: [{
          ...before.nodes[0]!,
          key: Schema.decodeUnknownSync(StoredKey)(`key1_${"0".repeat(64)}`),
          material: { ...before.nodes[0]!.material, body: new Date(86_400_000) }
        }]
      }

      expect(PlanDiff.diff(before, after).rekeyed[0]!.changed).toEqual(["body"])
    }))

  it.effect("diffs cyclic toJSON bodies without recursing into their cycles", () =>
    Effect.gen(function*() {
      const compiled = yield* withCrypto(compile([draft("node")]))
      const body: { self?: unknown; readonly toJSON: () => { readonly ok: 1 } } = {
        toJSON: () => ({ ok: 1 })
      }
      body.self = body
      const before: Plan.Plan = {
        ...compiled,
        nodes: [{
          ...compiled.nodes[0]!,
          material: { ...compiled.nodes[0]!.material, body: { ok: 1 } }
        }]
      }
      const after: Plan.Plan = {
        ...before,
        nodes: [{
          ...before.nodes[0]!,
          key: Schema.decodeUnknownSync(StoredKey)(`key1_${"0".repeat(64)}`),
          material: { ...before.nodes[0]!.material, body }
        }]
      }

      expect(PlanDiff.diff(before, after).rekeyed[0]!.changed).toEqual([])
    }))

  it.effect("uses identity sentinels for refused fields without invoking accessors", () =>
    Effect.gen(function*() {
      const compiled = yield* withCrypto(compile([draft("node")]))
      let calls = 0
      const accessor = () =>
        Object.defineProperty({}, "credential", {
          enumerable: true,
          get: () => {
            calls++
            return "secret"
          }
        })
      const first = accessor()
      const before: Plan.Plan = {
        ...compiled,
        nodes: [{
          ...compiled.nodes[0]!,
          material: { ...compiled.nodes[0]!.material, body: first }
        }]
      }
      const rekeyed = (body: unknown): Plan.Plan => ({
        ...before,
        nodes: [{
          ...before.nodes[0]!,
          key: Schema.decodeUnknownSync(StoredKey)(`key1_${"0".repeat(64)}`),
          material: { ...before.nodes[0]!.material, body }
        }]
      })

      expect(PlanDiff.diff(before, rekeyed(first)).rekeyed[0]!.changed).toEqual([])
      expect(PlanDiff.diff(before, rekeyed(accessor())).rekeyed[0]!.changed).toEqual(["body"])
      expect(calls).toBe(0)
    }))

  it.effect("uses identity sentinels for self-returning toJSON fields", () =>
    Effect.gen(function*() {
      const compiled = yield* withCrypto(compile([draft("node")]))
      const selfReturning = (): { readonly toJSON: () => unknown } => {
        const body: { readonly toJSON: () => unknown } = { toJSON: () => body }
        return body
      }
      const first = selfReturning()
      const before: Plan.Plan = {
        ...compiled,
        nodes: [{
          ...compiled.nodes[0]!,
          material: { ...compiled.nodes[0]!.material, body: first }
        }]
      }
      const rekeyed = (body: unknown): Plan.Plan => ({
        ...before,
        nodes: [{
          ...before.nodes[0]!,
          key: Schema.decodeUnknownSync(StoredKey)(`key1_${"0".repeat(64)}`),
          material: { ...before.nodes[0]!.material, body }
        }]
      })

      expect(PlanDiff.diff(before, rekeyed(first)).rekeyed[0]!.changed).toEqual([])
      expect(PlanDiff.diff(before, rekeyed(selfReturning())).rekeyed[0]!.changed).toEqual(["body"])
    }))

  it.effect("reports bigint material in a hand-built plan without throwing", () =>
    Effect.gen(function*() {
      const compiled = yield* withCrypto(compile([draft("node")]))
      const before: Plan.Plan = {
        ...compiled,
        nodes: [{
          ...compiled.nodes[0]!,
          material: { ...compiled.nodes[0]!.material, body: 1n }
        }]
      }
      const after: Plan.Plan = {
        ...before,
        nodes: [{
          ...before.nodes[0]!,
          key: Schema.decodeUnknownSync(StoredKey)(`key1_${"0".repeat(64)}`),
          material: { ...before.nodes[0]!.material, body: 2n }
        }]
      }

      expect(PlanDiff.diff(before, after).rekeyed[0]!.changed).toEqual(["body"])
    }))

  it.effect("compares a planned value in hand-built material by its reference", () =>
    Effect.gen(function*() {
      const compiled = yield* withCrypto(compile([draft("node")]))
      const upstream = Planned.make<{ readonly x: unknown; readonly y: unknown }>("upstream")
      const withBody = (body: unknown, digit: string): Plan.Plan => ({
        ...compiled,
        nodes: [{
          ...compiled.nodes[0]!,
          key: Schema.decodeUnknownSync(StoredKey)(`key1_${digit.repeat(64)}`),
          material: { ...compiled.nodes[0]!.material, body }
        }]
      })
      const same = PlanDiff.diff(withBody({ at: upstream.x }, "0"), withBody({ at: upstream.x }, "1"))
      expect(same.rekeyed[0]!.changed).toEqual([])
      const moved = PlanDiff.diff(withBody({ at: upstream.x }, "0"), withBody({ at: upstream.y }, "1"))
      expect(moved.rekeyed[0]!.changed).toEqual(["body"])
    }))
})

describe("Plan.compile effects validation", () => {
  const invalidPattern = "file patterns must be workspace-relative and cannot traverse upward"

  it.effect("refuses an absolute declared path", () =>
    Effect.gen(function*() {
      const error = yield* withCryptoFailure(compile([draft("node", { writes: ["/etc/passwd"] })]))
      expect(error).toMatchObject({
        code: "invalid_node",
        message: `Node node has invalid effects: ${invalidPattern}\n  at ["writes"][0]`
      })
    }))

  it.effect("refuses upward traversal and aliasing spellings", () =>
    Effect.gen(function*() {
      for (const spelling of ["../escape.txt", "./out.txt", "out//x.txt"]) {
        const error = yield* withCryptoFailure(compile([draft("node", { reads: [spelling] })]))
        expect(error).toMatchObject({
          code: "invalid_node",
          message: `Node node has invalid effects: ${invalidPattern}\n  at ["reads"][0]`
        })
      }
    }))

  it.effect("refuses control characters at every declared filesystem site", () =>
    Effect.gen(function*() {
      const declarations: ReadonlyArray<readonly [effects: Plan.NodeEffects, path: string]> = [
        [{ reads: ["read\u0000.txt"], writes: [], boundaryMode: "hard" }, "[\"reads\"][0]"],
        [{ reads: [], writes: ["write\u0000.txt"], boundaryMode: "hard" }, "[\"writes\"][0]"],
        [{
          reads: [{ _tag: "Glob", include: ["include\u0000/**"] }],
          writes: [],
          boundaryMode: "hard"
        }, "[\"reads\"][0][\"include\"][0]"],
        [{
          reads: [{ _tag: "Glob", include: ["**"], exclude: ["exclude\u0000/**"] }],
          writes: [],
          boundaryMode: "hard"
        }, "[\"reads\"][0][\"exclude\"][0]"],
        [{
          reads: [],
          writes: [{ _tag: "TreeArtifact", path: "tree\u0000" }],
          boundaryMode: "hard"
        }, "[\"writes\"][0][\"path\"]"],
        [{
          reads: [],
          writes: [],
          removes: ["remove\u0000.txt"],
          boundaryMode: "hard"
        }, "[\"removes\"][0]"]
      ]

      for (const [effects, path] of declarations) {
        const error = yield* withCryptoFailure(compile([{ ...draft("node"), effects }]))
        expect(error).toBeInstanceOf(Plan.PlanError)
        expect((error as Plan.PlanError).code).toBe("invalid_node")
        expect((error as Plan.PlanError).message).toBe(
          `Node node has invalid effects: ${invalidPattern}\n  at ${path}`
        )
      }
    }))

  it.effect("refuses a glob whose include leaves the workspace", () =>
    Effect.gen(function*() {
      const error = yield* withCryptoFailure(compile([{
        ...draft("node"),
        effects: { reads: [{ _tag: "Glob", include: ["/abs/**"] }], writes: [], boundaryMode: "hard" }
      }]))
      expect(error).toMatchObject({
        code: "invalid_node",
        message: `Node node has invalid effects: ${invalidPattern}\n  at ["reads"][0]["include"][0]`
      })
    }))

  it.effect("refuses a path declared as both a write and a removal", () =>
    Effect.gen(function*() {
      const error = yield* withCryptoFailure(compile([draft("node", { writes: ["a.txt"], removes: ["a.txt"] })]))
      expect(error).toMatchObject({ code: "invalid_effects" })
    }))

  it.effect("refuses a removal a write glob or tree output covers", () =>
    Effect.gen(function*() {
      const viaGlob = yield* withCryptoFailure(compile([{
        ...draft("node"),
        effects: {
          reads: [],
          writes: [{ _tag: "Glob", include: ["out/*.txt"] }],
          removes: ["out/stale.txt"],
          boundaryMode: "hard"
        }
      }]))
      expect(viaGlob).toMatchObject({ code: "invalid_effects" })
      const viaTree = yield* withCryptoFailure(compile([{
        ...draft("node"),
        effects: {
          reads: [],
          writes: [{ _tag: "TreeArtifact", path: "dist" }],
          removes: ["dist/old.bin"],
          boundaryMode: "hard"
        }
      }]))
      expect(viaTree).toMatchObject({ code: "invalid_effects" })
    }))

  it.effect("admits disjoint writes and removals", () =>
    Effect.gen(function*() {
      const plan = yield* withCrypto(compile([draft("node", { writes: ["a.txt"], removes: ["b.txt"] })]))
      expect(plan.nodes).toHaveLength(1)
    }))
})
