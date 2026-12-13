import { readFileSync, writeSync } from "node:fs"
import * as Core from "../src/core/Core.ts"

const core = Core.make({ dataDir: process.argv[2]!, hostId: "debugger-test" })
if (process.argv[3] === "interrupt") {
  const source = readFileSync(new URL("../examples/audit.vibe", import.meta.url), "utf8")
  await core.commands["script/save"]!({ id: "audit", source })
  const parent = await core.commands["script/run"]!({
    id: "audit", input: JSON.stringify({ project: "sample" }), wait: true
  }) as { runId: string }
  const retry = core.engine.retryFrom
  Object.assign(core.engine, {
    retryFrom: async (...args: Parameters<typeof retry>) => {
      await retry(...args)
      // Simulate a process dying before Core gets the admission response or runs cleanup.
      writeSync(1, JSON.stringify({ parent: parent.runId, retry: args[4] }))
      process.exit(0)
    }
  })
  await core.commands["run/retry"]!({ run: parent.runId, step: "audit/scan" })
  throw new Error("Expected the process to exit during admission")
}
await core.recover()
const { runs } = await core.commands["run/list"]!({}) as { runs: Array<{ runId: string }> }
console.log(JSON.stringify({
  records: core.store.runs().filter((run) => run.retryOf !== null),
  runs: runs.map(({ runId }) => runId).sort()
}))
await core.engine.idle()
await core.close()
