/**
 * `node bench/run.ts <what> [repeats]`, where what is one of `compile`,
 * `overhead`, `builds`, `agents`, `searchers`, `one-file` or `tiny`.
 *
 * Every run is compared with a one-by-one run on a plain copy, byte for byte.
 * Approaches take turns within each repeat, in an order that rotates, so load
 * from other processes falls on all of them.
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { availableParallelism, loadavg } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { type CommandStep, run } from "../src/host.ts"
import type { Options } from "../src/speculate.ts"
import { copyTree, freshDirectory, oneByOne, treeOf, writeFiles } from "../test/disk.ts"
import { type Analysis, compile, type Declarations, depthOf, draftsOf, runPlan } from "./engine.ts"
import { agents, builds, oneFile, searchers, tiny, type Workload } from "./workloads.ts"

const [what = "", repeatsText = "5"] = process.argv.slice(2)
const repeats = Number(repeatsText)
const concurrency = 4

const summary = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((left, right) => left - right)
  const round = (value: number) => Math.round(value * 10) / 10
  return {
    median: round((sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2),
    min: round(sorted[0]!),
    max: round(sorted.at(-1)!),
    samples: sorted.length
  }
}

interface Sample {
  readonly elapsedMs: number
  readonly right: boolean
  readonly runs: number
  readonly busyMs?: number | undefined
  readonly copyMs?: number | undefined
  readonly peak?: number | undefined
}
type Contender = (scratch: string) => Promise<Sample | string>

const contest = async (workload: Workload, plain: { readonly controls: boolean }) => {
  const root = freshDirectory(what)
  const workspace = join(root, "workspace")
  writeFiles(workspace, workload.files)
  const { steps } = workload
  const answerAt = join(root, "answer")
  mkdirSync(answerAt)
  const answer = oneByOne(workspace, steps, answerAt)
  if (answer.failed !== undefined) throw new Error(`the workload itself fails at ${answer.failed.id}`)
  const matches = (tree: string) => isDeepStrictEqual(treeOf(tree), answer.tree)

  const engine = (declared: Declarations, analysis: Analysis): Contender => async (scratch) => {
    const compiled = await compile(draftsOf(steps, declared), analysis)
    if (!compiled.ok) return `refused, ${compiled.code}: ${compiled.message}`
    const result = await runPlan(compiled.plan, steps, { workspace, scratch, concurrency, analysis })
    return { ...result, elapsedMs: compiled.elapsedMs + result.elapsedMs, right: result.ok && matches(result.tree) }
  }
  const guessing = (options: () => Partial<Options>): Contender => async (scratch) => {
    const report = await run(steps, { workspace, directory: join(scratch, "run"), concurrency, ...options() })
    report.exportTo(join(scratch, "result"))
    learned ??= report.graph
    return {
      elapsedMs: report.elapsedMs,
      busyMs: report.busyMs,
      copyMs: report.copyMs,
      right: report.ok && matches(join(scratch, "result")),
      runs: [...report.runs.values()].reduce((sum, count) => sum + count, 0)
    }
  }
  let learned: ReadonlyMap<string, ReadonlyArray<string>> | undefined
  const contenders: ReadonlyArray<readonly [string, Contender]> = [
    ["one by one, no engine", async (scratch) => {
      const result = oneByOne(workspace, steps, scratch)
      return { elapsedMs: result.elapsedMs, right: isDeepStrictEqual(result.tree, answer.tree), runs: steps.length }
    }],
    ...Object.entries(workload.declared).flatMap(([style, declared]) => [
      [`A today, ${style}`, engine(declared, "published")] as const,
      [`B exact, ${style}`, engine(declared, "exact")] as const
    ]),
    ["C observed, first run", guessing(() => ({}))],
    ["C observed, later run", guessing(() => ({ learned }))],
    ...(plain.controls ? [["CONTROL: C without its check", guessing(() => ({ validate: () => true }))] as const] : [])
  ]
  const samples = new Map<string, Array<Sample>>(contenders.map(([name]) => [name, []]))
  const refused = new Map<string, string>()
  for (let repeat = 0; repeat < repeats; repeat++) {
    for (let turn = 0; turn < contenders.length; turn++) {
      const [name, contender] = contenders[(turn + repeat) % contenders.length]!
      if (refused.has(name)) continue
      const scratch = join(root, `${repeat}-${turn}`)
      mkdirSync(scratch)
      const result = await contender(scratch)
      if (typeof result === "string") refused.set(name, result)
      else samples.get(name)!.push(result)
    }
  }
  return {
    workload: workload.name,
    steps: steps.length,
    results: contenders.map(([name]) => {
      const mine = samples.get(name)!
      if (mine.length === 0) return { name, refused: refused.get(name) }
      const busy = mine.flatMap((sample) => sample.busyMs === undefined ? [] : [sample.busyMs])
      const copying = mine.flatMap((sample) => sample.copyMs === undefined ? [] : [sample.copyMs])
      return {
        name,
        right: `${mine.filter((sample) => sample.right).length}/${mine.length}`,
        elapsedMs: summary(mine.map((sample) => sample.elapsedMs)),
        runs: summary(mine.map((sample) => sample.runs)),
        ...(busy.length === 0 ? {} : { busyMs: summary(busy) }),
        ...(copying.length === 0 ? {} : { copyMs: summary(copying) }),
        ...(mine[0]!.peak === undefined ? {} : { peak: Math.max(...mine.map((sample) => sample.peak!)) })
      }
    })
  }
}

/** Planning alone: independent package builds that each read one glob and write another. */
const compiling = async () => {
  const rows = []
  for (const size of [50, 200, 600, 2_000, 10_000]) {
    const steps = Array.from({ length: size }, (_, index): CommandStep => ({ id: `p${index}`, command: ["true"] }))
    const declared: Declarations = new Map(steps.map((step) => [step.id, {
      reads: [{ _tag: "Glob", include: [`packages/${step.id}/src/**`] }],
      writes: [{ _tag: "Glob", include: [`packages/${step.id}/dist/**`] }]
    }]))
    const drafts = draftsOf(steps, declared)
    const found = new Map<Analysis, Array<{ elapsedMs: number; outcome: string }>>([["published", []], ["exact", []]])
    for (let repeat = 0; repeat < (size > 2_000 ? 3 : repeats); repeat++) {
      for (const analysis of (repeat % 2 === 0 ? ["published", "exact"] : ["exact", "published"]) as ReadonlyArray<Analysis>) {
        const compiled = await compile(drafts, analysis)
        found.get(analysis)!.push({
          elapsedMs: compiled.elapsedMs,
          outcome: compiled.ok
            ? `${depthOf(compiled.plan)} in a row, ${compiled.plan.nodes.reduce((sum, node) => sum + node.dependsOn.length, 0)} edges`
            : `refused, ${compiled.code}`
        })
      }
    }
    for (const [analysis, samples] of found) {
      rows.push({ size, analysis, outcomes: [...new Set(samples.map((sample) => sample.outcome))], elapsedMs: summary(samples.map((sample) => sample.elapsedMs)) })
    }
  }
  return rows
}

/** What a private copy and watching cost one command, in turns that swap order. */
const overhead = async () => {
  const root = freshDirectory("overhead")
  const small = join(root, "small")
  const large = join(root, "large")
  const build = builds(0, 0)
  writeFiles(small, build.files)
  writeFiles(large, Object.fromEntries(Array.from({ length: 3_000 }, (_, index) => [`many/${index % 60}/${index}.txt`, `${index}\n`])))
  const cases: ReadonlyArray<readonly [string, string, ReadonlyArray<string>]> = [
    ["start a program, 27 files in the workspace", small, ["true"]],
    ["build a package with tsc, 27 files", small, build.steps[0]!.command],
    ["start a program, 3,000 files", large, ["true"]],
    ["read all of 3,000 files", large, ["node", "-e", "const f=require('node:fs');for(let i=0;i<3000;i++)f.readFileSync(`many/${i%60}/${i}.txt`)"]]
  ]
  const rows = []
  for (const [at, [name, workspace, command]] of cases.entries()) {
    const plain: Array<number> = []
    const watched: Array<number> = []
    const copying: Array<number> = []
    const plainCopy = join(root, `plain${at}`)
    copyTree(workspace, plainCopy)
    for (let repeat = 0; repeat < repeats; repeat++) {
      const direct = () => {
        const began = performance.now()
        const { status } = spawnSync(command[0]!, command.slice(1), { cwd: plainCopy, stdio: "ignore" })
        plain.push(performance.now() - began)
        if (status !== 0) throw new Error(`${name} ended with ${status}`)
      }
      const watch = async () => {
        const report = await run([{ id: "s", command }], { workspace, directory: join(root, `${at}.${repeat}`), concurrency: 1 })
        if (!report.ok) throw new Error(`${name} failed`)
        watched.push(report.busyMs)
        copying.push(report.copyMs)
      }
      for (const turn of repeat % 2 === 0 ? [direct, watch] : [watch, direct]) await turn()
    }
    rows.push({ name, plainMs: summary(plain), watchedMs: summary(watched), copyMs: summary(copying) })
  }
  return rows
}

const contests: Readonly<Record<string, () => Promise<unknown>>> = {
  compile: compiling,
  overhead,
  builds: () => contest(builds(4, 5), { controls: true }),
  agents: () => contest(agents(8, 2, 800), { controls: true }),
  searchers: () => contest(searchers(8, 800), { controls: false }),
  "one-file": () => contest(oneFile(8, 800), { controls: false }),
  tiny: () => contest(tiny(40), { controls: false })
}
const chosen = contests[what]
if (chosen === undefined) throw new Error(`choose one of ${Object.keys(contests).join(", ")}`)
const before = loadavg()
const results = await chosen()
const report = {
  what,
  repeats,
  machine: { node: process.version, cores: availableParallelism(), concurrency, loadBefore: before, loadAfter: loadavg() },
  results
}
const directory = process.env.PORT_4412_RESULTS ?? join(import.meta.dirname, "../results")
mkdirSync(directory, { recursive: true })
writeFileSync(join(directory, `${what}.json`), `${JSON.stringify(report)}\n`)
console.log(JSON.stringify(report, null, 1))
