import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"
import { test } from "node:test"
import { invoker } from "../arms/arm.ts"
import * as Live from "../arms/live.ts"
import * as Original from "../arms/original.ts"
import { scenarios } from "../bench/scenarios.ts"
import { flowSource, grove, helperSource, replace, temporary, write } from "../bench/trees.ts"
import { LiveCatalog } from "../src/live.ts"

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const tree = () => path.join(temporary(), "flows")
const catalogOf = (root: string, indexFile?: string) => new LiveCatalog({ root, invoker, indexFile })
const said = async (catalog: LiveCatalog, name: string) => {
  const answer = await catalog.call(name, { number: 1 })
  assert.ok(answer.ok, JSON.stringify(answer))
  return (answer.data as { said: string }).said
}
const filesUnder = (root: string) =>
  fs.readdirSync(root, { recursive: true, withFileTypes: true }).map((item) => path.join(item.parentPath, item.name)).sort()

for (const scenario of scenarios) {
  test(`${scenario.kind}: ${scenario.name}`, async () => {
    const root = tree()
    scenario.setup(root)
    const arm = await Live.open({ root })
    for (const step of scenario.steps) {
      step.act?.(root)
      assert.equal(await step.ask(arm), step.expect, step.label)
      await pause(80)
    }
  })
}

test("control: the shipped catalog fails the same check after an edit", async () => {
  const scenario = scenarios.find(({ name }) => name === "edit a flow")!
  const root = tree()
  scenario.setup(root)
  const arm = await Original.open({ root })
  const wrong: Array<string> = []
  for (const step of scenario.steps) {
    step.act?.(root)
    if (await step.ask(arm) !== step.expect) wrong.push(step.label)
  }
  await arm.close()
  assert.ok(wrong.includes("call after an in-place edit"), wrong.join(", "))
  assert.ok(!wrong.includes("call before any edit"))
})

test("an answer names its version, and a pinned call refuses any other", async () => {
  const root = tree()
  write(root, "review/flow.ts", flowSource({ says: "v1" }))
  const catalog = catalogOf(root)
  const [before] = await catalog.list()
  const first = await catalog.call("review", { number: 1 }, { version: before!.version })
  assert.deepEqual([first.ok, first.version], [true, before!.version])
  replace(root, "review/flow.ts", flowSource({ says: "v2" }))
  const second = await catalog.call("review", { number: 1 }, { version: before!.version })
  assert.ok(!second.ok)
  assert.equal(second.error.code, "version_changed")
  assert.notEqual(second.version, before!.version)
  replace(root, "review/flow.ts", flowSource({ says: "v1" }))
  assert.equal((await catalog.list())[0]!.version, before!.version, "the same bytes are the same version")
})

test("a broken flow says where, and keeps its last description and schema", async () => {
  const root = tree()
  write(root, "review/helper.ts", helperSource("h1"))
  write(root, "review/flow.ts", flowSource({ says: "v1", helper: "./helper.ts" }))
  const catalog = catalogOf(root)
  await catalog.list()
  write(root, "review/helper.ts", "export const helper = \n")
  const [listed] = await catalog.list()
  assert.equal(listed!.status, "broken")
  assert.equal(listed!.description, "Says v1.")
  assert.ok(listed!.input?.schema.properties)
  const answer = await catalog.call("review", { number: 1 })
  assert.ok(!answer.ok)
  assert.equal(answer.error.code, "flow_broken")
  assert.equal(answer.error.problem!.file, fs.realpathSync(path.join(root, "review/helper.ts")))
  assert.equal(answer.error.problem!.line, 2)
})

test("a wrong call names the field", async () => {
  const root = tree()
  write(root, "review/flow.ts", flowSource({ says: "v1", fields: "title: Schema.String" }))
  const answer = await catalogOf(root).call("review", { number: 1 })
  assert.ok(!answer.ok)
  assert.equal(answer.error.code, "decode_failed")
  assert.match(answer.error.message, /title/)
})

test("modules an edit does not reach keep their one instance", async () => {
  const root = tree()
  const counted = "port4381Loads"
  const loads = () => (globalThis as unknown as Record<string, Array<string>>)[counted]!
  ;(globalThis as unknown as Record<string, Array<string>>)[counted] = []
  write(root, "lib/kept.ts", `(globalThis as any).${counted}.push("kept")\nexport const kept: string = "k"\n`)
  write(root, "lib/edited.ts", `(globalThis as any).${counted}.push("edited")\nexport const helper: string = "h1"\n`)
  const source = flowSource({ says: "v1", helper: "../lib/edited.ts", before: `import "../lib/kept.ts"` })
  write(root, "one/flow.ts", source)
  write(root, "two/flow.ts", source)
  const catalog = catalogOf(root)
  await catalog.list()
  assert.deepEqual(loads(), [], "a listing runs nothing")
  await said(catalog, "one")
  await said(catalog, "two")
  replace(root, "lib/edited.ts", fs.readFileSync(path.join(root, "lib/edited.ts"), "utf8").replace("h1", "h2"))
  assert.equal(await said(catalog, "one"), "v1:h2")
  assert.equal(await said(catalog, "two"), "v1:h2")
  assert.deepEqual(loads().sort(), ["edited", "edited", "kept"])
})

test("helpers that import each other are versioned together", async () => {
  const root = tree()
  write(root, "lib/a.ts", `import { b } from "./b.ts"\nexport const a = () => "a1"\nexport const helper: string = a() + b()\n`)
  write(root, "lib/b.ts", `import { a } from "./a.ts"\nexport const b = () => "b1" + (typeof a)[0]\n`)
  write(root, "one/flow.ts", flowSource({ says: "one", helper: "../lib/a.ts" }))
  const catalog = catalogOf(root)
  assert.equal(await said(catalog, "one"), "one:a1b1f")
  replace(root, "lib/b.ts", `import { a } from "./a.ts"\nexport const b = () => "b2" + (typeof a)[0]\n`)
  assert.equal(await said(catalog, "one"), "one:a1b2f")
})

test("a quiet tree is not read again, and nothing is written into it", async () => {
  const root = tree()
  grove(root, 30)
  const old = new Date(Date.now() - 60_000)
  const catalog = catalogOf(root)
  const before = filesUnder(root)
  await catalog.list()
  await said(catalog, "group-0001/flow-3")
  // Freshly written files are hashed again until they have been quiet for two seconds.
  for (const file of before) fs.utimesSync(file, old, old)
  await pause(2_100)
  await catalog.list()
  const { reads } = catalog
  await catalog.list()
  await said(catalog, "group-0001/flow-3")
  assert.equal(catalog.reads, reads)
  assert.deepEqual(filesUnder(root), before)
})

test("the saved index spares a restart the reading, and a damaged one is ignored", async () => {
  const root = tree()
  grove(root, 30)
  const indexFile = path.join(temporary(), "index.json")
  await pause(2_100)
  const first = catalogOf(root, indexFile)
  const listed = await first.list()
  first.save()
  const second = catalogOf(root, indexFile)
  assert.deepEqual(await second.list(), listed)
  assert.equal(second.reads, 0)
  replace(root, "shared/base.ts", `export const base: string = "b2"\n`)
  assert.equal(await said(catalogOf(root, indexFile), "group-0001/flow-3"), "v1-13:h1b2")
  const text = fs.readFileSync(indexFile, "utf8")
  for (const damaged of [text.slice(0, text.length / 2), text.replace("Says v1-1.", "Says v9-9."), "", "{}"]) {
    fs.writeFileSync(indexFile, damaged)
    const recovered = catalogOf(root, indexFile)
    assert.equal((await recovered.list()).find(({ name }) => name === "group-0000/flow-1")!.description, "Says v1-1.")
    assert.ok(recovered.reads > 0)
  }
})

test("more flows than the shipped router accepts", async () => {
  const root = tree()
  grove(root, 300)
  await assert.rejects(Original.open({ root }), { code: "resource_limit" })
  const catalog = catalogOf(root)
  assert.equal((await catalog.list()).length, 300)
  assert.equal(await said(catalog, "group-0029/flow-9"), "v1-299:h1b1")
})

test("a linked helper is one module, whichever path reaches it", async () => {
  const base = temporary()
  const root = path.join(base, "flows")
  write(base, "elsewhere/helper.ts", `import { base } from "./base.ts"\nexport const helper: string = "h1" + base\n`)
  write(base, "elsewhere/base.ts", `export const base: string = "b1"\n`)
  fs.mkdirSync(root)
  fs.symlinkSync(path.join(base, "elsewhere"), path.join(root, "lib"))
  write(root, "one/flow.ts", flowSource({ says: "one", helper: "../lib/helper.ts" }))
  const catalog = catalogOf(root)
  assert.equal(await said(catalog, "one"), "one:h1b1")
  replace(base, "elsewhere/base.ts", `export const base: string = "b2"\n`)
  assert.equal(await said(catalog, "one"), "one:h1b2")
})

test("a flow whose module cannot run is listed as such, and its neighbours are not affected", async () => {
  const root = tree()
  // The schemas come from calls the reader does not follow, so these must run to be listed.
  const hidden = (says: string, before: string) =>
    flowSource({ says, before: `${before}\nconst pick = (value: any) => { return [value][0] }` })
      .replace("payload: Request", "payload: Schema.Struct(Object.assign({}, pick(Request).fields))")
  write(root, "computed/flow.ts", hidden("computed", ""))
  write(root, "throws/flow.ts", hidden("throws", `if (Date.now() > 0) throw new Error("at load")`))
  write(root, "waits/flow.ts", hidden("waits", "await new Promise((resolve) => setTimeout(resolve, 600))"))
  write(root, "steady/flow.ts", flowSource({ says: "steady" }))
  const catalog = new LiveCatalog({ root, invoker, loadTimeoutMs: 300 })
  const status = async () => Object.fromEntries((await catalog.list()).map((flow) => [flow.name, flow.status]))
  assert.deepEqual(await status(), { computed: "ready", steady: "ready", throws: "broken", waits: "broken" })
  const computed = (await catalog.list()).find(({ name }) => name === "computed")!
  assert.deepEqual(Object.keys(computed.input!.schema.properties as object), ["number"])
  assert.equal(catalog.loadedToList, 3)
  await pause(500)
  assert.equal(await said(catalog, "waits"), "waits", "a slow module is ready once it has finished")
  assert.deepEqual(await status(), { computed: "ready", steady: "ready", throws: "broken", waits: "ready" })
})

test("a root that is not there is refused", () => {
  assert.throws(() => catalogOf(path.join(temporary(), "absent")), { code: "root_missing" })
})
