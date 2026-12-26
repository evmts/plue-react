/**
 * Runs every scenario on both hosts, in turns:
 *
 *   bun bench/cleanup.ts [ROUNDS] [EXTRA_NATIVE_ROUNDS] > results/cleanup.json
 *
 * The extra rounds look for rare survivors on the host that claims none.
 */
import { type Seen, scenarios } from "../test/scenarios.ts"
import type { HostName } from "../test/support.ts"

const rounds = Number(process.argv[2] ?? 3)
const extra = Number(process.argv[3] ?? 0)
const rows: Array<Record<string, unknown>> = []
for (const [scenario, run] of Object.entries(scenarios)) {
  const seen: Record<HostName, Array<Seen>> = { today: [], native: [] }
  for (let round = 0; round < rounds; round++) {
    for (const host of round % 2 === 0 ? ["today", "native"] as const : ["native", "today"] as const) {
      seen[host].push(await run(host))
    }
  }
  for (let round = 0; round < extra; round++) seen.native.push(await run("native"))
  const row = Object.fromEntries(Object.entries(seen).map(([host, all]) => [host, {
    rounds: all.length,
    roundsWithSurvivors: all.filter((one) => one.survivors.length > 0).length,
    mostSurvivors: Math.max(...all.map((one) => one.survivors.length)),
    reported: [...new Set(all.map((one) => one.reported))]
  }]))
  rows.push({ scenario, ...row })
  console.error(`${scenario}\n    today  ${JSON.stringify(row.today)}\n    native ${JSON.stringify(row.native)}`)
}
console.log(JSON.stringify({ bun: Bun.version, rows }, null, 2))
