/** The published way: a version written by hand on every step. */
import { Action } from "@smthrs/flows"
import { makePlanStep, run, runTestsStep, writeReportStep } from "./declared.ts"
import { makePlan, runTests, writeReport } from "./steps.ts"

const version = { implementationVersion: "v1" } as const
const idempotencyKey = (input: unknown): string => JSON.stringify(input)

const MakePlan = Action.make("fix/MakePlan", { ...makePlanStep, idempotencyKey, ...version })
const RunTests = Action.make("fix/RunTests", { ...runTestsStep, idempotencyKey, ...version })
const WriteReport = Action.make("fix/WriteReport", { ...writeReportStep, idempotencyKey, ...version })

const result = await run(
  { makePlan: MakePlan, runTests: RunTests, writeReport: WriteReport },
  [MakePlan.toLayer(makePlan, version), RunTests.toLayer(runTests, version), WriteReport.toLayer(writeReport, version)] as never
)
console.log(`result    ${result}`)
