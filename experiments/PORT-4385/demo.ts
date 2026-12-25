/**
 * One repository, one release later: what an agent is told by today's recall
 * and by grounded recall, from the same store and the same question.
 *
 *     node demo.ts
 */
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkout } from "./src/files.ts"
import * as Grounded from "./src/grounded.ts"
import { original, storeLayer } from "./src/original.ts"

const { effect, MemoryStore, RecallKeyword } = await original.load()
const { Effect } = effect
const root = mkdtempSync(join(tmpdir(), "grounded-demo-"))
const write = (path: string, text: string) => {
  mkdirSync(join(root, path, ".."), { recursive: true })
  writeFileSync(join(root, path), text)
}
const manifest = (scripts: Record<string, string>) => JSON.stringify({ name: "shop", scripts }, null, 2) + "\n"
write("package.json", manifest({ test: "jest --ci", lint: "eslint ." }))
const limit = "/** Waits this long for a lock. */\nexport const busyTimeoutMs = "
write("src/limits.ts", `${limit}10_000\nexport const maxRetries = 3\n`)
write("src/cart.ts", `export function addItem(cart: Cart, sku: string) {\n  return cart.add(sku)\n}\n`)
const files = checkout(root)

const bank = "flow-shop"
const remember = Grounded.remember(files)
const ask = (query: string) =>
  Effect.gen(function*() {
    const today = yield* RecallKeyword.recall({ banks: [bank], query })
    const grounded = yield* Grounded.recallRows(files)({ banks: [bank], query })
    console.log(`\n> ${query}`)
    console.log("  today:   ", today[0]?.text ?? "(nothing)")
    console.log("  grounded:", grounded[0]?.text.replaceAll("\n", "\n            ") ?? "(nothing)")
  })

const store = await storeLayer(join(root, "memory.db"))

await Effect.runPromise(
  Effect.gen(function*() {
    const store = yield* MemoryStore.MemoryStore
    yield* store.enableFts("flow")
    const learn = (key: string, text: string, path: string, quote: string) =>
      remember({ bank, key, text, evidence: [{ path, quote }] })
    yield* learn("test", "The test script runs `jest --ci`.", "package.json", `"test": "jest --ci",`)
    yield* learn("timeout", "busyTimeoutMs is 10000.", "src/limits.ts", "export const busyTimeoutMs = 10_000")
    yield* learn("retries", "maxRetries is 3.", "src/limits.ts", "export const maxRetries = 3")
    yield* learn("add", "addItem takes (cart, sku).", "src/cart.ts", "function addItem(cart: Cart, sku: string) {")
    const invented = yield* Effect.result(learn("port", "The port is 9999.", "src/limits.ts", "const port = 9999"))
    console.log("a claim whose quote is not in the file:", invented._tag, invented.failure?.code)

    // The next release.
    write("package.json", manifest({ lint: "eslint .", test: "vitest run" }))
    write("src/limits.ts", `${limit}30_000\n`)
    mkdirSync(join(root, "packages/cart"), { recursive: true })
    renameSync(join(root, "src/cart.ts"), join(root, "packages/cart/cart.ts"))
    const signature = "export function addItem(\n  cart: Cart,\n  sku: string,\n  quantity: number\n) {"
    write("packages/cart/cart.ts", `${signature}\n  return cart.add(sku, quantity)\n}\n`)

    yield* ask("How do I run the test script?")
    yield* ask("What is busyTimeoutMs?")
    yield* ask("What is maxRetries?")
    yield* ask("What does addItem take?")
  }).pipe(Effect.provide(store))
)
