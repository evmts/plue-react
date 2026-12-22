/**
 * `example-verify`: run checked-in examples, capture evidence artifacts, and
 * detect docs drift per-example.
 *
 * ```sh
 * smthrs flow start example-verify --wait
 * smthrs flow start example-verify --data '{"force":true}' --wait
 * ```
 *
 * Evidence goes to `.flows/example-verify/`.
 *
 * @since 1.0.0
 */
import { Action, Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Schema } from "effect"
import { ModuleFailed, runModule } from "../automation/run-module.ts"

const implementationVersion = "example-verify/v2"

export const Request = Schema.Struct({
  force: Schema.optionalKey(Schema.Boolean),
  only: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*(?:,[a-z][a-z0-9-]*)*$/))),
  tick: Schema.optionalKey(Schema.Boolean)
})

export const argv = (request: typeof Request.Type): ReadonlyArray<string> => [
  ...(request.force === true ? ["--force"] : []),
  ...(request.tick === true ? ["--tick"] : []),
  ...(request.only !== undefined ? ["--only", request.only] : [])
]

export const Verify = Action.make("example-verify/run", {
  implementationVersion,
  payload: Request,
  success: Schema.Void,
  error: ModuleFailed,
  nondeterministic: true
})

export const layer = Verify.toLayer(
  (request) => runModule(new URL("./verify.ts", import.meta.url), argv(request)),
  { implementationVersion }
)

export default Flow.make("example-verify", {
  description:
    "Run checked-in examples, capture evidence artifacts (terminal/VHS, UI/Playwright, API), and detect docs drift.",
  capabilities: [
    "fs:read:**",
    "fs:write:.flows/example-verify/**",
    "proc:spawn:node *",
    "proc:spawn:vhs *"
  ],
  effects: {
    reads: ["**"],
    writes: [".flows/example-verify/**"],
    mode: "expected",
    onConflict: "serialize",
    tier: "irreversible"
  },
  modelInvocable: false,
  payload: Request,
  success: Schema.Void,
  error: ModuleFailed,
  body: Node.capture({ implementationVersion }, (request) => Verify.call(request))
})
