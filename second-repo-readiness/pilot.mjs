#!/usr/bin/env node
// The pilot: make ten synthetic repositories, freeze a prediction for each,
// replay each with the published smithers-ci in its jail, then compare.
//
//   node pilot.mjs predict <smithers-ci.mjs> <new directory>
//   node pilot.mjs replay  <smithers-ci.mjs> <directory>
//   node pilot.mjs score   <directory>
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { create, fixtures } from "./fixtures.mjs"
import { check } from "./readiness.mjs"

const commits = 10
const digest = (text) => createHash("sha256").update(text).digest("hex")
const fresh = (path, text) => writeFileSync(path, text, { flag: "wx" })

/**
 * What a replay proved, from its report alone. `ready` needs every gate job
 * replayed at all ten commits after a warmup, green, with equal verdicts.
 */
export const outcome = ({ exit, gates, report, stderr }) => {
  const reasons = []
  if (exit !== 0) {
    const said = stderr.split("\n").map((line) => line.trim())
    const last = said.findLastIndex((line) => line.startsWith("smithers-ci: "))
    reasons.push(`exit ${exit}: ${last === -1 ? "no message" : said.slice(last).filter(Boolean).join(" | ")}`)
  }
  if (report !== undefined) {
    if (report.commits.length !== commits) reasons.push(`${report.commits.length} of ${commits} commits measured`)
    if (report.firstRun?.commit === undefined) reasons.push("no warmup commit")
    if (report.stopped !== undefined) reasons.push("stopped early")
    if (report.mismatches > 0) reasons.push(`${report.mismatches} mismatches`)
    const red = report.commits.filter((each) => !each.baseline.ok || !each.normal?.ok).length
    if (red > 0) reasons.push(`${red} commits not green`)
    const left = [...(report.notReplayed ?? []), ...report.commits.flatMap((each) => each.notReplayed ?? [])]
    const lines = left.filter((entry) => gates.includes(entry.job)).map((entry) =>
      `${entry.job} left out: ${entry.reasons.map((each) => each.feature).join(", ")}`)
    reasons.push(...new Set(lines))
  } else if (exit === 0) reasons.push("no report")
  return { verdict: reasons.length === 0 ? "ready" : "blocked", reasons }
}

/** The owner's go and kill thresholds, on predictions frozen before replay. */
export const score = (rows) => {
  const correct = rows.filter((row) => row.predicted === row.actual).length
  const found = rows.filter((row) => row.predicted === "blocked" && row.actual === "blocked").length
  const coveredMisses = rows.filter((row) => row.predicted === "ready" && row.actual === "blocked" && row.cause === "covered").length
  return { repos: rows.length, correct, blockersFoundBeforeReplay: found, coveredMisses,
    go: rows.length === 10 && correct >= 9 && found >= 3, kill: coveredMisses >= 2 || found < 3 }
}

const predict = (cli, directory) => {
  mkdirSync(directory, { recursive: false })
  const rows = fixtures.map((fixture) => {
    const root = join(directory, fixture.name)
    const head = create(root, fixture)
    return { name: fixture.name, head, ...check(root, { cli, commits }) }
  })
  const text = JSON.stringify(rows, null, 2) + "\n"
  fresh(join(directory, "predictions.json"), text)
  for (const row of rows) console.log(row.name, row.verdict, row.blockers.map((each) => each.code).join(","), row.warnings.join("; "))
  console.log("predictions sha256", digest(text))
}

const replay = (cli, directory) => {
  const text = readFileSync(join(directory, "predictions.json"), "utf8")
  console.log("predictions sha256", digest(text))
  const rows = []
  for (const { gates, name } of JSON.parse(text)) {
    const started = performance.now()
    // --allow-root is for a sandbox that only has root. The jail stays required.
    const args = [cli, "replay", "--commits", String(commits), "--jobs", "1", "--json", ...(process.getuid?.() === 0 ? ["--allow-root"] : [])]
    const run = spawnSync(process.execPath, args, { cwd: join(directory, name), encoding: "utf8", maxBuffer: 256_000_000,
      env: { ...process.env, SMITHERS_CI_REQUIRE_JAIL: "1" } })
    let report
    try {
      report = JSON.parse(run.stdout)
    } catch {
      report = undefined
    }
    fresh(join(directory, `${name}.report.json`), run.stdout)
    fresh(join(directory, `${name}.stderr.txt`), run.stderr)
    const row = { name, exit: run.status, seconds: Math.round((performance.now() - started) / 1000),
      hits: report?.commits.reduce((sum, each) => sum + (each.normal?.counts.hit ?? 0), 0),
      ...outcome({ exit: run.status, gates, report, stderr: run.stderr }) }
    rows.push(row)
    console.log(JSON.stringify(row))
  }
  fresh(join(directory, "outcomes.json"), JSON.stringify({ predictionsSha256: digest(text), rows }, null, 2) + "\n")
}

/**
 * Whether a missed blocker was one `readiness.mjs` claims to look for. Only a
 * command that started and then failed by itself is outside what it covers;
 * a failed install or a program that is not there counts against it.
 */
export const causeOf = (reasons) =>
  reasons.length > 0 && reasons.every((reason) =>
      /not green|left out: fails-here$/.test(reason) ||
      (/does not pass on this machine/.test(reason) && !/\| exit +12[67]\b/.test(reason) &&
        !/\| command +\S+ (?:ci|i|install)\b/.test(reason)))
    ? "uncovered"
    : "covered"

const compare = (directory) => {
  const predictions = JSON.parse(readFileSync(join(directory, "predictions.json"), "utf8"))
  const outcomes = JSON.parse(readFileSync(join(directory, "outcomes.json"), "utf8")).rows
  const rows = predictions.map((each) => {
    const { exit } = outcomes.find((row) => row.name === each.name)
    const saved = (suffix) => readFileSync(join(directory, `${each.name}.${suffix}`), "utf8")
    const text = saved("report.json")
    const real = outcome({ exit, gates: each.gates, report: text.trim() === "" ? undefined : JSON.parse(text), stderr: saved("stderr.txt") })
    return { name: each.name, predicted: each.verdict, actual: real.verdict,
      found: each.blockers.map((blocker) => blocker.code), reasons: real.reasons,
      cause: causeOf(real.reasons) }
  })
  for (const row of rows) {
    console.log(`${row.predicted === row.actual ? "right" : "WRONG"}  ${row.name}  predicted ${row.predicted} [${row.found}]  replay ${row.actual} [${row.reasons.join("; ")}]`)
  }
  console.log(JSON.stringify({ synthetic: true, ...score(rows) }))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, first, second] = process.argv.slice(2)
  if (command === "predict" && existsSync(first ?? "") && second) predict(first, second)
  else if (command === "replay" && existsSync(first ?? "") && second) replay(first, second)
  else if (command === "score" && first) compare(first)
  else {
    console.error("usage: pilot.mjs predict|replay <smithers-ci.mjs> <directory> | score <directory>")
    process.exitCode = 2
  }
}
