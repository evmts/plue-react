/**
 * Seeded breaks in the repository's real code, judged by execution.
 *
 * For each package: find the functions that calling its exports really runs,
 * then, one function at a time, put a read of `document` at the top of it and
 * call everything again on workerd. The exports that now fail are the truth.
 * Each design is asked, for the same code, which exports break. The control
 * seeds the same read behind `typeof document !== "undefined"`: nothing fails,
 * so nothing should be reported.
 *
 *   node experiments/PORT-4198/bench-seeded.mjs [seeds per package] [package,...]
 */
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import ts from "typescript"
import { settledReads } from "./src/baseline.mjs"
import { Program } from "./src/demand.mjs"
import { exerciseCode, rootsBundle } from "./src/exercise.mjs"
import { HostProfile, openHost } from "./src/host.mjs"
import { specialise } from "./src/prove.mjs"
import { bundle, bundleEach, contract, repoRoot } from "./src/toolchain.mjs"

const seeds = Number(process.argv[2] ?? 8)
const only = (process.argv[3] ?? "@smthrs/crypto,@smthrs/capability,@smthrs/secrets,@smthrs/plan,@smthrs/journal,@smthrs/flow").split(",")
const bare = "document.title;"
const guarded = "if (typeof document !== \"undefined\") document.title;"

const host = openHost("workerd")
const profile = new HostProfile(host)

/** The start of every function body with statements, where a seed goes. */
const bodies = (source) => {
  const found = []
  const visit = (node) => {
    if (ts.isFunctionLike(node) && node.body !== undefined && ts.isBlock(node.body) && !ts.isConstructorDeclaration(node)) {
      found.push(node.body.getStart(source) + 1)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

const insert = (code, places) => {
  let out = ""
  let last = 0
  for (const [position, text] of places) {
    out += code.slice(last, position) + text
    last = position
  }
  return out + code.slice(last)
}

const totals = { seeds: 0, silent: 0, failures: 0 }
const designs = {
  improved: { caught: 0, reported: 0, control: 0 },
  prototype: { caught: 0, reported: 0, control: 0 }
}
const misses = []

for (const name of only) {
  const entry = resolve(repoRoot, contract.BROWSER_SAFE.find((each) => each.name === name).entry)
  const roots = [...new Program((await bundle("workerd", { entry })).code).exports().keys()]
  const { code } = await rootsBundle(entry, roots)
  const program = new Program(code)
  const places = bodies(program.source)
  const { hits } = (await exerciseCode(
    host,
    "globalThis.hostproofHits = new Set();\n" +
      insert(code, places.map((position, index) => [position, `globalThis.hostproofHits.add(${index});`]))
  )).value
  // An even spread, and the same one every time.
  const step = Math.max(1, Math.floor(hits.length / seeds))
  const chosen = hits.sort((a, b) => a - b).filter((_, index) => index % step === 0).slice(0, seeds)
  for (const index of chosen) {
    for (const [seed, control] of [[bare, false], [guarded, true]]) {
      const mutant = insert(code, [[places[index], seed]])
      const { verdicts } = await specialise(new Program(mutant), profile)
      const improvedRoots = new Set()
      for (const [root, alone] of await aloneFrom(mutant, roots)) {
        if ((await settledReads(alone, profile)).includes("document")) improvedRoots.add(root)
      }
      const reported = {
        improved: new Set([...verdicts.keys()].filter((each) => improvedRoots.has(each.split(".")[0]))),
        prototype: new Set([...verdicts].filter(([, verdict]) => verdict.breaks.some((each) => each.needs === "document")).map(([each]) => each))
      }
      if (control) {
        for (const design of Object.keys(designs)) designs[design].control += reported[design].size
        continue
      }
      const ran = await exerciseCode(host, mutant)
      if (ran.value === undefined) throw new Error(`${name} seed ${index}: ${ran.error}`)
      const failed = Object.entries(ran.value.failures).filter(([each, text]) => /document is not defined/.test(text) && verdicts.has(each)).map(([each]) => each)
      totals.seeds++
      if (failed.length === 0) totals.silent++
      totals.failures += failed.length
      for (const design of Object.keys(designs)) {
        designs[design].reported += reported[design].size
        for (const each of failed) {
          if (reported[design].has(each)) designs[design].caught++
          else misses.push(`${design}: ${name} seed ${index} ${each} said ${design === "prototype" ? verdicts.get(each).verdict : "runs"}`)
        }
      }
    }
  }
  console.error(name, "functions", places.length, "reached by calls", hits.length, "seeded", chosen.length)
  // Running totals, so a run cut short still says what it measured.
  console.log(JSON.stringify({ through: name, totals, designs, missCount: misses.length, misses: misses.slice(0, 12) }))
}

/** Each root of already bundled code, tree-shaken alone. */
async function aloneFrom(code, roots) {
  const file = join(await mkdtemp(join(tmpdir(), "hostproof-seed-")), "entry.mjs")
  await writeFile(file, code)
  return bundleEach("workerd", file, roots)
}
