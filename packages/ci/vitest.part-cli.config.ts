// One part of //packages/ci:test (vitest.config.ts says why): the cases under test/cli, holding what `held.cli` names.
import { availableParallelism } from "node:os"
import { heldBy, partWorkers, suite } from "./vitest.config.ts"

const cli = suite({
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
    // Static paths let Smithers trace every setup dependency for per-file reuse.
    globalSetup: [
      "../repo-targets/test-utils/coverage-teardown.mjs",
      "../repo-targets/test-utils/test-process-environment.mjs",
      "./test/cli/replayHome.ts"
    ],
    maxConcurrency: casesPerWorker(availableParallelism())
  }
}
