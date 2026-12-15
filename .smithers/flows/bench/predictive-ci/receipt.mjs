import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

export const useCompiledHistory = (opts) => opts.mode === "historical-replay" && !opts.skipBuild

// Record both inputs to a mixed run. A build of the CLI does not imply
// that every benchmark step used the compiled implementation.
export function evaluatorInputs(opts) {
  const digest = (folder, extension) => {
    const dir = join(opts.repoRoot, folder)
    const files = readdirSync(dir).filter((name) => extension.test(name)).sort()
    if (!files.length) throw new Error(`No benchmark inputs in ${folder}`)
    const entries = files.map((
      name
    ) => [name, createHash("sha256").update(readFileSync(join(dir, name))).digest("hex")])
    return createHash("sha256").update(JSON.stringify(entries)).digest("hex")
  }
  const inputSha256 = {
    source: digest("packages/ci/src/predictive", /\.(ts|vibe)$/),
    flow: digest(".smithers/flows/bench/predictive-ci", /\.(ts|mjs|json)$/),
    compiledHistory: useCompiledHistory(opts) ? digest("packages/ci/dist/esm/predictive", /\.js$/) : null
  }
  return {
    benchmarkCode: useCompiledHistory(opts) ? "source+compiled-history" : "source",
    inputSha256,
    predictorSha256: createHash("sha256").update(JSON.stringify(inputSha256)).digest("hex")
  }
}
