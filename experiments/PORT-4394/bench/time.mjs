// Time from an edit to a verdict: choose the tests, then run them.
//   node bench/time.mjs <work> <root> <from> [rounds]
// All selectors run through the same Vitest API, one after another in each
// round. `observed` pays for its probes. No round saves records, so that each
// starts from the same state.
import { readFileSync, writeFileSync } from "node:fs"
import { loadavg } from "node:os"
import { join, resolve } from "node:path"
import { open } from "../src/project.mjs"
import { both, imports, listing } from "./original.mjs"

const [work, rootDir, from, rounds = "3"] = process.argv.slice(2)
const root = resolve(rootDir)
const scope = new RegExp(process.env.TIME_TESTS ?? "packages/smithers/flows/canonical/")
const flows = "packages/smithers/flows/"
const edits = [
  ["comment", flows + "canonical/src/IssuePath.ts", "const renderSegment", "/* note */ const renderSegment"],
  ["other output", flows + "canonical/src/IssuePath.ts", "? `.${segment}`", "? `/${segment}`"]
]
const project = () => open({ root, from, state: work })
const files = listing(root)
const tests = (await project().check()).tests.map(t => t.test).filter(t => scope.test(t))
const results = {}
for (let round = 0; round < Number(rounds); round++) {
  for (const [name, path, before, after] of edits) {
    const text = readFileSync(join(root, path), "utf8")
    if (!text.includes(before)) throw Error("No such text for " + name)
    writeFileSync(join(root, path), text.replace(before, after))
    try {
      const common = { root, files, tests, changed: [path], project: path.split("/src/")[0], shared: ["vitest.config.mjs"], before: f => f === path ? text : undefined }
      const kinds = { all: () => tests, imports: () => imports(common).selected, both: () => both(common).selected,
        observed: async p => (await p.check()).tests.filter(t => t.reasons.length && scope.test(t.test)).map(t => t.test) }
      const names = Object.keys(kinds)
      for (const kind of [...names.slice(round % 4), ...names.slice(0, round % 4)]) {
        const p = project()
        p.state.save = () => {}
        const t = performance.now()
        const picked = await kinds[kind](p)
        const chosen = performance.now()
        const r = picked.length ? await p.record({ files: picked, instrumented: kind === "observed" }) : { results: [] }
        const row = (results[name] ??= {})[kind] ??= { files: picked.length, failed: 0, select: [], total: [] }
        row.failed = r.results.filter(x => !x.ok).length
        row.select.push(Math.round(chosen - t))
        row.total.push(Math.round(performance.now() - t))
      }
    } finally { writeFileSync(join(root, path), text) }
  }
}
const middle = list => list.toSorted((a, b) => a - b)[list.length >> 1]
for (const [name, kinds] of Object.entries(results)) {
  console.log(name)
  for (const [kind, r] of Object.entries(kinds)) console.log("  " + kind.padEnd(13), String(r.files).padStart(3) + " of " + tests.length + " files", r.failed + " failed", "select", middle(r.select) + " ms", "total median", middle(r.total) + " ms", "[" + r.total.join(", ") + "]")
}
console.log("load", loadavg().map(n => n.toFixed(1)).join(" "))
