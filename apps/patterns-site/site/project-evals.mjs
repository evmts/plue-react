// Shared by the editor and MCP. The operator owns discovery, module loading,
// scoring and comparison. Only data crosses this boundary.
export const listCommand = "smthrs eval list --format json"
export const trust = "Run only in a trusted project. Check the name against your local list and review the module before running it. It executes with your privileges."

const text = value => typeof value === "string" && value.length > 0
const score = value => Number.isFinite(value) && value >= 0 && value <= 1
const id = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/

function check(ok) {
  if (!ok) throw new Error("Expected Smithers eval list, run or compare JSON.")
}

// Offer copyable commands only for unambiguous portable names. Never take
// paths, options or commands from a listing, a connected agent or a report.
export function runCommand(names, name) {
  if (!text(name) || names.filter(item => item === name).length !== 1 ||
      !name.split("/").every(part => id.test(part)) || /\.eval\.m?[jt]s$/.test(name)) {
    throw new Error("Choose a unique listed suite with a simple name, or run it manually in your project.")
  }
  return "smthrs eval run " + name + " --output eval-" + crypto.randomUUID() + ".json"
}

function observation(row, name) {
  check(row?.case === name && text(row.scorer) && text(row.stepKey) && text(row.at) &&
    (row.scorerName === undefined || typeof row.scorerName === "string") &&
    (row.reason === undefined || typeof row.reason === "string") &&
    (row.kind === "score" ? score(row.score) : row.kind === "inconclusive" && typeof row.reason === "string"))
  const { scorer, scorerName, stepKey, kind, reason, at } = row
  return { case: name, scorer, scorerName, stepKey, kind, reason, at, ...(kind === "score" ? { score: row.score } : {}) }
}

function readRun(run) {
  check(text(run?.suite) && text(run.runId) && Array.isArray(run.cases) && Array.isArray(run.observations))
  const cases = run.cases.map(item => {
    check(text(item?.case) && Array.isArray(item.observations))
    const row = { case: item.case, observations: item.observations.map(entry => observation(entry, item.case)) }
    if (item.error !== undefined) {
      check(typeof item.error?.code === "string" && typeof item.error.message === "string")
      row.error = { code: item.error.code, message: item.error.message }
    }
    return row
  })
  const observations = cases.flatMap(item => item.observations)
  check(observations.length === run.observations.length && observations.every((row, index) =>
    JSON.stringify(row) === JSON.stringify(observation(run.observations[index], row.case))))
  const incomplete = !observations.length || cases.some(item => item.error) ||
    observations.some(row => row.kind === "inconclusive")
  return { source: "Supplied JSON (unverified)", suite: run.suite, runId: run.runId, cases, status: incomplete ? "Inconclusive" : "Scored" }
}

function comparison(data) {
  const { report, exitCode, summary, verdict } = data
  const run = readRun(report?.run)
  const baseline = report.baseline
  check(report.suite === run.suite && baseline?.version === 1 && baseline.suite === run.suite &&
    Array.isArray(baseline.records) && Array.isArray(report.regressions) &&
    Array.isArray(report.nondeterminism) && Array.isArray(report.missing) && Array.isArray(report.inconclusive) &&
    text(summary) && (exitCode === 0 ? verdict?._tag === "Passed" && run.status === "Scored" &&
      !report.regressions.length && !report.nondeterminism.length && !report.missing.length && !report.inconclusive.length
      : exitCode === 1 ? verdict?._tag === "Failed"
      : exitCode === 5 && ["Passed", "Inconclusive"].includes(verdict?._tag)))
  function change(item) {
    check(text(item?.case) && text(item.scorer) && score(item.baseline?.score) && score(item.actual?.score))
    const scorerName = text(item.actual.scorerName) ? item.actual.scorerName : undefined
    return { case: item.case, scorer: item.scorer, scorerName, baseline: item.baseline.score, actual: item.actual.score }
  }
  return {
    ...run, status: exitCode === 0 ? "Passed" : exitCode === 1 ? "Failed" : "Inconclusive",
    comparison: { summary, exitCode, baselineScores: baseline.records.length,
      regressions: report.regressions.map(change), nondeterminism: report.nondeterminism.map(change),
      missing: report.missing.map(item => {
        check(text(item?.case) && text(item.scorer) && ["baseline", "run"].includes(item.side))
        return { case: item.case, scorer: item.scorer, scorerName: text(item.scorerName) ? item.scorerName : undefined, side: item.side }
      }) }
  }
}

export function projectEval({ artifact, suite } = {}) {
  if (artifact === undefined && suite === undefined) return { status: "Local discovery required", listCommand, trust }
  if (Array.isArray(artifact?.suites)) {
    const suites = artifact.suites.map(item => {
      check(text(item?.name))
      return item.name
    })
    return { status: "Local execution required", suites, trust,
      ...(suite === undefined ? {} : { runCommand: runCommand(suites, suite) }) }
  }
  check(suite === undefined)
  if (artifact?.report !== undefined) return comparison(artifact)
  check(artifact?.version === 1)
  const run = readRun(artifact)
  return { ...run, comparison: null, ...(id.test(run.runId) && !run.runId.endsWith(".json") ? {
    compareCommand: "smthrs eval compare " + run.runId + " --output comparison-" + crypto.randomUUID() + ".json"
  } : {}) }
}
