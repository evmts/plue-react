/** The same steps with no version anywhere. */
import { make, type Policy } from "../../src/CodeTrace.ts"
import { makePlanStep, run, runTestsStep, writeReportStep } from "./declared.ts"
import { makePlan, runTests, writeReport } from "./steps.ts"

const trace = make({ file: ".flows/code-traces.log", policy: process.env["POLICY"] as Policy | undefined })

const MakePlan = trace.action("fix/MakePlan", makePlanStep, makePlan)
const RunTests = trace.action("fix/RunTests", runTestsStep, runTests)
const WriteReport = trace.action("fix/WriteReport", writeReportStep, writeReport)

const result = await run(
  { makePlan: MakePlan.action, runTests: RunTests.action, writeReport: WriteReport.action },
  [MakePlan.layer, RunTests.layer, WriteReport.layer] as never
)
console.log(`result    ${result}`)
if (process.argv.includes("--explain")) for (const [step, why] of trace.explained) console.log(`why       ${step}  ${why}`)
