/** `node bench/demo.ts [words…]`: what today's list search and `Recall` answer from the same stored rows. */
import * as Effect from "effect/Effect"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { visibleRows } from "../../../apps/mvp/src/features/issues/list.ts"
import * as Recall from "../src/Recall.ts"
import { make } from "./corpus.ts"
import { READABLE, SOURCES, sync } from "./device.ts"
import { program } from "./node.ts"

const corpus = make(fileURLToPath(new URL("../../..", import.meta.url)), 0.2)
const text = process.argv.slice(2).join(" ") || "sqlite worker"
await program(join(tmpdir(), `recall-demo-${randomUUID()}.sqlite`), (database) =>
  Effect.gen(function*() {
    const { summaries } = yield* sync(corpus)
    const recall = yield* Recall.make(database, SOURCES)
    yield* recall.prepare()
    const today = visibleRows(yield* summaries.collection.toArray, { q: text })
    const { complete, hits } = yield* recall.search(text, { readable: READABLE, limit: 8 })
    console.log(`"${text}" over ${corpus.items.length} items and ${corpus.comments.length} comments\n`)
    console.log(`Today, titles: ${today.length} found`)
    for (const row of today.slice(0, 8)) console.log(`  #${row.number} ${row.title}`)
    console.log(`\nRecall, titles, bodies and comments: ${hits.length}${complete ? "" : "+"} found`)
    for (const hit of hits) console.log(`  #${hit.row.number} ${hit.row.title}\n      ${hit.within ? "in a comment: " : ""}${hit.snippet}`)
  }))
