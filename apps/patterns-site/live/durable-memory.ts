import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Scope = Schema.Literals(["docs", "news", "journal"])
const Draft = Schema.Struct({ scope: Scope, draft: Schema.String.check(Schema.isMaxLength(1800)) })
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1800 }))
const Reading = Schema.Struct({ scope: Scope, previous: Count, words: Count })
const decode = Schema.decodeUnknownSync(Count)

export const Recall = Action.make("examples/RecallLength", {
  payload: { scope: Scope }, success: Count
})
export const Compare = Action.make("examples/MeasureDraft", {
  payload: { ...Draft.fields, previous: Count }, success: Reading, error: Schema.String
})
export const Retain = Action.make("examples/RetainLength", { payload: Reading, success: Schema.String })
export const DurableMemory = Flow.make("durable-memory", {
  payload: Draft, success: Schema.String, error: Schema.String,
  body: Node.capture({ version: "draft/1" }, ({ scope, draft }) =>
    Node.bindPlanned(Recall.call({ scope }), Node.capture({ scope, draft }, previous =>
      Node.bindPlanned(Compare.call({ scope, draft, previous }), Node.capture({ version: "best/1" },
        reading => Retain.call(reading))))))
})
export const trigger = Trigger.bind({ flow: DurableMemory, title: "Durable memory", on: On.manual() })

// Re-read and compare inside the write transaction so another tab's
// higher value cannot be overwritten by an older execution.
function browserBest(scope: string, words?: number) {
  return new Promise<number>((resolve, reject) => {
    const open = indexedDB.open("smithers.examples.drafts", 1)
    open.onupgradeneeded = () => open.result.createObjectStore("best")
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction("best", words === undefined ? "readonly" : "readwrite")
      const store = tx.objectStore("best")
      const read = store.get(scope)
      let best = 0
      read.onsuccess = () => {
        try {
          best = Math.max(decode(read.result ?? 0), words ?? 0)
          if (words !== undefined) store.put(best, scope)
        } catch { tx.abort() }
      }
      tx.onabort = () => reject(tx.error ?? new Error("Invalid saved word count."))
      tx.oncomplete = () => resolve(best)
      db.close()
    }
  })
}

async function best(directory: string, scope: string, words?: number): Promise<number> {
  if (typeof indexedDB !== "undefined") return browserBest(scope, words)
  // Only the Node host opens this fixed database. No input controls its path.
  const moduleName = "node:sqlite"
  const { DatabaseSync } = await import(moduleName)
  const db = new DatabaseSync(directory + "/.smithers-draft-counts.sqlite")
  try {
    db.exec("PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS drafts(scope TEXT PRIMARY KEY, words INTEGER NOT NULL)")
    const row = words === undefined
      ? db.prepare("SELECT words FROM drafts WHERE scope = ?").get(scope)
      : db.prepare("INSERT INTO drafts VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET words = max(words, excluded.words) RETURNING words").get(scope, words)
    return decode(row?.words ?? 0)
  } finally {
    db.close()
  }
}

export async function run(input: string, signal?: AbortSignal, directory = ".") {
  const payload = Schema.decodeUnknownSync(Draft)(JSON.parse(input))
  const executionId = crypto.randomUUID()
  const layer = Layer.mergeAll(
    Recall.toLayer(({ scope }) => Effect.promise(() => best(directory, scope))),
    Compare.toLayer(({ draft, previous, scope }) => {
      const segments = new Intl.Segmenter("en", { granularity: "word" }).segment(draft)
      const words = Array.from(segments).filter(s => s.isWordLike).length
      return words ? Effect.succeed({ scope, previous, words }) : Effect.fail("Enter at least one word.")
    }),
    Retain.toLayer(({ scope, previous, words }) => Effect.promise(async () => {
      const saved = await best(directory, scope, Math.max(previous, words))
      return scope + " · " + words + (words === 1 ? " word" : " words") +
        "\nPrevious best · " + (previous || "none") + "\nSaved best · " + saved
    }))
  )
  const runtime = Interpreter.layerWithImplementations(DurableMemory, layer).pipe(
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
  )
  const result = await Effect.runPromise(
    DurableMemory.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, result }
}
export default DurableMemory
