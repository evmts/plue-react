// Preload. The experiment imports the ORIGINAL `@smthrs/model` and `effect` from a checkout, never a copy:
// `SMITHERS_BASE`, or the repository this directory sits in.
//
// PORT_4386_FAULT=<name> plants one bug from test/faults.mjs in memory as the module loads, so the suite can be shown
// to fail. No file on disk changes.
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { resolve as resolvePath } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { faults } from "./test/faults.mjs"

const base = resolvePath(process.env.SMITHERS_BASE ?? fileURLToPath(new URL("../..", import.meta.url)))
process.env.SMITHERS_BASE = base
const model = `${base}/packages/smithers/agent/model`
const parentURL = pathToFileURL(`${model}/package.json`).href
const here = new URL(".", import.meta.url).href
const fault = faults[process.env.PORT_4386_FAULT ?? ""]
if (process.env.PORT_4386_FAULT && fault === undefined) throw new Error(`No fault ${process.env.PORT_4386_FAULT}`)

registerHooks({
  resolve: (specifier, context, next) => {
    if (!context.parentURL?.startsWith(here)) return next(specifier, context)
    if (specifier === "@smthrs/model") return next(pathToFileURL(`${model}/src/index.ts`).href, context)
    return /^effect(\/|$)/.test(specifier) ? next(specifier, { ...context, parentURL }) : next(specifier, context)
  },
  load: (url, context, next) => {
    const loaded = next(url, context)
    if (fault === undefined || !url.endsWith(fault.file)) return loaded
    const source = readFileSync(fileURLToPath(url), "utf8")
    if (source.split(fault.find).length !== 2) throw new Error(`Fault ${process.env.PORT_4386_FAULT} does not apply`)
    return { ...loaded, source: source.replace(fault.find, () => fault.replace) }
  }
})
