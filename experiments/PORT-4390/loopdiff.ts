/**
 * Which agent behaviours change between two versions of the Smithers loop,
 * each with the smallest run that shows it. Offline: no model, no key.
 *
 *   bun loopdiff.ts --old <root> --new <root> [--runs 100] [--from 1]
 *                   [--recorded <Journals.json>]... [--journal <run>]...
 *                   [--jobs 2] [--edits <edits.json>] [--json] [--no-shrink]
 *
 * A root is a checkout, or a directory with a release of `@smthrs/agent`
 * installed. `--journal` is one run: its `control.agent.*` rows, one JSON object
 * to a line, or a scenario this tool printed with `--json`. `--edits` applies in-memory source edits to the new side.
 *
 * Exit 0: no behaviour changed (text-only changes are listed). 1: behaviour
 * changed. 5: could not decide.
 */
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import type { Edit } from "./overlay.ts"
import { fromJournal, generate, plainHost, recorded, reply, type Scenario, smaller } from "./scenario.ts"
import { compare, type Difference, isBehaviour, kinds, type Trace } from "./trace.ts"

/** Where a version's packages resolve from, and the preload a source checkout needs. */
export const locate = (given: string): { readonly root: string; readonly preload: ReadonlyArray<string> } => {
  const checkout = join(resolve(given), "packages/smithers/agent/regression")
  const root = existsSync(checkout) ? checkout : resolve(given)
  if (!existsSync(join(root, "node_modules/@smthrs/agent"))) throw new Error(`no @smthrs/agent under ${root}`)
  const isSource = existsSync(join(realpathSync(join(root, "node_modules/@smthrs/agent")), "PACKAGE.ts"))
  for (let at = root; isSource && at !== dirname(at); at = dirname(at)) {
    const preload = join(at, "node_modules/vibelang/bun.mjs")
    if (existsSync(preload)) return { root, preload: [preload] }
  }
  return { root, preload: [] }
}

let scratch: string | undefined
let saved = 0
/** Edits can be larger than an environment variable may be, so they travel as a file. */
const save = (edits: ReadonlyArray<Edit>): string => {
  scratch ??= mkdtempSync(join(tmpdir(), "loopdiff-"))
  const path = join(scratch, `edits-${saved++}.json`)
  writeFileSync(path, JSON.stringify(edits))
  return path
}

/** A Bun process on one version of the loop, with edits applied as its source loads. */
export const launch = (given: string, script: string, edits: ReadonlyArray<Edit>): ReturnType<typeof spawn> => {
  const { preload, root } = locate(given)
  const flags = [join(import.meta.dirname, "overlay.ts"), ...preload].flatMap((file) => ["--preload", file])
  return spawn(process.execPath, [...flags, join(import.meta.dirname, script)], {
    cwd: import.meta.dirname, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, LOOP_ROOT: root, LOOP_EDITS: save(edits) }
  })
}

/** A spawned Bun process speaking one JSON line per answer. A silent one is killed, and its run reported as a hang. */
export class Loop {
  #child: ReturnType<typeof spawn> | undefined
  #waiting: { readonly settle: (trace: Trace) => void; readonly timer: ReturnType<typeof setTimeout>; readonly id: string } | undefined
  #stderr = ""
  constructor(readonly given: string, readonly edits: ReadonlyArray<Edit> = [], readonly limitMs = 60_000) {}
  #start(): ReturnType<typeof spawn> {
    const child = launch(this.given, "worker.ts", this.edits)
    child.stderr!.on("data", (data) => { this.#stderr = (this.#stderr + data).slice(-2_000) })
    child.stdin!.on("error", () => {})
    createInterface({ input: child.stdout! }).on("line", (line) => this.#settle(JSON.parse(line) as Trace))
    child.on("exit", () => {
      if (this.#child !== child) return
      this.#child = undefined
      if (this.#waiting !== undefined) this.#settle({ id: this.#waiting.id, crashed: `the process ended: ${this.#stderr.trim().split("\n").at(-1) ?? ""}` } as Trace)
    })
    return this.#child = child
  }
  #settle(trace: Trace): void {
    const waiting = this.#waiting
    this.#waiting = undefined
    if (waiting !== undefined) {
      clearTimeout(waiting.timer)
      waiting.settle(trace)
    }
  }
  send(message: object, id: string): Promise<any> {
    return new Promise((settle) => {
      const child = this.#child ?? this.#start()
      const timer = setTimeout(() => {
        this.stop()
        this.#settle({ id, crashed: `no answer in ${this.limitMs} ms` } as Trace)
      }, this.limitMs)
      this.#waiting = { settle, timer, id }
      child.stdin!.write(`${JSON.stringify(message)}\n`)
    })
  }
  /** The event kinds this version can report. */
  async vocabulary(): Promise<ReadonlySet<string>> {
    const { crashed, tags } = await this.send({}, "vocabulary")
    if (tags === undefined) throw new Error(`the loop at ${this.given} does not start: ${crashed}`)
    return new Set(tags)
  }
  run(scenario: Scenario, raw = false): Promise<Trace & { readonly raw?: any }> {
    return this.send({ scenario, raw }, scenario.id)
  }
  stop(): void {
    const child = this.#child
    this.#child = undefined
    child?.kill("SIGKILL")
  }
}

export interface Version { readonly root: string; readonly edits?: ReadonlyArray<Edit> }
export interface Finding extends Difference {
  /** How many scenarios show this, and one of them. */
  readonly count: number
  readonly example: Scenario
}

export class Pair {
  readonly old: ReadonlyArray<Loop>
  readonly now: ReadonlyArray<Loop>
  constructor(old: Version, now: Version, jobs = 2) {
    this.old = Array.from({ length: jobs }, () => new Loop(old.root, old.edits))
    this.now = Array.from({ length: jobs }, () => new Loop(now.root, now.edits))
  }
  async shared(): Promise<ReadonlySet<string>> {
    const [before, after] = await Promise.all([this.old[0]!.vocabulary(), this.now[0]!.vocabulary()])
    return new Set([...before].filter((tag) => after.has(tag)))
  }
  stop(): void {
    for (const loop of [...this.old, ...this.now]) loop.stop()
  }
}

/** Every scenario through one side, as many at a time as it has processes. */
export const sweep = async (loops: ReadonlyArray<Loop>, scenarios: ReadonlyArray<Scenario>): Promise<ReadonlyArray<Trace>> => {
  const traces: Array<Trace> = new Array(scenarios.length)
  let next = 0
  await Promise.all(loops.map(async (loop) => {
    for (let at = next++; at < scenarios.length; at = next++) traces[at] = await loop.run(scenarios[at]!)
  }))
  return traces
}

const weight = (scenario: Scenario): number => scenario.turns.reduce((sum, turn) => sum + 10 + ("fences" in turn ? turn.fences.flat().length : 10), 0)

/** Groups what changed by cause, keeping the smallest run that shows each. */
export const findings = (scenarios: ReadonlyArray<Scenario>, old: ReadonlyArray<Trace>, now: ReadonlyArray<Trace>, shared: ReadonlySet<string>): { readonly found: ReadonlyArray<Finding>; readonly changed: number } => {
  const byCause = new Map<string, Finding>()
  let changed = 0
  for (const [index, scenario] of scenarios.entries()) {
    const differences = compare(old[index]!, now[index]!, shared)
    if (differences.some((difference) => isBehaviour(difference.kind))) changed++
    // A run's worst difference stands for it; its lesser ones usually follow from it.
    for (const difference of [...differences.slice(0, 1), ...differences.slice(1).filter((other) => !isBehaviour(other.kind))]) {
      const key = `${difference.kind}: ${difference.cause}`
      const seen = byCause.get(key)
      const lighter = seen === undefined || weight(scenario) < weight(seen.example)
      byCause.set(key, { ...(lighter ? { ...difference, example: scenario } : seen), count: (seen?.count ?? 0) + 1 })
    }
  }
  const found = [...byCause.values()].sort((left, right) => kinds.indexOf(left.kind) - kinds.indexOf(right.kind) || right.count - left.count)
  return { found, changed }
}

/** The smallest run that still shows the same kind of change for the same cause. */
export const shrink = async (pair: Pair, finding: Finding, shared: ReadonlySet<string>, budget = 160): Promise<{ readonly scenario: Scenario; readonly tried: number }> => {
  let best = finding.example
  let tried = 0
  const shows = async (candidate: Scenario, at: number): Promise<boolean> => {
    const [before, after] = await Promise.all([pair.old[at]!.run(candidate), pair.now[at]!.run(candidate)])
    return compare(before, after, shared).some((difference) => difference.kind === finding.kind && difference.cause === finding.cause)
  }
  for (let improved = true; improved && tried < budget;) {
    improved = false
    const candidates = [...smaller(best)]
    for (let from = 0; from < candidates.length && tried < budget; from += pair.old.length) {
      const batch = candidates.slice(from, from + pair.old.length)
      tried += batch.length
      const shown = await Promise.all(batch.map(shows))
      const first = shown.indexOf(true)
      if (first >= 0) {
        best = batch[first]!
        improved = true
        break
      }
    }
  }
  return { scenario: best, tried }
}

/** What the model was told on one side and not the other, at the first request that differs. */
export const said = (old: any, now: any, part: "system" | "messages"): ReadonlyArray<string> => {
  const lines = (request: any): ReadonlyArray<string> => request === undefined ? [] : [request[part]].flat().join("\n").split("\n").filter((line: string) => line.trim() !== "")
  for (let index = 0; index < Math.max(old.requests.length, now.requests.length); index++) {
    const [left, right] = [lines(old.requests[index]), lines(now.requests[index])]
    if (left.join("\n") === right.join("\n")) continue
    if (left.length === 0 || right.length === 0) return []
    const cut = (line: string): string => line.length > 220 ? `${line.slice(0, 217)}...` : line
    return [...left.filter((line) => !right.includes(line)).slice(0, 3).map((line) => `- ${cut(line)}`), ...right.filter((line) => !left.includes(line)).slice(0, 3).map((line) => `+ ${cut(line)}`)]
  }
  return []
}

const flag = (name: string): ReadonlyArray<string> => process.argv.flatMap((value, index) => process.argv[index - 1] === `--${name}` ? [value] : [])

const main = async (): Promise<number> => {
  const [old, now] = [flag("old")[0], flag("new")[0]]
  const count = Number(flag("runs")[0] ?? 100)
  const from = Number(flag("from")[0] ?? 1)
  const jobs = Number(flag("jobs")[0] ?? 2)
  if (old === undefined || now === undefined || ![count, from, jobs].every(Number.isSafeInteger) || count < 0 || jobs < 1) {
    process.stderr.write("usage: bun loopdiff.ts --old <root> --new <root> [--runs 100] [--from 1] [--jobs 2] [--recorded f] [--journal f] [--edits f] [--json] [--no-shrink]\n")
    return 5
  }
  const scenarios = [
    ...flag("recorded").flatMap(recorded),
    ...flag("journal").map((path) => {
      const text = readFileSync(path, "utf8")
      const isRows = text.startsWith("{\"eventType\"")
      return isRows ? fromJournal(path, "Replay of a recorded run.", { ...plainHost, maxFrames: 100, observes: true }, text.trim().split("\n").map((line) => JSON.parse(line))) : JSON.parse(text) as Scenario
    }),
    ...Array.from({ length: count }, (_, index) => generate(from + index))
  ]
  if (scenarios.length === 0) return 5
  const edits = flag("edits")[0]
  const pair = new Pair({ root: old }, { root: now, ...(edits === undefined ? {} : { edits: JSON.parse(readFileSync(edits, "utf8")) }) }, jobs)
  try {
    const started = performance.now()
    const shared = await pair.shared()
    const [before, after] = await Promise.all([sweep(pair.old, scenarios), sweep(pair.now, scenarios)])
    const broken = before.filter((trace, index) => trace.crashed !== undefined && after[index]!.crashed !== undefined)
    if (broken.length > 0) {
      process.stderr.write(`${broken.length} run(s) could not run on either side: ${broken[0]!.crashed}\n`)
      return 5
    }
    const { changed, found } = findings(scenarios, before, after, shared)
    const swept = performance.now() - started
    const rows = []
    for (const finding of found) {
      const isShown = isBehaviour(finding.kind)
      const small = isShown && !process.argv.includes("--no-shrink") ? await shrink(pair, finding, shared) : { scenario: finding.example, tried: 0 }
      const [left, right] = await Promise.all([pair.old[0]!.run(small.scenario, true), pair.now[0]!.run(small.scenario, true)])
      const detail = compare(left, right, shared).find((difference) => difference.kind === finding.kind && difference.cause === finding.cause)?.detail ?? finding.detail
      rows.push({ kind: finding.kind, cause: finding.cause, runs: finding.count, detail, tried: small.tried, scenario: small.scenario, said: left.raw === undefined || right.raw === undefined ? [] : said(left.raw, right.raw, finding.kind === "teaching" ? "system" : "messages") })
    }
    const seconds = { compare: Math.round(swept / 100) / 10, total: Math.round((performance.now() - started) / 100) / 10 }
    if (process.argv.includes("--json")) {
      process.stdout.write(`${JSON.stringify({ scenarios: scenarios.length, changed, seconds, findings: rows })}\n`)
    } else {
      process.stdout.write(`${scenarios.length} runs through both loops: ${changed} behave differently (${seconds.compare} s, ${seconds.total} s with smallest examples)\n`)
      for (const row of rows) {
        process.stdout.write(`\n${row.kind.toUpperCase()}  ${row.cause}  (${row.runs} runs)\n  ${row.detail}\n`)
        if (isBehaviour(row.kind)) {
          const { host, id } = row.scenario
          const armed = Object.entries(host).filter(([, value]) => value !== false && value !== 0).map(([key, value]) => value === true ? key : `${key}=${value}`).join(" ")
          process.stdout.write(`  smallest run (from ${id}, ${row.scenario.entry}, ${armed}):\n${row.scenario.turns.map((_, index) => reply(row.scenario, index).split("\n").map((line) => `    ${line.length > 170 ? `${line.slice(0, 167)}...` : line}`).join("\n")).join("\n")}\n`)
        }
        for (const line of row.said) process.stdout.write(`  the model reads ${line}\n`)
      }
    }
    return changed > 0 ? 1 : 0
  } finally {
    pair.stop()
  }
}

if (import.meta.main) process.exitCode = await main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`)
  return 5
})
