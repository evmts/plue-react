/**
 * Whether the mount's `sync()`, which the package's README names as the call
 * to make "after writes that must survive", waits for storage at all: removes
 * a file, calls it, and counts how often IndexedDB was still at work.
 */
import { launch, open, profile, save, serve } from "./lib/serve.mjs"

const server = await serve({ sync: "bench/app/sync.ts" })
const context = await launch(profile("sync"))
const page = await open(context, `${server.origin}/?page=sync&trial=sync&mirror=0`)
const summary = await page.evaluate(() => harness.measure(200))
await context.close()
console.log(JSON.stringify(summary))
console.log(save("sync.json", { summary }))
server.close()
