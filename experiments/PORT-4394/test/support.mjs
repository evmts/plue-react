import { createRequire } from "node:module"
import { join } from "node:path"
import { analyzer } from "../src/regions.mjs"

if (!process.env.SMITHERS_BASE) throw Error("Set SMITHERS_BASE to a checkout of smithersai/smithers with its dependencies installed.")
export const from = join(process.env.SMITHERS_BASE, "packages/smithers/flows/plan")
export const ts = createRequire(join(from, "package.json"))("typescript")
export const analyze = analyzer(ts)
export const transpile = text => ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText
