// Preload: node --import ./experiments/PORT-4381/hooks.mjs <script>
//
// This folder is not a workspace package, so nothing is installed beside it. The hook lets it, and the flow trees the
// tests generate, resolve packages from the checkout. It then registers VibeLang, which `@smthrs/fs` needs. It applies
// to every arm alike.
import * as fs from "node:fs"
import { registerHooks } from "node:module"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const checkout = process.env.SMITHERS_ROOT === undefined
  ? new URL("../../", import.meta.url)
  : pathToFileURL(`${path.resolve(process.env.SMITHERS_ROOT)}/`)
const at = (directory) => new URL(`${directory}/package.json`, checkout).href
const usual = ["agent/fs", "agent/registry", "flows/flow"].map((name) => at(`packages/smithers/${name}`))
const here = new URL("./", import.meta.url).href
const generated = pathToFileURL(path.join(fs.realpathSync(os.tmpdir()), "port-4381-")).href

/** Workspace packages by name, for a checkout where only some projects are installed. */
let workspace
const projects = () => {
  if (workspace !== undefined) return workspace
  workspace = new Map()
  const visit = (directory, depth) => {
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      const location = path.join(directory, item.name)
      if (item.name === "package.json") {
        workspace.set(JSON.parse(fs.readFileSync(location, "utf8")).name, pathToFileURL(location).href)
      } else if (item.isDirectory() && depth > 0 && item.name !== "node_modules") visit(location, depth - 1)
    }
  }
  visit(fileURLToPath(new URL("packages/", checkout)), 5)
  return workspace
}

registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL ?? ""
    const bare = !/^(?:\.{0,2}\/|file:|node:|data:|#)/.test(specifier)
    if (!bare) return next(specifier, context)
    let failure
    try {
      return next(specifier, parent.startsWith(here) ? { ...context, parentURL: usual[0] } : context)
    } catch (error) {
      if (error.code !== "ERR_MODULE_NOT_FOUND") throw error
      failure = error
    }
    const name = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/")
    for (const parentURL of [...usual, projects().get(name), at("node_modules/.pnpm")]) {
      if (parentURL === undefined) continue
      try {
        return next(specifier, { ...context, parentURL })
      } catch {
        // Try the next place.
      }
    }
    throw failure
  }
})

await import("vibelang/register")
