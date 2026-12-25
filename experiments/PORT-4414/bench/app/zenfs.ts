/** The ZenFS mount both ZenFS arms and today's tabs open. `?mirror=0` skips ZenFS's preload of every file. */
import { BrowserFileSystem } from "@smthrs/platform-browser"
import { configureSingle, fs as volume, sync as syncMounts } from "@zenfs/core"
import { IndexedDB } from "@zenfs/dom"
import * as Effect from "effect/Effect"

const settled = <A>(request: IDBRequest<A>): Promise<A> =>
  new Promise((done, fail) => {
    request.onsuccess = () => done(request.result)
    request.onerror = () => fail(request.error)
  })

export const mount = Effect.gen(function*() {
  const parameters = new URLSearchParams(location.search)
  const storeName = `port-4414-files-${parameters.get("trial")}`
  const mirror = parameters.get("mirror") !== "0"
  yield* Effect.promise(() =>
    configureSingle({ backend: IndexedDB, storeName, ...(mirror ? {} : { disableAsyncCache: true }) } as never)
  )
  // The durability call the package documents: the mount's own `sync`, after writes that must survive.
  const sync = Effect.promise(() => syncMounts())
  // That call resolves while the last IndexedDB transaction is still open. An empty transaction on the same store
  // has to wait for every earlier one, so its end is the proof `sync` does not give.
  const db = yield* Effect.promise(() => settled(indexedDB.open(storeName)))
  const stored = Effect.promise(() =>
    new Promise<void>((done, fail) => {
      const last = db.transaction(storeName, "readwrite", { durability: "strict" })
      last.oncomplete = () => done()
      last.onabort = () => fail(last.error)
    })
  )
  return { fs: BrowserFileSystem.make(volume.promises as never), sync, stored }
})
