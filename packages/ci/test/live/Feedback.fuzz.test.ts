import { Fuzz } from "@smthrs/fuzz"
import { Arbitrary, Effect, Schema } from "effect"
import { expect, it } from "vitest"
import { diagnostic, feedback, reduceSummary } from "../../src/live/Feedback.vibe"

it("keeps untrusted fields out of Markdown and binds annotations to failing checks", async () => {
  const seed = Number(process.env.EFFECT_FUZZ_SEED ?? "20261216")
  const executions = Number(process.env.EFFECT_FUZZ_EXECUTIONS ?? "512")
  const input = Arbitrary.schema(Schema.Struct({
    path: Schema.String,
    text: Schema.String,
    status: Schema.Literals(["ran", "hit", "failed", "skipped", ""]),
    trusted: Schema.Boolean,
    ok: Schema.Boolean,
    stale: Schema.Boolean
  }))
  const report = await Effect.runPromise(
    Fuzz.run(input, ({ path, text, status, trusted, ok, stale }) =>
      Effect.sync(() => {
        const revision = "a".repeat(40)
        const label = trusted ? "//:job" : "//:other"
        const results = [{ label, status }]
        const point = diagnostic("//:job: src/" + path + ".ts:11:12 @never-publish " + text)
        const receipt = reduceSummary({ revision, ok, stale, elapsedMs: 25, results }, results, point ? [point] : [])
        const output = feedback(revision, { phase: "finished", receipt })
        return (output.conclusion === "success") === (ok && !stale && (status === "ran" || status === "hit")) &&
          !JSON.stringify(output).includes("@never-publish") &&
          (!receipt.locations.length || (trusted && status === "failed" &&
            receipt.locations.every((p) => !p.path.split("/").some((part) => !part || part.startsWith(".")))))
      }), { seed, executions })
  )
  expect(Fuzz.formatReport(report)).toBeUndefined()
})
