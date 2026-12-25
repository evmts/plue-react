// Open a project: find its own TypeScript and Vitest and its saved records.
import { createRequire } from "node:module"
import { existsSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { analyzer } from "./regions.mjs"
import { decide } from "./decide.mjs"
import { openState } from "./inputs.mjs"

export function open({ root: given = ".", state: dir, config, from = "." }) {
  const root = realpathSync(resolve(given))
  const require = createRequire(join(root, from, "package.json"))
  const configFile = config ? resolve(root, config) : ["vitest.config", "vite.config"].flatMap(n => ["ts", "mts", "js", "mjs"].map(e => join(root, n + "." + e))).find(f => existsSync(f))
  const state = openState(root, resolve(root, dir ?? "node_modules/.cache/witness"))
  let ts
  let parse
  const analyze = (path, text) => {
    ts ??= require("typescript")
    parse ??= analyzer(ts)
    return parse(path, text)
  }
  const transpile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, removeComments: true } }).outputText
  return {
    root, state,
    check: options => decide({ root, state, analyze, transpile, ...options }),
    async record(options) {
      const { record } = await import("./record.mjs")
      return record({ root, state, config: configFile, analyze, vitest: join(dirname(require.resolve("vitest/package.json")), "dist/node.js"), ...options })
    }
  }
}
