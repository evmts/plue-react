// A small generated workspace where each test depends on something in a way
// that is easy to miss, and the edits that change it.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

const app = "apps/web/src/"
const test = (body, extra = "") => 'import { expect, test, vi } from "vitest"\n' + extra + 'test("holds", async () => {\n' + body + '\n})\n'
const hot = 40

function files() {
  const out = {
    "package.json": '{ "name": "adverse", "private": true, "type": "module" }\n',
    "pnpm-workspace.yaml": "packages:\n  - apps/*\n  - packages/*\n",
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "apps/web/package.json": '{ "name": "@adverse/web", "type": "module" }\n',
    "vitest.config.mjs": 'export default { test: { include: ["apps/web/src/**/*.test.ts"], globalSetup: ["./apps/web/test/global.mjs"], testTimeout: 10000 } }\n',
    "apps/web/test/global.mjs": 'import { value } from "./value.mjs"\nexport const setup = project => project.provide("value", value)\n',
    "apps/web/test/value.mjs": "export const value = 1\n",
    [app + "provided.test.ts"]: test('  expect(inject("value" as never)).toBe(1)', 'import { inject } from "vitest"\n'),
    [app + "site.ts"]: '// Report the line it was called on.\nexport const site = (): number => Number(/site\\.ts:(\\d+)/.exec(new Error("site").stack ?? "")?.[1])\n',
    [app + "site.test.ts"]: test('  expect(site()).toBe(2)', 'import { site } from "./site"\n'),
    [app + "formatter.test.ts"]: test('  const kept = Error.prepareStackTrace\n  Error.prepareStackTrace = (e, sites) => kept ? kept(e, sites) : String(e)\n  try { expect(new Error("x").stack).toContain("x") } finally { Error.prepareStackTrace = kept }'),
    [app + "pages/a.ts"]: "export default 1\n",
    [app + "pages/b.ts"]: "export default 2\n",
    [app + "pages.ts"]: 'const all = import.meta.glob("./pages/*.ts", { eager: true })\nexport const pages = (): number => Object.keys(all).length\n',
    [app + "pages.test.ts"]: test('  expect(pages()).toBe(2)', 'import { pages } from "./pages"\n'),
    [app + "memo.ts"]: 'const cache = new Map<string, number>()\nexport function size(key: string): number {\n  if (!cache.has(key)) cache.set(key, key.length)\n  return cache.get(key)!\n}\n',
    [app + "memo.test.ts"]: test('  expect([size("ab"), size("ab"), size("abc")]).toEqual([2, 2, 3])', 'import { size } from "./memo"\n'),
    [app + "surface.test.ts"]: test('  expect(Object.keys(api).sort()).toEqual(["clamp", "greet"])', 'import * as api from "./index"\n'),
    // Third-party code that opens files by name.
    "node_modules/fixture-kit/package.json": '{ "name": "fixture-kit", "type": "module", "exports": "./index.js" }\n',
    "node_modules/fixture-kit/index.js": 'import { existsSync, readdirSync, readFileSync } from "node:fs"\nimport { join } from "node:path"\n' +
      'const at = (...p) => join(process.cwd(), "apps/web/src", ...p)\n' +
      'export const load = name => JSON.parse(readFileSync(at("locales", name + ".json"), "utf8"))\n' +
      'export const names = dir => readdirSync(at(dir)).sort()\n' +
      'export const optional = name => existsSync(at(name)) ? JSON.parse(readFileSync(at(name), "utf8")) : {}\n',
    [app + "snap.test.ts"]: test('  expect({ size: 1 }).toMatchSnapshot()'),
    [app + "__snapshots__/snap.test.ts.snap"]: '// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\n\nexports[`holds 1`] = `\n{\n  "size": 1,\n}\n`;\n',
    [app + "remote.ts"]: "export const remote = (): number => 1\n",
    [app + "remote.test.ts"]: test('  expect(remote()).toBeUndefined()', 'import { remote } from "./remote"\nvi.mock("./remote")\n'),
    [app + "db.test.ts"]: test('  let failed = false\n  try { new DatabaseSync(join(process.cwd(), "apps/web/src/kept.db"), { readOnly: true }).prepare("select 1 from sqlite_schema").get() } catch { failed = true }\n  expect(failed).toBe(false)',
      'import { createRequire } from "node:module"\nimport { join } from "node:path"\nconst { DatabaseSync } = createRequire(import.meta.url)("node:sqlite")\n'),
    [app + "kept.db"]: "",
    // Another workspace package, reached through its link in node_modules.
    "packages/data/package.json": '{ "name": "@adverse/data", "type": "module" }\n',
    "packages/data/src/table.json": '{ "rows": 2 }\n',
    [app + "linked.test.ts"]: test('  expect(JSON.parse(readFileSync(join(process.cwd(), "node_modules/@adverse", "data/src/table.json"), "utf8")).rows).toBe(2)',
      'import { readFileSync } from "node:fs"\nimport { join } from "node:path"\n'),
    [app + "locales/de.json"]: '{ "hello": "hallo" }\n',
    [app + "locale.test.ts"]: test('  expect(load("de").hello).toBe("hallo")', 'import { load } from "fixture-kit"\n'),
    [app + "routes/a.json"]: "{}\n",
    [app + "routes/b.json"]: "{}\n",
    [app + "routes.test.ts"]: test('  expect(names("routes")).toEqual(["a.json", "b.json"])', 'import { names } from "fixture-kit"\n'),
    [app + "override.test.ts"]: test('  expect(optional("override.json")).toEqual({})', 'import { optional } from "fixture-kit"\n'),
    [app + "region.ts"]: 'export const region = () => process.env.DEMO_REGION ?? "eu"\n',
    [app + "region.test.ts"]: test('  expect(region()).toBe("eu")', 'import { region } from "./region"\n'),
    [app + "price.ts"]: 'export const price = (n: number): string => n.toFixed(2)\nexport const other = () => 1\n',
    [app + "price.test.ts"]: test('  expect(price.toString()).toContain("toFixed(2)")', 'import { price } from "./price"\n'),
    [app + "registry.ts"]: 'const items: string[] = []\nexport function register(name: string) { items.push(name) }\nexport function list() { return items }\n',
    [app + "plugin.ts"]: 'import { register } from "./registry"\nregister("alpha")\n',
    [app + "registry.test.ts"]: test('  expect(list()).toEqual(["alpha"])', 'import "./plugin"\nimport { list } from "./registry"\n'),
    [app + "child.mjs"]: 'console.log("child")\n',
    [app + "child.test.ts"]: test('  expect(execFileSync(process.execPath, [fileURLToPath(new URL("./child.mjs", import.meta.url))]).toString()).toBe("child\\n")',
      'import { execFileSync } from "node:child_process"\nimport { fileURLToPath } from "node:url"\n'),
    [app + "greet.ts"]: 'export function greet(name: string, mark = "!"): string { return "Hello " + name + mark }\n',
    [app + "greet.test.ts"]: test('  expect(greet("Ann")).toBe("Hello Ann!")', 'import { greet } from "./greet"\n'),
    [app + "greet-explicit.test.ts"]: test('  expect(greet("Ann", "?")).toBe("Hello Ann?")', 'import { greet } from "./greet"\n'),
    [app + "rates.ts"]: 'const rates: Record<string, number> = { usd: 2, eur: 3 }\nexport function convert(n: number, to: string): number { return n * (rates[to] ?? 1) }\n',
    [app + "usd.test.ts"]: test('  expect(convert(2, "usd")).toBe(4)', 'import { convert } from "./rates"\n'),
    [app + "eur.test.ts"]: test('  expect(convert(2, "eur")).toBe(6)', 'import { convert } from "./rates"\n'),
    [app + "cart.ts"]: 'export class Cart {\n  lines: number[] = []\n  add(n: number) { this.lines.push(n); return this }\n  get total() { return this.lines.reduce((a, b) => a + b, 0) }\n  count() { return this.lines.length }\n}\n',
    [app + "total.test.ts"]: test('  expect(new Cart().add(1).add(2).total).toBe(3)', 'import { Cart } from "./cart"\n'),
    [app + "count.test.ts"]: test('  expect(new Cart().add(1).add(2).count()).toBe(2)', 'import { Cart } from "./cart"\n'),
    [app + "clock.ts"]: 'export function hour(): number { return new Date().getHours() }\nexport function pad(n: number): string { return String(n).padStart(2, "0") }\n',
    [app + "banner.ts"]: 'import { hour, pad } from "./clock"\nexport function banner(): string { return pad(hour()) + ":00" }\n',
    [app + "banner.test.ts"]: test('  expect(banner()).toBe("07:00")', 'import { banner } from "./banner"\nvi.mock("./clock", async original => ({ ...await original<typeof import("./clock")>(), hour: () => 7 }))\n'),
    [app + "lazy/one.ts"]: 'export default 1\n',
    [app + "lazy.ts"]: 'export const lazy = async (name: string) => (await import(`./lazy/${name}.ts`)).default as number\n',
    [app + "lazy.test.ts"]: test('  expect(await lazy("one")).toBe(1)', 'import { lazy } from "./lazy"\n'),
    [app + "shape.ts"]: 'export const sides = 4\n',
    [app + "shape.test.ts"]: test('  expect(sides).toBe(4)', 'import { sides } from "./shape"\n'),
    [app + "defaults.ts"]: 'export const defaults = { width: 10, height: 5 }\nexport function area(w: number): number { return w * 5 + defaults.width * 0 }\n',
    [app + "defaults.test.ts"]: test('  defaults.height = 7\n  expect(area(2)).toBe(10)\n  defaults.height = 5', 'import { area, defaults } from "./defaults"\n'),
    [app + "same.ts"]: 'export function same(list: number[]): number[] { return list }\n',
    [app + "same.test.ts"]: test('  const list = [1]\n  expect(same(list)).toBe(list)', 'import { same } from "./same"\n'),
    [app + "parse.ts"]: 'export function port(text: string): number {\n  const n = Number(text)\n  if (!Number.isInteger(n)) throw new RangeError("Bad port " + text)\n  return n\n}\n',
    [app + "parse.test.ts"]: test('  expect(port("80")).toBe(80)\n  expect(() => port("x")).toThrow("Bad port x")', 'import { port } from "./parse"\n'),
    [app + "parse-ok.test.ts"]: test('  expect(port("81")).toBe(81)', 'import { port } from "./parse"\n'),
    [app + "unused.ts"]: 'export const unused = 1\n',
    [app + "clamp.ts"]: '// Keep a value inside a range.\nexport function clamp(n: number, lo: number, hi: number): number {\n  return n < lo ? lo : n > hi ? hi : n\n}\n',
    [app + "index.ts"]: 'export * from "./clamp"\nexport { greet } from "./greet"\n'
  }
  // One helper that every widget uses. Only one of them goes past its edge.
  for (let i = 0; i < hot; i++) {
    out[app + "widget" + i + ".ts"] = 'import { clamp } from "./index"\nexport const widget = (n: number): number => clamp(n + ' + i + ", 0, 100)\n"
    out[app + "widget" + i + ".test.ts"] = test("  expect(widget(" + (i < 2 ? 100 : 1) + ")).toBe(" + (i < 2 ? 100 : i + 1) + ")", 'import { widget } from "./widget' + i + '"\n')
  }
  return out
}

const swap = (path, from, to) => all => {
  if (!all[app + path].includes(from)) throw Error("No such text in " + path)
  return { ...all, [app + path]: all[app + path].replace(from, to) }
}
const add = (path, text) => all => ({ ...all, [app + path]: text })
const drop = path => all => { const { [app + path]: _gone, ...rest } = all; return rest }

// `breaks` names the tests that really fail. adverse-run.mjs verifies it by
// running everything; the test suite then relies on it.
export const scenarios = {
  "nothing changed": { edit: x => x },
  "third-party code reads a changed JSON file": { breaks: ["locale"], edit: swap("locales/de.json", "hallo", "moin") },
  "a data file of a linked package changes": { breaks: ["linked"], edit: all => ({ ...all, "packages/data/src/table.json": '{ "rows": 3 }\n' }) },
  "a stored snapshot changes": { breaks: ["snap"], edit: swap("__snapshots__/snap.test.ts.snap", '"size": 1', '"size": 2') },
  "a manual mock is added": { breaks: ["remote"], edit: add("__mocks__/remote.ts", "export const remote = () => 5\n") },
  "a database file changes": { breaks: ["db"], edit: add("kept.db", "not a database, only text that is long enough to be read as a header by the engine, which it refuses to open") },
  "a file is added to a listed directory": { breaks: ["routes"], edit: add("routes/c.json", "{}\n") },
  "a missing optional file appears": { breaks: ["override"], edit: add("override.json", '{ "on": true }\n') },
  "a new file wins an import without an extension": { breaks: ["shape"], edit: add("shape.js", "export const sides = 5\n") },
  "an environment variable changes": { breaks: ["region"], edit: x => x, env: { DEMO_REGION: "us" } },
  "a test reads a function's source": { breaks: ["price"], edit: swap("price.ts", "n.toFixed(2)", "n.toFixed( 1 + 1 )") },
  "a side-effect module changes": { breaks: ["registry"], edit: swap("plugin.ts", "alpha", "beta") },
  "shared state behind another function changes": { breaks: ["registry"], edit: swap("registry.ts", "items.push(name)", "items.unshift(name, name)") },
  "a child process script changes": { breaks: ["child"], edit: swap("child.mjs", '"child"', '"changed"') },
  "a default argument changes": { breaks: ["greet"], edit: swap("greet.ts", 'mark = "!"', 'mark = "."') },
  "one row of a table changes": { breaks: ["eur"], edit: swap("rates.ts", "eur: 3", "eur: 4") },
  "a class getter changes": { breaks: ["total"], edit: swap("cart.ts", "a + b, 0", "a + b, 1") },
  "a function beside a mocked one changes": { breaks: ["banner"], edit: swap("clock.ts", 'padStart(2, "0")', 'padStart(3, "0")') },
  "a module imported by a computed path changes": { breaks: ["lazy"], edit: swap("lazy/one.ts", "default 1", "default 2") },
  "a test changed a constant while it ran": { breaks: ["defaults"], edit: swap("defaults.ts", "w * 5 +", "w * defaults.height +") },
  "a result becomes a copy": { breaks: ["same"], edit: swap("same.ts", "return list", "return [...list]") },
  "an error message changes": { breaks: ["parse"], edit: swap("parse.ts", "Bad port ", "Invalid port ") },
  "a hot helper breaks at one edge": { breaks: ["widget1"], edit: swap("clamp.ts", "n > hi ? hi : n", "n > hi ? hi - 1 : n") },
  "a hot helper is rewritten, same behaviour": { edit: swap("clamp.ts", "return n < lo ? lo : n > hi ? hi : n", "return Math.min(Math.max(n, lo), hi)") },
  "a comment in a hot helper changes": { edit: swap("clamp.ts", "Keep a value", "Hold a value") },
  "a function is added to a hot module": { breaks: ["surface"], edit: swap("clamp.ts", "// Keep", "export function sign(n: number): number { return n < 0 ? -1 : 1 }\n// Keep") },
  "a line is added above code that reads its own line": { breaks: ["site"], edit: swap("site.ts", "// Report", "// Note.\n// Report") },
  "a file is added to an import glob": { breaks: ["pages"], edit: add("pages/c.ts", "export default 3\n") },
  "an import of the global setup changes": { breaks: ["provided"], edit: all => ({ ...all, "apps/web/test/value.mjs": "export const value = 2\n" }) },
  "a memoised function changes": { breaks: ["memo"], edit: swap("memo.ts", "key.length", "key.length + cache.size") },
  "an unused file is deleted": { edit: drop("unused.ts") },
  "a constant and the function beside it change": { edit: swap("rates.ts", "usd: 2, eur: 3 }", "usd: 4, eur: 6 }") , then: swap("rates.ts", "n * (rates[to] ?? 1)", "n * (rates[to] ?? 2) / 2") }
}

export function generate(dir, { edit = x => x, then = x => x } = {}, vitest) {
  const all = then(edit(files()))
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  mkdirSync(join(dir, "node_modules/@adverse"), { recursive: true })
  symlinkSync("../../packages/data", join(dir, "node_modules/@adverse/data"), "dir")
  if (vitest) symlinkSync(vitest, join(dir, "node_modules/vitest"), "dir")
}
