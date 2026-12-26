/**
 * What a user deploys and stores: the bundle with and without a Postgres
 * driver, and the rows and bytes a tree leaves in Durable Object storage.
 *
 *   node bench/footprint.ts [--out footprint.json]
 */
import { build } from "esbuild"
import { writeFileSync } from "node:fs"
import { fileURLToPath, URL } from "node:url"
import { parseArgs } from "node:util"
import { gzipSync } from "node:zlib"
import { start, within } from "../harness/cluster.ts"

const { values } = parseArgs({ options: { out: { type: "string" } } })
const here = fileURLToPath(new URL("..", import.meta.url))

const bundle = async (contents: string) => {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: here, loader: "ts" },
    bundle: true,
    write: false,
    minify: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    external: ["node:*", "cloudflare:*"],
    logLevel: "silent"
  })
  const code = outputFiles[0]!.contents
  const text = outputFiles[0]!.text
  return {
    bytes: code.byteLength,
    gzipBytes: gzipSync(code, { level: 9 }).byteLength,
    nodeModules: [...new Set(text.match(/["']node:[a-z/_]+["']/g) ?? [])].map((name) => name.slice(1, -1)).sort()
  }
}

const common = `
  import { CloudflareHost, CloudflareRuntime, ExecutionObject } from "@smthrs/platform-cloudflare"
  import * as Workload from "./src/flows.ts"
`
const bundles = {
  today: await bundle(`${common}
    import * as Pg from "@effect/sql-pg"
    import { PostgresDatabase } from "@smthrs/database"
    export default [CloudflareRuntime.layer, ExecutionObject.make, Workload.registration, PostgresDatabase.layer({ url: "", driver: Pg })]`),
  tree: await bundle(`${common}
    import * as Tree from "./src/tree.ts"
    export default [CloudflareRuntime.layer, Workload.registration, Tree.make]`),
  federated: await bundle(`${common}
    import * as Federation from "./src/federation.ts"
    export default [CloudflareHost.layer, CloudflareRuntime.layer, Workload.registration, Federation.make]`)
}

const cluster = await start()
const storage: Array<object> = []
try {
  for (const width of [1, 8, 32]) {
    for (const host of ["tree", "federated"] as const) {
      const id = `${host}-${width}`
      await cluster.begin(host, id, "tree/Fanout", { id, width, ms: 0, steps: 1 })
      if (await within(cluster.finished(host, id), 60_000) === undefined) throw new Error(`${id} did not settle`)
      const objects = [id]
      let walkMs: number | undefined
      if (host === "federated") {
        const began = performance.now()
        const { children } = await cluster.walk(id)
        walkMs = Math.round(performance.now() - began)
        objects.push(...children.map((child) => child.id))
      }
      const sizes = await Promise.all(objects.map((object) => cluster.size(host, object)))
      const sum = (read: (size: typeof sizes[number]) => number) => sizes.reduce((total, size) => total + read(size), 0)
      storage.push({
        host,
        width,
        executions: width + 1,
        objects: objects.length,
        alarms: sum((size) => size.alarms),
        bytes: sum((size) => size.bytes),
        largestObjectBytes: Math.max(...sizes.map((size) => size.bytes)),
        busiestObjectRowsWritten: Math.max(...sizes.map((size) => size.rowsWritten)),
        rowsWritten: sum((size) => size.rowsWritten),
        rowsRead: sum((size) => size.rowsRead),
        ...(walkMs === undefined ? {} : { walkMs })
      })
    }
  }
} finally {
  await cluster.stop()
}
const report = { bundles, storage }
if (values.out !== undefined) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`)
console.log(JSON.stringify(report, null, 2))
