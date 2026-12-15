/** Build the predictor, validate frozen inputs, evaluate schedules and publish the measured report.
 * See packages/ci/docs/predictive-benchmark.md for commands and limitations.
 */
import { Action, Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Layer, Schema } from "effect"
import { ModuleFailed, runModule } from "../../automation/run-module.ts"

const Mode = Schema.Literals(["historical-replay", "fresh-paired"])
const Scope = Schema.Literals(["fast", "full"])
const Stage = Schema.Literals(["agent", "local", "draft", "pr", "merge", "release"])
const Backend = Schema.Literal("container")
const CachePolicy = Schema.Literal("cold-cold")

/**
 * Request schema for the `bench/predictive-ci` durable flow.
 *
 * @since 1.0.0
 * @category models
 */
export const Request = Schema.Struct({
  /** Fresh output directory for versioned benchmark artifacts. */
  out: Schema.NonEmptyString,
  /** Path to pinned corpus manifest (default: `packages/ci/benchmarks/predictive-repos.json`). */
  corpus: Schema.optionalKey(Schema.NonEmptyString),
  /** Benchmark mode (default: `historical-replay`). Neither replay nor a package build certifies release. */
  mode: Schema.optionalKey(Mode),
  /** Corpus scope (default: `fast`). */
  scope: Schema.optionalKey(Scope),
  /** Delivery stage policy to evaluate (default: `pr`). */
  stage: Schema.optionalKey(Stage),
  /** Isolation backend for `fresh-paired` mode (default: `container`). */
  backend: Schema.optionalKey(Backend),
  /** Optional list of repository slugs or `owner/name` entries to filter. */
  repos: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** Holdout fraction for chronological historical replay (default: `0.3`). */
  holdout: Schema.optionalKey(Schema.Finite),
  /** Deterministic PRNG / training / bootstrap seed (default: `20261215`). */
  seed: Schema.optionalKey(Schema.Int),
  /** CPU limit per isolated arm (default: `4`). */
  cpus: Schema.optionalKey(Schema.Int),
  /** Memory limit in MiB per isolated arm (default: `4096`). */
  memoryMb: Schema.optionalKey(Schema.Int),
  /** PID limit per isolated arm (default: `512`). */
  pidsLimit: Schema.optionalKey(Schema.Int),
  /** Timeout in seconds per isolated repository run (default: `1800`). */
  timeoutSec: Schema.optionalKey(Schema.Int),
  /** Parallel workers in historical simulation (default: `4`). */
  workers: Schema.optionalKey(Schema.Int),
  /** Paired cache equivalence mode (default: `cold-cold`). */
  cachePolicy: Schema.optionalKey(CachePolicy),
  /** Maximum repos included in `fast` scope when `fastSubset` is unset (default: `6`). */
  maxFastRepos: Schema.optionalKey(Schema.Int),
  /** Maximum chronological runs per repo in `fast` scope (default: `48`). */
  maxFastRuns: Schema.optionalKey(Schema.Int),
  /** Skip rebuilding Smithers from scratch when already built (default: `false`). */
  skipBuild: Schema.optionalKey(Schema.Boolean),
  /** Optional prior `report.json` path to produce a comparable diff. */
  compareWith: Schema.optionalKey(Schema.NonEmptyString),
  /** Fail the flow exit status when release gates remain red (default: `false`). */
  failOnRedGates: Schema.optionalKey(Schema.Boolean)
})

const implementationVersion = "bench/predictive-ci/v1"

/**
 * Step 1: Build Smithers from scratch and verify CLI.
 *
 * @since 1.0.0
 * @category actions
 */
export const BuildSmithers = Action.make("bench/predictive-ci/build-smithers", {
  implementationVersion,
  payload: Request,
  success: Schema.Void,
  error: ModuleFailed,
  nondeterministic: true
})

/**
 * Step 2: Validate pinned corpus, resolve deterministic subset and normalize
 * archived GitHub Actions histories with zero hidden exclusions.
 *
 * @since 1.0.0
 * @category actions
 */
export const PrepareCorpus = Action.make("bench/predictive-ci/prepare-corpus", {
  implementationVersion,
  payload: Request,
  success: Schema.Void,
  error: ModuleFailed,
  nondeterministic: true
})

/**
 * Step 3: Execute historical replay or safe isolated fresh paired benchmarks.
 *
 * @since 1.0.0
 * @category actions
 */
export const ExecuteBenchmark = Action.make("bench/predictive-ci/execute", {
  implementationVersion,
  payload: Request,
  success: Schema.Void,
  error: ModuleFailed,
  nondeterministic: true
})

/**
 * Step 4: Aggregate per-repo and pooled metrics, evaluate all binding product
 * release gates and emit versioned machine reports.
 *
 * @since 1.0.0
 * @category actions
 */
export const EvaluateReport = Action.make("bench/predictive-ci/evaluate-report", {
  implementationVersion,
  payload: Request,
  success: Schema.Void,
  error: ModuleFailed,
  nondeterministic: true
})

/**
 * Serialize a flow request into a canonical CLI argument vector shared across
 * all four durable step modules.
 *
 * @since 1.0.0
 * @category utils
 */
export const stepArgv = (request: typeof Request.Type): ReadonlyArray<string> => {
  const pair = (flag: string, value: string | number | undefined): ReadonlyArray<string> =>
    value === undefined ? [] : [`--${flag}`, String(value)]
  const bool = (flag: string, value: boolean | undefined): ReadonlyArray<string> => value === true ? [`--${flag}`] : []
  return [
    ...pair("out", request.out),
    ...pair("corpus", request.corpus),
    ...pair("mode", request.mode),
    ...pair("scope", request.scope),
    ...pair("stage", request.stage),
    ...pair("backend", request.backend),
    ...(request.repos === undefined || request.repos.length === 0 ? [] : ["--repos", request.repos.join(",")]),
    ...pair("holdout", request.holdout),
    ...pair("seed", request.seed),
    ...pair("cpus", request.cpus),
    ...pair("memory-mb", request.memoryMb),
    ...pair("pids-limit", request.pidsLimit),
    ...pair("timeout-sec", request.timeoutSec),
    ...pair("workers", request.workers),
    ...pair("cache-policy", request.cachePolicy),
    ...pair("max-fast-repos", request.maxFastRepos),
    ...pair("max-fast-runs", request.maxFastRuns),
    ...bool("skip-build", request.skipBuild),
    ...pair("compare-with", request.compareWith),
    ...bool("fail-on-red-gates", request.failOnRedGates)
  ]
}

/**
 * Action implementation layer binding all four durable benchmark steps.
 *
 * @since 1.0.0
 * @category layers
 */
export const layer = Layer.mergeAll(
  BuildSmithers.toLayer(
    (request) => runModule(new URL("./build-step.mjs", import.meta.url), stepArgv(request)),
    { implementationVersion }
  ),
  PrepareCorpus.toLayer(
    (request) => runModule(new URL("./prepare-step.mjs", import.meta.url), stepArgv(request)),
    { implementationVersion }
  ),
  ExecuteBenchmark.toLayer(
    (request) => runModule(new URL("./execute-step.mjs", import.meta.url), stepArgv(request)),
    { implementationVersion }
  ),
  EvaluateReport.toLayer(
    (request) => runModule(new URL("./report-step.mjs", import.meta.url), stepArgv(request)),
    { implementationVersion }
  )
)

export default Flow.make("bench/predictive-ci", {
  description:
    "Build Smithers from scratch and benchmark Predictive CI across pinned TypeScript repositories in historical-replay or isolated fresh-paired mode against hard product release gates.",
  capabilities: [
    "fs:read:**",
    "fs:write:**",
    "proc:spawn:node *",
    "proc:spawn:git *",
    "proc:spawn:pnpm *",
    "proc:spawn:docker *"
  ],
  effects: { reads: ["**"], writes: ["**"], mode: "expected", onConflict: "serialize", tier: "irreversible" },
  modelInvocable: false,
  payload: Request,
  success: Schema.Void,
  error: ModuleFailed,
  body: Node.capture({ implementationVersion }, (request) =>
    BuildSmithers.call(request).pipe(
      Node.andThen(PrepareCorpus.call(request)),
      Node.andThen(ExecuteBenchmark.call(request)),
      Node.andThen(EvaluateReport.call(request))
    ))
})
