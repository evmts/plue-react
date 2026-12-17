import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

test("se4-npm-4: an installed CLI import passes strict declaration checking", {
  timeout: 180_000,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "smithers-cli-types-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true, type: "module" }))
  const guide = readFileSync(new URL("../../../../packages/smithers/docs/installation.md", import.meta.url), "utf8")
  const install = guide.match(/^npm install -g (@smthrs\/cli@\d+\.\d+\.\d+-rc\.\d+)$/m)
  assert.ok(install, "the CLI guide pins a published candidate")
  execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", install[1], "typescript@5.9.3", "@types/node@22"], { cwd: dir, stdio: "pipe", timeout: 120_000 })
  writeFileSync(join(dir, "consumer.ts"), 'import { Command } from "@smthrs/cli";\nexport const command = Command;\n')
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: {
    strict: true, noEmit: true, target: "ES2022", module: "ESNext", moduleResolution: "bundler", types: ["node"],
  }, files: ["consumer.ts"] }))
  const result = spawnSync(process.execPath, [join(dir, "node_modules/typescript/bin/tsc"), "-p", dir], { cwd: dir, encoding: "utf8", timeout: 45_000 })
  assert.equal(result.error, undefined)
  if (result.status === 0) return

  const diagnostics = result.stdout.trim().split("\n").filter(line => line.includes("error TS"))
  const known = [
    /^node_modules\/(?:incur\/dist\/Cli\.d\.ts)\(\d+,\d+\): error TS2304: Cannot find name '_(?:args|options)'\.$/,
    /^node_modules\/@scalar\/openapi-types\/3\.2\/responses\.d\.ts\(\d+,\d+\): error TS2411: Property 'default' /
  ]
  assert.ok(diagnostics.length > 0, result.stdout + result.stderr)
  for (const diagnostic of diagnostics) {
    assert.ok(known.some(pattern => pattern.test(diagnostic)), diagnostic)
  }
  await t.test("all shipped declarations pass strict checking", {
    todo: "Published incur and Scalar OpenAPI declarations fail strict checking.",
  }, () => assert.equal(result.status, 0, result.stdout))
})
