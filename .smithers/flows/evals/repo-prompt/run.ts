import { ask } from "../agent.ts"
import { type Case, cases } from "./cases.ts"
import { snapshot } from "./evidence.ts"
import { answerRequest, judgeRequest, judgeSchema, verdict } from "./suite.ts"

const model = process.env.ANSWER_MODEL || "sonnet"
const judge = process.env.JUDGE_MODEL || "sonnet"
async function evaluate(item: Case) {
  const { repo, sha } = item
  let answer: string | undefined
  try {
    const evidence = await snapshot(item)
    const request = answerRequest(evidence)
    answer = await ask(model, request.system, request.message)
    const review = judgeRequest(item, evidence, answer)
    const result = verdict(await ask(judge, review.system, review.message, judgeSchema))
    process.stdout.write(JSON.stringify({ repo, sha, model, judge, answer, ...result }) + "\n")
    return result.pass
  } catch (error) {
    process.stdout.write(JSON.stringify({ repo, sha, answer, error: String(error), pass: false }) + "\n")
    return false
  }
}

const selected = process.argv.slice(2)
const suite = selected.length ? cases.filter((item) => selected.includes(item.repo)) : cases
if (!suite.length || (selected.length && selected.length !== suite.length)) throw new Error("Unknown or duplicate repo")
let passed = 0
for (let i = 0; i < suite.length; i += 4) {
  const results = await Promise.all(suite.slice(i, i + 4).map(evaluate))
  passed += results.filter(Boolean).length
}
process.stderr.write(`${passed}/${suite.length} passed\n`)
if (passed !== suite.length) process.exitCode = 1
