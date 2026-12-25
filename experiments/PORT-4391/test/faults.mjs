// Shows that the tests can fail: breaks one line at a time in a copy and runs them.
// The copies stay in the system's temporary directory; nothing is deleted.
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const source = resolve(import.meta.dirname, "..")
const base = resolve(process.env.SMITHERS_BASE ?? resolve(source, "../.."))

const faults = [
  {
    label: "a missing score counts in the candidate's favour",
    file: "src/Evidence.ts",
    before: "this.#pass.add(draw.lo)",
    after: "this.#pass.add(draw.hi)"
  },
  {
    label: "the promised risk is three times too large",
    file: "src/Evidence.ts",
    before: "-Math.log(this.plan.passRisk)",
    after: "-Math.log(3 * this.plan.passRisk)"
  },
  {
    label: "draws are counted as they finish",
    file: "src/Duel.ts",
    before: "          concurrency\n",
    after: "          concurrency,\n          unordered: true\n"
  },
  {
    label: "a rerun forgets its evidence",
    file: "src/Duel.ts",
    before: "yield* readBack(store, key, scorer.scorerKey)",
    after: "new Map<number, Draw>()"
  },
  {
    label: "the two agents are swapped",
    file: "src/Duel.ts",
    before: "lo: (fresh ?? 0) - (old ?? 1), hi: (fresh ?? 1) - (old ?? 0)",
    after: "lo: (old ?? 0) - (fresh ?? 1), hi: (old ?? 1) - (fresh ?? 0)"
  }
]

let missed = 0
for (const { after, before, file, label } of faults) {
  const copy = join(mkdtempSync(join(tmpdir(), "port-4391-fault-")), "copy")
  cpSync(source, copy, { recursive: true })
  const text = readFileSync(join(copy, file), "utf8")
  if (text.split(before).length !== 2) throw new Error(`${file} no longer contains exactly one: ${before}`)
  writeFileSync(join(copy, file), text.replace(before, () => after))
  const tests = ["Evidence", "guarantee", "Duel"].map((name) => join(copy, `test/${name}.test.ts`))
  const run = spawnSync(process.execPath, ["--import", join(copy, "register.mjs"), "--test", ...tests], {
    encoding: "utf8",
    env: { ...process.env, SMITHERS_BASE: base }
  })
  const failed = [...new Set([...run.stdout.matchAll(/^✖ (.+?) \(\d/gmu)].map((match) => match[1]))]
  if (run.status === 0 || failed.length === 0) missed++
  console.log(`${run.status === 0 ? "MISSED" : "caught"}: ${label}`)
  for (const name of failed) console.log(`  failed: ${name}`)
}
process.exitCode = missed === 0 ? 0 : 1
