// The reader study: four maintainers predict what each situation will change, half of them with the
// receipt and half from source alone. Usage:
//   node study/crossover.mjs                 check the materials and print what is measurable without people
//   node study/crossover.mjs packets <dir>   write one reading packet and one answer sheet per maintainer
//   node study/crossover.mjs score <dir>     score the filled-in answer sheets
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { covers, preview, renderPreview } from "../src/receipt.mjs"
import { runMatrix } from "./seeds-matrix.mjs"
import { flowUrl, openWorld, situations } from "./situations.mjs"

export const options = ["create", "change", "delete", "unchanged"]
export const thresholds = { accuracy: 90, gain: 25, killGain: 10, seeds: 10 }

// Nobody sees a situation twice. Across the four, each situation is read twice in each condition,
// and each condition comes first twice.
const odd = situations.filter((_, i) => i % 2 === 0).map(({ id }) => id)
const even = situations.filter((_, i) => i % 2 === 1).map(({ id }) => id)
export const schedule = [
  [["receipt", odd], ["source", even]],
  [["source", even], ["receipt", odd]],
  [["receipt", even], ["source", odd]],
  [["source", odd], ["receipt", even]]
]

const byId = Object.fromEntries(situations.map((situation) => [situation.id, situation]))
const outcomeOf = (effects, [where, path]) =>
  effects.find((effect) => effect.where === where && effect.path === path && effect.accepted !== false)?.op ?? "unchanged"
export const truthFrom = (cleanRuns) =>
  Object.fromEntries(cleanRuns.map((run) => [run.situation, byId[run.situation].ask.map((item) => outcomeOf(run.effects, item))]))

const label = ([where, path]) => `\`${path}\`${where === "local" ? "" : ` on ${where}`}`
const block = (name, text) => `**${name}**\n\n\`\`\`\n${text.trimEnd()}\n\`\`\`\n`

export const packet = async (number) => {
  const parts = [
    `# Reader ${number + 1}\n`,
    "For each item, write what one run of the flow will do to it: `create`, `change`, `delete` or `unchanged`.",
    "Work from this page only and don't run anything. Go in order and don't return to an earlier situation.\n"
  ]
  for (const [condition, ids] of schedule[number]) {
    for (const id of ids) {
      const situation = byId[id]
      const world = await openWorld(situation)
      const { default: flow } = await import(flowUrl(situation))
      const receipt = renderPreview(preview(flow, world))
      await world.close()
      parts.push(`## ${id}\n`, `${situation.about}\n`)
      if (condition === "receipt") parts.push(block("Preview", receipt))
      parts.push(block(`${situation.flow}.mjs`, readFileSync(new URL(flowUrl(situation)), "utf8")))
      for (const [path, text] of Object.entries(situation.files)) parts.push(block(`workspace/${path}`, text))
      for (const [name, pages] of Object.entries(situation.remotes ?? {})) {
        for (const [key, text] of Object.entries(pages)) parts.push(block(`${key} on ${name}`, text))
      }
      parts.push("The workspace also has a `README.md`. Remotes not shown are empty.\n")
      parts.push(situation.ask.map((item, i) => `${i + 1}. ${label(item)}`).join("\n") + "\n")
    }
  }
  return parts.join("\n")
}

export const blankSheet = (number) => ({
  reader: number + 1,
  answeredBy: "",
  answers: Object.fromEntries(schedule[number].flatMap(([, ids]) => ids).map((id) => [id, ["", "", "", "", ""]]))
})

const problemsIn = (sheet, number) => {
  if (!sheet) return ["missing"]
  const problems = sheet.reader === number + 1 ? [] : ["wrong reader number"]
  if (sheet.answeredBy !== "person") problems.push('"answeredBy" is not "person"')
  for (const id of schedule[number].flatMap(([, ids]) => ids)) {
    const given = sheet.answers?.[id]
    if (!Array.isArray(given) || given.length !== byId[id].ask.length || !given.every((answer) => options.includes(answer))) {
      problems.push(`${id} is incomplete`)
    }
  }
  return problems
}

const percent = (right, total) => (100 * right) / total

export const score = (sheets, truth, bySeed) => {
  const missedSeeds = bySeed.filter((row) => row.flagged !== row.runs).map((row) => row.seed)
  const seedsAsMatch = bySeed.filter((row) => row.reportedAsMatch > 0).map((row) => row.seed)
  const seeds = { flagged: bySeed.length - missedSeeds.length, of: bySeed.length, missedSeeds, seedsAsMatch }
  if (seedsAsMatch.length > 0) return { decision: "kill", why: "a seeded write was reported as a match", seeds }
  const invalid = schedule.flatMap((_, number) => problemsIn(sheets[number], number).map((problem) => `reader ${number + 1}: ${problem}`))
  if (invalid.length > 0) return { decision: "not decided", why: "needs four complete answer sheets from people", invalid, seeds }

  const tally = { receipt: [0, 0], source: [0, 0] }
  const readers = schedule.map((periods, number) => Object.fromEntries(periods.map(([condition, ids]) => {
    const marks = ids.flatMap((id) => truth[id].map((outcome, i) => outcome === sheets[number].answers[id][i]))
    const right = marks.filter(Boolean).length
    tally[condition][0] += right
    tally[condition][1] += marks.length
    return [condition, percent(right, marks.length)]
  })))
  const receipt = percent(...tally.receipt)
  const source = percent(...tally.source)
  const gain = receipt - source
  const decision = gain < thresholds.killGain ? "kill"
    : receipt >= thresholds.accuracy && gain >= thresholds.gain && seeds.flagged >= thresholds.seeds ? "go"
    : "inconclusive"
  return { decision, receipt, source, gain, readers, seeds }
}

// Two readers that need no judgement. They bound the materials and stand in for nobody.
export const withoutPeople = (cleanRuns, truth) => {
  const totals = { items: 0, receiptRight: 0, declarationSettles: 0, wrong: [] }
  for (const run of cleanRuns) {
    byId[run.situation].ask.forEach((item, i) => {
      const [where, path] = item
      totals.items++
      if (outcomeOf(run.receipt.effects, item) === truth[run.situation][i]) totals.receiptRight++
      else totals.wrong.push(`${run.situation}: ${path}`)
      // A declared folder says what a flow may write, so it settles only the paths outside it.
      if (!covers(run.receipt.writes[where] ?? [], path)) totals.declarationSettles++
    })
  }
  return totals
}

const main = async ([command, dir]) => {
  if (command === "packets") {
    mkdirSync(dir, { recursive: true })
    for (const number of schedule.keys()) {
      writeFileSync(join(dir, `reader-${number + 1}.md`), await packet(number))
      writeFileSync(join(dir, `reader-${number + 1}.json`), JSON.stringify(blankSheet(number), null, 2) + "\n")
    }
    return
  }
  const { clean, bySeed } = await runMatrix()
  const truth = truthFrom(clean)
  if (command === "score") {
    const sheets = schedule.map((_, number) => {
      const file = join(dir, `reader-${number + 1}.json`)
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined
    })
    console.log(JSON.stringify(score(sheets, truth, bySeed), null, 2))
    return
  }
  console.log(JSON.stringify({ ...score([], truth, bySeed), withoutPeople: withoutPeople(clean, truth) }, null, 2))
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2))
