// Run with Node from this checkout to rebuild paired times to first failure.
// The original report pools all projects. Replay every check, including the
// ones the separate check-skipping experiment would have omitted.
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { readPinnedRuns } from "../../../src/predictive/BenchmarkCli.ts"
import { normalizeArchivedGhRuns } from "../../../src/predictive/BenchmarkNormalize.ts"
import { evaluateHistoricalRepoBenchmark } from "../../../src/predictive/BenchmarkHistorical.ts"
import { parsePinnedCorpus, resolveRepoSlug } from "../../../src/predictive/BenchmarkSchema.ts"
import { defaultPredictiveConfig as config } from "../../../src/predictive/Rules.ts"

const load = path => JSON.parse(readFileSync(new URL(path, import.meta.url)))
const report = load("./report.json")
const corpus = parsePinnedCorpus(load("../../predictive-repos.json"))
const times = {}
for (const entry of corpus) {
  const path = new URL("../../gh-runs/" + resolveRepoSlug(entry) + ".jsonl.gz", import.meta.url)
  const runs = readPinnedRuns(fileURLToPath(path), entry)
  const normalized = normalizeArchivedGhRuns(runs, {
    ecosystem: entry.ecosystem ?? "typescript",
    criticalTargets: entry.criticalTargets,
    mandatoryPolicy: config.mandatory,
    requireCompleteRoster: true,
    ciJobs: entry.ciJobs,
    pinnedRunIds: entry.runIds
  })
  const { raw } = evaluateHistoricalRepoBenchmark(entry, normalized.observations, normalized.accounting, {
    stage: report.stage,
    holdoutFraction: report.holdoutFraction,
    seed: report.seed,
    parallelRunners: report.workers,
    config
  })
  // Round to seconds to remove subsecond scoring noise across machines.
  times[entry.repo] = Object.fromEntries(raw.allChecks.map(({ workers, controlMs, priorityMs }) =>
    [workers, controlMs.map((ms, i) => [Math.round(ms / 1000), Math.round(priorityMs[i] / 1000)])]))
}
writeFileSync(new URL("./failure-times.json", import.meta.url), JSON.stringify(times, null, 2) + "\n")
