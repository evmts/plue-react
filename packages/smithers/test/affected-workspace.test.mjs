import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { affectedFiles, syntax } from "../bin/affected/workspace.mjs"

function checkout(t) {
  const cwd = process.cwd()
  const dir = mkdtempSync(join(tmpdir(), "smithers-affected-"))
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }) })
  process.chdir(dir)
  const files = new Set()
  const write = (path, contents) => {
    files.add(path)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, contents)
  }
  return { files, write }
}

test("namespace exports track named importers without losing wildcards or side effects", t => {
  const { write, files } = checkout(t)
  const root = "packages/effect"
  write(root + "/package.json", JSON.stringify({ name: "effect", exports: { ".": "./src/index.ts" } }))
  write(root + "/src/index.ts", 'export * as A from "./a"; export * as B from "./b"; import "./setup"')
  for (const name of ["a", "b", "setup"]) write(root + "/src/" + name + ".ts", "export const x = 1")
  const tests = ["a", "b", "both"].map(name => root + "/test/" + name + ".test.ts")
  write(tests[0], 'import { A as Api } from "effect"')
  write(tests[1], 'import { B } from "effect"')
  write(tests[2], 'import * as E from "effect"')
  const plan = file => affectedFiles(files, tests, [root + "/src/" + file + ".ts"], root)
  assert.deepEqual(plan("a").selected, [tests[0], tests[2]])
  assert.deepEqual(plan("b").selected, [tests[1], tests[2]])
  assert.equal(plan("a").parsed, 0)
  assert.deepEqual(plan("setup").selected, tests)
  assert.deepEqual(plan("index").selected, tests)
  write(tests[0], 'import { B } from "effect"')
  assert.deepEqual(plan("a").selected, [tests[2]])
  assert.deepEqual(plan("deleted").selected, tests)
})

test("real file reads and opaque imports stay open while virtual file APIs stay local", () => {
  const open = text => syntax("input.ts", text).open
  assert.equal(open('import { readFile as read } from "node:fs/promises"; read(file)'), true)
  assert.equal(open('import * as fs from "node:fs"; fs.readFileSync(file)'), true)
  assert.equal(open("import(unknown)"), true)
  assert.equal(open("diskImage.readFile(path)"), false)
  assert.equal(open('import.meta.glob("./templates/*")'), true)
  assert.equal(open('import.meta.glob("../node_modules/lib/examples/*")'), false)
  assert.equal(open('import("./file" as string)'), false)
})

test("aliases, workspace package exports and transitive dependencies reach web tests", t => {
  const { write, files } = checkout(t)
  write("packages/shared/package.json", JSON.stringify({ name: "@app/shared", exports: { "./lib": "./src/lib.ts" } }))
  write("packages/shared/src/lib.ts", "export const a = 1")
  write("apps/web/src/x.ts", 'import "@app/shared/lib"')
  const tests = ["apps/web/src/x.test.ts", "apps/web/src/y.test.ts"]
  write(tests[0], 'import "~/x"')
  write(tests[1], 'import "vitest"')
  const select = file => affectedFiles(files, tests, [file], "apps/web").selected
  assert.deepEqual(select("packages/shared/src/lib.ts"), [tests[0]])
  assert.deepEqual(select(tests[1]), [tests[1]])
  assert.deepEqual(select("pnpm-lock.yaml"), tests)
  assert.deepEqual(select("README.md"), [])
})

test("unsupported and unpinned projects cannot rewrite the manifest or run prepare", t => {
  const { write } = checkout(t)
  const cli = fileURLToPath(new URL("../bin/affected/cli.mjs", import.meta.url))
  const manifest = JSON.stringify({ scripts: { prepare: "exit 12" } }, null, 2)
  write("package.json", manifest)
  write("pnpm-lock.yaml", "")
  const result = spawnSync(process.execPath, [cli, "init", "--write"], { encoding: "utf8" })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /No supported pnpm example/)
  assert.equal(readFileSync("package.json", "utf8"), manifest)
  assert.match(execFileSync(process.execPath, [cli, "--help"], { encoding: "utf8" }), /affected/)
})
