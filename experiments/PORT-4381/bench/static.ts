/**
 * Is a schema read from syntax the schema the module really declares? Usage: static.ts [flows-root ...]
 *
 * For every flow under the roots (by default this repository's own), reads the declaration without running it, then
 * imports the module and compares the two JSON Schemas byte for byte. The control changes one schema and must differ.
 */
import * as fs from "node:fs"
import { createRequire } from "node:module"
import * as path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { FlowTree } from "../src/files.ts"
import { analyze, type Module } from "../src/module.ts"
import { declarationOf, toJson } from "../src/schema.ts"

const checkout = process.env.SMITHERS_ROOT ?? fileURLToPath(new URL("../../../", import.meta.url))
const given = process.argv.slice(2)
const roots = given.length > 0 ? given : [".smithers/flows", "apps/debugger/flows"].map((name) => path.join(checkout, name))

const modules = new Map<string, Module | undefined>()
const read = (file: string): Module | undefined => {
  if (!modules.has(file)) {
    const analysis = fs.existsSync(file) ? analyze(file, fs.readFileSync(file)) : undefined
    modules.set(file, analysis !== undefined && "module" in analysis ? analysis.module : undefined)
  }
  return modules.get(file)
}
const resolve = (from: string, specifier: string) => {
  try {
    return read(
      specifier.startsWith(".") ? path.resolve(path.dirname(from), specifier) : createRequire(from).resolve(specifier)
    )
  } catch {
    return undefined
  }
}

const totals = { flows: 0, read: 0, same: 0, different: 0, opaque: 0, unloadable: 0, control: 0 }
for (const root of roots) {
  for (const entry of new FlowTree(root).entries()) {
    totals.flows++
    const module = read(entry.file)
    const declared = module === undefined || !entry.file.endsWith(".ts") ? undefined : declarationOf(module, resolve)
    if (declared?.input === undefined) {
      totals.opaque++
      console.log(`opaque      ${entry.name}: ${(declared?.opaque ?? "not TypeScript").replaceAll(checkout, "")}`)
      continue
    }
    totals.read++
    let actual: string
    try {
      const flow = (await import(pathToFileURL(entry.file).href)).default
      actual = JSON.stringify(toJson(flow.payloadSchema ?? flow.input))
      if (flow.description !== declared.description) console.log(`description ${entry.name}`)
    } catch (error) {
      totals.unloadable++
      console.log(`unloadable  ${entry.name}: ${(error as Error).message.split("\n")[0]!.replaceAll(checkout, "")}`)
      continue
    }
    if (actual === JSON.stringify(declared.input)) totals.same++
    else {
      totals.different++
      console.log(`different   ${entry.name}\n  read   ${JSON.stringify(declared.input)}\n  actual ${actual}`)
    }
    const changed = structuredClone(declared.input)
    ;(changed.schema as Record<string, unknown>).changed = true
    if (JSON.stringify(changed) !== actual) totals.control++
  }
}
console.log(JSON.stringify(totals))
process.exit(totals.different === 0 && totals.control === totals.same ? 0 : 1)
