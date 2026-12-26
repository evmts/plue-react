/** Scores the fingerprint, and what the product shows today, against provoked failures. `node bench/Accuracy.ts [out.json]` */

import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import * as Fingerprint from "../src/Fingerprint.ts"
import * as Corpus from "./Corpus.ts"
import { groupsOf, score, type Score } from "./Score.ts"

const perFamily = 40
const file = new URL("../src/Fingerprint.ts", import.meta.url)

const measure = async (families: ReadonlyArray<Corpus.Family>, seed: number, port: number) => {
  const random = Corpus.random(seed)
  const rows: Array<Corpus.Occurrence & { readonly cause: string }> = []
  for (const family of families) {
    for (let index = 0; index < perFamily; index++) rows.push({ ...await family.make(random, port), cause: family.label })
  }
  const causes = rows.map((row) => row.cause)
  const shuffled = [...causes]
  for (let index = shuffled.length - 1; index > 0; index--) {
    const other = random.int(index + 1)
    ;[shuffled[index], shuffled[other]] = [shuffled[other]!, shuffled[index]!]
  }
  const ours = groupsOf(rows)
  const results: Record<string, Score> = {
    "fingerprint": score(ours, causes),
    "today: closed code (error tag)": score(rows.map((row) => row.tag), causes),
    "today: exact failure message": score(rows.map((row) => JSON.stringify([row.action, row.tag, row.message])), causes),
    "ablation: masks without joining names": score(groupsOf(rows, Fingerprint.shapeOf, Infinity), causes),
    "control: causes shuffled": score(ours, shuffled),
    "control: every message masked": score(groupsOf(rows, () => ""), causes)
  }
  const wrong = families.map((family) => ({
    cause: family.label,
    groups: [...new Set(ours.filter((_, index) => causes[index] === family.label))]
  })).filter(({ cause, groups }) =>
    groups.length > 1 || ours.some((group, index) => groups.includes(group) && causes[index] !== cause))
  return { failures: rows.length, results, wrong: wrong.map(({ cause, groups }) => ({ cause, groups: groups.length, first: groups.slice(0, 3) })) }
}

const report = await Corpus.withServer(async (port) => ({
  fingerprint: { version: Fingerprint.version, sha256: createHash("sha256").update(readFileSync(file)).digest("hex") },
  development: await measure(Corpus.development, 1, port),
  heldOut: await measure(Corpus.heldOut, 2, port),
  adverse: await measure(Corpus.adverse, 3, port)
}))
const text = `${JSON.stringify(report, (_, value) => typeof value === "number" ? Number(value.toFixed(4)) : value)}\n`
if (process.argv[2] !== undefined) writeFileSync(process.argv[2], text)
process.stdout.write(text)
process.exit(0)
