/** The three persisted collections an opened repository keeps (apps/mvp issues/store.vibe), through the real package. */
import { Collection } from "../../../packages/effect-tanstack-db/src/index.ts"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { Source } from "../src/Recall.ts"
import type { Comment, Corpus, Item } from "./corpus.ts"

const REPO = "github/acme/rocket"
export const SUMMARIES = `issue-summaries:${REPO}`
export const ITEMS = `issue-items:${REPO}`
export const COMMENTS = `issue-comments:${REPO}`

const summaryFields = {
  id: Schema.String,
  number: Schema.Number,
  kind: Schema.Literals(["issue", "pull"]),
  title: Schema.String,
  state: Schema.Literals(["open", "closed"]),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  deletedAt: Schema.NullOr(Schema.String)
}
const Summary = Schema.Struct(summaryFields)
const ItemRow = Schema.Struct({ ...summaryFields, body: Schema.String })
const CommentRow = Schema.Struct({
  id: Schema.String,
  itemId: Schema.String,
  authorLogin: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  deletedAt: Schema.NullOr(Schema.String)
})
export type Summary = typeof Summary.Type

export const SOURCES: ReadonlyArray<Source> = [
  { collection: ITEMS, title: { text: "title", number: "number" }, body: "body", deleted: "deletedAt" },
  { collection: COMMENTS, body: "body", deleted: "deletedAt", parent: { collection: ITEMS, key: "itemId" } }
]
export const READABLE = SOURCES.map((source) => source.collection)

/** What a sync source is handed: the persisted `commit` settles once the rows are on the device. */
export interface Controls<A> {
  readonly begin: () => void
  readonly write: (message: { readonly type: "insert" | "update" | "delete"; readonly value: A }) => void
  readonly truncate: () => void
  readonly commit: () => unknown
  readonly markReady: () => void
}

/** A synced, persisted collection whose network is `controls`: silent until the caller writes to it. */
const synced = <A extends { readonly id: string }>(id: string, schema: Schema.Codec<A, A>) =>
  Effect.gen(function*() {
    let give: (controls: Controls<A>) => void
    const controls = new Promise<Controls<A>>((resolve) => {
      give = resolve
    })
    const collection = yield* Collection.make(schema, {
      id,
      getKey: (row: A) => row.id,
      sync: { sync: (params: Controls<A>) => give(params) }
    } as never, { persist: { schemaVersion: 1 } })
    return { collection: collection as unknown as Collection.Collection<A, string>, controls }
  })

export const summaries = synced<Summary>(SUMMARIES, Summary)
export const items = synced<Item>(ITEMS, ItemRow)
export const comments = synced<Comment>(COMMENTS, CommentRow)

/** Commits `changes` as the sync source does, `size` rows to a transaction, each stored before the next starts. */
export const commit = async <A>(
  controls: Controls<A>,
  changes: ReadonlyArray<{ readonly type: "insert" | "update" | "delete"; readonly value: A }>,
  size = 128
) => {
  for (let i = 0; i < changes.length; i += size) {
    controls.begin()
    for (const change of changes.slice(i, i + size)) controls.write(change)
    await controls.commit()
  }
}

export const inserts = <A>(rows: ReadonlyArray<A>) => rows.map((value) => ({ type: "insert" as const, value }))
export const summaryOf = ({ body: _, ...summary }: Item): Summary => summary

/** Opens all three and stores `corpus` through them, as a first sync does. */
export const sync = (corpus: Corpus) =>
  Effect.gen(function*() {
    const [s, i, c] = [yield* summaries, yield* items, yield* comments]
    for (const { collection } of [s, i, c]) yield* Effect.forkScoped(Effect.ignore(collection.preload))
    yield* Effect.promise(async () => {
      await commit(await s.controls, inserts(corpus.items.map(summaryOf)))
      await commit(await i.controls, inserts(corpus.items))
      await commit(await c.controls, inserts(corpus.comments))
      for (const { controls } of [s, i, c]) (await controls as Controls<never>).markReady()
    })
    return { summaries: s, items: i, comments: c }
  })
