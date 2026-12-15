#!/usr/bin/env node
/**
 * Step 4 (`bench/predictive-ci/evaluate-report`): aggregates per-repo bundles,
 * evaluates all eight binding hard product gates and ambitious goals with
 * statistical uncertainty, validates against `PredictiveBenchmarkReport` schema,
 * writes versioned `report.json`, `summary.md`, `exclusions.json` and optional
 * comparison diffs.
 */
import * as Schema from "effect/Schema"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { buildBenchmarkReport } from "../../../../packages/ci/src/predictive/BenchmarkAggregate.ts"
import { compareBenchmarkReportFiles } from "../../../../packages/ci/src/predictive/BenchmarkCli.ts"
import { mergeExclusionAccounting } from "../../../../packages/ci/src/predictive/BenchmarkNormalize.ts"
import { renderBenchmarkReport } from "../../../../packages/ci/src/predictive/BenchmarkReport.ts"
import { PredictiveBenchmarkReport } from "../../../../packages/ci/src/predictive/BenchmarkReportSchema.ts"
import { canonicalDigest, defaultPredictiveConfig } from "../../../../packages/ci/src/predictive/Rules.ts"
import { parseStepArgs } from "./args.mjs"
import { buildResourceProfile } from "./sandbox-driver.mjs"

const decodeReport = Schema.decodeUnknownSync(PredictiveBenchmarkReport)

const opts = parseStepArgs(process.argv.slice(2))
const prepared = JSON.parse(readFileSync(join(opts.outDir, "prepared-corpus.json"), "utf8"))
const buildReceipt = JSON.parse(readFileSync(join(opts.outDir, "build-receipt.json"), "utf8"))

const bundles = []
for (const item of prepared.repos) {
  const bundlePath = join(opts.outDir, "repos", `${item.slug}.bundle.json`)
  if (!existsSync(bundlePath)) {
    throw new Error(`Missing repo benchmark bundle at ${bundlePath}`)
  }
  bundles.push(JSON.parse(readFileSync(bundlePath, "utf8")))
}

const { profile } = buildResourceProfile(opts)
const report = decodeReport(
  buildBenchmarkReport({
    generatedAt: new Date().toISOString(),
    smithersCommit: buildReceipt.smithersCommit,
    configDigest: canonicalDigest(defaultPredictiveConfig),
    mode: opts.mode,
    scope: opts.scope,
    stage: opts.stage,
    seed: opts.seed,
    holdoutFraction: opts.holdout,
    corpusDigest: prepared.corpusDigest,
    workers: opts.mode === "fresh-paired" ? profile.workers : opts.workers,
    resourceProfile: opts.mode === "fresh-paired" ? profile : null,
    bundles
  })
)

const markdown = renderBenchmarkReport(report)
const mergedExclusions = mergeExclusionAccounting(bundles.map((b) => b.report.exclusions))

writeFileSync(join(opts.outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`)
writeFileSync(join(opts.outDir, "summary.md"), markdown)
writeFileSync(join(opts.outDir, "exclusions.json"), `${JSON.stringify(mergedExclusions, null, 2)}\n`)

if (opts.compareWith !== undefined) {
  const diff = compareBenchmarkReportFiles(opts.compareWith, join(opts.outDir, "report.json"))
  writeFileSync(join(opts.outDir, "comparison.json"), `${JSON.stringify(diff.comparison, null, 2)}\n`)
  writeFileSync(join(opts.outDir, "comparison.md"), diff.markdown)
}

process.stdout.write(markdown)
process.stdout.write(
  `\n[bench/predictive-ci:report] status=${report.certification.status} passedHardGates=${report.certification.passedHardGates}/${report.certification.totalHardGates} reportDigest=${
    report.reportDigest.slice(0, 16)
  }\n`
)

if (opts.failOnRedGates && !report.certification.eligible) {
  process.exitCode = 1
}
