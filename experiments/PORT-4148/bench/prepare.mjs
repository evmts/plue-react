// Make a throwaway copy of Smithers CI that this experiment can record and edit.
//
//   node bench/prepare.mjs <smithers checkout> <new directory>
//   cd <new directory> && bun install --ignore-scripts
//   npx vitest run                                    # the suite without this experiment
//   RECORD=1 npx vitest run                           # the same suite, recorded
//   node <experiment>/cli.mjs index --trace           # check every recorded call by replaying it
//   node <experiment>/bench/campaign.mjs edits        # write edits.json (HISTORY=dir of older published packages)
//   node <experiment>/bench/campaign.mjs run out.jsonl         # SMITHERS=<checkout> adds the shipped tracer
//   node <experiment>/bench/campaign.mjs recheck out.jsonl again.jsonl
//   node <experiment>/bench/campaign.mjs time out.jsonl timing.jsonl <edit id>...
//   node <experiment>/bench/campaign.mjs sum out.jsonl
//
// Link <experiment>/node_modules to <new directory>/node_modules so both use one Vite.
import { cpSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const [checkout, target] = process.argv.slice(2).map((p) => resolve(p))
mkdirSync(target)
for (const d of ["src", "test", "benchmarks", "tsconfig.json", "tsconfig.test.json"]) cpSync(join(checkout, "packages/ci", d), join(target, d), { recursive: true })
const smthrs = Object.fromEntries(["targets", "crypto", "platform-node", "engine", "flow", "plan"].map((n) => ["@smthrs/" + n, "1.0.0-rc.29"]))
writeFileSync(join(target, "package.json"), JSON.stringify({ name: "corpus", private: true, type: "module", dependencies: {
  effect: "4.1.1", vitest: "5.0.0", vibelang: "0.0.13", "vibelang-vite": "0.0.13", "vibelang-runtime": "0.0.16", ...smthrs,
  "jsonc-parser": "3.3.1", yaml: "2.9.1", typescript: "5.9.3", "@effect/platform-node": "4.1.1", "@effect/platform-node-shared": "4.1.1",
  "@effect/vitest": "4.1.1", "@types/node": "26.6.12"
} }, null, 2))
writeFileSync(join(target, "behavior.config.mjs"), 'import vibelang from "vibelang-vite"\nexport const plugins = () => [vibelang()]\n')
writeFileSync(join(target, "vitest.config.ts"), `import { readFileSync } from "node:fs"
import vibelang from "vibelang-vite"
import { defineConfig } from "vitest/config"
import { behavior } from ${JSON.stringify(resolve(here, "../plugin.mjs"))}
const include = readFileSync(${JSON.stringify(join(here, "tests.txt"))}, "utf8").trim().split("\\n")
export default defineConfig(async () => ({
  plugins: [vibelang(), ...(process.env.RECORD ? [await behavior({ plugins: () => [vibelang()] })] : [])],
  test: { include, testTimeout: 120_000, maxWorkers: 2 }
}))
`)
