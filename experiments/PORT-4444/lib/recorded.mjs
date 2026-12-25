/**
 * The rig's own recorded lanes, read at run time out of the committed reports.
 *
 * The ledgers behind `fullbench/reports/` are not published, so the per-instance
 * tables in those reports are the only machine-readable record of what a lane
 * measured. Nothing is copied into this directory: every number comes from the
 * report that printed it, and a report whose shape changed is a refusal, never a
 * smaller data set.
 *
 * Two lanes, `r96` and `r96repl`, published their verdicts per instance and
 * their dollars only in total. Their `usd` and `seconds` stay undefined.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"

/** Where the rig sits when this directory is `experiments/PORT-4444` of the repository. */
export const RIG = join(import.meta.dirname, "../../../packages/smithers/agent/harness/benchmarks/swebench")

/** Lanes the reports treat as one unchanged configuration (contract digest `25a1c933…`). */
export const SAME_CONFIGURATION = ["r92", "r94", "r95", "r96"]

const PAIR = /psf__requests-(1766|2317)/

const cells = (line) => line.split("|").slice(1, -1).map((cell) => cell.trim())

const instanceRows = (text, marker) => {
  const start = text.indexOf(marker)
  if (start === -1) throw new Error(`recorded.mjs: no "${marker}" in the report`)
  const rows = new Map()
  for (const line of text.slice(start).split("\n")) {
    const match = /^\| `?([a-z-]+__[a-z-]+-\d+)`?/.exec(line)
    if (match !== null && !rows.has(match[1])) rows.set(match[1], cells(line))
  }
  return rows
}

const plain = (cell) => cell.replaceAll("*", "").trim()
const dollars = (cell) => {
  const value = Number(plain(cell).replace(/^\$/, ""))
  if (!Number.isFinite(value)) throw new Error(`recorded.mjs: not a dollar figure: ${cell}`)
  return value
}
const arrows = (cell) => cell.split("→").map((part) => Number(plain(part).replaceAll(",", "")))

const lane = (rows, pick) =>
  new Map(
    [...rows].map(([id, row]) => {
      const { seconds, usd, verdict } = pick(row)
      if (!["resolved", "unresolved", "empty patch"].includes(verdict)) {
        throw new Error(`recorded.mjs: ${id} has no verdict where one is expected: ${verdict}`)
      }
      return [id, { verdict, resolved: verdict === "resolved", usd, seconds }]
    })
  )

const agreementList = (text, label) => {
  const line = text.split("\n").find((row) => row.startsWith(`| ${label} |`))
  if (line === undefined) throw new Error(`recorded.mjs: no "${label}" row`)
  return [...line.matchAll(/`([a-z-]+__[a-z-]+-\d+)`/g)].map((match) => match[1])
}

/**
 * Every lane with a per-instance record, keyed by lane name.
 *
 * `rig` is the path of the swebench package. The two `psf/requests` rows the rig
 * excludes by name are dropped here for the same reason it drops them.
 */
export const recordedLanes = (rig) => {
  const report = (name) => readFileSync(join(rig, "fullbench", "reports", name), "utf8")
  const lanes = new Map()

  const wave = instanceRows(report("rerun-r93.md"), "## Per instance")
  for (const [index, name] of ["r90", "r91", "r92", "r93"].entries()) {
    lanes.set(
      name,
      lane(wave, (row) => ({
        verdict: plain(row[1 + index]),
        usd: dollars(row[5 + index]),
        seconds: arrows(row[11])[index]
      }))
    )
  }
  const three = instanceRows(report("repl-ab-three-way.md"), "## Per instance")
  for (const [index, name] of ["r94", "r95", "r95repl"].entries()) {
    lanes.set(
      name,
      lane(three, (row) => ({
        verdict: plain(row[1 + index]),
        usd: dollars(row[4 + index]),
        seconds: arrows(row[9])[index]
      }))
    )
  }
  const airtight = instanceRows(report("airtight-scoreboard.md"), "### Every instance")
  lanes.set(
    "r97",
    lane(airtight, (row) => ({ verdict: plain(row[2]), usd: dollars(row[6]), seconds: Number(plain(row[8])) }))
  )

  const second = report("repl-draw-2.md")
  const neither = agreementList(second, "both unresolved")
  const replOnly = agreementList(second, "**REPL only**")
  const filingOnly = agreementList(second, "**filing only**")
  const verdictOnly = (failed) =>
    new Map(
      [...three.keys()].map((id) => {
        const resolved = !failed.includes(id)
        return [id, { verdict: resolved ? "resolved" : "unresolved", resolved, usd: undefined, seconds: undefined }]
      })
    )
  lanes.set("r96", verdictOnly([...neither, ...replOnly]))
  lanes.set("r96repl", verdictOnly([...neither, ...filingOnly]))

  for (const [name, rows] of lanes) {
    if (rows.size !== 45) throw new Error(`recorded.mjs: ${name} has ${rows.size} rows, not 45`)
    for (const id of rows.keys()) if (PAIR.test(id)) rows.delete(id)
  }
  return lanes
}

/** The totals each report prints for the 43 scored instances: what parsing is checked against. */
export const PUBLISHED = {
  r90: { resolved: 33, usd: 37.37, seconds: 15_707 },
  r91: { resolved: 28, usd: 59.17, seconds: 29_032 },
  r92: { resolved: 34, usd: 22.11, seconds: 10_114 },
  r93: { resolved: 31, usd: 31.59, seconds: 13_832 },
  r94: { resolved: 34, usd: 24.96, seconds: 9_981 },
  r95: { resolved: 31, usd: 24.98, seconds: 14_232 },
  r95repl: { resolved: 34, usd: 20.37, seconds: 5_168 },
  r96: { resolved: 34, usd: 20.91, seconds: 9_064 },
  r96repl: { resolved: 33, usd: 22.98, seconds: 5_331 },
  r97: { resolved: 34, usd: 24.7, seconds: 5_178 }
}

/** What each lane cost to run, as its report prints it: raw dollars and wall-clock minutes at three in flight. */
export const LANE_BILL = {
  r90: { usd: 37.84 },
  r91: { usd: 60.24, minutes: 242 },
  r92: { usd: 22.78, minutes: 107 },
  r93: { usd: 32.25, minutes: 125 },
  r94: { usd: 25.31, minutes: 110 },
  r95: { usd: 26.61, minutes: 149 },
  r95repl: { usd: 21.14, minutes: 97 },
  r96: { usd: 21.22, minutes: 109 },
  r96repl: { usd: 23.65, minutes: 166 },
  r97: { usd: 25.52, minutes: 81 }
}
