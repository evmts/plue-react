import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { Verdict, View } from "../src/evidence.ts"
import { certify, differing, makeLedger } from "../src/evidence.ts"
import { answers } from "../src/evidenceCi.ts"

const view = (...keys: ReadonlyArray<string | undefined>): View =>
  new Map(keys.flatMap((key, check) => key === undefined ? [] : [[check, key] as const]))

describe("the ledger", () => {
  it("needs a failure twice, and lets one pass on the same bytes settle it", () => {
    const ledger = makeLedger()
    assert.equal(ledger.verdict("k"), "unknown")
    ledger.record("k", false)
    assert.equal(ledger.verdict("k"), "unconfirmed")
    ledger.record("k", false)
    assert.equal(ledger.verdict("k"), "fail")
    ledger.record("k", true)
    assert.equal(ledger.verdict("k"), "pass")
    ledger.record("k", false)
    assert.equal(ledger.verdict("k"), "pass")
    assert.deepEqual(ledger.entry("k"), { passes: 1, fails: 3 })
    assert.equal(ledger.verdict("other"), "unknown")
  })

  it("starts from entries it is given", () => {
    assert.equal(makeLedger(3, [["k", { passes: 0, fails: 2 }]]).verdict("k"), "unconfirmed")
  })
})

describe("the landing rule", () => {
  it("agrees with its definition on every combination of two checks", () => {
    const verdicts: ReadonlyArray<Verdict> = ["pass", "fail", "unconfirmed", "unknown"]
    const keys = [undefined, "a", "b"]
    let allowed = 0
    for (const verdictA of verdicts) {
      for (const verdictB of verdicts) {
        const verdict = (key: string): Verdict => key.startsWith("a") ? verdictA : verdictB
        for (
          const [t0, t1, n0, n1] of keys.flatMap((a) =>
            keys.flatMap((b) => keys.flatMap((c) => keys.map((d) => [a, b, c, d])))
          )
        ) {
          const [tip, next] = [view(t0, t1), view(n0, n1)]
          const expected = [[t0, n0], [t1, n1]].every(([before, after]) =>
            after === undefined ? before === undefined : before === after || verdict(after) === "pass"
          )
          const certificate = certify({ verdict }, tip, next)
          assert.equal(certificate !== undefined, expected)
          if (certificate === undefined) continue
          allowed++
          assert.deepEqual(new Map(certificate.map((line) => [line.check, line.key])), next)
          for (const line of certificate) {
            assert.equal(line.ground, tip.get(line.check) === line.key ? "unchanged" : "passed")
          }
        }
      }
    }
    assert.ok(allowed > 0)
  })

  it("names the checks that read something new, and the ones that come or go", () => {
    assert.deepEqual(differing(view("a", "b", undefined, "d"), view("a", "x", "c", undefined)), [1, 2, 3])
  })
})

describe("evidence behind the existing Ci service", () => {
  it("answers, asks and stays silent as the kernel needs", () => {
    const ledger = makeLedger()
    ledger.record("passed", true)
    for (const key of ["broken", "broken", "red", "red", "red too", "red too", "mystery", "mystery"]) {
      ledger.record(key, false)
    }
    ledger.record("fine", true)
    const base = view("same", "old", "fine", "red", "unlooked", "old")
    const tree = view("same", "passed", "broken", "red too", "mystery", "new")
    assert.deepEqual(answers(ledger, base, tree, [0, 1, 2, 3, 4, 5, 6]), {
      finished: [
        { check: 0, verdict: "pass" },
        { check: 1, verdict: "pass" },
        { check: 2, verdict: "fail" },
        { check: 6, verdict: "fail" }
      ],
      withheld: [3],
      wants: [{ check: 4, key: "unlooked", onTip: true }, { check: 5, key: "new", onTip: false }]
    })
  })
})
