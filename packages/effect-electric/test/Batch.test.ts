import { expect, test } from "vitest"
import { rowsIn } from "../src/internal/Batch.ts"

// Pure wire-format validation, before Electric parses column types or advances its offset.
test("counts inserts, partial updates and deletes while accepting every supported control and event", () => {
  const messages = [
    {
      key: "a",
      value: { id: "a" },
      headers: { operation: "insert", txids: [0, 1], tags: ["a"], lsn: "18446744073709551615" }
    },
    {
      key: "a",
      value: { text: "changed" },
      old_value: { text: "old" },
      headers: { operation: "update", removed_tags: ["a"], active_conditions: [true] }
    },
    { key: "a", value: { id: "a" }, headers: { operation: "delete" } },
    { headers: { control: "up-to-date", global_last_seen_lsn: "18446744073709551615" } },
    { headers: { control: "must-refetch" } },
    { headers: { control: "snapshot-end", xmin: "1", xmax: "2", xip_list: ["1"] } },
    { headers: { control: "subset-end" } },
    { headers: { event: "move-out", patterns: [{ pos: 0, value: "a" }] } },
    { headers: { event: "move-in", patterns: [{ pos: 0, value: "a" }] } }
  ]
  expect(rowsIn(JSON.stringify(messages))).toBe(3)
  expect(rowsIn("[]")).toBe(0)
  expect(rowsIn(JSON.stringify(messages.slice(3)))).toBe(0)
})

test.each([
  "",
  "[",
  "null",
  "{}",
  "1",
  "\"batch\"",
  "[1]",
  "[\"message\"]",
  "[false]",
  "[{\"headers\":{}}]",
  JSON.stringify([{ headers: { operation: "insert" }, value: {} }]),
  JSON.stringify([{ key: "a", value: {}, headers: { operation: "insert", txids: "1" } }]),
  JSON.stringify([{ key: "a", value: {}, old_value: [], headers: { operation: "update" } }]),
  JSON.stringify([{ headers: { control: "snapshot-end", xmin: "1", xmax: "2" } }]),
  JSON.stringify([{ headers: { event: "move-out", patterns: [null] } }]),
  JSON.stringify([{ key: "a", value: {}, headers: { operation: "insert", txids: [-1] } }]),
  JSON.stringify([{ key: "a", value: {}, headers: { operation: "insert", txids: [1.5] } }]),
  JSON.stringify([{ key: "a", value: {}, headers: { operation: "insert", lsn: "" } }]),
  JSON.stringify([{ headers: { control: "up-to-date", global_last_seen_lsn: "1.5" } }]),
  JSON.stringify([{ headers: { control: "snapshot-end", xmin: "-1", xmax: "2", xip_list: [] } }]),
  JSON.stringify([{ headers: { event: "move-out", patterns: [{ pos: -1, value: "a" }] } }]),
  JSON.stringify([{ headers: { event: "move-out", patterns: [{ pos: 0.5, value: "a" }] } }]),
  JSON.stringify([{ headers: { event: "move-in", patterns: [{ pos: "0", value: "a" }] } }])
])("rejects incomplete or malformed wire data: %s", (body) => {
  expect(rowsIn(body)).toBeUndefined()
})

// Reject mixed discriminators even when each individual envelope would be valid.
test.each([
  { key: "a", value: { id: "a" }, headers: { operation: "insert", control: "up-to-date" } },
  { key: "a", value: { id: "a" }, headers: { operation: "delete", event: "move-out", patterns: [] } },
  { headers: { control: "up-to-date", event: "move-in", patterns: [] } },
  { key: "a", headers: { control: "up-to-date" } },
  { headers: { operation: "insert", control: "up-to-date" } },
  { key: "a", value: { id: "a" }, headers: { event: "move-out", patterns: [] } },
  { headers: { control: "unknown", event: "move-out", patterns: [] } }
])("refuses the whole batch when an ambiguous message sits at any position: %j", (ambiguous) => {
  const row = { key: "b", value: { id: "b" }, headers: { operation: "insert" } }
  const upToDate = { headers: { control: "up-to-date" } }
  expect(rowsIn(JSON.stringify([row, upToDate]))).toBe(1)
  expect(rowsIn(JSON.stringify([ambiguous, row, upToDate]))).toBeUndefined()
  expect(rowsIn(JSON.stringify([row, ambiguous, upToDate]))).toBeUndefined()
  expect(rowsIn(JSON.stringify([row, upToDate, ambiguous]))).toBeUndefined()
})

test("a snapshot permits extra metadata but rejects a change that is also a control", () => {
  const metadata = { xmin: "1", xmax: "2", xip_list: [] }
  const row = { key: "a", value: { id: "a" }, headers: { operation: "insert", relation: ["public", "notes"] } }
  const mixed = { ...row, headers: { ...row.headers, control: "up-to-date" } }
  expect(rowsIn(JSON.stringify({ metadata, data: [row] }), true)).toBe(1)
  expect(rowsIn(JSON.stringify({ metadata, data: [row, mixed] }), true)).toBeUndefined()
})
