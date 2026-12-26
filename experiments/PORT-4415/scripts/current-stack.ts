/**
 * The best improvement on the current stack, as a build-time change to the
 * published package: the same JavaScript supervisor, made to work inside a
 * compiled application.
 *
 * 1. A compiled Bun application becomes the Bun CLI again when `BUN_BE_BUN=1`
 *    is set, so it can start its own supervisor. The refusal is lifted and only
 *    the supervisor's private environment gets the variable.
 * 2. The published filesystem helper is embedded. The package already has a
 *    slot for this, but no public way to fill it.
 * Bubblewrap is not embedded here. The benchmark puts it on PATH instead, which
 * is the most that embedding it could achieve.
 *
 * Each replacement must match exactly once, so a new release fails the build
 * instead of silently shipping the unpatched behaviour.
 */
import type { BunPlugin } from "bun"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { platformNode } from "./prepare.ts"

const once = (text: string, from: string, to: string): string => {
  if (text.split(from).length !== 2) throw new Error(`the published source changed: ${from}`)
  return text.replace(from, () => to)
}

export const currentStack: BunPlugin = {
  name: "current-stack-best",
  setup: (build) => {
    build.onLoad({ filter: /platform-node\/dist\/esm\/internal\/ProcessSupervisor\.js$/ }, ({ path }) => {
      let text = readFileSync(path, "utf8")
      text = once(text, `runtime.sea || runtime.main.startsWith("/$bunfs/")`, "runtime.sea")
      text = once(text, `BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0"`, `BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", BUN_BE_BUN: "1"`)
      return { contents: text, loader: "js" }
    })
    build.onLoad({ filter: /platform-node\/dist\/esm\/internal\/AtomicFileSystemExecutable\.js$/ }, ({ path }) => {
      const helper = join(platformNode, "bin", `${process.platform}-${process.arch}`, "smithers-jj-export")
      const text = once(readFileSync(path, "utf8"), "let embeddedHelper;", "let embeddedHelper = embeddedHelperAsset;")
      return {
        contents: `import embeddedHelperAsset from ${JSON.stringify(helper)} with { type: "file" };\n${text}`,
        loader: "js"
      }
    })
  }
}
