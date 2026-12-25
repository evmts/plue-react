import * as fc from "fast-check"
import assert from "node:assert/strict"
import { test } from "node:test"
import * as Fingerprint from "../src/Fingerprint.ts"
import { score } from "../bench/Score.ts"

const same = (left: string, right: string) => assert.equal(Fingerprint.shapeOf(left), Fingerprint.shapeOf(right))
const differ = (left: string, right: string) => assert.notEqual(Fingerprint.shapeOf(left), Fingerprint.shapeOf(right))

test("what changes from run to run is masked", () => {
  same("ENOENT: no such file or directory, open '/tmp/a1/config.json'", "ENOENT: no such file or directory, open '/var/b2/config.json'")
  same("Overloaded (request_id: req_011CQ7fAbcdE92k)", "Overloaded (request_id: req_84hhs82KKd71mZ)")
  same("lease 8c0f1c1e-7a0e-4c55-9d9b-5a3b1de0b0aa expired at 2026-01-02T03:04:05Z", "lease 11111111-2222-4333-8444-555555555555 expired at 2026-11-12T13:14:15Z")
})

test("what tells causes apart is kept", () => {
  differ("Request failed with status code 503", "Request failed with status code 429")
  differ("build exited with code 1", "build exited with code 137")
  differ("Cannot read properties of undefined (reading 'items')", "Cannot read properties of undefined (reading 'customer')")
  differ("connect ECONNREFUSED 127.0.0.1:5432", "connect ECONNREFUSED 127.0.0.1:6379")
  differ("open '/etc/app/config.json'", "open '/etc/app/secrets.json'")
})

test("shapes that differ in one often-changing word are one problem, and a few values are not", () => {
  const seats = ["maria", "aiko", "noor", "pavel", "hana"].map((name) => ({ action: "seats/find", tag: "SeatError", text: `No seat for ${name}` }))
  assert.deepEqual(Fingerprint.consolidate(seats).map(({ members, text }) => [members.length, text]), [[5, "No seat for <*>"]])
  assert.equal(Fingerprint.consolidate(seats.slice(0, 4)).length, 4)
  assert.equal(Fingerprint.consolidate(seats.map((shape, index) => ({ ...shape, tag: `Tag${index}` }))).length, 5)
})

test("grouping does not depend on the order failures arrive in", () => {
  const word = fc.constantFrom("a", "b", "c", "d", "e", "f", "out-<id>", "out-x")
  const shape = fc.record({ action: fc.constantFrom("x", "y"), tag: fc.constant("T"), text: fc.array(word, { minLength: 1, maxLength: 3 }).map((all) => all.join(" ")) })
  const plain = (shapes: ReadonlyArray<Fingerprint.Shape>) =>
    Fingerprint.consolidate(shapes)
      .map(({ members, text }) => [text, members.map((member) => JSON.stringify(shapes[member])).sort()])
      .sort((left, right) => JSON.stringify(left) < JSON.stringify(right) ? -1 : 1)
  fc.assert(fc.property(
    fc.uniqueArray(shape, { selector: (one) => JSON.stringify(one), maxLength: 40 }).chain((shapes) =>
      fc.tuple(fc.constant(shapes), fc.shuffledSubarray(shapes, { minLength: shapes.length }))),
    ([shapes, shuffled]) => assert.deepEqual(plain(shapes), plain(shuffled))
  ), { seed: 4418, numRuns: 500 })
})

test("any text has one shape, and a bounded one", () => {
  fc.assert(fc.property(fc.string({ maxLength: 300 }), (message) => {
    assert.equal(Fingerprint.shapeOf(message), Fingerprint.shapeOf(message))
    assert.ok(Fingerprint.shapeOf(message).length <= 4_096 * 7)
  }), { seed: 4418, numRuns: 2_000 })
})

test("a hostile message costs no more than a long one", () => {
  const hostile = [
    "/".repeat(200_000), "{".repeat(200_000), "'a".repeat(100_000), "a.".repeat(100_000), "1".repeat(200_000),
    "a@".repeat(100_000), "https://".repeat(40_000), " ".repeat(200_000), "\n".repeat(200_000), "a-1".repeat(80_000),
    "\u001b[".repeat(100_000), "status code ".repeat(30_000), "::".repeat(100_000), "0x".repeat(100_000)
  ]
  for (const message of hostile) {
    const started = performance.now()
    Fingerprint.shapeOf(message)
    const took = performance.now() - started
    assert.ok(took < 100, `${JSON.stringify(message.slice(0, 8))}… took ${took.toFixed(0)} ms`)
  }
})

test("the score tells a perfect, a lumped and a split grouping apart", () => {
  const causes = ["a", "a", "b", "b"]
  assert.equal(score(causes, causes).adjustedRand, 1)
  assert.deepEqual([score(["x", "x", "x", "x"], causes).precision, score(["x", "x", "x", "x"], causes).recall], [1 / 3, 1])
  assert.deepEqual([score(["1", "2", "3", "4"], causes).precision, score(["1", "2", "3", "4"], causes).recall], [1, 0])
})
