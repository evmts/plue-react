/**
 * Latency, throughput and memory per contained command.
 *
 *   PATH=<directory of bwrap>:$PATH bun bench/spawn.ts WORKERS_DIR WORK_DIR [ROUNDS] > results/spawn.json
 *
 * WORKERS_DIR holds worker-today, worker-current and worker-native from
 * scripts/build.ts. Variants take turns, and the order reverses every round.
 */
import { mkdirSync, realpathSync } from "node:fs"
import { cpus, loadavg } from "node:os"
import { join, resolve } from "node:path"

const [workers, base, rounds = "5"] = process.argv.slice(2) as [string, string, string?]
mkdirSync(base, { recursive: true })
const directory = realpathSync(base)
const source = join(import.meta.dir, "worker.ts")
const environment = { PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR: process.env.TMPDIR ?? "/tmp" }
const variants = {
  "today, from source": { argv: [process.execPath, source], env: { FLOW_HOST: "today" } },
  "native, from source": { argv: [process.execPath, source], env: { FLOW_HOST: "native" } },
  "today, compiled": { argv: [resolve(workers, "worker-today")], env: {} },
  "current, compiled": { argv: [resolve(workers, "worker-current")], env: {} },
  "native, compiled": { argv: [resolve(workers, "worker-native")], env: {} }
} as const
type Name = keyof typeof variants

interface Measured {
  readonly value?: any
  readonly error?: string
  readonly cpuMs: number
}

const measure = async (name: Name, args: ReadonlyArray<string>): Promise<Measured> => {
  const child = Bun.spawn([...variants[name].argv, ...args, directory], {
    env: { ...environment, ...process.env.FLOW_NATIVE_DIR === undefined ? {} : { FLOW_NATIVE_DIR: process.env.FLOW_NATIVE_DIR }, ...variants[name].env },
    cwd: directory,
    stdin: "ignore",
    stderr: "pipe",
    timeout: 60_000
  })
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  await child.exited // resource usage does not exist before this
  const cpu = child.resourceUsage()?.cpuTime.total
  if (cpu === undefined) throw new Error("the worker's CPU time is missing")
  try {
    // Includes every descendant that was waited for, so contention distorts it less than elapsed time.
    return { ...JSON.parse(out), cpuMs: Number(cpu) / 1000 } as Measured
  } catch {
    return { error: `exit ${child.exitCode}: ${err.trim().split("\n").at(-1)}`, cpuMs: 0 }
  }
}

const quantile = (sorted: ReadonlyArray<number>, q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!
const summary = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b)
  const round = (value: number) => Math.round(value * 100) / 100
  return {
    n: sorted.length,
    median: round(quantile(sorted, 0.5)),
    p10: round(quantile(sorted, 0.1)),
    p90: round(quantile(sorted, 0.9)),
    min: round(sorted[0]!),
    max: round(sorted.at(-1)!)
  }
}

const experiments: ReadonlyArray<{ name: string; args: ReadonlyArray<string>; skip?: ReadonlyArray<Name> }> = [
  { name: "one command, contained", args: ["each", "no", "12"] },
  { name: "one command, contained and confined", args: ["each", "yes", "12"] },
  { name: "100 commands, eight at a time, contained and confined", args: ["batch", "yes", "100"] },
  { name: "1 command held", args: ["hold", "no", "1"] },
  { name: "10 commands held", args: ["hold", "no", "10"] },
  { name: "40 commands held", args: ["hold", "no", "40"] },
  // Held to the native host: at the rate seen for 40, the others need over a gigabyte.
  { name: "200 commands held", args: ["hold", "no", "200"], skip: ["today, from source", "today, compiled", "current, compiled"] }
]

const only = process.env.FLOW_BENCH_ONLY
const results: Array<Record<string, unknown>> = []
for (const { args, name: experiment, skip = [] } of experiments.filter(({ name }) => only === undefined || name.includes(only))) {
  const seen = new Map<Name, Array<any>>()
  const cpu = new Map<Name, Array<number>>()
  const errors = new Map<Name, string>()
  const names = (Object.keys(variants) as Array<Name>).filter((name) => !skip.includes(name))
  for (let round = 0; round < Number(rounds); round++) {
    for (const name of round % 2 === 0 ? names : [...names].reverse()) {
      if (errors.has(name)) continue
      const { cpuMs, error, value } = await measure(name, args)
      if (error !== undefined) errors.set(name, error)
      else {
        seen.set(name, [...seen.get(name) ?? [], value])
        cpu.set(name, [...cpu.get(name) ?? [], cpuMs])
      }
    }
  }
  for (const name of names) {
    const values = seen.get(name) ?? []
    const row: Record<string, unknown> = { experiment, variant: name }
    if (errors.has(name)) row.error = errors.get(name)!.slice(0, 240)
    else if (args[0] === "each") {
      row.ms = summary(values.flatMap((value) => value.rest))
      row.firstMs = summary(values.map((value) => value.first))
    } else if (args[0] === "batch") row.ms = summary(values)
    else {
      row.startMs = summary(values.map((value) => value.startMs))
      row.stopMs = summary(values.map((value) => value.stopMs))
      row.megabytes = summary(values.map((value) => value.megabytes))
      row.processes = summary(values.map((value) => value.processes)).median
      row.left = Math.max(...values.map((value) => value.left))
    }
    if (!errors.has(name)) row.cpuMsWholeRun = summary(cpu.get(name)!).median
    results.push(row)
    const { experiment: _, variant: __, ...rest } = row
    console.error(`${experiment.padEnd(54)} ${name.padEnd(20)} ${JSON.stringify(rest)}`)
  }
}
console.log(JSON.stringify({
  machine: { cpu: cpus()[0]?.model, cores: cpus().length, loadAfter: loadavg(), shared: true },
  bun: Bun.version,
  rounds: Number(rounds),
  results
}, null, 2))
