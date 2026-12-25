/**
 * The comparison. `node bench/compare.ts scenarios|crashes|overhead [rounds] [words in a scenario's name]`
 *
 * Every round runs the three stacks one after another on the same scenario,
 * so a slow moment on the machine falls on all of them. Every round also draws
 * new waits, the same for all three, so the "against" columns compare two
 * stacks round by round: 2 is twice as fast. Times are medians with the full range. Counts come from the ledger the tools write, never
 * from a stack's own report.
 */
import { spawn } from "node:child_process"
import { mkdtempSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Candidate from "../src/engine.ts"
import * as Improved from "../src/improved.ts"
import { file } from "../src/journal.ts"
import * as Original from "../src/original.ts"
import { scenarios, type StackName } from "./scenarios.ts"
import { run } from "./stacks.ts"
import { chance, open, second } from "./world.ts"

const stacks: ReadonlyArray<StackName> = ["original", "improved", "candidate"]
const root = mkdtempSync(join(tmpdir(), "port-4379-"))
let worlds = 0
const freshDir = (): string => join(root, String(worlds++))
const median = (all: ReadonlyArray<number>): number => [...all].sort((a, b) => a - b)[Math.floor(all.length / 2)]!
const range = (all: ReadonlyArray<number>, digits = 0): string =>
  `${median(all).toFixed(digits)} [${Math.min(...all).toFixed(digits)}-${Math.max(...all).toFixed(digits)}]`
const row = (cells: ReadonlyArray<string | number>, widths: ReadonlyArray<number>): void =>
  console.log(cells.map((cell, i) => String(cell).padEnd(widths[i] ?? 0)).join("  ").trimEnd())

const compareScenarios = async (rounds: number, words: string): Promise<void> => {
  const widths = [10, 18, 18, 18, 6, 6, 6]
  for (const scenario of scenarios.filter(({ name }) => name.includes(words))) {
    const times: Record<StackName, Array<number>> = { original: [], improved: [], candidate: [] }
    const seen: Record<StackName, Set<string>> = { original: new Set(), improved: new Set(), candidate: new Set() }
    for (let round = 0; round < rounds; round++) {
      for (const stack of stacks) {
        const world = open(freshDir(), `draw ${round} `)
        scenario.prepare?.(world)
        const began = performance.now()
        let ended = await run(stack, scenario, world, 0)
        if (scenario.then !== undefined) ended = await run(stack, scenario, world, 1)
        times[stack].push(performance.now() - began)
        const ledger = world.ledger()
        const count = (outcome: string) => ledger.filter((line) => line.outcome === outcome).length
        const wrong = [...(ended === "Done" ? [] : [`ended ${ended}`]), ...scenario.wrong(world, ledger)]
        seen[stack].add(JSON.stringify([count("model"), count("ran"), wrong]))
      }
    }
    console.log(`\n${scenario.name}`)
    row(["stack", "ms", "against original", "against improved", "model", "tools", "wrong"], widths)
    for (const stack of stacks) {
      // More than one line for a stack would mean its result is not the same every time.
      for (const result of seen[stack]) {
        const [model, ran, wrong] = JSON.parse(result) as [number, number, Array<string>]
        const shown = wrong.length > 4 ? [...wrong.slice(0, 3), `and ${wrong.length - 3} more`] : wrong
        const against = (other: StackName) =>
          stacks.indexOf(stack) <= stacks.indexOf(other)
            ? ""
            : range(times[other].map((ms, round) => ms / times[stack][round]!), 2)
        row([stack, range(times[stack]), against("original"), against("improved"), model, ran, wrong.length === 0 ? "none" : `${wrong.length}: ${shown.join("; ")}`], widths)
      }
    }
  }
}

/** Runs one life in a real process. Killed after `ms`, it answers undefined. */
const life = (stack: StackName, index: number, dir: string, ms: number): Promise<string | undefined> =>
  new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [...process.execArgv, fileURLToPath(new URL("life.ts", import.meta.url)), stack, String(index), dir],
      { stdio: ["ignore", "pipe", "inherit"] }
    )
    let said = ""
    child.stdout.on("data", (data) => said += data)
    const timer = setTimeout(() => child.kill("SIGKILL"), ms)
    child.on("close", (_, signal) => {
      clearTimeout(timer)
      resolve(signal === null ? said.trim() : undefined)
    })
  })

const compareCrashes = async (rounds: number): Promise<void> => {
  const widths = [10, 6, 12, 12, 12]
  for (const index of [0, 4]) {
    const scenario = scenarios[index]!
    console.log(`\n${scenario.name}, killed with SIGKILL twice, ${rounds} runs each`)
    row(["stack", "right", "wrong things", "model turns", "tool calls"], widths)
    const totals = Object.fromEntries(stacks.map((stack) => [stack, { right: 0, wrong: 0, model: 0, tools: 0 }]))
    for (let round = 0; round < rounds; round++) {
      for (const stack of stacks) {
        const world = open(freshDir())
        scenario.prepare?.(world)
        let ended: string | undefined
        // The same two moments for every stack, spread over the run; a process needs about 300 ms to get going.
        for (let kill = 0; ended === undefined && kill < 2; kill++) {
          ended = await life(stack, index, world.dir, 250 + 450 * chance(`${round} ${kill}`))
        }
        ended ??= await life(stack, index, world.dir, 60_000)
        const ledger = world.ledger()
        const wrong = [...(ended === "Done" ? [] : [`ended ${ended}`]), ...scenario.wrong(world, ledger)]
        const total = totals[stack]!
        total.right += wrong.length === 0 ? 1 : 0
        total.wrong += wrong.length
        total.model += ledger.filter(({ outcome }) => outcome === "model").length
        total.tools += ledger.filter(({ outcome }) => outcome === "ran").length
      }
    }
    for (const stack of stacks) {
      const { model, right, tools, wrong } = totals[stack]!
      row([stack, `${right}/${rounds}`, wrong, model, tools], widths)
    }
  }
}

/** What a stack itself costs: calls that take no time, then the same journal replayed by a run that was cut off. */
const compareOverhead = async (rounds: number): Promise<void> => {
  const widths = [6, 10, 20, 20, 10]
  console.log("\ntime a stack adds to one call, and to resuming; the tool answers at once")
  row(["calls", "stack", "ms per call", "resume ms", "KB on disk"], widths)
  for (const calls of [100, 400, 1600]) {
    const live: Record<StackName, Array<number>> = { original: [], improved: [], candidate: [] }
    const again: Record<StackName, Array<number>> = { original: [], improved: [], candidate: [] }
    const size: Record<StackName, number> = { original: 0, improved: 0, candidate: 0 }
    for (let round = 0; round < rounds; round++) {
      for (const stack of stacks) {
        const path = `${freshDir()}.jsonl`
        let ready = false
        const step: Candidate.Tool = {
          name: "step", description: "step", capabilities: ["tool:step"],
          effects: ({ i }) => ({ reads: [], writes: [`/step/${i % 50}`], tier: "compensable" }),
          run: async () => "ok"
        }
        // The run ends on a call that is refused until the second life, so resuming replays every settled call.
        const gate: Candidate.Tool = {
          name: "gate", description: "gate", capabilities: ["tool:gate"], effects: () => ({ reads: [], writes: ["/gate"] }),
          run: async () => ready ? "open" : new Promise(() => {})
        }
        const script = `for (let i = 0; i < ${calls}; i++) await ctx.call("step", { i }); return done(await ctx.call("gate", {}))`
        const job = {
          goal: "g", tools: [step, gate], path,
          author: async () => `\`\`\`flow\n${script}\n\`\`\``
        }
        const go = async (): Promise<unknown> => {
          if (stack === "original") return Original.run(job)
          if (stack === "improved") return Improved.run(job)
          const journal = file(path)
          const result = await Candidate.run({ ...job, journal, authorize: () => "allow", maxCalls: 1e6 })
          journal.close()
          return result
        }
        let reached = (): void => {}
        const atGate = new Promise<void>((resolve) => reached = resolve)
        const waiting = gate.run
        const began = performance.now()
        const first = { ...gate, run: (p: unknown, c: Candidate.Call) => (reached(), waiting(p, c)) }
        job.tools[1] = first
        // The first life never ends: it is left at the gate, as a killed process would be.
        void go()
        await atGate
        live[stack].push((performance.now() - began) / calls)
        ready = true
        const resumed = performance.now()
        await go()
        again[stack].push(performance.now() - resumed)
        size[stack] = statSync(path).size + (stack === "improved" ? statSync(`${path}.receipts`).size : 0)
      }
    }
    for (const stack of stacks) row([calls, stack, range(live[stack], 2), range(again[stack]), Math.round(size[stack] / 1024)], widths)
  }
}

const [part = "scenarios", rounds, words = ""] = process.argv.slice(2)
console.log(`node ${process.version}; one real second is ${second} ms; worlds in ${root}`)
if (part === "scenarios") await compareScenarios(Number(rounds ?? 5), words)
else if (part === "crashes") await compareCrashes(Number(rounds ?? 10))
else if (part === "overhead") await compareOverhead(Number(rounds ?? 3))
else throw new Error(`no part "${part}"`)
process.exit(0)
