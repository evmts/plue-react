/**
 * Set an exam on any folder of TypeScript, then sit it with the package's own offline reviewer.
 *
 *   node experiments/PORT-4314/demo.ts [folder] [--seed 7] [--export dir]
 */
import { join } from "node:path"
import { parseArgs } from "node:util"
import { buildExam } from "./src/exam.ts"
import { type Finding, grade, report, type Reviewer } from "./src/grade.ts"
import { readTree, writeCorpus } from "./src/load.ts"
import { show } from "./src/plan.ts"
import { alwaysRevert, nonsense, silent } from "./src/reviewers.ts"
import { reviewDiff } from "../../.smithers/flows/review/seeded-bugs/deterministicReviewer.ts"

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { seed: { type: "string", default: "7" }, export: { type: "string" } }
})
const files = readTree(positionals[0] ?? join(import.meta.dirname, "sample"))
const started = performance.now()
const exam = await buildExam(files, { seed: Number(values.seed) })
const built = performance.now() - started
console.log(`${exam.census.bugs} bugs and ${exam.census.controls} controls from ${Object.keys(files).length} files in ${(built / 1000).toFixed(1)} s\n`)

const seen = new Set<string>()
for (const answer of exam.answers.values()) {
  if (answer.witness === undefined || seen.has(answer.kind)) continue
  seen.add(answer.kind)
  const { name, args, was, now } = answer.witness
  console.log(`${answer.kind}  ${answer.file}:${answer.line}  ${answer.note}`)
  console.log(`  ${name}(${args.map(show).join(", ")})`)
  // Arguments are part of the evidence, but only worth reading when the call changed them differently.
  const lines = [was, now].map((trace) => trace.split("\n"))
  const shown = lines.map((trace, i) => trace.filter((line) => !line.startsWith("arguments after") || !lines[1 - i].includes(line)).join(" · "))
  console.log(`  was: ${shown[0]}\n  now: ${shown[1]}\n`)
}

const perFile: Reviewer = (item) =>
  item.changed.flatMap((path) => reviewDiff(path, item.diff.split(/^(?=--- a\/)/m).find((part) => part.startsWith(`--- a/${path}\n`)) ?? "") as Finding[])
const percent = (value: number) => `${Math.round(value * 100)}%`.padStart(5)
console.log("reviewer             near line  proven  false alarms  skill (95% interval)")
for (const [name, reviewer] of [["package's offline seat", perFile], ["nonsense", nonsense], ["always revert", alwaysRevert], ["silent", silent]] as const) {
  const r = report(await grade(exam, reviewer))
  console.log(
    `${name.padEnd(23)}${percent(r.located.value)}   ${percent(r.proven.value)}         ${percent(r.falseAlarms.value)}  ` +
      `${percent(r.skill.value)} (${percent(r.skill.low).trim()} to ${percent(r.skill.high).trim()})`
  )
}
if (values.export !== undefined) {
  writeCorpus(exam, values.export)
  console.log(`\nwrote ${exam.items.length} fixtures to ${values.export}`)
}
