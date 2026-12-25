/**
 * Every question against the answer key, in Node: what `Recall` shows, what it misses, and whether it said it might.
 *
 *   node bench/check.ts [scale] [questions of each kind]
 */
import * as Effect from "effect/Effect"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Recall from "../src/Recall.ts"
import { make, questions } from "./corpus.ts"
import { READABLE, SOURCES, sync } from "./device.ts"
import { program } from "./node.ts"

const corpus = make(fileURLToPath(new URL("../../..", import.meta.url)), Number(process.argv[2] ?? 1))
const asked = questions(corpus, Number(process.argv[3] ?? 40))
const silent = await program(join(tmpdir(), `recall-check-${randomUUID()}.sqlite`), (database) =>
  Effect.gen(function*() {
    yield* sync(corpus)
    const recall = yield* Recall.make(database, SOURCES)
    yield* recall.prepare()
    let [wrong, missed, silent, incomplete] = [0, 0, 0, 0]
    for (const { kind, text, truth } of asked) {
      const { complete, hits } = yield* recall.search(text, { readable: READABLE, limit: 20 })
      const shown = hits.map((hit) => hit.row.number as number)
      const lost = truth.filter((number) => !shown.includes(number))
      wrong += shown.filter((number) => !truth.includes(number)).length
      missed += lost.length
      if (!complete) incomplete++
      if (lost.length > 0 && complete) silent += lost.length
      if (lost.length > 0) console.log(JSON.stringify({ kind, text, lost, complete }))
    }
    console.log(JSON.stringify({ items: corpus.items.length, asked: asked.length, wrong, missed, missedSilently: silent, incomplete }))
    return wrong + silent
  }))
process.exitCode = silent === 0 ? 0 : 1
