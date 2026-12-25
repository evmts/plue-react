import { it } from "vitest"
import { coldStart, expectColdStart } from "./fixtures/cold-start/launch.ts"

// The process `AgentColdStart.bench.ts` times, started once, so a change that
// breaks the benchmark or its checks fails here and not only when it is run.
it("settles its first cell in a cold process, and keeps one realm and one engine for the cells after it", async () => {
  const cells = { cold: 3, warm: 2 }
  expectColdStart(await coldStart(cells), cells)
}, 180_000)
