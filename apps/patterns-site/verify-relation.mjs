// Prove an independently specified property of every row in a finite relation.
import { spawnSync } from "node:child_process"
import assert from "node:assert/strict"

export function verify(name, cases, property) {
  const variables = Object.keys(cases[0])
  const query = [
    "(set-logic QF_LIA)",
    ...variables.map(v => "(declare-const " + v + " Int)"),
    "(assert (or",
    ...cases.map(row => "(and " + variables.map(v => {
      assert(Number.isSafeInteger(row[v]) && row[v] >= 0)
      return "(= " + v + " " + row[v] + ")"
    }).join(" ") + ")"),
    "))",
    "(assert (not " + property + "))",
    "(check-sat)"
  ].join("\n")
  const solver = spawnSync("z3", ["-in"], { input: query, encoding: "utf8", timeout: 15000 })
  if (solver.error) throw solver.error
  assert.equal(solver.status, 0, solver.stderr + solver.stdout.slice(0, 150))
  assert.equal(solver.stdout.trim(), "unsat", name + ": property not proven")
  console.log(name, cases.length, "transitions verified")
}
