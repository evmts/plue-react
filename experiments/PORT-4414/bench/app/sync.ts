/** Counts the IndexedDB transactions still open when a durability call says the last change is safe. */
import * as Effect from "effect/Effect"
import { mount } from "./zenfs.ts"

let open = 0
const transaction = IDBDatabase.prototype.transaction
IDBDatabase.prototype.transaction = function(...args) {
  const made = transaction.apply(this, args)
  open++
  // Registered first, so it runs before any handler that could acknowledge the change.
  for (const end of ["complete", "abort"]) made.addEventListener(end, () => open--)
  return made
}

const measure = (rounds: number) =>
  Effect.gen(function*() {
    const { fs, stored, sync } = yield* mount
    const unsafe = { sync: 0, barrier: 0 }
    yield* fs.makeDirectory("/d")
    for (let i = 0; i < rounds; i++) {
      for (const [name, wait] of [["sync", sync], ["barrier", stored]] as const) {
        yield* fs.writeFileString("/d/file", `${i}`)
        yield* stored
        yield* fs.remove("/d/file")
        yield* wait
        if (open > 0) unsafe[name]++
        yield* stored
      }
    }
    return { rounds, stillOpenAfter: unsafe }
  })

Object.assign(globalThis, { harness: { measure: (rounds: number) => Effect.runPromise(measure(rounds)) } })
