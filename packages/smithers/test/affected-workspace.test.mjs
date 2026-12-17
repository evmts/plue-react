import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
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
  // A literal relative glob names its files. A computed one could name any.
  assert.equal(open('import.meta.glob("./templates/*")'), false)
  assert.equal(open("import.meta.glob(patterns)"), true)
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

test("Effect traces changed declarations through helpers, aliases, barrels, namespace uses and re-exports", t => {
  const { write, files } = checkout(t)
  const root = "packages/effect"
  const src = root + "/src/"
  write(root + "/package.json", JSON.stringify({ name: "effect", exports: { ".": "./src/index.ts", "./*": "./src/*.ts" } }))
  const initial = "const helper = () => 1; export const read = () => helper(); export const save = () => 0"
  write(src + "store.ts", initial)
  write(src + "index.ts", 'export * as Store from "./store"')
  write(src + "api.ts", 'export {read as get} from "./store"')
  const inputs = {
    direct: 'import {read as get} from "effect/store"; get()',
    barrel: 'import {Store as S} from "effect"; S.read()',
    other: 'import {Store} from "effect"; Store.save()',
    reexport: 'import {get} from "effect/api"; get()',
    namespace: 'import * as api from "effect/store"; api["read"]()',
    computed: 'import * as api from "effect/store"; api[name]()',
    dynamic: 'import("effect/store")',
    side: 'import "effect/store"',
    types: 'import type {Store} from "effect"',
    opaque: 'import(x)'
  }
  const tests = Object.entries(inputs).map(([name, code]) => {
    const file = root + "/test/" + name + ".test.ts"
    write(file, code)
    return file
  })
  execFileSync("git", ["init", "-q"])
  execFileSync("git", ["add", "."])
  const base = execFileSync("git", ["write-tree"], { encoding: "utf8" }).trim()
  function plan(text) {
    write(src + "store.ts", text)
    return affectedFiles(files, tests, [src + "store.ts"], root, base).selected.map(f => f.split("/").pop().split(".")[0])
  }
  assert.deepEqual(plan(initial.replace("=> 1", "=> 2")), ["direct", "barrel", "reexport", "namespace", "computed", "dynamic", "side", "opaque"])
  assert.deepEqual(plan(initial.replace("=> 0", "=> 2")), ["other", "computed", "dynamic", "side", "opaque"])
  assert.deepEqual(plan(initial.replace("const save", "let save")), ["other", "computed", "dynamic", "side", "opaque"])
  assert.deepEqual(plan(initial + "; import './setup'"), Object.keys(inputs).filter(k => k !== "types"))
  assert.deepEqual(plan(initial + "; throw Error()"), Object.keys(inputs).filter(k => k !== "types"))
  assert.deepEqual(plan(initial + "\n// docs"), ["opaque"])
  assert.deepEqual(plan(initial + "\nconst broken ="), Object.keys(inputs).filter(k => k !== "types"))
  assert.deepEqual(affectedFiles(files, tests, ["tsconfig.json"], root, base).selected, tests)
})

test("Effect keeps the Vitest deadline unless the caller opts in", { skip: process.platform === "win32" }, t => {
  const { write } = checkout(t)
  const cli = fileURLToPath(new URL("../bin/affected/cli.mjs", import.meta.url))
  write("package.json", JSON.stringify({ scripts: { test: "vitest" }, smithers: { example: "effect" } }))
  write("pnpm-lock.yaml", "")
  write("packages/effect/package.json", '{"name":"effect"}')
  write("packages/effect/test/sample.test.ts", "")
  execFileSync("git", ["init", "-q"])
  execFileSync("git", ["add", "."])
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", "Test"])
  write("node_modules/.bin/vitest", '#!/bin/sh\necho "$@"\n')
  chmodSync("node_modules/.bin/vitest", 0o755)
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" })
  const defaults = run("check")
  assert.equal(defaults.status, 0, defaults.stderr)
  assert.doesNotMatch(defaults.stdout, /testTimeout/)
  for (const verb of ["affected", "check"]) {
    const call = run(verb, "--test-timeout", "30000")
    assert.equal(call.status, 0, call.stderr)
    assert.match(call.stdout, /--testTimeout=30000/)
  }
  for (const bad of ["0", "1.5", "abc", "2147483648"])
    assert.match(run("check", "--test-timeout", bad).stderr, /positive Vitest timeout/)
  assert.match(run("init", "--test-timeout", "30").stderr, /requires Effect affected or check/)
})
