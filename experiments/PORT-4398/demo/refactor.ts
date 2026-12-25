/**
 * A rename across real files with the shipped tools: node demo/refactor.ts [modules]
 *
 * The flow reads top to bottom. Nothing in it says what may overlap; the
 * `effectsFor` that `@smthrs/std` already ships for each tool does.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effects } from "@smthrs/core"
import { FlowEngine } from "@smthrs/engine"
import { Action, Interpreter } from "@smthrs/flow"
import * as Edit from "@smthrs/std/Edit"
import * as Grep from "@smthrs/std/Grep"
import * as PortableSearch from "@smthrs/std/PortableSearch"
import { StdError } from "@smthrs/std/StdError"
import { Effect, Layer, Schema } from "effect"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { oneByOne, together } from "../bench/Arms.ts"
import * as Weave from "../src/Weave.ts"

/** Every call also waits this long. It stands in for a model writing the edit. */
const pause = 60

const Replace = Action.make("edit", { payload: Edit.Input, success: Edit.Output, error: StdError, effects: Edit.effects })
const Search = Action.make("grep", { payload: Grep.Input, success: Grep.Output, error: StdError, effects: Grep.effects })
const Announce = Action.make("announce", {
  payload: { before: Schema.Array(Schema.String), after: Schema.Array(Schema.String) },
  success: Schema.String,
  tier: "irreversible",
  effects: Effects.make({ reads: [], writes: [], mode: "hermetic", onConflict: "serialize", tier: "irreversible" })
})

const Rename = (root: string, arrange?: Weave.Arrange) =>
  Weave.flow("rename", {
    payload: { modules: Schema.Array(Schema.String), from: Schema.String, to: Schema.String },
    success: Schema.String,
    error: StdError,
    arrange,
    tools: {
      grep: Weave.tool(Search, { version: "1", effects: Grep.effectsFor, root }),
      edit: Weave.tool(Replace, { version: "1", effects: Edit.effectsFor, root }),
      announce: Weave.tool(Announce, { version: "1" })
    },
    body: (w, { from, modules, to }) => {
      const src = join(root, "src")
      const index = join(src, "index.ts")
      const before = w.grep({ pattern: from, root: src, filesWithMatches: true })
      for (const module of modules) {
        w.edit({ path: join(src, `${module}.ts`), oldString: from, newString: to })
        w.edit({ path: index, oldString: "// end", newString: `export * from "./${module}.ts"\n// end` })
      }
      const after = w.grep({ pattern: from, root: src, filesWithMatches: true })
      return w.announce({ before: before.files, after: after.files })
    }
  })

export const refactor = async (count: number, arrange?: Weave.Arrange) => {
  const root = mkdtempSync(join(tmpdir(), "weave-demo-"))
  mkdirSync(join(root, "src"))
  const modules = Array.from({ length: count }, (_, n) => `m${n}`)
  for (const module of modules) writeFileSync(join(root, "src", `${module}.ts`), `export const load = "${module}"\n`)
  writeFileSync(join(root, "src", "index.ts"), "// end\n")

  const flow = Rename(root, arrange)
  const wait = Effect.sleep(pause)
  const layer = Layer.mergeAll(
    Replace.toLayer((input) => Effect.andThen(wait, Edit.run(input))),
    Search.toLayer((input) => Effect.andThen(wait, Grep.run(input))),
    Announce.toLayer(({ after, before }) => Effect.as(wait, `renamed in ${before.length} files, ${after.length} left`)),
    Interpreter.layer(flow)
  ).pipe(
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(PortableSearch.layer),
    Layer.provideMerge(NodeServices.layer)
  )
  const began = performance.now()
  const said = await Effect.runPromise(
    flow.execute({ modules, from: "load", to: "fetch" }, { executionId: "demo" }).pipe(
      Effect.catch((error) => Effect.succeed(`failed: ${error.message}`)),
      Effect.provide(layer)
    ) as Effect.Effect<string>
  )
  return { said, ms: performance.now() - began, index: readFileSync(join(root, "src", "index.ts"), "utf8"), modules, flow }
}

if (process.argv[1] === import.meta.filename) {
  const count = Number(process.argv[2] ?? 8)
  for (const [name, arrange] of [["one by one", oneByOne], ["all at once", together], ["woven", undefined]] as const) {
    const { index, ms, modules, said } = await refactor(count, arrange)
    const right = index === [...modules.map((module) => `export * from "./${module}.ts"`), "// end\n"].join("\n")
    console.log(`${name.padEnd(12)} ${String(Math.round(ms)).padStart(5)} ms  index.ts ${right ? "right" : "WRONG"}  ${said}`)
  }
}
