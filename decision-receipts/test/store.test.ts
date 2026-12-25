import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { check, current, type Decision, load, receiptFor, write } from "../src/store.ts"

const record = (id: string, extra: Partial<Decision> = {}): Decision => ({
  id,
  topic: "a",
  date: "2026-01-01",
  text: `SYNTHETIC ${id}`,
  ...extra
})

/** A store holding `before`, a receipt for its first record, then `after` written over it. */
const standing = (before: ReadonlyArray<Decision>, after: ReadonlyArray<Decision>) => {
  const directory = mkdtempSync(join(tmpdir(), "decision-store-"))
  for (const item of before) write(directory, item)
  const receipt = receiptFor(load(directory).get(before[0]!.id)!)
  for (const item of after) write(directory, item)
  return check(load(directory), receipt)
}

test("a link on either record supersedes", () => {
  const old = record("0001")
  assert.deepEqual(standing([old], [record("0002", { supersedes: ["0001"] })]), { status: "superseded", by: "0002" })
  assert.deepEqual(standing([old], [record("0002"), { ...old, supersededBy: "0002" }]), {
    status: "superseded",
    by: "0002"
  })
})

test("a chain names its end, and a replacement may move topic", () => {
  assert.deepEqual(
    standing([record("0001")], [
      record("0002", { supersedes: ["0001"] }),
      record("0003", { topic: "b", supersedes: ["0002"] })
    ]),
    { status: "superseded", by: "0003" }
  )
})

test("unrelated records leave a receipt current; an in-place edit is advisory", () => {
  const old = record("0001")
  assert.deepEqual(
    standing([old, record("0002", { topic: "b" })], [record("0003", { topic: "b", supersedes: ["0002"] })]),
    { status: "current" }
  )
  assert.deepEqual(standing([old], [{ ...old, text: "SYNTHETIC reworded" }]), { status: "edited" })
})

test("records that do not settle the question are ambiguous", () => {
  const old = record("0001")
  const status = (after: ReadonlyArray<Decision>) => standing([old], after).status
  assert.equal(status([record("0002")]), "ambiguous", "an unlinked second live record on the topic")
  assert.equal(status([{ ...old, supersededBy: "0009" }]), "ambiguous", "a missing successor")
  assert.equal(status([{ ...old, supersededBy: "0002" }, record("0002", { supersededBy: "0001" })]), "ambiguous", "a cycle")
  assert.equal(
    status([record("0002", { supersedes: ["0001"] }), record("0003", { supersedes: ["0001"] })]),
    "ambiguous",
    "two successors"
  )
})

test("known miss: an unlinked replacement under another topic goes unnoticed", () => {
  assert.deepEqual(standing([record("0001")], [record("0002", { topic: "renamed" })]), { status: "current" })
})

test("the live decision is unique or an error", () => {
  const directory = mkdtempSync(join(tmpdir(), "decision-store-"))
  write(directory, record("0001"))
  write(directory, record("0002", { supersedes: ["0001"] }))
  assert.equal(current(load(directory), "a").id, "0002")
  assert.throws(() => current(load(directory), "none"), /0 live decisions/)
  write(directory, record("0003"))
  assert.throws(() => current(load(directory), "a"), /2 live decisions/)
})

test("an invalid record fails the load instead of disappearing from it", () => {
  const directory = mkdtempSync(join(tmpdir(), "decision-store-"))
  for (const [body, message] of [
    ["{", /JSON/],
    [JSON.stringify({ ...record("0001"), id: "0002" }), /invalid id/],
    [JSON.stringify({ ...record("0001"), date: "soon" }), /invalid date/],
    [JSON.stringify({ ...record("0001"), supersedes: "0000" }), /invalid supersedes/]
  ] as const) {
    writeFileSync(join(directory, "0001.json"), body)
    assert.throws(() => load(directory), message)
  }
})
