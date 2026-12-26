/**
 * The cache-key-hash baseline: Smithers' own sealed-step cache.
 *
 * `Probe` is a sealed, cross-run cacheable step. The engine hashes its declared
 * read set into its key, so running it again answers "would the cache notice?":
 * a hit means the key did not move, an execution means it did. Three
 * read sets a flow author could declare are compared:
 *
 * - `undeclared`: the decision read is not in the read set at all;
 * - `record`: the read set is the one decision file that was read;
 * - `directory`: the read set is every decision file.
 */
import { StepBoundary, WorkspaceSandbox } from "@smthrs/engine-store"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { HostLiveness, NodeRuntime, TestNodeRuntime } from "@smthrs/platform-node"
import * as AtomicFileSystem from "@smthrs/platform-node/AtomicFileSystem"
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { Node } from "@smthrs/plan"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { dirname, join } from "node:path"
import { load } from "./store.ts"

export const variants = ["undeclared", "record", "directory"] as const
export type Variant = (typeof variants)[number]

const implementationVersion = "decision-receipts-baseline/v1"
const Payload = {
  run: Schema.String,
  variant: Schema.Literals(variants),
  reads: Schema.Array(Action.FileInput)
}

const Probe = Action.make("decision-receipts/baseline-probe", {
  implementationVersion,
  payload: Payload,
  success: Schema.String,
  tier: "sealed",
  // Not the reads: the engine folds the measured boundary into the key itself.
  idempotencyKey: ({ run, variant }) => `baseline/${run}/${variant}`,
  fileBoundary: ({ reads }) => ({ readSet: reads, writeSet: [], boundaryMode: "hard" as const })
})

/**
 * The read set `variant` declares for a step that read `record`, measured now.
 * `directory` is relative to `workspace`. The engine verifies each digest, and
 * serves nothing from cache for a read set that still holds an unexpanded glob,
 * so the caller expands the directory here.
 */
export const reads = (workspace: string, directory: string, record: string, variant: Variant) =>
  variant === "undeclared" ? [] : [...load(join(workspace, directory)).values()]
    .filter(({ id }) => variant === "directory" || id === record)
    .map(({ id, digest }) => ({ path: `${directory}/${id}.json`, digest }))

export const Baseline = Flow.make("decision-receipts/baseline", {
  payload: Payload,
  success: Schema.String,
  body: Node.capture({ implementationVersion }, (input) => Probe.call(input))
})

/** The probe's layers. `executed` receives the run and variant of every real execution. */
export const baselineLayers = (executed: (run: string, variant: Variant) => void) => [
  Probe.toLayer(({ run, variant }) =>
    Effect.sync(() => {
      executed(run, variant)
      return `${run}/${variant}`
    }), { implementationVersion }),
  Interpreter.layer(Baseline)
] as const

/** The Node durable engine with a complete cache environment, so sealed results are shared across runs. */
export const engine = (filename: string) =>
  NodeRuntime.layer(
    {
      filename,
      workspaceRoot: dirname(filename),
      owner: { hostId: "decision-receipts" },
      isAlive: HostLiveness.sameHostPidProbe
    },
    StepBoundary.layer,
    WorkspaceSandbox.layerFileSystem(),
    Layer.empty
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(TestNodeRuntime.stubJj, Action.layerCacheEnvironment({ layers: [], capabilities: {} }))
    ),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(AtomicFileSystem.layer)
  )
