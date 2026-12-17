import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import { buildGraph, scan, select } from "./impact-graph.mjs";
import { explain, impacted } from "./impact.mjs";

const created = [];
afterAll(() => created.forEach(dir => rmSync(dir, { recursive: true, force: true })));

// A workspace on disk. `pick` answers which tests a change selects and `why`
// gives the whole selection. Paths are relative to the workspace root.
function workspace(files, { tests, root = "packages/app", packages = {}, shared = [], buildExcludes = [root + "/tests"] } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "smithers-impact-"));
  created.push(cwd);
  const write = (path, text = "") => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  };
  for (const [path, text] of Object.entries(files)) write(path, text);
  const known = new Map(Object.entries(packages).map(([name, [dir, ...deps]]) => [name, { name, dir, deps }]));
  const outputs = [...known.values()].map(pkg => [pkg.dir + "/dist", pkg.name]);
  tests ??= Object.keys(files).filter(path => path.endsWith(".test.ts"));
  const why = changed => select(buildGraph(ts, [...tests, ...shared], { cwd, root, workspace: known, outputs }), tests, changed,
    { cwd, root, workspace: known, buildExcludes, shared });
  return { cwd, write, why, pick: (...changed) => why(changed).selected, remove: path => rmSync(join(cwd, path)) };
}
const t = name => "packages/app/tests/" + name + ".test.ts";
const app = { "@x/app": ["packages/app", "@x/core"], "@x/core": ["packages/core", "@x/base"], "@x/base": ["packages/base"], "@x/cli": ["packages/cli", "@x/app"] };

test("path aliases, an extended tsconfig, index files, .js specifiers, JSON and query suffixes resolve to source files", () => {
  const { pick, why } = workspace({
    "tsconfig.base.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["packages/app/src/lib/*"], "#data": ["packages/app/src/data.json"] } } }),
    "packages/app/tsconfig.json": '{ "extends": "../../tsconfig.base.json", /* comments are JSONC */ "include": ["src/**/*"] }',
    "packages/app/src/lib/math/index.ts": 'export * from "./add.js";',
    "packages/app/src/lib/math/add.ts": 'import config from "#data"; export const add = (a: number) => a + config.one;',
    "packages/app/src/data.json": '{ "one": 1 }',
    "packages/app/src/fresh.ts": "export const fresh = 1;",
    [t("alias")]: 'import { add } from "@lib/math";',
    [t("query")]: 'const first = await import("../src/fresh.ts?first"); const second = await import(`../src/fresh.ts?n=${Date.now()}`);',
    [t("plain")]: "export {};",
  });
  expect(pick("packages/app/src/lib/math/add.ts")).toEqual([t("alias")]);
  expect(pick("packages/app/src/data.json")).toEqual([t("alias")]);
  expect(pick("packages/app/src/fresh.ts")).toEqual([t("query")]);
  // Both files of the chain decide what "@lib/math" means for every module under them.
  expect(pick("tsconfig.base.json")).toEqual([t("alias"), t("query"), t("plain")]);
  expect(why(["packages/app/tsconfig.json"]).reasons.get(t("plain"))).toEqual(["configured by packages/app/tsconfig.json"]);
});

test("transitive imports through barrels, cycles, type-only edges, require and a declaration with its JavaScript", () => {
  const { pick } = workspace({
    "packages/app/src/index.ts": 'export * from "./a"; export type { Leaf } from "./leaf";',
    "packages/app/src/a.ts": 'import "./b"; export const a = 1;',
    "packages/app/src/b.ts": 'import "./a"; import "./c";',
    "packages/app/src/c.ts": 'const legacy = require("./legacy"); export {};',
    "packages/app/src/legacy.d.ts": "export const legacy: number;",
    "packages/app/src/legacy.js": 'module.exports = require("./deep.cjs");',
    "packages/app/src/deep.cjs": "module.exports = 1;",
    "packages/app/src/leaf.ts": "export type Leaf = string;",
    [t("barrel")]: 'import { a } from "../src/index";',
    [t("types")]: 'let leaf: import("../src/leaf").Leaf; type Lazy = Promise<typeof import("../src/a")>;',
    [t("none")]: 'import { expect } from "bun:test"; import { join } from "node:path";',
  });
  expect(pick("packages/app/src/deep.cjs")).toEqual([t("barrel"), t("types")]);
  expect(pick("packages/app/src/legacy.d.ts")).toEqual([t("barrel"), t("types")]);
  expect(pick("packages/app/src/leaf.ts")).toEqual([t("barrel"), t("types")]);
  expect(pick("packages/app/src/index.ts")).toEqual([t("barrel")]);
});

test("a changed test reaches the tests that import it or read it, and no others", () => {
  const { pick, why } = workspace({
    "packages/app/tests/support/shared.ts": "export const shared = 1;",
    [t("base")]: 'import "./support/shared"; export const cases = [];',
    [t("extends")]: 'import { cases } from "./base.test";',
    [t("alone")]: "export {};",
    [t("reader")]: 'import { readdirSync } from "node:fs"; readdirSync(import.meta.dir);',
    [t("loader")]: "const name = process.env.MODULE; await import(name);",
    "packages/app/src/unrelated.ts": "export {};",
    [t("unrelated")]: 'import "../src/unrelated";',
  });
  // The old shortcut returned only the changed file and missed its importer and the directory reader.
  expect(pick(t("base"))).toEqual([t("base"), t("extends"), t("reader"), t("loader")]);
  expect(pick(t("alone"))).toEqual([t("alone"), t("reader"), t("loader")]);
  // Computed imports can load tests too.
  expect(pick("packages/app/tests/support/shared.ts")).toEqual([t("base"), t("extends"), t("reader"), t("loader")]);
  expect(pick("packages/app/src/unrelated.ts")).toEqual([t("loader"), t("unrelated")]);
  expect(why([t("alone")]).reasons.get(t("reader"))).toEqual(["names " + t("alone")]);
});

test("lockfiles, runner settings, snapshots and unknown root files select everything; documents select only open tests", () => {
  const { pick, why, write } = workspace({
    "package.json": "{}", "bun.lock": "", "bunfig.toml": 'preload = ["./setup/preload.ts"]', ".changeset/note.md": "",
    "setup/preload.ts": 'import "./globals";', "setup/globals.ts": "export {};",
    "packages/app/package.json": "{}", "packages/app/README.md": "", "packages/app/.env.test": "",
    "packages/app/tests/__snapshots__/plain.test.ts.snap": "",
    "packages/app/src/orphan.ts": "export {};",
    [t("plain")]: "export {};",
    [t("bundler")]: 'import { build } from "esbuild"; import type { Plugin } from "typescript";',
    "packages/cli/src/main.ts": "export {};",
  }, { packages: app, shared: ["setup/preload.ts"] });
  const all = [t("plain"), t("bundler")];
  for (const path of ["bun.lock", "package.json", "bunfig.toml", "scripts/release.sh", "setup/globals.ts", "packages/app/package.json",
    "packages/app/.env.test", "packages/app/tests/__snapshots__/plain.test.ts.snap", "packages/app/src/removed.ts", "/elsewhere/file.ts"]) {
    expect([path, pick(path)]).toEqual([path, all]);
  }
  expect(why(["packages/app/src/removed.ts"]).full).toBe("packages/app/src/removed.ts (deleted) is read by no test import");
  expect(why(["setup/globals.ts"]).full).toBe("setup/globals.ts is shared by every test");
  // Nothing loads these, so only the test that can read anything runs.
  for (const path of [".changeset/note.md", "README.md", "docs/guide.md", ".github/workflows/ci.yml", "packages/app/README.md",
    "packages/cli/src/main.ts", "packages/app/src/orphan.ts"]) {
    expect([path, pick(path)]).toEqual([path, [t("bundler")]]);
  }
  expect(pick()).toEqual([]);
  // A new test file is its own evidence.
  write(t("added"), "export {};");
  expect(pick(t("plain"))).toEqual([t("plain"), t("bundler")]);
});

test("a deleted or added file selects the modules whose specifiers it can satisfy", () => {
  const { pick, write, remove } = workspace({
    "packages/app/src/kept.ts": "export {};",
    "packages/app/src/gone.ts": "export {};",
    "packages/app/src/dir/index.ts": "export {};",
    [t("gone")]: 'import "../src/gone";',
    [t("dir")]: 'import "../src/dir";',
    [t("kept")]: 'import "../src/kept";',
  });
  remove("packages/app/src/gone.ts");
  // The import no longer resolves, so the importer is open as well as named by the deleted path.
  expect(pick("packages/app/src/gone.ts")).toEqual([t("gone")]);
  expect(pick("packages/app/src/kept.ts")).toEqual([t("gone"), t("kept")]);
  // A new sibling now wins over the directory index for the same specifier.
  write("packages/app/src/dir.ts", "export {};");
  write("packages/app/src/gone.ts", "export {};");
  expect(pick("packages/app/src/dir/index.ts")).toEqual([t("dir")]);
  remove("packages/app/src/dir.ts");
  expect(pick("packages/app/src/dir.ts")).toEqual([t("dir")]);
  expect(pick("packages/app/src/dir.test.ts", "packages/app/src/kept.ts")).toEqual([t("gone"), t("dir"), t("kept")]);
});

test("workspace packages are dependencies by name, by built output and through their own dependencies", () => {
  const { pick, why } = workspace({
    "packages/app/src/index.ts": 'import "@x/core";',
    "packages/app/src/local.ts": "export {};",
    "packages/core/src/index.ts": "export {};", "packages/core/tests/core.test.ts": "",
    "packages/base/src/index.ts": "export {};", "packages/base/README.md": "",
    "packages/cli/src/index.ts": "export {};",
    "packages/core/src/test-support/fake.ts": 'import "@x/base"; export {};',
    [t("source")]: 'import "../src/index";',
    [t("built")]: 'import { existsSync } from "node:fs"; import { resolve } from "node:path"; existsSync(resolve(import.meta.dir, "../dist/index.mjs"));',
    [t("package")]: 'import "@x/app/subpath";',
    [t("support")]: 'import "../../core/src/test-support/fake";',
    [t("local")]: 'import "../src/local";',
  }, { packages: app, tests: ["source", "built", "package", "support", "local"].map(t) });
  // Bun loads a dependency's build, so any of its files can matter, and so can its dependencies' files.
  expect(pick("packages/core/src/index.ts")).toEqual([t("source"), t("built"), t("package")]);
  expect(pick("packages/base/src/index.ts")).toEqual([t("source"), t("built"), t("package"), t("support")]);
  expect(pick("packages/core/src/test-support/fake.ts")).toEqual([t("source"), t("built"), t("package"), t("support")]);
  expect(pick("packages/cli/src/index.ts")).toEqual([]);
  // The package's own build reads src, never tests.
  expect(pick("packages/app/src/local.ts")).toEqual([t("built"), t("package"), t("local")]);
  expect(pick(t("local"))).toEqual([t("local")]);
  expect(why(["packages/base/src/index.ts"]).reasons.get(t("built"))).toEqual(["builds on @x/base (packages/base/src/index.ts)"]);
});

test("files named from import.meta are read exactly, by directory or by prefix", () => {
  const { pick } = workspace({
    "packages/core/fixtures/vector.json": "{}", "packages/core/fixtures/other.json": "{}",
    "packages/app/tests/fixtures/a/one.txt": "", "packages/app/tests/fixtures/b/two.txt": "",
    "packages/app/tests/fixtures/child.ts": 'import "../../src/child-only";', "packages/app/src/child-only.ts": "export {};",
    "packages/app/tests/support/paths.ts": 'import { resolve } from "node:path"; export const fixtures = resolve(import.meta.dir, "../fixtures/b");',
    "packages/app/data/table.csv": "",
    [t("url")]: 'import { readFileSync } from "node:fs"; readFileSync(new URL("../../core/fixtures/vector.json", import.meta.url));',
    [t("prefix")]: 'const format = "a"; Bun.file(new URL(`./fixtures/${format}/one.txt`, import.meta.url));',
    [t("helper")]: `import { join, resolve } from "node:path"; import { readFileSync } from "node:fs";
      const root = resolve(import.meta.dir, "fixtures/a");
      function built(file: string) { const path = join(root, file); if (!path) throw Error(); return path; }
      readFileSync(built("one.txt"));`,
    [t("exported")]: 'import { fixtures } from "./support/paths"; console.log(fixtures);',
    [t("spawn")]: 'import { resolve } from "node:path"; Bun.spawn([process.execPath, resolve(import.meta.dir, "fixtures/child.ts"), "flag"], { cwd: resolve(import.meta.dir, "../../..") });',
    [t("cwd")]: 'import { readFileSync } from "node:fs"; readFileSync("data/table.csv");',
    [t("types")]: 'import type { ChildProcess } from "node:child_process"; let server: Bun.Server<undefined>; Bun.serve({ fetch() { return new Response(""); } });',
  }, { packages: app });
  expect(pick("packages/core/fixtures/vector.json")).toEqual([t("url")]);
  expect(pick("packages/core/fixtures/other.json")).toEqual([]);
  expect(pick("packages/app/tests/fixtures/a/one.txt")).toEqual([t("prefix"), t("helper")]);
  // The computed segment of the template could as well be "b".
  expect(pick("packages/app/tests/fixtures/b/two.txt")).toEqual([t("prefix"), t("exported")]);
  expect(pick("packages/app/data/table.csv")).toEqual([t("cwd")]);
  // The spawned script is a module of the test: its imports are the test's imports.
  expect(pick("packages/app/src/child-only.ts")).toEqual([t("spawn")]);
  expect(pick("packages/app/tests/fixtures/child.ts")).toEqual([t("prefix"), t("spawn")]);
});

test("anything that can leave what it names is open", () => {
  const open = source => scan(ts, "/repo/tests/x.test.ts", source);
  const reads = source => open(source).reads;
  expect(reads('import { spawnSync } from "node:child_process";')).toEqual([]);
  const { pick } = workspace({
    "packages/app/src/any.ts": "export {};",
    [t("process")]: 'import { execFileSync } from "node:child_process";',
    [t("command")]: 'Bun.spawn(["cargo", "run"]);',
    [t("script")]: 'Bun.spawn(["bun", "run", "build"]);',
    [t("climb")]: 'import { join } from "node:path"; export const up = (dir: string) => join(dir, "..", "src");',
    [t("stray")]: 'const here = import.meta.dir; const parts = [here, "../src"];',
    [t("glob")]: 'const all = import.meta.glob("./*.ts");',
    [t("cwd")]: "const where = process.cwd();",
    [t("url")]: "const name = process.env.NAME; new URL(name, import.meta.url);",
    [t("missing")]: 'import "../src/generated";',
    [t("computed")]: 'import { readFileSync } from "node:fs"; readFileSync(process.env.FILE);',
    [t("closed")]: 'jest.mock("../src/virtual");',
  });
  expect(pick("packages/app/src/any.ts")).toEqual(["process", "command", "script", "climb", "stray", "glob", "cwd", "url", "missing", "computed"].map(t));
  // A literal `..` after a known directory is followed, not feared.
  const climbed = open('import { readFileSync } from "node:fs"; const dir = import.meta.dir; readFileSync(`${dir}/../secret`);');
  expect([climbed.reads, climbed.paths]).toEqual([[], [{ path: "/repo/secret", exact: true }]]);
  expect(open("import(`./locale/${name}.ts`)").loads).toEqual(["computed import()"]);
  expect(open('import { createRequire } from "node:module"; const load = createRequire(import.meta.url); load(name);').loads).toEqual(["computed require()"]);
});

test("computed readers and imports with unseen children stay selected", () => {
  const { pick } = workspace({
    [t("fs")]: 'import * as fs from "node:fs"; await fs.promises.readFile(process.env.INPUT);',
    [t("prefix")]: 'await import(new URL(`../src/plugins/${name}.ts`, import.meta.url).href);',
    [t("climb")]: 'new URL(`../src/plugins/${name}/../../x`, import.meta.url);',
    [t("runtime")]: 'const hasBun = typeof Bun !== "undefined";',
  });
  expect(pick(".changeset/note.md")).toEqual([t("fs"), t("prefix"), t("climb")]);
});

test("the public entry keeps its contract and fails toward every test", async () => {
  const { cwd, write } = workspace({ "src/value.ts": "export {};", "tests/a.test.ts": 'import "../src/value";', "tests/b.test.ts": "" });
  const tests = [cwd + "/tests/a.test.ts", cwd + "/tests/b.test.ts"];
  expect(await impacted(tests, [cwd + "/src/value.ts"], cwd)).toEqual([tests[0]]);
  expect(await impacted(tests, [], cwd)).toEqual([]);
  expect(await impacted(tests, ["bun.lock"], cwd)).toEqual(tests);
  write("tests/broken.test.ts", "import {");
  expect((await explain([...tests, cwd + "/tests/broken.test.ts"], [cwd + "/src/value.ts"], cwd)).selected).toEqual([tests[0], cwd + "/tests/broken.test.ts"]);
  const failed = await explain(tests, [42], cwd);
  expect(failed.selected).toEqual(tests);
  expect(failed.full).toStartWith("impact analysis failed");
});
