/**
 * Builds one self-contained executable from a flow program.
 *
 *   bun scripts/build.ts ENTRY OUTPUT [today|current|native]
 *
 * `today` is the published package, unchanged. `current` applies
 * `current-stack.ts`. Both keep `BunRuntime`. `native` binds the same program to
 * this experiment's host.
 */
import type { BunPlugin } from "bun"
import { resolve } from "node:path"
import { currentStack } from "./current-stack.ts"

export type Variant = "today" | "current" | "native"

/** The published hosts must not carry this experiment's code or helpers. */
const withoutExperiment: BunPlugin = {
  name: "without-experiment",
  setup: (build) => {
    build.onLoad({ filter: /src\/OneFile(?:Runtime|Host)\.ts$/ }, () => ({
      contents: "export const layerHost = undefined, layerContained = undefined",
      loader: "ts"
    }))
  }
}

export const compile = async (entry: string, output: string, variant: Variant): Promise<void> => {
  const result = await Bun.build({
    entrypoints: [resolve(entry)],
    target: "bun",
    define: { FLOW_HOST: JSON.stringify(variant) },
    plugins: variant === "native" ? [] : variant === "current" ? [withoutExperiment, currentStack] : [withoutExperiment],
    compile: { outfile: resolve(output) }
  })
  if (!result.success) throw new AggregateError(result.logs, `could not build ${entry}`)
}

if (import.meta.main) {
  const [entry, output, variant = "native"] = process.argv.slice(2)
  if (entry === undefined || output === undefined || !["today", "current", "native"].includes(variant)) {
    throw new Error("usage: bun scripts/build.ts ENTRY OUTPUT [today|current|native]")
  }
  await compile(entry, output, variant as Variant)
}
