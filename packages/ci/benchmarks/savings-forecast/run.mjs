// node run.mjs measure --repo owner/name --commit SHA --directory CLONE [--jj BINARY] --part features|outcome --out FILE
// node run.mjs study --in MEASUREMENTS --out FILE
// node run.mjs seal --in MEASUREMENTS --out FILE
// node run.mjs score --in MEASUREMENTS --sealed FILE --digest SHA256 --out FILE
// MEASUREMENTS is a directory of `measure` outputs, or one file with an output per line.
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { decide, fitMean, fitRidge, forecast, leaveOneOut, median, score, summarize } from "./forecast.mjs"
import { openHistory, walk } from "./history.mjs"
import { blastRadius, isGlobal, reusedAt } from "./reuse.mjs"

const protocolBytes = readFileSync(new URL("protocol.json", import.meta.url))
export const protocol = JSON.parse(protocolBytes)
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
export const render = (result) => JSON.stringify(result, null, 2) + "\n"
const protocolDigest = sha256(protocolBytes)
const { priorCommits, scoredCommits } = protocol.window
const ridge = (rows) => fitRidge(rows, protocol.model.lambda)

/** `features` never reads a commit after the prior window. `outcome` never reads one before the scored window. */
export const measure = ({ commit, history, part, repo }) => {
  const commits = history.commits(commit, priorCommits + scoredCommits + 1)
  if (commits.length !== priorCommits + scoredCommits + 1) {
    throw new Error(`${repo}: ${commits.length} first-parent commits, need ${priorCommits + scoredCommits + 1}`)
  }
  const compilerCases = repo === "microsoft/TypeScript"
  const range = part === "features" ? commits.slice(0, priorCommits + 1) : commits.slice(priorCommits)
  const perCommit = []
  let last
  for (const step of walk(history, range, compilerCases)) {
    last = step.graph
    if (!step.before) continue
    perCommit.push({
      commit: step.commit,
      changedFiles: step.changed.length,
      global: step.changed.some(isGlobal),
      reused: reusedAt(step.before, step.graph, step.changed).length,
      tests: step.graph.tests.length
    })
  }
  const shares = perCommit.filter((c) => c.tests > 0).map((c) => c.reused / c.tests)
  const reuse = shares.length === 0 ? null : shares.reduce((a, b) => a + b, 0) / shares.length
  const base = { repo, part, protocolDigest, from: range[0], to: range.at(-1) }
  if (part === "outcome") return { ...base, reuse, perCommit }
  return {
    ...base,
    tests: last.tests.length,
    sources: last.sources.length,
    x: [
      blastRadius(last, protocol.blastRadiusSample),
      perCommit.filter((c) => c.global).length / perCommit.length,
      Math.log1p(median(perCommit.map((c) => c.changedFiles)))
    ],
    priorReuse: reuse
  }
}

export const load = (path) => {
  const texts = statSync(path).isDirectory()
    ? readdirSync(path).filter((name) => name.endsWith(".json")).sort().map((name) =>
      readFileSync(join(path, name), "utf8")
    )
    : readFileSync(path, "utf8").trim().split("\n")
  const features = new Map()
  const outcomes = new Map()
  for (const text of texts) {
    const value = JSON.parse(text)
    if (value.protocolDigest !== protocolDigest) throw new Error(`${value.repo}: measured under another protocol`)
    ;(value.part === "features" ? features : outcomes).set(value.repo, value)
  }
  return { features, outcomes }
}

const studied = ({ features, outcomes }) =>
  [...features.values()].filter((f) => !protocol.sealed.includes(f.repo)).map((f) => {
    const outcome = outcomes.get(f.repo)
    if (!outcome || outcome.reuse === null) throw new Error(`${f.repo}: no measured outcome`)
    if (outcome.from !== f.to) throw new Error(`${f.repo}: the scored window does not start where the features end`)
    return { repo: f.repo, x: f.x, y: outcome.reuse, prior: f.priorReuse }
  })

export const study = (data) => {
  const rows = studied(data)
  const model = leaveOneOut(rows, ridge, protocol.interval.level)
  const baseline = leaveOneOut(rows, fitMean, protocol.interval.level)
  return {
    protocolDigest,
    model: { ...summarize(model), scores: model },
    baseline: { ...summarize(baseline), scores: baseline },
    persistence: { medianError: median(rows.map((r) => Math.abs(r.prior - r.y))) }
  }
}

export const seal = (data) => {
  for (const repo of protocol.sealed) {
    if (data.outcomes.has(repo)) throw new Error(`${repo}: outcome already measured, nothing left to seal`)
  }
  const rows = studied(data)
  return {
    protocolDigest,
    trainedOn: rows.map((r) => r.repo),
    trainingDigest: sha256(JSON.stringify(rows)),
    forecasts: protocol.sealed.map((repo) => {
      const f = data.features.get(repo)
      if (!f) throw new Error(`${repo}: no features`)
      return {
        repo,
        featureCutoff: f.to,
        x: f.x,
        model: forecast(rows, f.x, ridge, protocol.interval.level),
        baseline: forecast(rows, f.x, fitMean, protocol.interval.level)
      }
    })
  }
}

export const scoreSealed = (data, sealedBytes, digest) => {
  if (sha256(sealedBytes) !== digest) throw new Error("The sealed forecasts do not match the digest")
  const sealed = JSON.parse(sealedBytes)
  if (sealed.protocolDigest !== protocolDigest) throw new Error("The forecasts were sealed under another protocol")
  if (sealed.trainingDigest !== sha256(JSON.stringify(studied(data)))) throw new Error("The training rows changed")
  const pick = (kind) =>
    sealed.forecasts.map((f) => {
      const outcome = data.outcomes.get(f.repo)
      if (!outcome || outcome.reuse === null) throw new Error(`${f.repo}: no measured outcome`)
      if (outcome.from !== f.featureCutoff) throw new Error(`${f.repo}: the scored window moved after sealing`)
      return score(f.repo, f[kind], outcome.reuse)
    })
  const holdout = study(data)
  const model = pick("model")
  const baseline = pick("baseline")
  return {
    sealedDigest: digest,
    holdout,
    sealed: {
      model: { ...summarize(model), scores: model },
      baseline: { ...summarize(baseline), scores: baseline }
    },
    decision: decide(protocol.decision, {
      baseline: holdout.baseline,
      model: holdout.model,
      sealedCovered: model.filter((s) => s.covered).length
    })
  }
}

const main = () => {
  const { positionals: [command], values } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries(
      ["repo", "commit", "directory", "jj", "part", "out", "in", "sealed", "digest"].map((n) => [n, { type: "string" }])
    )
  })
  const need = (...names) => {
    for (const name of names) if (!values[name]) throw new Error(`${command} needs --${name}`)
  }
  need("out")
  if (existsSync(values.out)) throw new Error(`${values.out} exists, choose a new file`)
  let result
  if (command === "measure") {
    need("repo", "commit", "directory", "part")
    if (!["features", "outcome"].includes(values.part)) throw new Error("--part is features or outcome")
    if (!/^[0-9a-f]{40}$/.test(values.commit)) throw new Error("--commit is a full SHA")
    result = measure({ ...values, history: openHistory(values) })
  } else {
    need("in")
    const data = load(values.in)
    if (command === "study") result = study(data)
    else if (command === "seal") result = seal(data)
    else if (command === "score") {
      need("sealed", "digest")
      result = scoreSealed(data, readFileSync(values.sealed), values.digest)
    } else throw new Error("Commands: measure, study, seal, score")
  }
  const bytes = render(result)
  writeFileSync(values.out, bytes, { flag: "wx" })
  console.log(sha256(bytes), values.out)
}

if (import.meta.main ?? process.argv[1] === new URL(import.meta.url).pathname) main()
