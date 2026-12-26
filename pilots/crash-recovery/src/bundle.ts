/**
 * Bundles the client into the scratch directory. A trial starts three
 * processes, and loading one file instead of hundreds is most of their start-up.
 * The engine code is unchanged; only module loading differs.
 */
import { build } from "esbuild"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export const bundleClient = async (scratch: string): Promise<string> => {
  const outfile = join(scratch, "client.mjs")
  await build({
    entryPoints: [fileURLToPath(new URL("./client.ts", import.meta.url))],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    // The PostgreSQL driver is optional and never loaded: every trial uses SQLite.
    external: ["@effect/sql-pg"],
    banner: { js: `import { createRequire as pilotRequire } from "node:module"; const require = pilotRequire(import.meta.url);` },
    logLevel: "warning"
  })
  return outfile
}
