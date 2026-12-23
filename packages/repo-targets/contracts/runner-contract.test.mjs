/** Sentinel failures travel through the real CLI, target interpreter and test runtimes. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, test } from "node:test"
import { repoRoot as root } from "../scripts/workspace-packages.mjs"

const cli = join(root, "packages/smithers/src/bin.ts")
// Keep the file URL. The ESM loader treats a Windows drive letter as a URL scheme.
const targetsUrl = import.meta.resolve("@smthrs/targets")
const scratchRoots = new Map()
function write(directory, path, body) {
  mkdirSync(dirname(join(directory, path)), { recursive: true })
  writeFileSync(join(directory, path), body)
}
function fixture(modules = "node_modules") {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "smithers-runner-contract-")))
  // Preserve pnpm's relative .bin layout while reusing only existing links.
  const directory = join(scratch, dirname(modules))
  mkdirSync(directory, { recursive: true })
  symlinkSync(join(root, "node_modules"), join(scratch, "node_modules"), "dir")
  if (directory !== scratch) symlinkSync(join(root, modules), join(directory, "node_modules"), "dir")
  scratchRoots.set(directory, scratch)
  write(directory, "package.json", JSON.stringify({ type: "module", packageManager: "pnpm@11.25.0" }) + "\n")
  // Reuse the installed tools without pnpm 11's implicit dependency install.
  write(directory, "pnpm-workspace.yaml", "verifyDepsBeforeRun: false\n")
  write(directory, ".gitignore", ".flows/\nnode_modules/\n")
  write(directory, "WORKSPACE.ts", `import { Smithers as S } from ${JSON.stringify(targetsUrl)}
export const Workspace = S.Workspace("runner-contract", {
  repository: "git+https://example.invalid/runner-contract.git",
  cache: S.Cache({ directory: ".flows" }),
  runtime: S.Runtime.Node({ version: ">=26.4.0" }),
  packageManager: S.PackageManager.Pnpm({ version: "11.25.0", runtime: S.Runtime.Node({ version: ">=26.4.0" }) }),
  nodeModules: S.Npm.NodeModules({ packageJson: S.file("//package.json") }),
  // These runner fixtures deliberately link tools outside the workspace.
  // They test execution and cache invalidation; containment has its own suite.
  sandboxes: S.Sandboxes({ default: S.Sandbox.None() })
})
`)
  return directory
}
function removeFixture(directory) {
  rmSync(scratchRoots.get(directory), { recursive: true, force: true })
  scratchRoots.delete(directory)
}
function declaration(directory, target) {
  write(directory, "PACKAGE.ts", `import { Smithers as S } from ${JSON.stringify(targetsUrl)}
export const Package = S.Package({ targets: { sentinel: ${target} } })\n`)
}
function assertOutput(text, pattern, message = "runner output") {
  assert.match(text, pattern, `${message}\n${text.slice(-16_384)}`)
}

test("runner assertion diagnostics retain the output tail after a long preamble", () => {
  const text = "installation output ".repeat(2_000) + "\nfinal runner diagnostic"
  assert.throws(() => assertOutput(text, /missing sentinel/), (error) => {
    assert.match(error.message, /final runner diagnostic/)
    return true
  })
})

// Each invocation still starts a real CLI. Share only compiled code across
// these processes, outside all fixture trees and their Smithers result caches.
let ownedCache
after(() => {
  if (ownedCache) rmSync(ownedCache, { recursive: true, force: true })
})
function cliEnvironment(env) {
  const child = { ...env, SMITHERS_CACHE_URL: "", SMITHERS_CACHE_TOKEN: "" }
  if (env.NODE_V8_COVERAGE !== undefined || env.SMITHERS_CLI_DISABLE_COMPILE_CACHE) {
    delete child.NODE_COMPILE_CACHE
    child.NODE_DISABLE_COMPILE_CACHE = "1"
  } else if (!env.NODE_DISABLE_COMPILE_CACHE && env.NODE_COMPILE_CACHE === undefined) {
    ownedCache ??= mkdtempSync(join(tmpdir(), "smithers-runner-compile-"))
    child.NODE_COMPILE_CACHE = ownedCache
  }
  return child
}

test("CLI compilation stays local to the suite and respects coverage and cache overrides", () => {
  const cache = cliEnvironment({}).NODE_COMPILE_CACHE
  assert.ok(existsSync(cache))
  assert.equal(cliEnvironment({}).NODE_COMPILE_CACHE, cache)
  const caller = { NODE_COMPILE_CACHE: "caller-cache" }
  assert.equal(cliEnvironment(caller).NODE_COMPILE_CACHE, caller.NODE_COMPILE_CACHE)
  assert.equal(cliEnvironment({ NODE_DISABLE_COMPILE_CACHE: "1" }).NODE_COMPILE_CACHE, undefined)
  for (const key of ["NODE_V8_COVERAGE", "SMITHERS_CLI_DISABLE_COMPILE_CACHE"]) {
    const child = cliEnvironment({ ...caller, [key]: "1" })
    assert.equal(child.NODE_COMPILE_CACHE, undefined)
    assert.equal(child.NODE_DISABLE_COMPILE_CACHE, "1")
  }
})

function run(directory, name) {
  // Failure sentinels need the complete diagnostic tail: Playwright can emit
  // installation output before the assertion that this contract must observe.
  const result = spawnSync(process.execPath, [cli, "test", "//:sentinel", "--workspace", directory, "--json", "--verbose"], {
    cwd: directory, encoding: "utf8", timeout: 90_000, maxBuffer: 4 * 1024 * 1024,
    env: cliEnvironment(process.env)
  })
  const text = `${result.stdout ?? ""}${result.stderr ?? ""}`
  writeFileSync(join(directory, `${name}.log`), text)
  assert.equal(result.error, undefined, `${name}: ${result.error?.message ?? "runner output"}\n${text.slice(-16_384)}`)
  console.log(`${name}: exit ${result.status}`)
  return { ...result, text }
}

test("server Bun assertion failure reaches the selected NodeTest runner", () => {
  const directory = fixture()
  try {
    declaration(directory, 'S.NodeTest({ runtime: S.Runtime.Bun({ version: ">=1.4.0" }), runner: S.testSuite(["src", "scripts"]), srcs: [S.glob("src/**"), S.glob("scripts/**")] })')
    write(directory, "src/sentinel.test.ts", 'import { test, expect } from "bun:test"; test("server sentinel", () => expect(2 + 2).toBe(5))\n')
    write(directory, "scripts/fixture.ts", "export {}\n")
    const result = run(directory, "server")
    assert.equal(readFileSync(join(directory, "server.log"), "utf8"), result.text)
    assert.equal(result.status, 1, result.text)
    assertOutput(result.text, /server sentinel/)
    assertOutput(result.text, /Expected: 5/)
    assertOutput(result.text, /targets_failed/)
  } finally { removeFixture(directory) }
  assert.equal(existsSync(directory), false, "fixture cleanup removes its captured runner log")
})

test("coverage failure reaches Vitest and the real target runner despite passing assertions", () => {
  const directory = fixture("packages/smithers/gateway/node_modules")
  try {
    declaration(directory, 'S.Vitest({ tests: [S.glob("test/**")], sources: [S.glob("src/**")], config: S.file("vitest.config.mjs"), environment: "node", passWithNoTests: false })')
    write(directory, "src/classify.mjs", 'export const classify = value => value ? "yes" : "no"\n')
    write(directory, "test/sentinel.test.mjs", 'import { expect, test } from "vitest"; import { classify } from "../src/classify.mjs"; test("coverage sentinel assertion passes", () => expect(classify(true)).toBe("yes"))\n')
    write(directory, "vitest.config.mjs", 'export default { test: { maxWorkers: 1, coverage: { enabled: true, provider: "v8", include: ["src/**"], thresholds: { branches: 100, functions: 100, lines: 100, statements: 100 } } } }\n')
    const result = run(directory, "coverage")
    assert.equal(result.status, 1, result.text)
    assertOutput(result.text, /1 passed/)
    assertOutput(result.text, /Coverage for branches.*does not meet/)
    assertOutput(result.text, /targets_failed/)
  } finally { removeFixture(directory) }
})

test("warmed build-result cache invalidates helper, config and declared property seed inputs", () => {
  const directory = fixture()
  try {
    const declare = (seed) => declaration(directory, `S.Shell.Test({ script: S.file("sentinel.mjs"), data: [S.file("helper.mjs"), S.file("fixture.json"), S.file("config.json")], env: { PROPERTY_SEED: ${JSON.stringify(seed)} } })`)
    write(directory, "sentinel.mjs", 'import assert from "node:assert/strict"; import { readFileSync } from "node:fs"; import { value } from "./helper.mjs"; assert.equal(value, 4, "helper sentinel"); assert.equal(JSON.parse(readFileSync("config.json")).allowed, true, "config sentinel"); assert.equal(JSON.parse(readFileSync("fixture.json")).expected, 4, "fixture sentinel"); assert.equal(process.env.PROPERTY_SEED, "7", "seed sentinel"); console.log("performed assertion work")\n')
    write(directory, "helper.mjs", "export const value = 4\n")
    write(directory, "config.json", '{"allowed":true}\n')
    write(directory, "fixture.json", '{"expected":4}\n')
    declare("7")
    const cold = run(directory, "cache-cold")
    assert.equal(cold.status, 0, cold.text)
    const warm = run(directory, "cache-warm")
    assert.equal(warm.status, 0, warm.text)
    assertOutput(warm.text, /"hit":\s*1/, "must prove a real cache hit, not merely two successful runs")
    for (const [name, path, bad, good] of [
      ["helper", "helper.mjs", "export const value = 5\n", "export const value = 4\n"],
      ["config", "config.json", '{"allowed":false}\n', '{"allowed":true}\n'],
      ["fixture", "fixture.json", '{"expected":5}\n', '{"expected":4}\n']
    ]) {
      write(directory, path, bad)
      const result = run(directory, `cache-${name}`)
      assert.equal(result.status, 1, result.text)
      assertOutput(result.text, new RegExp(`${name} sentinel`))
      write(directory, path, good)
      const restored = run(directory, `cache-restored-${name}`)
      assert.equal(restored.status, 0, restored.text)
    }
    declare("8")
    const result = run(directory, "cache-seed")
    assert.equal(result.status, 1, result.text)
    assertOutput(result.text, /seed sentinel/)
  } finally { removeFixture(directory) }
})
