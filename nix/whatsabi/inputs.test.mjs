import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { digest, fingerprint, settings } from "../../packages/smithers/bin/affected/inputs.mjs"

function checkout(t) {
  const cwd = process.cwd()
  const dir = mkdtempSync(join(tmpdir(), "affected-"))
  t.after(() => {
    process.chdir(cwd)
    rmSync(dir, { recursive: true })
  })
  process.chdir(dir)
  for (const path of [".smithers", "src", "node_modules/typescript", "node_modules/vitest"])
    mkdirSync(path, { recursive: true })
  for (const path of [".smithers/affected.json", "node_modules/typescript/package.json", "node_modules/vitest/package.json"])
    writeFileSync(path, "{}")
  writeFileSync("pnpm-lock.yaml", "lockfileVersion: '9.0'")
  writeFileSync("node_modules/.modules.yaml", "packageManager: pnpm")
}

test("affected requires both the pnpm lock and the installed modules marker", (t) => {
  checkout(t)
  const initial = fingerprint()
  writeFileSync("node_modules/.modules.yaml", "packageManager: pnpm@11")
  assert.notEqual(fingerprint(), initial)
  unlinkSync("node_modules/.modules.yaml")
  assert.throws(() => fingerprint(), /\.modules\.yaml/)
  writeFileSync("node_modules/.modules.yaml", "packageManager: pnpm")
  unlinkSync("pnpm-lock.yaml")
  assert.throws(() => fingerprint(), /pnpm-lock\.yaml/)
})

test("affected refuses source links that would disappear from the snapshot", (t) => {
  checkout(t)
  writeFileSync("other.ts", "export const value = 1")
  symlinkSync("../other.ts", "src/value.ts")
  assert.throws(() => fingerprint(true), /value\.ts/)
})

test("source edits preserve the generation but membership and root config edits replace it", (t) => {
  checkout(t)
  const empty = fingerprint()
  writeFileSync("src/value.ts", "export const value = 1")
  const generation = fingerprint()
  const watch = fingerprint(true)
  assert.notEqual(generation, empty)
  writeFileSync("src/value.ts", "export const value = 2")
  assert.equal(fingerprint(), generation)
  assert.notEqual(fingerprint(true), watch)
  unlinkSync("src/value.ts")
  assert.equal(fingerprint(), empty)
  writeFileSync("vite.config.ts", "export default {}")
  assert.notEqual(fingerprint(), empty)
})

test("a linked root config invalidates the generation when its content changes", (t) => {
  checkout(t)
  writeFileSync("base", "{}")
  symlinkSync("base", "tsconfig.json")
  const before = fingerprint()
  writeFileSync("base", '{"compilerOptions":{"strict":true}}')
  assert.notEqual(fingerprint(), before)
})

test("replacing the checkout's Vitest manifest invalidates the worker", (t) => {
  checkout(t)
  const before = fingerprint()
  writeFileSync("node_modules/vitest/package.json", '{"version":"0.34.6"}')
  assert.notEqual(fingerprint(), before)
})

test("affected reads the exported Vitest environment and refuses a stale or ambiguous profile", (t) => {
  checkout(t)
  const profile = (options) => writeFileSync(".smithers/affected.json", JSON.stringify(options))
  profile({ env: { LEGACY: "1" } })
  assert.deepEqual(settings().env, { LEGACY: "1" })
  profile({ vitest: "//:offline" })
  assert.throws(settings, /Missing .*nix.json/)
  const initial = fingerprint()
  const declarations = {}
  for (const file of ["WORKSPACE.ts", "PACKAGE.ts"]) {
    writeFileSync(file, "fixture")
    declarations[file] = digest(file)
  }
  const env = { SKIP_CACHED: "1" }
  const graph = {
    declarations,
    pnpm: { lockHash: digest("pnpm-lock.yaml") },
    targets: { "//:offline": { vitest: { env } } }
  }
  writeFileSync(".smithers/nix.json", JSON.stringify(graph))
  assert.notEqual(fingerprint(), initial)
  assert.deepEqual(settings().env, env)
  profile({ vitest: "//:bad" })
  assert.throws(settings, /Expected an exported S.Vitest/)
  profile({ vitest: "//:offline", env: {} })
  assert.throws(settings, /Set env on S.Vitest/)
  profile({ vitest: "//:offline" })
  writeFileSync("pnpm-lock.yaml", "changed")
  assert.throws(settings, /Changed pnpm-lock.yaml/)
  writeFileSync("PACKAGE.ts", "changed")
  assert.throws(settings, /Changed PACKAGE.ts/)
})
