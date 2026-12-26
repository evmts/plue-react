/**
 * Runs the collector against a Smithers checkout named by SMITHERS_CHECKOUT,
 * without changing it. `checkout:<path>` imports a checkout file, and package
 * imports resolve as they would from @smthrs/agent's own tests.
 */
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = fileURLToPath(new URL(".", import.meta.url))
const checkout = resolve(process.env.SMITHERS_CHECKOUT ?? "")
const agent = join(checkout, "packages/smithers/agent")
const vibelang = (await import(createRequire(join(agent, "package.json")).resolve("vibelang-vite"))).default

export default {
  root: agent,
  plugins: [
    {
      name: "smithers-checkout",
      enforce: "pre",
      resolveId(id: string, importer?: string) {
        if (id.startsWith("checkout:")) return join(checkout, id.slice("checkout:".length))
        if (importer?.startsWith(here) && !/^([./]|node:)/.test(id)) {
          return (this as any).resolve(id, join(agent, "test/Safety.ts"), { skipSelf: true })
        }
      }
    },
    vibelang({ project: "tsconfig.test.json" })
  ],
  server: { fs: { strict: false } },
  test: { dir: here, include: ["**/collect.test.ts"], testTimeout: 180_000, coverage: { enabled: false } }
}
