/**
 * What the comparison claims, without the clock: the same scenarios on the
 * original, on the improved original and on the candidate, judged by the
 * ledger their tools write.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, truncateSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { scenarios, type StackName } from "../bench/scenarios.ts"
import { run } from "../bench/stacks.ts"
import { open } from "../bench/world.ts"
import { file, JournalConflict } from "../src/journal.ts"

const dir = (): string => mkdtempSync(join(tmpdir(), "port-4379-test-"))

const judge = async (stack: StackName, name: RegExp) => {
  const scenario = scenarios.find((one) => name.test(one.name))!
  const world = open(dir())
  scenario.prepare?.(world)
  assert.equal(await run(stack, scenario, world, 0), "Done")
  if (scenario.then !== undefined) assert.equal(await run(stack, scenario, world, 1), "Done")
  const ledger = world.ledger()
  return {
    wrong: scenario.wrong(world, ledger).length,
    tools: ledger.filter(({ outcome }) => outcome === "ran").length,
    model: ledger.filter(({ outcome }) => outcome === "model").length
  }
}

describe("the same work on three stacks", () => {
  const table: ReadonlyArray<readonly [RegExp, Record<StackName, readonly [wrong: number, tools: number, model: number]>]> = [
    [/recovery repeats/, { original: [7, 18, 2], improved: [0, 10, 2], candidate: [0, 10, 2] }],
    [/recovery looks first/, { original: [7, 20, 2], improved: [0, 11, 2], candidate: [0, 11, 2] }],
    [/recovery mails first/, { original: [7, 18, 2], improved: [0, 10, 2], candidate: [0, 10, 2] }],
    [/one sub-agent's tool fails/, { original: [0, 31, 14], improved: [0, 30, 14], candidate: [0, 30, 14] }],
    [/drops a finished step/, { original: [0, 4, 2], improved: [0, 4, 3], candidate: [0, 4, 2] }],
    [/one tool is fixed/, { original: [1, 90, 2], improved: [0, 49, 2], candidate: [0, 49, 1] }],
    [/gains one name/, { original: [20, 41, 2], improved: [0, 21, 2], candidate: [0, 21, 2] }],
    // Where the idea does not help, and where trusting a tool's word does harm.
    [/declare nothing/, { original: [7, 18, 2], improved: [7, 18, 2], candidate: [7, 18, 2] }],
    [/a tool lies/, { original: [0, 3, 1], improved: [0, 3, 1], candidate: [1, 3, 1] }]
  ]
  for (const [name, expected] of table) {
    it(String(name).slice(1, -1), async () => {
      for (const stack of ["original", "improved", "candidate"] as const) {
        const { model, tools, wrong } = await judge(stack, name)
        assert.deepEqual([wrong, tools, model], expected[stack], stack)
      }
    })
  }
})

describe("a process that is killed", () => {
  const life = (world: string, ms: number): Promise<string | undefined> =>
    new Promise((resolve) => {
      const script = fileURLToPath(new URL("../bench/life.ts", import.meta.url))
      const loader = fileURLToPath(new URL("../src/resolve.mjs", import.meta.url))
      const child = spawn(process.execPath, ["--import", loader, script, "candidate", "0", world], {
        stdio: ["ignore", "pipe", "ignore"]
      })
      let said = ""
      child.stdout.on("data", (data) => said += data)
      const timer = setTimeout(() => child.kill("SIGKILL"), ms)
      child.on("close", (_, signal) => (clearTimeout(timer), resolve(signal === null ? said.trim() : undefined)))
    })

  it("finishes with every step done once, however often it is killed", async () => {
    const world = open(dir())
    const scenario = scenarios[0]!
    scenario.prepare?.(world)
    let killed = 0
    let ended: string | undefined
    // Each life gets a little longer than the one before, so some die in every part of the run.
    for (let ms = 300; ended === undefined; ms += 40) {
      ended = await life(world.dir, ms)
      if (ended === undefined) killed++
    }
    assert.equal(ended, "Done")
    assert.ok(killed >= 2, `killed ${killed} times`)
    assert.deepEqual(scenario.wrong(world, world.ledger()), [])
  })
})

describe("the journal file", () => {
  it("cuts off a line a crash tore", async () => {
    const path = join(dir(), "journal.jsonl")
    const first = file<number[]>(path)
    await Promise.all([first.append([1]), first.append([2])])
    first.close()
    truncateSync(path, readFileSync(path).length - 2)
    const second = file<number[]>(path)
    assert.deepEqual(second.events, [[1]])
    assert.equal(await second.append([3]), 1)
    second.close()
    assert.equal(readFileSync(path, "utf8"), "[1]\n[3]\n")
  })

  it("refuses to write after someone else did", async () => {
    const path = join(dir(), "journal.jsonl")
    const journal = file<number[]>(path)
    await journal.append([1])
    writeFileSync(path, "[1]\n[2]\n")
    await assert.rejects(journal.append([3]), JournalConflict)
    journal.close()
  })
})
