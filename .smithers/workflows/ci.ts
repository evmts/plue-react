import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

export default Flow.make("ci", {
  description: "Check the pushed or proposed commit on Smithers.",
  capabilities: ["sandbox:job"],
  modelInvocable: false,
  payload: { run: Schema.String, repo: Schema.String, sha: Schema.String, ref: Schema.String },
  success: Schema.Record(Schema.String, CiJob.Result),
  body: (target) => Node.all({
    "checks-1-of-8": CiJob.make("checks-1-of-8", { steps: [{"name":"install","run":"CI=true pnpm install --frozen-lockfile"},{"name":"check","run":"CI=true smthrs ci //... --shard 0/8 --ui plain"}] }).call(target),
    "checks-2-of-8": CiJob.make("checks-2-of-8", { steps: [{"name":"install","run":"CI=true pnpm install --frozen-lockfile"},{"name":"check","run":"CI=true smthrs ci //... --shard 1/8 --ui plain"}] }).call(target),
    "checks-3-of-8": CiJob.make("checks-3-of-8", { steps: [{"name":"install","run":"CI=true pnpm install --frozen-lockfile"},{"name":"check","run":"CI=true smthrs ci //... --shard 2/8 --ui plain"}] }).call(target),
    "checks-4-of-8": CiJob.make("checks-4-of-8", { steps: [{"name":"install","run":"CI=true pnpm install --frozen-lockfile"},{"name":"check","run":"CI=true smthrs ci //... --shard 3/8 --ui plain"}] }).call(target),
    "checks-5-of-8": CiJob.make("checks-5-of-8", { steps: [{"name":"install","run":"CI=true pnpm install --frozen-lockfile"},{"name":"check","run":"CI=true smthrs ci //... --shard 4/8 --ui plain"}] }).call(target),
    "checks-6-of-8": CiJob.make("checks-6-of-8", { steps: [{"name":"install","run":"CI=true pnpm install --frozen-lockfile"},{"name":"check","run":"CI=true smthrs ci //... --shard 5/8 --ui plain"}] }).call(target),
    "checks-7-of-8": CiJob.make("checks-7-of-8", { steps: [{"name":"install","run":"CI=true pnpm install --frozen-lockfile"},{"name":"check","run":"CI=true smthrs ci //... --shard 6/8 --ui plain"}] }).call(target),
    "checks-8-of-8": CiJob.make("checks-8-of-8", { steps: [{"name":"install","run":"CI=true pnpm install --frozen-lockfile"},{"name":"check","run":"CI=true smthrs ci //... --shard 7/8 --ui plain"}] }).call(target)
  })
})
