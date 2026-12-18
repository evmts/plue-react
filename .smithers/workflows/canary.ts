import { Flow } from "@smthrs/flow"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const canaryJob = CiJob.make("canary-suite", {
  steps: [
    {
      name: "run-canary",
      run: "node apps/sh/src/canary/cli.ts --json",
      timeoutSeconds: 60,
    },
  ],
})

export default Flow.make("canary", {
  description: "Run the Always-On 5-minute canary probe suite across all Smithers CI & Smithers surfaces.",
  modelInvocable: true,
  payload: {
    run: Schema.String,
    repo: Schema.String,
    sha: Schema.String,
    ref: Schema.String,
    event: Schema.String,
  },
  success: CiJob.Result,
  body: (run) => canaryJob.call(run),
})
