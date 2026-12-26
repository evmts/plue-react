/**
 * Does running steps at once give exactly what running them one by one gives?
 * Every case is a random program set, a random finishing order and a serial
 * run on a plain map as the answer.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { type Base, type Layer, lookup, makeReads, type Reads, sameObservations } from "../src/layers.ts"
import { type Options, type Report, speculate } from "../src/speculate.ts"
import { apply, baseOf, type Files, memoryHost, type Program, randomCase, serial } from "./memory.ts"
import { random } from "./random.ts"

const settledFiles = (base: Files, report: Report): Files => {
  const files: Files = new Map(base)
  for (const layer of report.layers) apply(files, layer)
  return files
}
const sorted = (files: Files) => [...files].sort(([left], [right]) => left < right ? -1 : 1)
const total = (report: Report) => [...report.runs.values()].reduce((sum, count) => sum + count, 0)

const attempt = async (seed: number, options: Partial<Options> = {}) => {
  const { base, programs } = randomCase(seed)
  const memory = memoryHost(base, seed * 31 + 1)
  const report = await memory.drive(speculate(programs, memory.host, { concurrency: 1 + seed % 5, ...options }))
  const answer = serial(base, programs)
  const right = JSON.stringify([sorted(settledFiles(base, report)), report.failed ?? null]) ===
    JSON.stringify([sorted(answer.files), answer.failed ?? null])
  return { base, programs, report, answer, right, peak: memory.peak() }
}

const CASES = 6_000

test(`${CASES} random plans end exactly as one-by-one runs do, failures included`, async () => {
  let reruns = 0
  let failures = 0
  let parallel = 0
  for (let seed = 0; seed < CASES; seed++) {
    const { answer, peak, programs, report, right } = await attempt(seed)
    assert.ok(right, `seed ${seed}`)
    if (answer.failed !== undefined) failures++
    if (peak > 1) parallel++
    reruns += Math.max(0, total(report) - programs.length)
    for (const program of programs) {
      const runs = report.runs.get(program.id)!
      assert.ok(runs <= 4, `seed ${seed}: ${program.id} ran ${runs} times`)
      if (program.once) assert.ok(runs <= 1, `seed ${seed}: once-only ${program.id} ran ${runs} times`)
    }
  }
  assert.ok(failures > 50 && reruns > 1_000 && parallel > 3_000, JSON.stringify({ failures, reruns, parallel }))
})

const without = (dropped: string) => (base: Base, reads: Reads, before: ReadonlyArray<Layer>, after: ReadonlyArray<Layer>) => {
  const kept = [...reads.aspects].flatMap(([path, aspects]) =>
    [...aspects].filter((aspect) => aspect !== dropped).map((aspect) => [path, aspect] as const)
  )
  return sameObservations(base, { ...makeReads(kept, new Map()), modes: reads.modes }, before, after)
}

/** Checks against layers that lost the directories above their changes. This was a real bug here. */
const forgetful = (base: Base, reads: Reads, before: ReadonlyArray<Layer>, after: ReadonlyArray<Layer>) => {
  const strip = (layer: Layer): Layer => {
    let known = stripped.get(layer)
    if (known === undefined) {
      stripped.set(layer, known = { ...layer, entries: new Map([...layer.entries].filter(([, entry]) => !entry.kept)) })
    }
    return known
  }
  return sameObservations(base, reads, before.map(strip), after.map(strip))
}
const stripped = new WeakMap<Layer, Layer>()

for (const [name, validate] of Object.entries({
  "accepts every guess": () => true,
  "ignores what files held": without("value"),
  "ignores whether names existed": without("exists"),
  "ignores directory listings": without("names"),
  "ignores whether a parent was a directory": without("directory"),
  "ignores the mode an overwrite keeps": without("target"),
  "forgets directories a layer carries along": forgetful
})) {
  test(`NEGATIVE CONTROL: a check that ${name} gives wrong results, and this suite notices`, async () => {
    let wrong = 0
    for (let seed = 0; seed < CASES; seed++) if (!(await attempt(seed, { validate })).right) wrong++
    assert.ok(wrong > 0, `${wrong} of ${CASES} wrong`)
    console.log(`    ${name}: ${wrong} of ${CASES} plans wrong`)
  })
}

test("a view answers for every path what stacking the layers gives", async () => {
  for (let seed = 0; seed < 1_500; seed++) {
    const { base, report } = await attempt(seed)
    const files = settledFiles(base, report)
    for (const path of ["a", "b", "d", "d/x", "d/y", "d/e", "d/e/z", "e", "e/x"]) {
      const found = lookup(baseOf(base), report.layers, path)
      const node = files.get(path)
      const seen = found && [found.entry.kind === "opaque" ? "directory" : found.entry.kind, found.entry.mode]
      assert.deepEqual(seen, node && [node.kind, node.mode], `seed ${seed} ${path}`)
    }
  }
})

test("a second run told what the first one learned wastes nothing", async () => {
  let first = 0
  let second = 0
  let steps = 0
  for (let seed = 0; seed < 1_500; seed++) {
    const { base, programs, report, right } = await attempt(seed)
    if (report.failed !== undefined) continue
    const memory = memoryHost(base, seed + 5)
    const again = await memory.drive(speculate(programs, memory.host, { concurrency: 4, learned: report.graph }))
    assert.ok(right)
    assert.deepEqual(sorted(settledFiles(base, again)), sorted(settledFiles(base, report)), `seed ${seed}`)
    steps += programs.length
    first += total(report)
    second += total(again)
  }
  assert.ok(first > steps * 1.1, `${first} first runs for ${steps} steps`)
  assert.equal(second, steps)
})

test("the learned graph holds real dependencies only, so later runs stay parallel", async () => {
  const base: Files = new Map([["src", { kind: "directory", mode: 0o755, data: "" }]])
  for (let index = 0; index < 6; index++) base.set(`src/f${index}`, { kind: "file", mode: 0o644, data: "" })
  const editors = Array.from({ length: 6 }, (_, index): Program => ({
    id: `s${index}`,
    ops: [{ do: "list", path: "src" }, { do: "read", path: `src/f${index}` }, { do: "write", path: `src/f${index}` }]
  }))
  const rewriters = Array.from({ length: 4 }, (_, index): Program => ({ id: `s${index}`, ops: [{ do: "write", path: "src/f0" }] }))
  const real: ReadonlyArray<Program> = [
    { id: "adds", ops: [{ do: "write", path: "src/new" }] },
    { id: "rewrites", ops: [{ do: "write", path: "src/f1" }] },
    { id: "lists", ops: [{ do: "list", path: "src" }] },
    { id: "reads", ops: [{ do: "read", path: "src/f1" }] },
    { id: "removes", ops: [{ do: "remove", path: "src/f2" }] },
    { id: "listsAgain", ops: [{ do: "list", path: "src" }] }
  ]
  const graphOf = async (programs: ReadonlyArray<Program>) => {
    const memory = memoryHost(base, 3)
    const report = await memory.drive(speculate(programs, memory.host, { concurrency: 4 }))
    return Object.fromEntries(report.graph)
  }
  assert.deepEqual(Object.values(await graphOf(editors)), editors.map(() => []))
  assert.deepEqual(Object.values(await graphOf(rewriters)), rewriters.map(() => []))
  assert.deepEqual(await graphOf(real), {
    adds: [], rewrites: [], lists: ["adds"], reads: ["rewrites"], removes: [], listsAgain: ["adds", "removes"]
  })
})

test("wrong hints cost time, never correctness", async () => {
  for (let seed = 0; seed < 1_500; seed++) {
    const { programs } = randomCase(seed)
    const next = random(seed)
    const learned = new Map(programs.map((program) => [program.id, programs.filter(() => next.below(2) === 0).map((other) => other.id)]))
    assert.ok((await attempt(seed, { learned })).right, `seed ${seed}`)
  }
})

test("steps that share nothing run once; a chain is bounded by the attempt limit plus one certain run", async () => {
  const chain = Array.from({ length: 30 }, (_, index): Program => ({
    id: `s${index}`,
    ops: [{ do: "read", path: `f${index - 1}` }, { do: "write", path: `f${index}` }]
  }))
  const apart = Array.from({ length: 30 }, (_, index): Program => ({ id: `s${index}`, ops: [{ do: "append", path: `f${index}` }] }))
  for (let seed = 0; seed < 40; seed++) {
    for (const [programs, attempts, most] of [[chain, 1, 2], [chain, 2, 3], [chain, 3, 4], [apart, 3, 1]] as const) {
      const memory = memoryHost(new Map(), seed)
      const report = await memory.drive(speculate(programs, memory.host, { concurrency: 8, attempts }))
      assert.ok([...report.runs.values()].every((runs) => runs <= most), JSON.stringify([...report.runs.values()]))
      assert.deepEqual(sorted(settledFiles(new Map(), report)), sorted(serial(new Map(), programs).files))
    }
  }
})

test("an attempt that cannot be observed stops the run instead of guessing", async () => {
  const lost = new Error("the log is gone")
  const host = { base: baseOf(new Map()), start: () => ({ done: Promise.reject(lost), cancel: () => {} }) }
  await assert.rejects(speculate([{ id: "a" }, { id: "b" }], host, { concurrency: 2 }), lost)
})

test("refuses a plan it cannot order", async () => {
  const host = { base: baseOf(new Map()), start: () => assert.fail("nothing may start") }
  await assert.rejects(speculate([{ id: "a" }, { id: "a" }], host, { concurrency: 1 }), /share an id/)
  await assert.rejects(speculate([{ id: "a", after: ["b"] }, { id: "b" }], host, { concurrency: 1 }), /must come after/)
  await assert.rejects(speculate([{ id: "a" }], host, { concurrency: 0 }), /concurrency/)
})
