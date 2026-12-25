/**
 * The repository's own browser-and-Worker entry points, on real workerd.
 *
 * Load truth is executed: each root export is bundled alone and loaded.
 * Call truth is sampled by `src/exercise.mjs`. A sampled failure on an export
 * a design passed is a miss; silence proves nothing.
 *
 *   node experiments/PORT-4198/bench-corpus.mjs [package,...] > corpus.json
 */
import { resolve } from "node:path"
import { settledReads } from "./src/baseline.mjs"
import { HostProfile, openHost } from "./src/host.mjs"
import { exercise } from "./src/exercise.mjs"
import { prove } from "./src/prove.mjs"
import { bundleEach, contract, repoRoot } from "./src/toolchain.mjs"

const only = process.argv[2]?.split(",")
const host = openHost("workerd")
const profile = new HostProfile(host)
const report = []
for (const { entry: relative, name } of contract.BROWSER_SAFE) {
  if (only !== undefined && !only.includes(name)) continue
  const entry = resolve(repoRoot, relative)
  let proof
  const started = performance.now()
  try {
    proof = await prove(entry, host, profile)
  } catch (error) {
    report.push({ name, skipped: String(error.message).split("\n")[1] })
    continue
  }
  const ms = Math.round(performance.now() - started)
  const roots = [...new Set(proof.exports.map((each) => each.name.split(".")[0]))]
  const improvedStarted = performance.now()
  const alone = await bundleEach("workerd", entry, roots)
  const reads = new Map()
  for (const [root, code] of alone) reads.set(root, await settledReads(code, profile))
  const improvedMs = Math.round(performance.now() - improvedStarted)
  const rows = []
  for (const [root, code] of alone) rows.push({ root, loads: (await host.run(code)).loaded, reads: reads.get(root) })
  // Exports that do not load would take the rest down with them.
  const sampled = await exercise(host, entry, rows.filter((each) => each.loads).map((each) => each.root))
  report.push({ name, ms, improvedMs, load: proof.load, exports: proof.exports, rows, sampled: sampled.value ?? { error: sampled.error } })
  console.error(name, ms, improvedMs, JSON.stringify(sampled).slice(0, 200))
}
console.log(JSON.stringify(report))
