/** Prints the verdict for every synthetic program: `node bench/demo.ts [padding]`. */
import * as Effect from "effect/Effect"
import * as ScheduleProof from "../src/ScheduleProof.ts"
import * as Targets from "../src/targets.ts"

const padding = Number(process.argv[2] ?? 2)
for (const name of ["seat", "snapshot", "swap", "handover", "permit", "locks"] as const) {
  for (const repaired of [false, true]) {
    const start = performance.now()
    const report = await Effect.runPromise(
      ScheduleProof.prove([1], Targets[name](repaired, padding), { preemptions: 3, maxSchedules: 300_000 })
    )
    const millis = (performance.now() - start).toFixed(0)
    console.log(`\n${name}${repaired ? " (repaired)" : ""}: ${report.executions} executions, ${millis} ms`)
    console.log(ScheduleProof.format(report))
  }
}
