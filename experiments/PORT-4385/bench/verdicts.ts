/**
 * Every fact read from one snapshot, checked once against a later one, and the
 * verdict marked right or wrong by a real parser. No store, no ranking.
 *
 *     node bench/verdicts.ts <before> <after> [<before> <after> ...] [--seeds 3] [--show "gone -> kept, false"]
 */
import { basename, resolve } from "node:path"
import { capture, check } from "../src/evidence.ts"
import { checkout } from "../src/files.ts"
import { extract, read, statements, truth } from "./claims.ts"

const args = process.argv.slice(2)
const option = (name: string): string | undefined => {
  const at = args.indexOf(name)
  return at < 0 ? undefined : args.splice(at, 2)[1]
}
const seeds = Number(option("--seeds") ?? 3)
const show = option("--show")
const share = (part: number, whole: number) => whole === 0 ? "-" : `${(100 * part / whole).toFixed(1)}%`

for (let at = 0; at + 1 < args.length; at += 2) {
  const [before, after] = [read(resolve(args[at]!)), read(resolve(args[at + 1]!))]
  const holds = statements(after)
  const table: Record<string, Record<string, string | number>> = {}
  for (let seed = 1; seed <= seeds; seed++) {
    const [old, now] = [checkout(before.root), checkout(after.root)]
    const count: Record<string, number> = {}
    const add = (name: string) => count[name] = (count[name] ?? 0) + 1
    for (const claim of extract(before, { perKind: 400, seed })) {
      const fact = truth(claim, before, after)
      if (fact.state === "ambiguous") {
        add("not judged")
        continue
      }
      const verdict = check(claim.text, capture(claim.text, claim.evidence, old), now)
      const outcome = verdict.status === "current" ? `kept, ${fact.state === "held"}`
        : verdict.status === "gone" ? "silent"
        : verdict.status === "unverified" ? "unverified"
        : verdict.text === undefined ? "shown"
        : `rewritten, ${holds.has(verdict.text)}`
      add(fact.state)
      add(outcome)
      add(`${fact.state} -> ${outcome}`)
      if (show === `${fact.state} -> ${outcome}`) console.log({ claim, fact, verdict })
    }
    const of = (name: string) => count[name] ?? 0
    const wrong = of("kept, false") + of("rewritten, false")
    const said = wrong + of("kept, true") + of("rewritten, true")
    table[`seed ${seed}`] = {
      facts: of("held") + of("changed") + of("gone"),
      "false today": share(of("changed") + of("gone"), of("held") + of("changed") + of("gone")),
      "false grounded": `${share(wrong, said)} (${wrong})`,
      "held: kept": `${share(of("held -> kept, true"), of("held"))} of ${of("held")}`,
      "changed: rewritten right": `${share(of("changed -> rewritten, true"), of("changed"))} of ${of("changed")}`,
      "rewritten wrong": of("rewritten, false"),
      shown: of("shown"),
      "gone: silent": `${share(of("gone -> silent"), of("gone"))} of ${of("gone")}`,
      "not judged": of("not judged")
    }
    old.close()
    now.close()
  }
  console.log(`\n${basename(before.root)} -> ${basename(after.root)}`)
  console.table(table)
}
