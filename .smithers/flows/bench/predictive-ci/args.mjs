/**
 * Shared strict CLI argument parser for all four durable step modules of
 * `.smithers/flows/bench/predictive-ci`.
 */
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { repositoryRoot } from "../../automation/run-module.ts"

export const parseStepArgs = (argv) => {
  const { values } = parseArgs({
    args: argv,
    options: {
      out: { type: "string" },
      corpus: { type: "string" },
      mode: { type: "string" },
      scope: { type: "string" },
      stage: { type: "string" },
      backend: { type: "string" },
      repos: { type: "string" },
      holdout: { type: "string" },
      seed: { type: "string" },
      cpus: { type: "string" },
      "memory-mb": { type: "string" },
      "pids-limit": { type: "string" },
      "timeout-sec": { type: "string" },
      workers: { type: "string" },
      "cache-policy": { type: "string" },
      "max-fast-repos": { type: "string" },
      "max-fast-runs": { type: "string" },
      "skip-build": { type: "boolean" },
      "compare-with": { type: "string" },
      "fail-on-red-gates": { type: "boolean" }
    }
  })

  if (!values.out) throw new Error("--out <dir> is required")
  const repoRoot = repositoryRoot(new URL(import.meta.url))
  const outDir = resolve(process.cwd(), values.out)
  const corpusPath = resolve(
    process.cwd(),
    values.corpus ?? resolve(repoRoot, "packages/ci/benchmarks/predictive-repos.json")
  )
  const mode = values.mode ?? "historical-replay"
  if (mode !== "historical-replay" && mode !== "fresh-paired") {
    throw new Error(`Invalid --mode "${mode}". Expected historical-replay or fresh-paired.`)
  }
  const scope = values.scope ?? "fast"
  if (scope !== "fast" && scope !== "full") {
    throw new Error(`Invalid --scope "${scope}". Expected fast or full.`)
  }
  const backend = values.backend ?? "container"
  if (backend !== "container") {
    throw new Error(`Invalid --backend "${backend}". Expected container.`)
  }
  const stage = values.stage ?? "pr"
  const holdout = values.holdout === undefined ? 0.3 : Number(values.holdout)
  if (!Number.isFinite(holdout) || holdout < 0.05 || holdout > 0.5) {
    throw new Error(`Invalid --holdout "${values.holdout}"`)
  }
  const seed = values.seed === undefined ? 20261215 : Number(values.seed)
  if (!Number.isSafeInteger(seed)) throw new Error(`Invalid --seed "${values.seed}"`)

  return {
    repoRoot,
    outDir,
    corpusPath,
    mode,
    scope,
    stage,
    backend,
    repos: values.repos === undefined
      ? undefined
      : values.repos.split(",").map((s) => s.trim()).filter(Boolean),
    holdout,
    seed,
    cpus: values.cpus === undefined ? 4 : Number(values.cpus),
    memoryMb: values["memory-mb"] === undefined ? 4096 : Number(values["memory-mb"]),
    pidsLimit: values["pids-limit"] === undefined ? 512 : Number(values["pids-limit"]),
    timeoutSec: values["timeout-sec"] === undefined ? 1800 : Number(values["timeout-sec"]),
    workers: values.workers === undefined ? 4 : Number(values.workers),
    cachePolicy: values["cache-policy"] ?? "cold-cold",
    maxFastRepos: values["max-fast-repos"] === undefined ? 6 : Number(values["max-fast-repos"]),
    maxFastRuns: values["max-fast-runs"] === undefined ? 48 : Number(values["max-fast-runs"]),
    skipBuild: values["skip-build"] === true,
    compareWith: values["compare-with"] === undefined ? undefined : resolve(process.cwd(), values["compare-with"]),
    failOnRedGates: values["fail-on-red-gates"] === true
  }
}
