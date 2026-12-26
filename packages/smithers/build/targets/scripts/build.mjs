import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { compilePackage, emptyDirectory } from "../../../../repo-targets/scripts/build-library.mjs"
import { compileCommonJs } from "../../../scripts/compile-commonjs.mjs"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

emptyDirectory(resolve(packageRoot, "dist"))
// tsc, or vibelang when VibeLang sources are in reach; it prints its diagnostics.
try {
  compilePackage(packageRoot, { timeoutMs: 600_000 })
} catch (error) {
  console.error(error.message)
  process.exit(1)
}

await compileCommonJs(
  resolve(packageRoot, "src"),
  resolve(packageRoot, "dist/cjs"),
  resolve(packageRoot, "dist/esm")
)
