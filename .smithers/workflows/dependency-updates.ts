import { Flow } from "@smthrs/flow"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const scan = CiJob.make("dependency-scan", {
  steps: [
    {
      name: "scan-manifests",
      run: "node .smithers/flows/dependency-updates/scan.ts --cloud-preview --repo smithersai/smithers",
      timeoutSeconds: 300,
    },
  ],
})

export default Flow.make("dependency-updates", {
  description: "Scan configured manifests for outdated third-party packages, group compatible updates and report candidates. Preview-only on smithersai/smithers by default.",
  modelInvocable: true,
  payload: {
    run: Schema.String,
    repo: Schema.String,
    sha: Schema.String,
    ref: Schema.String,
    event: Schema.String,
  },
  success: CiJob.Result,
  body: (run) => scan.call(run),
})
