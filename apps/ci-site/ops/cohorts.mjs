// A private operator ledger for consenting teams. Keep the data outside source
// control and separate from receipt IDs and browser analytics. No network I/O.
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

const dayMs = 86400000
const actions = new Set(["start", "blocked", "comparable", "repeat", "repeat_faster", "offer", "paid"])

function day(value) {
  if (!/^\d{4}-\d\d-\d\d$/.test(value)) throw Error("Expected a UTC date")
  const ms = Date.parse(value)
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) throw Error("Invalid calendar date")
  return ms / dayMs
}

// 'comparable' means the team confirmed coverage, warmup, versions and parity.
// 'repeat' and 'repeat_faster' require a second comparable run on newer commits.
// 'paid' requires settled payment. Never infer it from a quote or a visit.
export function cohorts(input, asOf) {
  const today = day(asOf)
  const teams = new Map()
  for (const [i, line] of input.split(/\r?\n/).entries()) {
    if (!line.trim() || line.startsWith("#")) continue
    const [date, id, action, ...rest] = line.trim().split(/\s+/)
    if (rest.length || !/^P[0-9]{4}$/.test(id) || !actions.has(action)) throw Error("Invalid pilot row " + (i + 1))
    const at = day(date)
    if (at > today) throw Error("Future pilot row " + (i + 1))
    if (!teams.has(id)) teams.set(id, [])
    teams.get(id).push({ at, action })
  }
  const result = { pilots: teams.size, blocked: 0, activated: 0, offered: 0, paid: 0, weeks: {} }
  for (const week of [1, 4]) result.weeks[week] = { mature: 0, repeated: 0, faster: 0 }
  for (const rows of teams.values()) {
    const first = (action) => Math.min(...rows.filter((r) => r.action === action).map((r) => r.at))
    const started = first("start")
    if (!Number.isFinite(started) || rows.some((r) => r.at < started))
      throw Error("A pilot needs a start before its outcomes")
    const activation = first("comparable")
    const repeats = rows.filter((r) => r.action.startsWith("repeat"))
    if (repeats.some((r) => r.at < activation)) throw Error("A repeat needs a prior comparable run")
    if (Number.isFinite(first("offer"))) result.offered++
    if (Number.isFinite(first("paid"))) result.paid++
    if (!Number.isFinite(activation)) {
      if (Number.isFinite(first("blocked"))) result.blocked++
      continue
    }
    result.activated++
    for (const week of [1, 4]) {
      const from = activation + 7 * week
      if (today < from + 7) continue
      const window = repeats.filter((r) => r.at >= from && r.at < from + 7)
      const counts = result.weeks[week]
      counts.mature++
      if (window.length) counts.repeated++
      if (window.some((r) => r.action === "repeat_faster")) counts.faster++
    }
  }
  return result
}

export function describe(stats) {
  const lines = [
    "Consenting pilot teams   " +
      stats.pilots +
      " started, " +
      stats.blocked +
      " blocked before activation, " +
      stats.activated +
      " comparable, " +
      stats.offered +
      " offers, " +
      stats.paid +
      " paid"
  ]
  for (const [week, c] of Object.entries(stats.weeks)) {
    lines.push(
      "Week " +
        week +
        "   " +
        (c.mature
          ? c.repeated + "/" + c.mature + " confirmed newer-commit replay, " + c.faster + "/" + c.mature + " also faster"
          : "No complete observation windows")
    )
  }
  return lines.join("\n")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(describe(cohorts(readFileSync(0, "utf8"), new Date().toISOString().slice(0, 10))))
}
