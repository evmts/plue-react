/**
 * An agent renames a function in the file that defines it and stops there.
 * First std's `edit` answers, then the same edit with the radar.
 *
 *   node demo.ts
 */
import { join } from "node:path"
import { Edit, effect } from "./src/base.ts"
import * as EditWithRadar from "./src/EditWithRadar.ts"
import * as IndexedSearch from "./src/IndexedSearch.ts"
import { make } from "./src/Stranded.ts"
import { scratch, services, write } from "./test/support.ts"

const { Effect } = effect
const project = {
  "package.json": "{ \"name\": \"shop\" }\n",
  "src/price.ts": "export const priceOf = (sku: string): number => sku.length\n",
  "src/cart.ts": "import { priceOf } from \"./price.ts\"\n\nexport const total = priceOf(\"tea\") + priceOf(\"cup\")\n",
  "pages/shop.vibe": "import { priceOf } from \"shop\"\n\nconst shown = priceOf(\"tea\")\n",
  "docs/pricing.md": "Call `priceOf` with a SKU.\n"
}
const show = (root: string, label: string, value: unknown): void =>
  console.log(`\n${label}\n${JSON.stringify(value, null, 2).replaceAll(`${root}/`, "")}`)

const today = scratch("today")
write(today, project)
const rename = { oldString: "priceOf", newString: "costOf" }
show(today, "std's edit today:", await Effect.runPromise(
  Edit.run({ path: join(today, "src/price.ts"), ...rename }).pipe(Effect.provide(services))
))

const root = scratch("radar")
write(root, project)
const session = EditWithRadar.session(services, make(services, IndexedSearch.makeIndex(services), root))
const first = await Effect.runPromise(session.edit({ path: join(root, "src/price.ts"), ...rename }))
show(root, "The same edit with the radar:", first)
for (const path of ["src/cart.ts", "pages/shop.vibe", "docs/pricing.md"]) {
  const { stranded } = await Effect.runPromise(session.edit({ path: join(root, path), ...rename, replaceAll: true }))
  const left = stranded?.flatMap((entry) => [...entry.uses.map((use) => use.file), ...entry.mentions])
    .map((file) => file.slice(root.length + 1))
  console.log(`\nAfter fixing ${path}: ${left === undefined ? "nothing left" : `left in ${left.join(", ")}`}`)
}
