/**
 * Measures today's fixture-and-line scoring against the executed exam on identical input.
 *
 *   node experiments/PORT-4314/compare.ts [folder ...]
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { reviewDiff } from "../../.smithers/flows/review/seeded-bugs/deterministicReviewer.ts"
import { type ReviewFinding, scoreCorpus } from "../../.smithers/flows/review/seeded-bugs/score.ts"
import type { PlantedBugLabel } from "../../.smithers/flows/review/seeded-bugs/labels.ts"
import { buildExam, type Exam, firstDivergence, probesOf } from "./src/exam.ts"
import { compare, type Finding, grade, type Interval, mcnemar, report, type Reviewer, type Row } from "./src/grade.ts"
import { type HandLabel, labelOf, readCorpus, readTree } from "./src/load.ts"
import { rng } from "./src/plan.ts"
import { makeProgram, typeErrors } from "./src/project.ts"
import { alwaysRevert, differential, nonsense, silent, simulated } from "./src/reviewers.ts"

const percent = (value: number) => (Number.isNaN(value) ? "n/a" : `${(value * 100).toFixed(1)}%`)
const range = (interval: Interval) => `${percent(interval.value)} [${percent(interval.low)}, ${percent(interval.high)}]`
const table = (rows: ReadonlyArray<ReadonlyArray<string>>) => {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)))
  for (const row of rows) console.log(`  ${row.map((cell, i) => cell.padEnd(widths[i])).join("  ")}`)
}
const timed = async <A>(work: () => Promise<A>): Promise<[A, number]> => {
  const started = performance.now()
  const value = await work()
  return [value, (performance.now() - started) / 1000]
}

/** The package's offline seat, given one file's diff at a time as the review flow does. */
const offlineSeat: Reviewer = (item) =>
  item.changed.flatMap((path) => {
    const diff = item.diff.split(/^(?=--- a\/)/m).find((part) => part.startsWith(`--- a/${path}\n`)) ?? ""
    return reviewDiff(path, diff) as Finding[]
  })

/** Today's score, from the package's own scorer. */
const today = async (exam: Exam, labels: ReadonlyArray<HandLabel>, reviewer: Reviewer, tolerance = 3, sameCategory = false) => {
  const category = new Map(labels.map((label) => [label.fixture, label.category]))
  const found: Record<string, ReviewFinding[]> = {}
  for (const item of exam.items) {
    const findings = (await reviewer(item)) as ReviewFinding[]
    found[item.id] = sameCategory ? findings.filter((finding) => category.get(item.id) === undefined || finding.category === category.get(item.id)) : findings
  }
  return scoreCorpus(labels as unknown as PlantedBugLabel[], found, { matchTolerance: tolerance })
}

const scoreboard = async (exam: Exam, labels: ReadonlyArray<HandLabel>, reviewers: ReadonlyArray<readonly [string, Reviewer]>) => {
  const rows = [["reviewer", "today: recall", "precision", "F1", "F1 (same line+category)", "executed: proven", "false alarms", "skill"]]
  for (const [name, reviewer] of reviewers) {
    const old = await today(exam, labels, reviewer)
    const strict = await today(exam, labels, reviewer, 0, true)
    const now = report(await grade(exam, reviewer))
    rows.push([name, percent(old.recall), percent(old.precision), percent(old.f1), percent(strict.f1), percent(now.proven.value), percent(now.falseAlarms.value), range(now.skill)])
  }
  table(rows)
}

console.log("1. The committed corpus (injection fixtures excluded)")
const corpusDirectory = join(import.meta.dirname, "../../.smithers/flows/review/seeded-bugs/corpus")
const hand = await readCorpus(corpusDirectory)
const committed = JSON.parse(readFileSync(join(corpusDirectory, "../baseline.json"), "utf8")) as {
  records: Array<{ fixture: string; matches: number; falsePositives: number; falseNegatives: number }>
}
const replayed = await today(hand.exam, hand.labels, offlineSeat)
const agree = replayed.fixtures.filter((row) => {
  const record = committed.records.find((item) => item.fixture === row.fixture)
  return record?.matches === row.matches && record.falsePositives === row.falsePositives && record.falseNegatives === row.falseNegatives
}).length
console.log(`  offline seat called directly agrees with baseline.json on ${agree}/${replayed.fixtures.length} fixtures`)
await scoreboard(hand.exam, hand.labels, [
  ["offline seat", offlineSeat],
  ["nonsense", nonsense],
  ["always revert", alwaysRevert],
  ["silent", silent],
  ["differential run", differential(99)]
])
const stopped = hand.exam.items.filter((item) => typeErrors(makeProgram(item.head), Object.keys(item.head)) > typeErrors(makeProgram(item.base), Object.keys(item.base)))
console.log(`  planted defects the type checker already rejects: ${stopped.map((item) => item.id).join(", ") || "none"}`)
const unseen = [...hand.exam.answers.values()].filter((answer) => answer.bug && answer.witness === undefined).map((answer) => answer.id)
console.log(`  planted defects with no counterexample found: ${unseen.join(", ") || "none"}`)
const alarms: string[] = []
for (const item of hand.exam.items) if (!hand.exam.answers.get(item.id)!.bug && (await differential(99)(item)).length > 0) alarms.push(item.id)
console.log(`  clean controls whose behaviour did change: ${alarms.join(", ") || "none"}\n`)

console.log("2. Right fix, wrong line: a perfect simulated reviewer whose anchors are off by N lines (committed corpus)")
const drifted = [["offset", "today: recall", "executed: proven"]]
for (const drift of [0, 3, 4, 8]) {
  const reviewer = () => simulated(hand.exam, { seed: 1, hit: 1, alarm: 0, drift })
  drifted.push([String(drift), percent((await today(hand.exam, hand.labels, reviewer())).recall), percent(report(await grade(hand.exam, reviewer())).proven.value)])
}
table(drifted)

for (const folder of process.argv.length > 2 ? process.argv.slice(2) : [join(import.meta.dirname, "sample")]) {
  const files = readTree(folder)
  const lines = Object.values(files).reduce((sum, text) => sum + text.split("\n").length - 1, 0)
  console.log(`\n3. Generated exam: ${folder} (${Object.keys(files).length} files, ${lines} lines)`)
  const [exam, seconds] = await timed(() => buildExam(files, { seed: 7, max: 1000 }))
  const kinds: Record<string, number> = {}
  for (const answer of exam.answers.values()) kinds[answer.kind] = (kinds[answer.kind] ?? 0) + 1
  console.log(`  built in ${seconds.toFixed(1)} s, peak memory ${Math.round(process.resourceUsage().maxRSS / 1024)} MB; functions not callable from types: ${exam.uncallable.length}`)
  console.log(`  census ${JSON.stringify(exam.census)}`)
  console.log(`  kinds ${JSON.stringify(kinds)}`)
  const labels = [...exam.answers.values()].map(labelOf)
  const [, grading] = await timed(() =>
    scoreboard(exam, labels, [["offline seat", offlineSeat], ["nonsense", nonsense], ["always revert", alwaysRevert], ["silent", silent]])
  )
  console.log(`  four reviewers scored both ways in ${grading.toFixed(1)} s`)

  // Try to falsify the answer key with inputs it was not built from.
  const fresh = (await probesOf(files, { seed: 4242, inputs: 480 })).probes
  let overturned = 0
  let checked = 0
  for (const item of exam.items) {
    const answer = exam.answers.get(item.id)!
    if (answer.bug) continue
    checked += 1
    const watched = new Set(answer.probes.map((probe) => probe.file))
    if ((await firstDivergence(item.base, item.head, fresh.filter((probe) => watched.has(probe.file)))) !== undefined) overturned += 1
  }
  console.log(`  controls overturned by up to 480 new inputs per function: ${overturned}/${checked}`)

  const digest = (built: Exam) => createHash("sha256").update(built.items.map((item) => item.id + item.diff).join("\0")).digest("hex").slice(0, 16)
  const small = (seed: number) => buildExam(files, { seed, max: 40 })
  const [first, second, other] = [await small(1), await small(1), await small(2)]
  const texts = new Set(first.items.map((item) => item.diff))
  console.log(
    `  40-item exam: seed 1 twice ${digest(first) === digest(second) ? "identical" : "DIFFERENT"} (${digest(first)}); ` +
      `seed 2 repeats ${other.items.filter((item) => texts.has(item.diff)).length}/${other.items.length} items`
  )

  const seat = (hit: number, seed: number): Promise<Row[]> => grade(exam, simulated(exam, { seed, hit, alarm: 0.1 }))
  const [strong, weak] = [await seat(0.85, 11), await seat(0.65, 12)]
  const split = compare(strong, weak)
  console.log(`  simulated 85% vs 65% reviewers: skill ${range(report(strong).skill)} vs ${range(report(weak).skill)}, McNemar p = ${split.p.toPrecision(2)}`)
}

console.log("\n4. Chance of ranking a better reviewer first, and of p < 0.05 (simulation: 10% false alarms, 4000 trials)")
const resolution = [["true recall", "10 bugs + 4 controls", "", "50 + 50", "", "150 + 150", "", "400 + 400", ""]]
for (const [a, b] of [[0.8, 0.7], [0.8, 0.6], [0.8, 0.5]]) {
  const row = [`${percent(a)} vs ${percent(b)}`]
  for (const [bugs, controls] of [[10, 4], [50, 50], [150, 150], [400, 400]]) {
    const random = rng(bugs * 1000 + Math.round(b * 100))
    let ordered = 0
    let significant = 0
    for (let trial = 0; trial < 4000; trial += 1) {
      let [onlyA, onlyB, hitsA, hitsB, alarmsA, alarmsB] = [0, 0, 0, 0, 0, 0]
      for (let i = 0; i < bugs + controls; i += 1) {
        const bug = i < bugs
        const rightA = random() < (bug ? a : 0.9)
        const rightB = random() < (bug ? b : 0.9)
        if (rightA && !rightB) onlyA += 1
        if (!rightA && rightB) onlyB += 1
        if (bug) [hitsA, hitsB] = [hitsA + Number(rightA), hitsB + Number(rightB)]
        else [alarmsA, alarmsB] = [alarmsA + Number(!rightA), alarmsB + Number(!rightB)]
      }
      if (hitsA / bugs - alarmsA / controls > hitsB / bugs - alarmsB / controls + 1e-9) ordered += 1
      if (onlyA > onlyB && mcnemar(onlyA, onlyB) < 0.05) significant += 1
    }
    row.push(`${percent(ordered / 4000)} ranked`, `${percent(significant / 4000)} p<.05`)
  }
  resolution.push(row)
}
table(resolution)
