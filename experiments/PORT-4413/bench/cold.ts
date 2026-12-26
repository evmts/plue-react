/**
 * What a command line pays: a fresh process, from launch to answer.
 *
 * `node bench/cold.ts <dir> <issues> <out.json> [rounds]` drives it and
 * `node bench/cold.ts child <job> <dir> <issues>` is one launch. The jobs
 * whose names end in `+brands` run the published code with `CheapBrands.mjs`
 * in place of one internal module, and nothing else changed.
 */
import * as Effect from "effect/Effect"
import { spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { layerAt, type Services } from "../test/Harness.ts"
import * as Fixtures from "./Fixtures.ts"

const child = async (job: string, directory: string, issues: number) => {
  const at = <A, E>(name: string, effect: Effect.Effect<A, E, Services>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layerAt(join(directory, name))), Effect.scoped))
  if (job === "compile") {
    const drafts = Fixtures.drafts({ issues })
    const start = performance.now()
    const plan = await Effect.runPromise(
      Effect.provide(Fixtures.compileDrafts("cold", drafts), layerAt(":memory:"))
    )
    return { answer: plan.nodes.length, ms: performance.now() - start }
  }
  const Approaches = await import("./Approaches.ts")
  const start = performance.now()
  const answer = job === "history"
    ? await at("pairs.db", Effect.map(Approaches.compareHistory("base", "leaf"), (result) =>
      result.edited.length + result.cascaded.length + result.reissued.length))
    : await at("pairs.db", Effect.gen(function*() {
      const get = yield* Approaches.reader(job as "shipped" | "faster")
      return (yield* Approaches.diffStored(get, "base", "leaf")).diff.rekeyed.length
    }))
  return { answer, ms: performance.now() - start }
}

const drive = (directory: string, issues: number, output: string, rounds: number) => {
  const jobs = ["shipped", "shipped+brands", "faster", "history", "compile", "compile+brands"]
  const hook = new URL("../src/baseline/CheapBrandsHook.mjs", import.meta.url).href
  const samples: Record<string, Array<number>> = {}
  const answers: Record<string, number> = {}
  for (let round = 0; round < rounds; round++) {
    for (const job of jobs.map((_, index) => jobs[(index + round) % jobs.length]!)) {
      const [name, brands] = job.split("+") as [string, string?]
      const start = performance.now()
      const { status, stdout, stderr } = spawnSync(process.execPath, [
        ...(brands === undefined ? [] : ["--import", hook]),
        fileURLToPath(import.meta.url),
        "child",
        name,
        directory,
        String(issues)
      ], { encoding: "utf8" })
      const wall = performance.now() - start
      if (status !== 0) throw new Error(stderr)
      const { answer, ms } = JSON.parse(stdout) as { answer: number; ms: number }
      if ((answers[job] ??= answer) !== answer) throw new Error(`${job} changed its answer`)
      ;(samples[`${job}/process`] ??= []).push(wall)
      ;(samples[`${job}/work`] ??= []).push(ms)
    }
  }
  const { faster, history, shipped, "shipped+brands": brands } = answers
  if (new Set([faster, history, shipped, brands]).size !== 1) throw new Error("the approaches disagree")
  writeFileSync(output, JSON.stringify({ mode: "cold", nodes: issues * 5 + 6, samples, facts: answers }, null, 2) + "\n")
  for (const [name, values] of Object.entries(samples)) console.log(name, JSON.stringify(Fixtures.spread(values)))
}

const [first, second, third, fourth] = process.argv.slice(2) as [string, string, string, string?]
if (first === "child") console.log(JSON.stringify(await child(second, third, Number(fourth))))
else drive(first, Number(second), third, Number(fourth ?? "5"))
