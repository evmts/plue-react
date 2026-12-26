/**
 * Runs the pilot on a durable Node host and prints the report path.
 *
 * node src/cli.ts [--id decision] [--interactions 200] [--seed 70]
 *
 * The same id resumes an interrupted run and replays a finished one.
 */
import { NodeRuntime } from "@smthrs/platform-node"
import { Effect } from "effect"
import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import flow, { registration } from "./flow.ts"
import { interactions, seed } from "./protocol.ts"

const { values } = parseArgs({
  options: {
    id: { type: "string", default: "decision" },
    interactions: { type: "string", default: String(interactions) },
    seed: { type: "string", default: String(seed) }
  }
})
const root = resolve(import.meta.dirname, "..")
await mkdir(join(root, ".flows"), { recursive: true })
const host = NodeRuntime.layerHost(
  { filename: join(root, ".flows/engine.db"), workspaceRoot: root, owner: { hostId: "visible-worker-latency" } },
  registration
)
const verdict = await Effect.runPromise(
  flow.execute(
    { out: join(root, "out", values.id), interactions: Number(values.interactions), seed: Number(values.seed) },
    { executionId: values.id }
  ).pipe(Effect.provide(host), Effect.scoped)
)
console.log(JSON.stringify(verdict))
