#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const baseDir = process.argv[2]
const repoRoot = process.argv[3]
if (!baseDir || !repoRoot) {
  throw new Error("Usage: setup-fixture.mjs <fixtureDir> <repoRoot>")
}

const projectDir = join(baseDir, "acme-payments")
const binDir = join(baseDir, "bin")
mkdirSync(join(projectDir, ".github/workflows"), { recursive: true })
mkdirSync(join(projectDir, "src"), { recursive: true })
mkdirSync(join(projectDir, "test"), { recursive: true })
mkdirSync(binDir, { recursive: true })

writeFileSync(
  join(projectDir, "package.json"),
  `${
    JSON.stringify(
      {
        name: "acme-payments",
        version: "1.0.0",
        private: true,
        type: "module",
        scripts: {
          test: "node --test test/*.test.mjs",
          lint: "node -e 'console.log(\"lint ok\")'"
        }
      },
      null,
      2
    )
  }\n`,
  "utf8"
)

writeFileSync(
  join(projectDir, "src/ledger.mjs"),
  `export const sumCents = (items) => items.reduce((acc, value) => acc + value, 0)\n`,
  "utf8"
)

writeFileSync(
  join(projectDir, "test/ledger.test.mjs"),
  [
    "import assert from \"node:assert/strict\"",
    "import test from \"node:test\"",
    "import { sumCents } from \"../src/ledger.mjs\"",
    "",
    "test(\"sums invoice cents accurately\", () => {",
    "  assert.equal(sumCents([1900, 2300]), 4200)",
    "})",
    ""
  ].join("\n"),
  "utf8"
)

writeFileSync(
  join(projectDir, ".github/workflows/ci.yml"),
  [
    "name: CI",
    "on: [push, pull_request]",
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: npm test",
    "  lint:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - run: npm run lint",
    ""
  ].join("\n"),
  "utf8"
)

// Clean PATH shim so the terminal shows `smithers-ci` directly while executing the real built CLI.
const realCli = resolve(repoRoot, "packages/ci/bin/smithers-ci.mjs")
const shimPath = join(binDir, "smithers-ci")
writeFileSync(
  shimPath,
  `#!/bin/sh\nexec "${process.execPath}" "${realCli}" "$@"\n`,
  "utf8"
)
chmodSync(shimPath, 0o755)

execFileSync("git", ["init", "-q", "-b", "main"], { cwd: projectDir })
execFileSync("git", ["config", "user.email", "dev@acme.test"], { cwd: projectDir })
execFileSync("git", ["config", "user.name", "Acme Dev"], { cwd: projectDir })
execFileSync("git", ["add", "."], { cwd: projectDir })
execFileSync("git", ["commit", "-q", "-m", "Initial payments service"], { cwd: projectDir })

process.stdout.write(`${projectDir}\n`)
