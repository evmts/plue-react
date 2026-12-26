import assert from "node:assert/strict"
import * as fs from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { generate } from "../bench/corpus.ts"
import { Edit, effect, type Effect as Fx, type Failed } from "../src/base.ts"
import * as EditWithRadar from "../src/EditWithRadar.ts"
import * as IndexedSearch from "../src/IndexedSearch.ts"
import { definitions, make, type Stranded } from "../src/Stranded.ts"
import { scratch, services, write } from "./support.ts"

const { Effect } = effect
const watch = (root: string) => make(services, IndexedSearch.makeIndex(services), root)
const brief = (root: string, stranded: ReadonlyArray<Pick<Stranded, "name" | "uses">>) =>
  Object.fromEntries(stranded.map((entry) => [entry.name, entry.uses.map((use) => use.file.slice(root.length + 1))]))

test("definitions are what another file could use", () => {
  const names = (path: string, text: string) => [...definitions(path, text).keys()].sort()
  assert.deepEqual(
    names(
      "a.ts",
      "const local = 1\nexport const shown = 2\nfunction inner() {}\nexport { inner as outer }\n" +
        "export async function load() {}\n"
    ),
    ["load", "outer", "shown"]
  )
  assert.deepEqual(
    names("a.ts", "export interface Options {\n  readonly retries?: number\n  close(): void\n}\nif (ready) {\n}\n"),
    ["Options", "retries"]
  )
  assert.deepEqual(
    names("a.py", "def load(x):\n  pass\nclass Store:\n  def save(self):\n    pass\nLIMIT = 3\n"),
    ["LIMIT", "Store", "load", "save"]
  )
  assert.deepEqual(names("a.go", "func (s *Store) Save(x int) error {\nfunc Load() {\n"), ["Load", "Save"])
  assert.deepEqual(names("a.rs", "pub(crate) async fn load() {}\npub struct Store;\n"), ["Store", "load"])
  assert.deepEqual(names("a.sql", "CREATE TABLE IF NOT EXISTS orders (\n"), ["orders"])
  assert.deepEqual(names(".env.example", "API_HOST=x\n"), ["API_HOST"])
  assert.deepEqual(names("README.md", "def load():\n"), [])
})

const project = {
  "package.json": "{ \"name\": \"shop\" }",
  "src/price.ts": "export const priceOf = (sku: string) => sku.length\nexport const other = 1\n",
  "src/index.ts": "export { priceOf } from \"./price.ts\"\n",
  "src/cart.ts": "import { priceOf } from \"./price.ts\"\nexport const cart = [priceOf(\"a\"), priceOf(\"b\")]\n",
  "pages/shop.vibe": "import { priceOf } from \"shop\"\nconst shown = priceOf(\"c\")\n",
  "docs/pricing.md": "Call `priceOf` with a SKU.\n",
  "src/unrelated.ts": "// priceOf is elsewhere\nexport const priceOfAll = 3\n",
  "tools/local.py": "def tally():\n    return 1\n"
}

test("a rename that stopped at one file names every file it broke", async () => {
  const root = scratch("rename")
  write(root, project)
  const session = EditWithRadar.session(services, watch(root))
  const run = (path: string, oldString: string, newString: string, replaceAll = false) =>
    Effect.runPromise(session.edit({ path: join(root, path), oldString, newString, replaceAll }))

  const first = await run("src/price.ts", "priceOf", "costOf")
  assert.deepEqual(brief(root, first.stranded ?? []), { priceOf: ["pages/shop.vibe", "src/cart.ts", "src/index.ts"] })
  const cart = first.stranded![0]!.uses.find((use) => use.file.endsWith("cart.ts"))!
  assert.deepEqual({ line: cart.line, more: cart.more }, { line: 1, more: 1 })
  const mentions = first.stranded![0]!.mentions.map((file) => file.slice(root.length + 1))
  assert.deepEqual(mentions, ["docs/pricing.md", "src/unrelated.ts"])

  // Each later edit says what is left, and the last one says nothing.
  assert.deepEqual(brief(root, (await run("src/cart.ts", "priceOf", "costOf", true)).stranded ?? []), {
    priceOf: ["pages/shop.vibe", "src/index.ts"]
  })
  await run("src/index.ts", "priceOf", "costOf")
  await run("pages/shop.vibe", "priceOf", "costOf", true)
  await run("docs/pricing.md", "priceOf", "costOf")
  const last = await run("src/unrelated.ts", "// priceOf is elsewhere\n", "")
  assert.equal(last.stranded, undefined)
  assert.equal(last.unchecked, undefined)
})

test("the edit itself is std's own, refusals included", async () => {
  const left = scratch("left")
  const right = scratch("right")
  for (const root of [left, right]) write(root, project)
  const session = EditWithRadar.session(services, watch(right))
  const calls = [
    { oldString: "priceOf", newString: "costOf" },
    { oldString: "absent", newString: "x" },
    { startLine: 2, endLine: 2, newString: "export const other = 2" },
    { oldString: "x", newString: "y", startLine: 1, endLine: 1 }
  ]
  const outcome = (run: Fx<EditWithRadar.Output, Failed>) =>
    Effect.runPromise(
      Effect.match(run, { onSuccess: (value) => ({ value }), onFailure: (error) => ({ refused: error.code }) })
    )
  for (const call of calls) {
    const plain = await outcome(Edit.run({ path: join(left, "src/price.ts"), ...call }).pipe(Effect.provide(services)))
    const ours = await outcome(session.edit({ path: join(right, "src/price.ts"), ...call }))
    if ("value" in plain && "value" in ours) {
      const { stranded: _, ...rest } = ours.value
      assert.deepEqual({ ...rest, path: "" }, { ...plain.value, path: "" })
    } else assert.deepEqual(ours, plain)
  }
  const [plain, ours] = [left, right].map((root) => fs.readFileSync(join(root, "src/price.ts"), "utf8"))
  assert.equal(plain, ours)
})

test("edits that strand nothing say nothing", async () => {
  const root = scratch("quiet")
  write(root, project)
  const radar = watch(root)
  const after = async (path: string, before: string, now: string) =>
    brief(root, await Effect.runPromise(radar.after(join(root, path), before, now)))
  const price = project["src/price.ts"]
  assert.deepEqual(await after("src/price.ts", price, price.replace("sku.length", "sku.length + 1")), {}, "a new body")
  assert.deepEqual(await after("src/price.ts", price, `${price}export const added = 1\n`), {}, "an addition")
  assert.deepEqual(await after("src/price.ts", price, price.replace("other", "renamed")), {}, "a name nobody uses")
  assert.deepEqual(await after("src/cart.ts", project["src/cart.ts"], "export const cart = []\n"), {}, "a dropped use")
  assert.deepEqual(await after("tools/local.py", project["tools/local.py"], ""), {}, "a file nobody uses")
})

test("a name other files define for themselves is not theirs to fix", async () => {
  const root = scratch("shared-name")
  write(root, {
    "a/run.ts": "export const start = 1\n",
    "a/uses.ts": "import { start } from \"./run.ts\"\nconsole.log(start)\n",
    "b/run.ts": "export const start = 2\n",
    "b/uses.py": "print(start)\n",
    "c/own.ts": "export const start = 3\nconsole.log(start)\n"
  })
  const stranded = await Effect.runPromise(
    watch(root).after(join(root, "a/run.ts"), "export const start = 1\n", "export const begin = 1\n")
  )
  assert.deepEqual(brief(root, stranded), { start: ["a/uses.ts"] })
})

test("an import is followed to the file it names, through barrels and namespaces", async () => {
  const root = scratch("imports")
  const before = "export const start = 1\n" +
    "export interface Step {\n  readonly kind: string\n  readonly onlyHere: string\n}\n"
  write(root, {
    "pkg/package.json": "{ \"name\": \"@test/pkg\" }\n",
    "pkg/src/run.ts": before,
    "pkg/src/other.ts": "export const start = 2\nexport const Run = { start }\nexport const kind = 1\n",
    "pkg/src/index.ts": "export * from \"./run.ts\"\nexport * as Run from \"./run.ts\"\n" +
      "export { start as begin } from \"./other.ts\"\n",
    "app/barrel.ts": "import { start } from \"@test/pkg\"\nstart\n",
    "app/namespace.ts": "import { Run } from \"@test/pkg\"\nconst all = [...Run.start]\n",
    "app/whole.ts": "import * as Anything from \"../pkg/src/run.ts\"\nAnything.start\n",
    "app/other.ts": "import { start } from \"../pkg/src/other.ts\"\nstart\n",
    "app/shadow.ts": "import * as Run from \"../pkg/src/other.ts\"\nRun.start\n",
    "app/property.ts": "import { Run } from \"@test/pkg\"\nconst span = { start: 1 }\nspan.start\n",
    "app/member.ts": "export const read = (step: any) => [step.kind, step.onlyHere]\n"
  })
  const stranded = await Effect.runPromise(watch(root).after(join(root, "pkg/src/run.ts"), before, "export {}\n"))
  assert.deepEqual(brief(root, stranded), {
    kind: [],
    onlyHere: ["app/member.ts"],
    start: ["app/barrel.ts", "app/namespace.ts", "app/whole.ts"]
  })
  assert.equal(stranded.find((entry) => entry.name === "kind")!.unattributed, 2, "counted, never guessed at")
})

test("a deleted file strands its users", async () => {
  const root = scratch("deleted")
  write(root, project)
  const before = project["src/price.ts"]
  fs.unlinkSync(join(root, "src/price.ts"))
  const stranded = await Effect.runPromise(watch(root).after(join(root, "src/price.ts"), before, undefined))
  assert.deepEqual(brief(root, stranded), { priceOf: ["pages/shop.vibe", "src/cart.ts", "src/index.ts"] })
})

test("finds planted uses in nine languages and ignores the decoys", async () => {
  const root = join(scratch("planted"), "tree")
  const planted = generate(root, 1_500, 11)
  const radar = watch(root)
  let missed = 0
  let wrong = 0
  let users = 0
  for (const plant of planted) {
    const stranded = await Effect.runPromise(radar.after(plant.home, plant.before, plant.now))
    const said = new Set(stranded.flatMap((entry) => entry.all))
    users += plant.users.length
    missed += plant.users.filter((file) => !said.has(file)).length
    wrong += [...said].filter((file) => !plant.users.includes(file)).length
  }
  assert.ok(users > 60)
  assert.deepEqual({ missed, wrong }, { missed: 0, wrong: 0 })
})
