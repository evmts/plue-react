import { ask } from "../agent.ts"
import { type Journey, journeys } from "./cases.ts"
import { execute } from "./cli.ts"
import { answerRequest, judgeRequest, judgeSchema, verdict } from "./suite.ts"

const model = process.env.ANSWER_MODEL || "sonnet"
const judge = process.env.JUDGE_MODEL || "sonnet"

async function evaluate(item: Journey) {
  const record = { id: item.id, model, judge }
  let command: string | undefined
  let receipt: ReturnType<typeof execute> | undefined
  let answer: string | undefined
  try {
    if (item.operation) {
      const request = answerRequest(item)
      command = await ask(model, request.system, request.message)
      receipt = execute(item.operation, command)
    }
    const request = answerRequest(item, receipt)
    answer = await ask(model, request.system, request.message)
    const review = judgeRequest(item, answer, receipt)
    const result = verdict(item, answer, await ask(judge, review.system, review.message, judgeSchema))
    return { ...record, receipt, answer, ...result }
  } catch (error) {
    return { ...record, command, receipt, answer, error: String(error), pass: false }
  }
}

const filters = process.argv.slice(2)
const matches = (item: Journey, filter: string) => item.id === filter || item.id.startsWith(filter + "/")
for (const filter of filters) {
  if (!journeys.some((item) => matches(item, filter))) throw new Error("Unknown case or group: " + filter)
}
const selected = journeys.filter((item) => !filters.length || filters.some((filter) => matches(item, filter)))
if (!selected.length) throw new Error("No cases")
let passed = 0
for (let i = 0; i < selected.length; i += 4) {
  await Promise.all(
    selected.slice(i, i + 4).map(async (item) => {
      const result = await evaluate(item)
      process.stdout.write(JSON.stringify(result) + "\n")
      if (result.pass) passed++
    })
  )
}
process.stderr.write(`${passed}/${selected.length} passed\n`)
if (passed !== selected.length) process.exitCode = 1
