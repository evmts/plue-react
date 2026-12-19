import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

import * as Option from "effect/Option"

const Input = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,48}$/)),
  url: Schema.String.check(Schema.isMaxLength(1024)),
  action: Schema.Literals(["save", "undo"])
})
type Request = typeof Input.Type
const keyOf = ({ id, action }: Request) => "bookmark/" + id + "/" + action
const Receipt = Schema.Struct({ url: Schema.String, status: Schema.Literals(["saved", "undone"]) })
type Receipt = typeof Receipt.Type
export const Bookmark = Action.make("examples/Bookmark", {
  payload: Input, success: Receipt, error: Schema.String,
  tier: "irreversible", idempotencyKey: keyOf
})
export const IdempotentSideEffects = Flow.make("idempotent-side-effects", {
  payload: Input, success: Receipt, error: Schema.String,
  body: Node.capture({ version: "bookmark/1" }, request => Bookmark.call(request))
})
export const trigger = Trigger.bind({ flow: IdempotentSideEffects, title: "Idempotent side effects", on: On.manual() })

// Inspect both receipts inside the same transaction as the list change.
// A removal is terminal even if a late save arrives from another tab or process.
function existing(request: Request, saved: unknown, undone: unknown): Receipt | undefined {
  if ((saved !== undefined && saved !== request.url) || (undone !== undefined && undone !== request.url)) {
    throw new Error("This bookmark ID belongs to a different URL.")
  }
  if (undone !== undefined) return { url: request.url, status: "undone" }
  if (request.action === "save") {
    return saved !== undefined ? { url: request.url, status: "saved" } : undefined
  }
  if (saved === undefined) throw new Error("Save the bookmark before undoing it.")
  return undefined
}

function changed(request: Request): Receipt {
  return { url: request.url, status: request.action === "save" ? "saved" : "undone" }
}

function browser(request: Request, write: boolean) {
  return new Promise<Receipt | undefined>((resolve, reject) => {
    const open = indexedDB.open("smithers.examples.bookmarks", 1)
    open.onupgradeneeded = () => {
      open.result.createObjectStore("bookmarks")
      open.result.createObjectStore("receipts")
    }
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction(["bookmarks", "receipts"], write ? "readwrite" : "readonly")
      const list = tx.objectStore("bookmarks")
      const receipts = tx.objectStore("receipts")
      const saved = receipts.get(keyOf({ ...request, action: "save" }))
      const undone = receipts.get(keyOf({ ...request, action: "undo" }))
      let result: Receipt | undefined, error: unknown
      undone.onsuccess = () => {
        try {
          result = existing(request, saved.result, undone.result)
          if (result || !write) return
          result = changed(request)
          if (request.action === "save") list.add(request.url, request.id)
          else list.delete(request.id)
          receipts.add(request.url, keyOf(request))
        } catch (cause) {
          error = cause
          tx.abort()
        }
      }
      tx.oncomplete = () => resolve(result)
      tx.onabort = () => reject(error ?? tx.error)
      db.close()
    }
  })
}

async function access(request: Request, write: boolean, directory: string): Promise<Receipt | undefined> {
  if (typeof indexedDB !== "undefined") return browser(request, write)
  const moduleName = "node:sqlite"
  const { DatabaseSync } = await import(moduleName)
  const db = new DatabaseSync(directory + "/.smithers-bookmarks.sqlite")
  try {
    db.exec("PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS bookmarks(id TEXT PRIMARY KEY, url TEXT NOT NULL); " +
      "CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, url TEXT NOT NULL)")
    db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN")
    const read = db.prepare("SELECT url FROM receipts WHERE id = ?")
    const saved = read.get(keyOf({ ...request, action: "save" }))?.url
    const undone = read.get(keyOf({ ...request, action: "undo" }))?.url
    let result = existing(request, saved, undone)
    if (write && !result) {
      result = changed(request)
      if (request.action === "save") db.prepare("INSERT INTO bookmarks VALUES (?, ?)").run(request.id, request.url)
      else db.prepare("DELETE FROM bookmarks WHERE id = ?").run(request.id)
      db.prepare("INSERT INTO receipts VALUES (?, ?)").run(keyOf(request), request.url)
    }
    db.exec("COMMIT")
    return result
  } finally {
    db.close()
  }
}

export async function run(input: string, signal?: AbortSignal, directory = ".") {
  const request = Schema.decodeUnknownSync(Input)(JSON.parse(input))
  const address = new URL(request.url)
  if (address.protocol !== "https:" || address.username || address.password) {
    throw new Error("Use a public HTTPS address without credentials.")
  }
  const payload = Schema.decodeUnknownSync(Input)({ ...request, url: address.href })
  const executionId = crypto.randomUUID()
  const implementation = Bookmark.toLayer(value => {
    const attempt = (write: boolean) => Effect.tryPromise({
      try: () => access(value, write, directory),
      catch: cause => cause instanceof Error ? cause.message : "Bookmark store unavailable."
    })
    return Action.once("bookmark", Action.keyed({
      find: () => Effect.map(attempt(false), Option.fromUndefinedOr),
      perform: () => Effect.flatMap(attempt(true), r => r ? Effect.succeed(r) : Effect.fail("Missing receipt."))
    }), { key: keyOf(value) })
  })
  const runtime = Interpreter.layerWithImplementations(IdempotentSideEffects, implementation).pipe(
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
  )
  const receipt = await Effect.runPromise(
    IdempotentSideEffects.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, result: "bookmark/" + payload.id + " · " + receipt.status + "\n" + receipt.url }
}
export default IdempotentSideEffects
