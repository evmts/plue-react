/**
 * What each design costs without faults, in CPU time: provider, host and caller in one process, one answer at a time.
 * CPU time holds still on a busy machine, where the latencies of `run.ts overhead` do not.
 */
import { hear, hosted, url } from "../test/kit.ts"

const [tokens, rounds] = [3_000, 12]
const designs = ["today", "shared", "log"] as const
const spent = { today: [], shared: [], log: [] } as Record<(typeof designs)[number], Array<number>>
// Two rounds to warm up.
for (let round = -2; round < rounds; round++) {
  for (const design of designs) {
    const { fetch } = await hosted({ design, kind: "anthropic" })
    const before = process.cpuUsage()
    await hear({ design, url, modelId: `syn-n${tokens}-r3000`, id: "a", fetch })
    const { system, user } = process.cpuUsage(before)
    if (round >= 0) spent[design].push((user + system) / tokens)
  }
}
const median = (values: ReadonlyArray<number>) => [...values].sort((a, b) => a - b)[values.length >> 1]!
for (const design of designs) {
  const over = spent[design].map((value, round) => value - spent.today[round]!)
  console.log(
    `${design.padEnd(6)}  ${median(spent[design]).toFixed(0)} µs per token (${Math.min(...spent[design]).toFixed(0)} to ` +
      `${Math.max(...spent[design]).toFixed(0)}); over today in the same round: ${median(over).toFixed(0)} µs`
  )
}
