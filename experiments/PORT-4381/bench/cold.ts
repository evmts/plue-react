/**
 * From process start to the complete tool list. Usage: cold.ts <arm> <root> [index-file]
 *
 * Also counts the modules of the flow tree that ran on the way.
 */
import { registerHooks } from "node:module"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { list } from "./client.ts"

const [arm = "live", root = ".", indexFile] = process.argv.slice(2)
const inside = pathToFileURL(path.resolve(root)).href
let ran = 0
const { open } = await import(new URL(`../arms/${arm}.ts`, import.meta.url).href) as typeof import("../arms/original.ts")
registerHooks({
  load(url, context, next) {
    if (url.startsWith(inside)) ran++
    return next(url, context)
  }
})
const served = await open({ root, project: path.dirname(path.dirname(root)), indexFile })
const flows = (await list(served)).size
const ms = performance.now()
await served.close()
process.stdout.write(`${JSON.stringify({ arm, flows, ms, ran })}\n`, () => process.exit(0))
