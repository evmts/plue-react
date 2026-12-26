// Lets these files use the workspace's own packages before they are a workspace member:
// `effect` and `@smthrs/*` resolve as `@smthrs/evals` would resolve them.
import { existsSync } from "node:fs"
import { registerHooks } from "node:module"
import { resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const here = import.meta.dirname
const base = resolve(process.env.SMITHERS_BASE ?? resolve(here, "../.."))
const evals = resolve(base, "packages/smithers/agent/evals/src/index.ts")
if (!existsSync(evals)) throw new Error(`Set SMITHERS_BASE to an installed Smithers checkout; ${evals} is missing`)

registerHooks({
  resolve: (specifier, context, next) =>
    /^(effect|@smthrs\/[^/]+)(\/|$)/u.test(specifier) && context.parentURL?.startsWith("file:") === true &&
      fileURLToPath(context.parentURL).startsWith(here)
      ? next(specifier, { ...context, parentURL: pathToFileURL(evals).href })
      : next(specifier, context)
})
