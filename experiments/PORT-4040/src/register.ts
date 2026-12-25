/** `node --import <this file> app.ts` indexes and probes every project module as it loads. */
import { registerHooks } from "node:module"
import { runtime } from "./Runtime.ts"

const text = new TextDecoder()

registerHooks({
  resolve(specifier, context, next) {
    const found = next(specifier, context)
    if (context.parentURL !== undefined) runtime.program.resolved(context.parentURL, specifier, found.url)
    return found
  },
  load(url, context, next) {
    const loaded = next(url, context)
    if (!runtime.program.isProject(url) || loaded.source === undefined || loaded.source === null) return loaded
    if (loaded.format !== "module" && loaded.format !== "module-typescript" && loaded.format !== "json") {
      runtime.unsupported(url)
      return loaded
    }
    const started = performance.now()
    const source = typeof loaded.source === "string" ? loaded.source : text.decode(loaded.source as Uint8Array)
    const probed = runtime.load(url, source)
    runtime.indexMs += performance.now() - started
    if (loaded.format === "json") return loaded
    return { ...loaded, format: "module", source: probed }
  }
})
