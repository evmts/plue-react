// node score.mjs   Applies the gate to every recorded paced run in results/.
import { readdirSync, readFileSync } from "node:fs"
import { decide, LEVELS, median, percentile } from "./gate.mjs"

const dir = new URL("results/", import.meta.url)
const runs = readdirSync(dir).filter(f => /-paced-\d+\.json$/.test(f)).sort().map(f => JSON.parse(readFileSync(new URL(f, dir), "utf8")))
const of = build => runs.filter(r => r.label.startsWith(build))
console.log("| Run | Agents | Takeovers | p50 ms | p95 ms | Max ms | Late writes | Wrong paint |\n| --- | --- | --- | --- | --- | --- | --- | --- |")
for (const { label, row: r } of runs) console.log(`| ${[label, r.agents, r.takeovers, r.p50, r.p95, r.max, r.lateWrites, r.wrongPaint].join(" | ")} |`)

// Repeated runs of one level: the baseline is judged by its median run, the prototype by its worst.
const combine = (build, pick) => LEVELS.flatMap(n => {
  const rows = of(build).map(r => r.row).filter(r => r.agents === n)
  return rows.length ? [{ agents: n, takeovers: Math.min(...rows.map(r => r.takeovers)), p95: pick(rows.map(r => r.p95)),
    lateWrites: rows.reduce((sum, r) => sum + r.lateWrites, 0), valid: rows.every(r => r.valid) }] : []
})
const baseline = combine("baseline", median), prototype = combine("prototype", values => Math.max(...values))
const pooled = of("baseline").filter(r => r.row.agents === 16).flatMap(r => r.row.latencyMs.split(" ").map(Number))
if (pooled.length) console.log(`Baseline with 16 agents, pooled: ${pooled.length} takeovers, p95 ${percentile(pooled, 0.95)} ms, ${pooled.filter(v => v > 200).length} over 200 ms`)
console.log(JSON.stringify({ baseline16: baseline.find(r => r.agents === 16), prototype, ...decide(baseline, prototype.length ? prototype : undefined) }, null, 2))
