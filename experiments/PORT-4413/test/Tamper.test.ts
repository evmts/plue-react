/** Negative controls: every way a hand edit of the file could lie to a reviewer. */
import * as PlanStore from "@smthrs/plan-store/PlanStore"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as SqlClient from "effect/sql/SqlClient"
import { describe, expect, it } from "vitest"
import * as Codec from "../src/internal/Codec.ts"
import * as PlanHistory from "../src/PlanHistory.ts"
import { compile, recordAll, type Step, tamper, versionOf, withHistory, withRecording } from "./Harness.ts"

const steps = (edit?: string): ReadonlyArray<Step> =>
  Array.from({ length: 24 }, (_, index) => ({
    id: `s${index}`,
    from: index < 4 ? [] : [`s${index - 4}`],
    ...(edit === `s${index}` ? { body: "edited" } : {})
  }))

interface ObjectRow {
  readonly hash: Uint8Array
  readonly bytes: Uint8Array
}

const objects = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  return yield* sql<ObjectRow>`SELECT hash, bytes FROM flows_plan_history_objects ORDER BY hash`
})

const damage: ReadonlyArray<readonly [string, (row: ObjectRow, other: ObjectRow) => Effect.Effect<void, unknown, SqlClient.SqlClient>]> = [
  ["one flipped bit", (row) => {
    const bytes = Uint8Array.from(row.bytes)
    bytes[bytes.length >> 1]! ^= 1
    return tamper("UPDATE flows_plan_history_objects SET bytes = ? WHERE hash = ?", [bytes, row.hash])
  }],
  ["another object's bytes", (row, other) =>
    tamper("UPDATE flows_plan_history_objects SET bytes = ? WHERE hash = ?", [other.bytes, row.hash])],
  ["a truncated object", (row) =>
    tamper("UPDATE flows_plan_history_objects SET bytes = ? WHERE hash = ?", [row.bytes.slice(0, -1), row.hash])],
  ["a deleted object", (row) => tamper("DELETE FROM flows_plan_history_objects WHERE hash = ?", [row.hash])]
]

describe("damage to an object", () => {
  it.each(damage)("%s: every read answers correctly or refuses, and restore always refuses", async (_, apply) => {
    const counts = await withHistory(Effect.gen(function*() {
      const history = yield* PlanHistory.PlanHistory
      const sql = yield* SqlClient.SqlClient
      const [from, to] = yield* recordAll([yield* compile("a", steps()), yield* compile("b", steps("s5"))])
      const read = Effect.all({
        compare: Effect.exit(history.compare(from!, to!, { explain: "all" })),
        trace: Effect.exit(history.trace("example/Build", "s13")),
        restored: Effect.exit(Effect.all([history.restore(from!), history.restore(to!)]))
      })
      const honest = yield* read
      const all = yield* objects
      const refused = { compare: 0, trace: 0, restored: 0 }
      for (const [index, row] of all.entries()) {
        yield* sql`SAVEPOINT damage`
        yield* apply(row, all[(index + 1) % all.length]!)
        const damaged = yield* read
        for (const name of ["compare", "trace", "restored"] as const) {
          if (damaged[name]._tag === "Success") expect(damaged[name]).toEqual(honest[name])
          else {
            expect(JSON.stringify(damaged[name])).toContain("decode_failed")
            refused[name]++
          }
        }
        yield* sql`ROLLBACK TO damage`
      }
      return { ...refused, objects: all.length }
    }))
    expect(counts.restored).toBe(counts.objects)
    expect(counts.compare).toBeGreaterThan(0)
    expect(counts.compare).toBeLessThan(counts.objects)
  })
})

describe("damage to a version row", () => {
  it.each([
    ["digest", "key1_" + "0".repeat(64)],
    ["plan_id", "z"],
    ["generation", 7],
    ["flow", "example/Other"],
    ["tree", new Uint8Array(32)],
    ["envelope", new TextEncoder().encode("{}")]
  ])("refuses an edited %s", async (column, value) => {
    const error = await withHistory(Effect.gen(function*() {
      const history = yield* PlanHistory.PlanHistory
      const [from, to] = yield* recordAll([yield* compile("a", steps()), yield* compile("b", steps("s5"))])
      yield* tamper(`UPDATE flows_plan_history_versions SET ${column} = ? WHERE plan_id = 'b'`, [value])
      return yield* Effect.flip(history.compare(from!, to!))
    }))
    expect(error.code).toBe("decode_failed")
  })

  it("refuses an envelope edited where no column repeats it", async () => {
    const error = await withHistory(Effect.gen(function*() {
      const history = yield* PlanHistory.PlanHistory
      const [from, to] = yield* recordAll([yield* compile("a", steps()), yield* compile("b", steps("s5"))])
      yield* tamper(`UPDATE flows_plan_history_versions
        SET envelope = CAST(replace(CAST(envelope AS TEXT), '"nodes":24', '"nodes":25') AS BLOB) WHERE plan_id = 'b'`)
      return yield* Effect.flip(history.compare(from!, to!))
    }))
    expect(error).toMatchObject({ code: "decode_failed", message: expect.stringContaining("receipt") })
  })

  it("is not what protects the recorded time or position, which no receipt covers", async () => {
    const version = await withHistory(Effect.gen(function*() {
      yield* recordAll([yield* compile("a", steps())])
      yield* tamper("UPDATE flows_plan_history_versions SET created_at_ms = 99, seq = 5")
      return yield* versionOf("a")
    }))
    expect(version).toMatchObject({ createdAtMs: 99, seq: 5 })
  })
})

describe("a forgery whose hashes all agree", () => {
  it("passes a lookup by plan id, and fails against a pinned receipt and in restore", async () => {
    const outcome = await withHistory(Effect.gen(function*() {
      const history = yield* PlanHistory.PlanHistory
      const digests = yield* Digest.Digest
      const sha = (bytes: Uint8Array) => Effect.map(digests.digest(Digest.sha256, bytes), Codec.tokenOf)
      const [pinned, decoy] = yield* recordAll([yield* compile("a", steps()), yield* compile("b", steps("s5"))])
      // Give plan a's row plan b's content, under a's own id and digest.
      const [original, other] = [yield* versionOf("a"), yield* versionOf("b")]
      const sql = yield* SqlClient.SqlClient
      const [row] = yield* sql<{ tree: Uint8Array }>`SELECT tree FROM flows_plan_history_versions WHERE plan_id = 'b'`
      const envelope = Codec.encodeEnvelope({
        version: "flows/plan-history/v1",
        planId: "a",
        flow: original.flow,
        generation: 0,
        baseDigest: original.baseDigest,
        digest: original.digest,
        nodes: other.nodes,
        tree: Codec.hexOf(Codec.tokenOf(row!.tree))
      })
      yield* tamper(
        "UPDATE flows_plan_history_versions SET tree = ?, envelope = ?, receipt = ? WHERE plan_id = 'a'",
        [row!.tree, envelope, Codec.bytesOf(yield* sha(envelope))]
      )
      const forged = yield* versionOf("a")
      return {
        believed: (yield* history.compare(forged.receipt, decoy!)).identical,
        pinned: (yield* Effect.flip(history.compare(pinned!, decoy!))).code,
        restored: (yield* Effect.flip(history.restore(forged.receipt))).code
      }
    }))
    expect(outcome).toEqual({ believed: true, pinned: "not_found", restored: "decode_failed" })
  })
})

describe("comparing the stored key columns, as a control", () => {
  it("misses an edited node that the shipped store and the history both catch", async () => {
    const outcome = await withRecording(Effect.gen(function*() {
      const store = yield* PlanStore.PlanStore
      const history = yield* PlanHistory.PlanHistory
      const sql = yield* SqlClient.SqlClient
      yield* store.record(yield* compile("a", steps()), 0)
      yield* store.record(yield* compile("b", steps()), 0)
      yield* tamper(
        `UPDATE flows_plan_nodes SET node_json = replace(node_json, '"action":"s9"', '"action":"evil"')
         WHERE plan_id = 'b' AND node_id = 's9'`
      )
      const [from, to] = [yield* versionOf("a"), yield* versionOf("b")]
      return {
        control: yield* sql`
          SELECT l.node_id FROM flows_plan_nodes l
          LEFT JOIN flows_plan_nodes r ON r.plan_id = 'b' AND r.node_id = l.node_id AND r.key_digest = l.key_digest
          WHERE l.plan_id = 'a' AND r.node_id IS NULL
        `,
        shipped: (yield* Effect.flip(store.get("b"))).code,
        restored: (yield* history.restore(to.receipt)).nodes.find((node) => node.id === "s9")!.material.body,
        compared: (yield* history.compare(from.receipt, to.receipt)).identical
      }
    }))
    expect(outcome).toEqual({
      control: [],
      shipped: "decode_failed",
      restored: { action: "s9" },
      compared: true
    })
  })
})
