// @vitest-environment happy-dom
import { Effect } from "effect"
import { once } from "node:events"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { expect, it } from "vitest"
import * as Cell from "../src/Cell.ts"

it("fetches the browser image and runs a cell on it", async () => {
  const wasm = await readFile(createRequire(import.meta.url).resolve("#zembed.wasm"))
  const server = createServer((_, response) => response.end(wasm))
  server.listen(0, "127.0.0.1")
  try {
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("No HTTP port")
    const browser = window as typeof window & { happyDOM: { setURL: (url: string) => void } }
    browser.happyDOM.setURL("http://127.0.0.1:" + address.port)
    const { make } = await import("../src/ZembedSandbox.ts")
    const frame = await Effect.gen(function*() {
      const realm = yield* (yield* make).openRealm!({ flows: {} })
      return yield* realm.evaluate({ frame: 0, cell: Cell.source("ctx.done(42)"), call: () => Effect.never })
    }).pipe(Effect.scoped, Effect.runPromise)
    expect(frame.outcome).toMatchObject({ transition: { value: 42 } })
  } finally {
    server.close()
  }
})
