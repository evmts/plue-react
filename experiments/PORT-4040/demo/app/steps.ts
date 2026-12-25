/** The work of each step. Both versions of the flow run exactly this code. */
import * as Effect from "effect/Effect"
import { spawnSync } from "node:child_process"
import { planPrompt, urgentNote } from "./lib/prompt.ts"
import { summarize } from "./lib/report.ts"

const note = (step: string) =>
  Effect.sync(() => {
    globalThis.process.stdout.write(`ran       ${step}\n`)
  })

export const makePlan = ({ issue }: { readonly issue: string }) =>
  Effect.gen(function*() {
    yield* note("fix/MakePlan")
    return issue.startsWith("urgent") ? `${planPrompt(issue)} ${urgentNote(issue)}` : planPrompt(issue)
  })

export const runTests = ({ plan }: { readonly plan: string }) =>
  Effect.gen(function*() {
    yield* note("fix/RunTests")
    const tests = spawnSync(process.execPath, ["--test", "math.test.mjs"], { cwd: "workspace", encoding: "utf8" })
    return `${tests.status === 0 ? "passed" : "failed"}: ${plan}`
  })

export const writeReport = ({ result }: { readonly result: string }) =>
  Effect.gen(function*() {
    yield* note("fix/WriteReport")
    return summarize(result.slice(0, 6), 1)
  })
