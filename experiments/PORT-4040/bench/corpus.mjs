/** Lays out one snapshot of `packages/ci/src` beside the subject. Usage: node corpus.mjs <checkout> <directory> */
import { copyFileSync, cpSync, mkdirSync, symlinkSync, existsSync } from "node:fs"
import { join, resolve } from "node:path"

export const corpus = (checkout, directory) => {
  const here = import.meta.dirname
  mkdirSync(join(directory, "app/ci/inventory"), { recursive: true })
  cpSync(join(here, "../src"), join(directory, "src"), { recursive: true })
  if (!existsSync(join(directory, "node_modules"))) symlinkSync(resolve(here, "../node_modules"), join(directory, "node_modules"))
  cpSync(join(checkout, "packages/ci/src/predictive"), join(directory, "app/ci/predictive"), { recursive: true })
  for (const name of ["Expression.ts", "Wildcard.ts"]) copyFileSync(join(checkout, "packages/ci/src/inventory", name), join(directory, "app/ci/inventory", name))
  copyFileSync(join(here, "subject.ts"), join(directory, "app/subject.ts"))
}
if (process.argv[1] === import.meta.filename) corpus(process.argv[2], process.argv[3])
