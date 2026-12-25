/**
 * The shipped factory pipeline and a list of the same jobs, on the same
 * interpreter. Usage: node bench/factory.ts
 */
import { AgentAction, AgentFiles } from "@smthrs/agent"
import { Flow } from "@smthrs/flow"
import { Effect, Layer, Schema } from "effect"
import { createHash } from "node:crypto"
import * as Weave from "../src/Weave.ts"
import { run, type World, world } from "../test/support.ts"

type Job = ReturnType<typeof AgentFiles.make>
export type Lane = Parameters<typeof AgentFiles.pipeline>[0]

const job = (name: string, reads: ReadonlyArray<string>, writes: ReadonlyArray<string>): Job =>
  AgentFiles.make({ name, reads, writes, prompt: `Write ${writes.join(", ")}`, system: ["-"], seat: "writer" })

/** Documentation, then tests, then code, for a contract, `count` features on it, and what joins them. */
export const lanes = (count: number, shared: ReadonlyArray<string> = []) => {
  const contract: Lane = {
    docs: job("contract-docs", [], ["contract.md"]),
    tests: job("contract-tests", ["contract.md"], ["contract.test.ts"]),
    implementation: job("contract-code", ["contract.md", "contract.test.ts"], ["contract.ts"])
  }
  const features = Array.from({ length: count }, (_, n): Lane => ({
    docs: job(`f${n}-docs`, ["contract.md"], [`f${n}.md`]),
    tests: job(`f${n}-tests`, ["contract.ts", `f${n}.md`], [`f${n}.test.ts`]),
    implementation: job(`f${n}-code`, ["contract.ts", `f${n}.md`, `f${n}.test.ts`], [`f${n}.ts`, ...shared])
  }))
  const all = features.map((_, n) => `f${n}.ts`)
  const integration: Lane = {
    docs: job("all-docs", ["contract.md"], ["all.md"]),
    tests: job("all-tests", ["contract.ts", "all.md"], ["all.test.ts"]),
    implementation: job("all-code", ["contract.ts", "all.md", "all.test.ts", ...all, ...shared], ["all.ts"])
  }
  return { contract, features, integration }
}

export const inOrder = ({ contract, features, integration }: ReturnType<typeof lanes>) =>
  [contract, ...features, integration].flatMap(({ docs, implementation, tests }) => [docs, tests, implementation])

/** The shipped way: a graph wired by hand inside the package. */
export const shipped = ({ contract, features, integration }: ReturnType<typeof lanes>) =>
  Flow.make("factory", {
    payload: {},
    success: Schema.String,
    error: AgentAction.AgentFailure,
    body: () => AgentFiles.pipeline(contract, features, integration)
  })

/** The same jobs, listed. Their order comes from the hard file boundary each already has. */
export const listed = (jobs: ReadonlyArray<Job>) =>
  Weave.flow("factory", {
    payload: {},
    success: Schema.Void,
    error: AgentAction.AgentFailure,
    tools: Object.fromEntries(jobs.map(({ action }) => [action.name, Weave.tool(action, { version: "1" })])),
    body: (w) => {
      for (const { action, prompt } of jobs) w[action.name]!({ prompt })
    }
  })

/** Stands in for the model: waits, then writes each output as a digest of exactly the inputs it saw. */
const writers = (jobs: ReadonlyArray<Job>, world: World, ms: (job: Job) => number): Layer.Layer<never> =>
  jobs.map((job) =>
    job.action.toLayer(() =>
      Effect.gen(function*() {
        const seen = [...job.reads, ...job.writes].map((path) => world.files.get(path) ?? "-").join("+")
        yield* world.timeline.sleep(ms(job))
        for (const path of job.writes) world.files.set(path, `${job.action.name}(${seen})`)
        return job.path
      })
    ) as unknown as Layer.Layer<never>
  ).reduce((all, one) => Layer.merge(all, one))

/** Minutes a job takes. Invented, and the same for both: writing code takes longest. */
export const minutes = ({ action: { name } }: Job): number => name.endsWith("code") ? 12 : name.endsWith("tests") ? 6 : 3

export const measure = async (flow: unknown, jobs: ReadonlyArray<Job>, time = minutes) => {
  const w = world()
  const { files, ms } = await run(flow as never, w, {}, writers(jobs, w, time))
  return { files, ms, peak: w.timeline.peak }
}

/** Every job alone, in the order listed. */
export const alone = (jobs: ReadonlyArray<Job>) => {
  const files = new Map<string, string>()
  for (const { action, reads, writes } of jobs) {
    const seen = [...reads, ...writes].map((path) => files.get(path) ?? "-").join("+")
    for (const path of writes) files.set(path, `${action.name}(${seen})`)
  }
  return Object.fromEntries([...files].sort())
}

if (process.argv[1] === import.meta.filename) {
  const attempt = async (build: () => unknown, jobs: ReadonlyArray<Job>) => {
    try {
      const { files, ms, peak } = await measure(build(), jobs)
      const right = JSON.stringify(files) === JSON.stringify(alone(jobs))
      return `${ms} min, ${peak} at once, ${right ? "right files" : "WRONG FILES"}`
    } catch (cause) {
      return `refused: ${String((cause as Error).message ?? cause).split("\n")[0]}`
    }
  }
  let [handWired, derived] = [0, 0]
  const draws = 100
  const plan = lanes(8)
  const jobs = inOrder(plan)
  for (let draw = 0; draw < draws; draw++) {
    const time = ({ action: { name } }: Job) =>
      1 + createHash("sha256").update(`${draw} ${name}`).digest().readUInt16BE() % 20
    handWired += (await measure(shipped(plan), jobs, time)).ms
    derived += (await measure(listed(jobs), jobs, time)).ms
  }
  console.log(`8 features, separate files, each job 1 to 20 min at random, mean of ${draws} draws`)
  console.log(`  AgentFiles.pipeline   ${handWired / draws} min\n  Weave                 ${derived / draws} min`)
  for (const [title, shared] of [["separate files", []], ["every feature also edits index.ts", ["index.ts"]]] as const) {
    for (const count of [2, 8, 24]) {
      const plan = lanes(count, shared)
      const jobs = inOrder(plan)
      console.log(`${count} features, ${title}; one by one ${jobs.reduce((sum, each) => sum + minutes(each), 0)} min`)
      console.log("  AgentFiles.pipeline  ", await attempt(() => shipped(plan), jobs))
      console.log("  Weave                ", await attempt(() => listed(jobs), jobs))
    }
  }
}
