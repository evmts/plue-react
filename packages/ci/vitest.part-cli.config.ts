// One part of //packages/ci:test (vitest.config.ts says why): the cases under test/cli, holding what `held.cli` names.
import { availableParallelism } from "node:os"
import { heldBy, partWorkers, replaySuite } from "./vitest.config.ts"

const cli = replaySuite({
  include: ["test/{cli,apply}/**/*.test.{ts,vibe}"],
  ...heldBy("cli"),
  workers: partWorkers.cli,
  part: { name: "testCli", cases: "test/cli and test/apply" }
})

// Every concurrent case may start a full Smithers build. Vitest defaults to
// five cases per worker, or twenty builds on a four-core Actions runner.
export const casesPerWorker = (cores: number): number => Math.max(1, Math.min(5, Math.floor(cores / partWorkers.cli)))

export default {
  ...cli,
  test: {
    ...cli.test,
    maxConcurrency: casesPerWorker(availableParallelism())
  }
}
