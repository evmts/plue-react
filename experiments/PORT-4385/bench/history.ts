/**
 * What an agent is told after a repository has really moved on.
 *
 *     node bench/history.ts <before> <after> [<before> <after> ...] [--seeds 3] [--tasks 300] [--short]
 *
 * Every fact `extract` finds in <before> goes into one memory bank of the
 * original store. Each system is then asked the same tasks while the checkout
 * is at <after>: whole questions, or only the names in them with --short. A
 * statement counts as true only when it is, word for word, one `statements`
 * reads out of <after> with a real parser.
 */
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { capture } from "../src/evidence.ts"
import { checkout } from "../src/files.ts"
import * as Grounded from "../src/grounded.ts"
import { original, storeLayer } from "../src/original.ts"
import { type Claim, extract, read, type Snapshot, statements, truth } from "./claims.ts"

const { effect, MemoryStore, Recall, RecallFts, RecallKeyword } = await original.load()
const { Effect } = effect
const bank = "flow-history"
const namespace = { kind: "flow", id: "history" } as const

type Said = { readonly key: string; readonly text: string; readonly flagged: boolean }
type System = (query: string) => any

/** Answers with rows whose every cited file is byte for byte the one they were read from. */
export const digestRecall = (root: string) => (input: any): any =>
  Effect.map(Grounded.rank(input), (rows: ReadonlyArray<Grounded.Ranked>) => {
    const digests = new Map<string, string>()
    const digest = (path: string) => {
      let held = digests.get(path)
      if (held === undefined) {
        try {
          held = createHash("sha256").update(readFileSync(join(root, path))).digest("hex")
        } catch {
          held = "missing"
        }
        digests.set(path, held)
      }
      return held
    }
    const fresh = rows.filter(({ value }) =>
      ((value as any)?.files ?? []).every((file: { path: string; digest: string }) => digest(file.path) === file.digest)
    )
    return Recall.capRecallResults(fresh.map(({ value: _, ...row }) => row), input.maxTokens)
  })

const seeds = Number(option("--seeds") ?? 3)
const tasks = Number(option("--tasks") ?? 300)
const short = process.argv.includes("--short")
function option(name: string): string | undefined {
  const at = process.argv.indexOf(name)
  return at < 0 ? undefined : process.argv[at + 1]
}
const roots = process.argv.slice(2).filter((value, at, all) =>
  !value.startsWith("--") && !/^--(seeds|tasks)$/.test(all[at - 1] ?? "")
)

interface Tally {
  rows: number
  falseRows: number
  flaggedRows: number
  held: { right: number; wrong: number; shown: number; silent: number }
  changed: { right: number; wrong: number; shown: number; silent: number }
  gone: { right: number; wrong: number; shown: number; silent: number }
}
const empty = (): Tally => ({
  rows: 0,
  falseRows: 0,
  flaggedRows: 0,
  held: { right: 0, wrong: 0, shown: 0, silent: 0 },
  changed: { right: 0, wrong: 0, shown: 0, silent: 0 },
  gone: { right: 0, wrong: 0, shown: 0, silent: 0 }
})

const measure = async (before: Snapshot, after: Snapshot, seed: number, tallies: Map<string, Tally>) => {
  const claims = extract(before, { perKind: 400, seed })
  const truths = new Map(claims.map((claim) => [claim.key, truth(claim, before, after)]))
  const holds = statements(after)
  const old = checkout(before.root)
  const now = checkout(after.root)
  const digestOf = (path: string) => createHash("sha256").update(readFileSync(join(before.root, path))).digest("hex")
  const layer = await storeLayer(join(mkdtempSync(join(tmpdir(), "grounded-history-")), "memory.db"))
  const judged = claims.filter((claim) => truths.get(claim.key)!.state !== "ambiguous")
  const asked: Array<Claim> = judged.slice().sort((a, b) => hash(a.key, seed) - hash(b.key, seed)).slice(0, tasks)
  await Effect.runPromise(
    Effect.gen(function*() {
      const store: any = yield* MemoryStore.MemoryStore
      yield* store.enableFts("flow")
      for (const { evidence, key, text } of claims) {
        const paths = [...new Set(evidence.map((quote) => quote.path))]
        yield* store.putFact({
          namespace,
          key,
          value: {
            content: text,
            evidence: capture(text, evidence, old),
            files: paths.map((path) => ({ path, digest: digestOf(path) }))
          },
          tags: [],
          provenance: {}
        })
      }
      const plain = (rows: any): any =>
        Effect.map(rows, (rows: Array<any>) =>
          rows.map((row): Said => ({ key: row.key, text: row.text, flagged: false })))
      const input = (query: string) => ({ banks: [bank], query })
      const digest = digestRecall(after.root)
      const systems: Record<string, System> = {
        "today: keyword": (query) => plain(RecallKeyword.recall(input(query))),
        "today: full text": (query) => plain(RecallFts.recall(input(query))),
        "better ranking alone": (query) =>
          plain(Effect.map(Grounded.rank(input(query)), (rows: ReadonlyArray<Grounded.Ranked>) =>
            Recall.capRecallResults(rows.map(({ value: _, ...row }) => row), undefined))),
        "best of today's stack: that and file digests": (query) => plain(digest(input(query))),
        "grounded": (query) =>
          Effect.map(Grounded.recallRows(now)(input(query)), (rows: Array<any>) =>
            rows.map((row): Said => ({
              key: row.key,
              text: row.text,
              flagged: row.evidence === "unverified" || row.text.startsWith("OUTDATED: ")
            })))
      }
      for (const claim of asked) {
        const { state } = truths.get(claim.key)! as { state: "held" | "changed" | "gone" }
        for (const [name, system] of Object.entries(systems)) {
          const tally = tallies.get(name) ?? empty()
          tallies.set(name, tally)
          const query = short ? `${claim.subject.name} ${claim.subject.owner}` : claim.task
          const rows: ReadonlyArray<Said> = yield* system(query)
          let outcome: "right" | "wrong" | "shown" | "silent" = "silent"
          for (const row of rows) {
            if (truths.get(row.key)!.state === "ambiguous") continue
            tally.rows++
            // The cap may cut the last row short; a cut row is judged by what is left of it.
            const isTrue = holds.has(row.text) ||
              (truths.get(row.key)!.state === "held" && textOf(claims, row.key).startsWith(row.text))
            if (row.flagged) tally.flaggedRows++
            else if (!isTrue) tally.falseRows++
            if (row.key === claim.key) outcome = row.flagged ? "shown" : isTrue ? "right" : "wrong"
          }
          tally[state][outcome]++
        }
      }
    }).pipe(Effect.provide(layer))
  )
  old.close()
  now.close()
  return { claims: claims.length, judged: judged.length }
}

const texts = new WeakMap<ReadonlyArray<Claim>, Map<string, string>>()
const textOf = (claims: ReadonlyArray<Claim>, key: string): string => {
  let held = texts.get(claims)
  if (held === undefined) texts.set(claims, held = new Map(claims.map((claim) => [claim.key, claim.text])))
  return held.get(key)!
}
const hash = (key: string, seed: number) => createHash("sha256").update(`${seed}\0${key}`).digest().readUInt32BE(0)
const share = (part: number, whole: number) => whole === 0 ? "-" : `${(100 * part / whole).toFixed(1)}%`

for (let at = 0; at + 1 < roots.length; at += 2) {
  const [before, after] = [read(resolve(roots[at]!)), read(resolve(roots[at + 1]!))]
  const tallies = new Map<string, Tally>()
  let claims = 0
  for (let seed = 1; seed <= seeds; seed++) claims += (await measure(before, after, seed, tallies)).claims
  const pair = `${basename(before.root)} -> ${basename(after.root)}`
  const first = tallies.values().next().value!
  const count = (tally: Tally, state: "held" | "changed" | "gone") =>
    tally[state].right + tally[state].wrong + tally[state].shown + tally[state].silent
  console.log(
    `\n${pair}: ${claims / seeds} facts, ${seeds} samples, tasks about facts that ` +
      `hold ${count(first, "held")}, changed ${count(first, "changed")}, are gone ${count(first, "gone")}`
  )
  console.table(Object.fromEntries([...tallies].map(([name, tally]) => [name, {
    "false statements": share(tally.falseRows, tally.rows - tally.flaggedRows),
    "holds: told": share(tally.held.right, count(tally, "held")),
    "changed: told new value": share(tally.changed.right, count(tally, "changed")),
    "changed: told old value": share(tally.changed.wrong, count(tally, "changed")),
    "changed: shown as outdated": share(tally.changed.shown, count(tally, "changed")),
    "gone: told anyway": share(tally.gone.wrong, count(tally, "gone"))
  }])))
}
