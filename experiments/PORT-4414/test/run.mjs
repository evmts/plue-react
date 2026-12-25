/** Bundles `test/*.test.ts` and runs them with `node --test`, resolving packages as the benchmarks do. */
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { load, modules, root, scratch } from "../bench/lib/serve.mjs"

const wasm = modules.map((d) => join(d, "@journeyapps/wa-sqlite/dist/wa-sqlite.wasm"))
const wanted = process.argv.slice(2)
const files = readdirSync(join(root, "test")).filter((name) =>
  name.endsWith(".test.ts") && (wanted.length === 0 || wanted.some((w) => name.includes(w)))
)
const out = files.map((name) => join(scratch, `${name.replace(".ts", "")}.mjs`))
for (const [index, name] of files.entries()) {
  const built = await load("esbuild").build({
    absWorkingDir: root,
    entryPoints: [join(root, "test", name)],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    supported: { using: false },
    tsconfigRaw: "{}",
    nodePaths: modules,
    logLevel: "error",
    banner: { js: "import { createRequire as port4414Require } from 'node:module'; const require = port4414Require(import.meta.url);" },
    write: false
  })
  writeFileSync(out[index], built.outputFiles[0].contents)
}
const { status } = spawnSync(process.execPath, ["--test", "--test-reporter=spec", ...out], {
  stdio: "inherit",
  env: { ...process.env, PORT_4414_SCRATCH: scratch, PORT_4414_WASM: wasm.find((path) => existsSync(path)) }
})
process.exit(status ?? 1)
