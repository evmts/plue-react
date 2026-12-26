// Copy the packages that the campaign edits, so that the checkout stays as it
// is. Third-party modules stay linked to the checkout.
//   node bench/corpus.mjs <new directory>
import { cpSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const base = process.env.SMITHERS_BASE
if (!base || !process.argv[2]) throw Error("Set SMITHERS_BASE and give a new directory.")
const out = resolve(process.argv[2])
mkdirSync(out)
const flows = ["canonical", "capability", "crypto", "database", "engine", "flow", "journal", "keys", "patterns", "plan"].map(n => "packages/smithers/flows/" + n)
for (const path of ["package.json", "pnpm-workspace.yaml", "tsconfig.json", "tsconfig.base.json", "packages/fuzz", "packages/repo-targets", ...flows])
  cpSync(join(base, path), join(out, path), { recursive: true, verbatimSymlinks: true })
// One link per entry: Vite writes its cache beside them, not into the checkout.
mkdirSync(join(out, "node_modules"))
for (const name of readdirSync(join(base, "node_modules"))) if (!name.startsWith(".vite")) symlinkSync(join(resolve(base), "node_modules", name), join(out, "node_modules", name))
writeFileSync(join(out, "vitest.config.mjs"), `import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
const require = createRequire(new URL("./packages/smithers/flows/flow/package.json", import.meta.url))
const { default: vibelang } = await import(pathToFileURL(require.resolve("vibelang-vite")).href)
export default {
  plugins: [vibelang({ project: "packages/smithers/flows/flow/tsconfig.test.json" })],
  test: {
    include: ["packages/smithers/flows/{canonical,plan,flow}/test/**/*.test.ts"],
    // The last two read files outside the copied packages.
    exclude: ["**/node_modules/**", "**/canonical/test/Package.test.ts", "**/plan/test/PlannedAuthoring.test.ts"],
    environment: "node", testTimeout: 30000, hookTimeout: 30000
  }
}
`)
