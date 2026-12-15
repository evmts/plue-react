#!/usr/bin/env node
/**
 * Step 2 (`bench/predictive-ci/prepare-corpus`): validates the pinned corpus
 * manifest (`packages/ci/benchmarks/predictive-repos.json`), enforces safety
 * policies (zero `eliza`/`@elizaos`, HTTPS-only public URLs, ascending
 * `runIds`), resolves deterministic `fast` vs `full` subset and normalizes
 * archived GitHub Actions histories with zero hidden exclusions.
 */
import * as Schema from "effect/Schema"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { readPinnedRuns } from "../../../../packages/ci/src/predictive/BenchmarkCli.ts"
import {
  emptyExclusionAccounting,
  normalizeArchivedGhRuns,
  selectCorpusSubset
} from "../../../../packages/ci/src/predictive/BenchmarkNormalize.ts"
import {
  ExclusionAccounting,
  parsePinnedCorpus,
  resolveRepoSlug
} from "../../../../packages/ci/src/predictive/BenchmarkSchema.ts"
import { PredictiveObservation } from "../../../../packages/ci/src/predictive/Contract.ts"
import { defaultPredictiveConfig } from "../../../../packages/ci/src/predictive/Rules.ts"
import { parseStepArgs } from "./args.mjs"

const decodeObs = Schema.decodeUnknownSync(PredictiveObservation)
const decodeExcl = Schema.decodeUnknownSync(ExclusionAccounting)

const opts = parseStepArgs(process.argv.slice(2))
mkdirSync(join(opts.outDir, "prepared"), { recursive: true })

if (!existsSync(opts.corpusPath)) {
  throw new Error(
    `Pinned corpus manifest not found at ${opts.corpusPath}. Provide packages/ci/benchmarks/predictive-repos.json (see packages/ci/docs/predictive-benchmark.md).`
  )
}

const rawCorpus = JSON.parse(readFileSync(opts.corpusPath, "utf8"))
const corpus = parsePinnedCorpus(rawCorpus)
const subset = selectCorpusSubset(corpus, {
  scope: opts.scope,
  onlyRepos: opts.repos,
  maxFastRepos: opts.maxFastRepos,
  maxFastRunsPerRepo: opts.maxFastRuns
})

const corpusDir = dirname(opts.corpusPath)
const preparedRepos = []

for (const entry of subset.entries) {
  const slug = resolveRepoSlug(entry)
  const archivedPath = entry.archivedRunsFile !== undefined
    ? resolve(corpusDir, entry.archivedRunsFile)
    : (existsSync(resolve(corpusDir, "gh-runs", `${slug}.jsonl.gz`))
      ? resolve(corpusDir, "gh-runs", `${slug}.jsonl.gz`)
      : resolve(corpusDir, "gh-runs", `${slug}.jsonl`))
  const obsPath = entry.observationsFile !== undefined
    ? resolve(corpusDir, entry.observationsFile)
    : resolve(corpusDir, "observations", `${slug}.jsonl`)
  const exclPath = entry.exclusionsFile !== undefined
    ? resolve(corpusDir, entry.exclusionsFile)
    : resolve(corpusDir, "observations", `${slug}.exclusions.json`)

  const outObsPath = join(opts.outDir, "prepared", `${slug}.observations.jsonl`)
  const outExclPath = join(opts.outDir, "prepared", `${slug}.exclusions.json`)

  const allowedRunIds = new Set(entry.runIds.map(String))
  let dataSource = "none"
  let observationsCount = 0
  let constraints = []
  let accounting = emptyExclusionAccounting(0)

  if (existsSync(archivedPath)) {
    dataSource = "archived-gh-runs"
    const runs = readPinnedRuns(archivedPath, entry)
    const normalized = normalizeArchivedGhRuns(runs, {
      ecosystem: entry.ecosystem ?? "typescript",
      criticalTargets: entry.criticalTargets,
      mandatoryPolicy: defaultPredictiveConfig.mandatory,
      requireCompleteRoster: true,
      ciJobs: entry.ciJobs,
      pinnedRunIds: entry.runIds
    })
    accounting = normalized.accounting
    observationsCount = normalized.observations.length
    if (normalized.missingPinnedRunIds.length > 0) {
      constraints.push(`Missing ${normalized.missingPinnedRunIds.length} pinned runIds in ${archivedPath}.`)
    }
    const jsonl = normalized.observations.length === 0
      ? ""
      : `${normalized.observations.map((o) => JSON.stringify(o)).join("\n")}\n`
    writeFileSync(outObsPath, jsonl)
    writeFileSync(outExclPath, `${JSON.stringify(accounting, null, 2)}\n`)
  } else if (existsSync(obsPath)) {
    dataSource = "observations-jsonl"
    const lines = readFileSync(obsPath, "utf8").split("\n").map((l) => l.trim()).filter(Boolean)
    const parsed = lines.map((line) => decodeObs(JSON.parse(line)))
    const filtered = parsed.filter((obs) => obs.runId !== undefined && allowedRunIds.has(obs.runId))
    observationsCount = filtered.length
    const distinctRuns = new Set(filtered.map((obs) => `${obs.commit}:${obs.runId}`)).size
    if (existsSync(exclPath) && filtered.length === parsed.length) {
      accounting = decodeExcl(JSON.parse(readFileSync(exclPath, "utf8")))
    } else {
      accounting = emptyExclusionAccounting(distinctRuns)
      constraints.push(`No matching companion exclusions ledger at ${exclPath}; exclusion completeness unverified.`)
    }
    const jsonl = filtered.length === 0 ? "" : `${filtered.map((o) => JSON.stringify(o)).join("\n")}\n`
    writeFileSync(outObsPath, jsonl)
    writeFileSync(outExclPath, `${JSON.stringify(accounting, null, 2)}\n`)
  } else {
    constraints.push(`No historical observations found (checked ${archivedPath} and ${obsPath}).`)
    writeFileSync(outExclPath, `${JSON.stringify(accounting, null, 2)}\n`)
  }

  preparedRepos.push({
    entry,
    slug,
    dataSource,
    observationsPath: existsSync(outObsPath) ? outObsPath : null,
    exclusionsPath: outExclPath,
    observationsCount,
    accountingSummary: {
      totalRawRuns: accounting.totalRawRuns,
      includedRuns: accounting.includedRuns,
      excludedRuns: accounting.excludedRuns.length,
      accountingValid: accounting.accountingValid
    },
    constraints
  })
}

const preparedManifest = {
  corpusPath: opts.corpusPath,
  scope: subset.scope,
  corpusDigest: subset.corpusDigest,
  repositoriesCount: preparedRepos.length,
  repos: preparedRepos
}

writeFileSync(join(opts.outDir, "prepared-corpus.json"), `${JSON.stringify(preparedManifest, null, 2)}\n`)
process.stdout.write(
  `[bench/predictive-ci:prepare] scope=${subset.scope} repos=${preparedRepos.length} digest=${
    subset.corpusDigest.slice(0, 12)
  }\n`
)
