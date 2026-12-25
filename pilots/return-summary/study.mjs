/**
 * The study itself: who sees which view, and the go/kill rule.
 *
 *   node study.mjs plan
 *   node study.mjs packet <0-4>
 *   node study.mjs odds
 *   node study.mjs score <results.json> [--now <ISO time>]
 */
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { key, questions } from "./questions.mjs"

export const runIds = Object.keys(key)
export const people = 5
export const windowMs = 14 * 86_400_000

/** Each person sees all six runs once, three per view; no run is seen twice. */
export const plan = (person) =>
  runIds.map((_, position) => {
    const run = (position + person) % runIds.length
    return { runId: runIds[run], view: (run + person) % 2 === 0 ? "card" : "raw" }
  })

const invalid = (message) => {
  throw new Error(`invalid results: ${message}`)
}

/**
 * Applies the approved thresholds.
 *
 * `results` is `{ synthetic, participants: [{ id, approved, sessionAt,
 * firstProject, answers: { [runId]: { [question]: option } }, starts:
 * [{ project, at, prompted }] }] }`. Participant order is plan order.
 * Projects are opaque labels, never repository names.
 */
export const score = (results, now) => {
  if (typeof results.synthetic !== "boolean") invalid("synthetic must be true or false")
  const { participants } = results
  if (participants.length > people) invalid(`more than ${people} participants`)
  if (new Set(participants.map(({ id }) => id)).size !== participants.length) invalid("repeated participant")
  const tally = { card: { right: 0, asked: 0 }, raw: { right: 0, asked: 0 } }
  let missing = (people - participants.length) * runIds.length * Object.keys(questions).length
  let secondStarts = 0
  let windowsClosed = participants.length === people
  participants.forEach((participant, person) => {
    if (participant.approved !== true) invalid(`${participant.id} is not approved`)
    const session = Date.parse(participant.sessionAt)
    if (Number.isNaN(session)) invalid(`${participant.id} has no session time`)
    for (const { runId, view } of plan(person)) {
      for (const [question, { options }] of Object.entries(questions)) {
        const given = participant.answers?.[runId]?.[question]
        if (given === undefined) {
          missing += 1
          continue
        }
        if (!options.includes(given)) invalid(`${participant.id} ${runId} ${question}: ${given}`)
        tally[view].asked += 1
        if (given === key[runId][question].value) tally[view].right += 1
      }
    }
    const end = session + windowMs
    if (now < end) windowsClosed = false
    if (
      participant.starts.some(({ at, project, prompted }) => {
        const time = Date.parse(at)
        if (Number.isNaN(time) || typeof prompted !== "boolean") invalid(`${participant.id} has a malformed start`)
        return !prompted && project !== participant.firstProject && time > session && time <= end && time <= now
      })
    ) secondStarts += 1
  })
  const { card, raw } = tally
  const points = ({ asked, right }) => asked === 0 ? undefined : 100 * right / asked
  // Counts, not floats, decide the thresholds: gain >= n points.
  const gainAtLeast = (n) =>
    100 * (card.right * raw.asked - raw.right * card.asked) >= n * card.asked * raw.asked
  const answered = missing === 0
  const verdict = answered && !gainAtLeast(10) || windowsClosed && secondStarts === 0
    ? "KILL"
    : answered && 10 * card.right >= 9 * card.asked && gainAtLeast(25) && secondStarts >= 2
    ? "GO"
    : answered && windowsClosed
    ? "INCONCLUSIVE"
    : "INCOMPLETE"
  return {
    verdict: results.synthetic ? `SIMULATED ${verdict}` : verdict,
    cardAccuracy: points(card),
    rawAccuracy: points(raw),
    gainPoints: card.asked === 0 || raw.asked === 0 ? undefined : points(card) - points(raw),
    secondProjectStarts: secondStarts,
    missingAnswers: missing,
    windowsClosed
  }
}

const binomial = (n, p) => {
  const mass = [(1 - p) ** n]
  for (let k = 1; k <= n; k += 1) mass.push(mass[k - 1] * (n - k + 1) / k * p / (1 - p))
  return mass
}

/**
 * How often a study this size returns each verdict, given true rates.
 * Assumes independent answers, which flatters five people answering 30 each.
 */
export const odds = (card, raw, start) => {
  const asked = people * runIds.length * Object.keys(questions).length / 2
  const cards = binomial(asked, card)
  const raws = binomial(asked, raw)
  const starts = binomial(people, start)
  const enough = 1 - starts[0] - starts[1]
  let accurate = 0
  let small = 0
  cards.forEach((c, right) =>
    raws.forEach((r, wrong) => {
      if (100 * (right - wrong) < 10 * asked) small += c * r
      else if (10 * right >= 9 * asked && 100 * (right - wrong) >= 25 * asked) accurate += c * r
    })
  )
  const go = accurate * enough
  const kill = small + (1 - small) * starts[0]
  return { go, kill, inconclusive: 1 - go - kill }
}

const main = ([command, value, flag, time]) => {
  if (command === "plan") {
    return Array.from({ length: people }, (_, person) =>
      `${person}  ${plan(person).map(({ runId, view }) => `${runId}:${view}`).join("  ")}`).join("\n")
  }
  if (command === "odds") {
    const percent = (value) => `${(100 * value).toFixed(1)}%`.padStart(7)
    const rows = [[0.95, 0.6], [0.95, 0.7], [0.95, 0.8], [0.9, 0.9]].flatMap(([card, raw]) =>
      [0.1, 0.2, 0.4].map((start) => {
        const { go, inconclusive, kill } = odds(card, raw, start)
        return `${card}   ${raw}  ${start}   ${percent(go)} ${percent(kill)} ${percent(inconclusive)}`
      })
    )
    return ["card   raw  start       go    kill   neither", ...rows].join("\n")
  }
  if (command === "packet" && /^[0-4]$/.test(value ?? "")) {
    const views = JSON.parse(readFileSync(new URL("./views.json", import.meta.url), "utf8"))
    const sheet = Object.entries(questions).map(([id, { ask, options }]) => `${id}: ${ask}\n  ${options.join("\n  ")}`)
    return plan(Number(value)).map(({ runId, view }) => `### ${runId}\n\n${views[runId][view]}\n\n${sheet.join("\n")}`)
      .join("\n\n")
  }
  if (command === "score" && value !== undefined) {
    const now = flag === "--now" ? Date.parse(time) : Date.now()
    if (Number.isNaN(now)) invalid("--now is not a time")
    return JSON.stringify(score(JSON.parse(readFileSync(value, "utf8")), now), null, 2)
  }
  throw new Error("usage: study.mjs plan | odds | packet <0-4> | score <results.json> [--now <ISO time>]")
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(main(process.argv.slice(2)))
}
