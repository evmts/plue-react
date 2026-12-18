#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const baseDir = process.argv[2]
const repoRoot = process.argv[3]
if (!baseDir || !repoRoot) {
  throw new Error("Usage: setup-fixture.mjs <fixtureDir> <repoRoot>")
}

const projectDir = join(baseDir, "acme-service")
const binDir = join(baseDir, "bin")
mkdirSync(join(projectDir, "src"), { recursive: true })
mkdirSync(binDir, { recursive: true })

writeFileSync(
  join(projectDir, "src/ledger.mjs"),
  `export const computeFeeCents = (amountCents) => Math.round(amountCents * 0.029) + 30\n`,
  "utf8"
)

writeFileSync(
  join(projectDir, "PACKAGE.ts"),
  [
    "import { Smithers as S } from \"@smthrs/targets\"",
    "",
    "const sources = S.Filegroup({ srcs: S.glob([\"src/**\"]), summary: \"Service source files\" })",
    "",
    "const bundle = S.Shell.Build({",
    "  summary: \"Bundle acme-service library artifact\",",
    "  shell: \"mkdir -p dist && cp src/ledger.mjs dist/ledger.mjs && node -e \\\"console.log('bundled dist/ledger.mjs')\\\"\",",
    "  data: [sources],",
    "  outFiles: [\"dist/ledger.mjs\"],",
    "  sandbox: \"none\"",
    "})",
    "",
    "const check = S.Shell.Test({",
    "  summary: \"Verify bundled acme-service fee calculation\",",
    "  shell: \"node -e \\\"import('./dist/ledger.mjs').then(m => { if (m.computeFeeCents(1000) !== 59) process.exit(1); console.log('verified computeFeeCents(1000)=59'); })\\\"\",",
    "  data: [bundle],",
    "  sandbox: \"none\"",
    "})",
    "",
    "export const Package = S.Package({",
    "  targets: { sources, bundle, check }",
    "})",
    ""
  ].join("\n"),
  "utf8"
)

symlinkSync(resolve(repoRoot, "node_modules"), join(projectDir, "node_modules"), "dir")

// Clean PATH shim so the terminal shows `smthrs` directly while running the real workspace CLI.
const realSmthrs = resolve(repoRoot, "node_modules/.bin/smthrs")
const shimPath = join(binDir, "smthrs")
writeFileSync(
  shimPath,
  `#!/bin/sh\nexec "${realSmthrs}" "$@"\n`,
  "utf8"
)
chmodSync(shimPath, 0o755)

execFileSync("git", ["init", "-q", "-b", "main"], { cwd: projectDir })
execFileSync("git", ["config", "user.email", "dev@acme.test"], { cwd: projectDir })
execFileSync("git", ["config", "user.name", "Acme Dev"], { cwd: projectDir })
execFileSync("git", ["add", "src/ledger.mjs", "PACKAGE.ts"], { cwd: projectDir })
execFileSync("git", ["commit", "-q", "-m", "Initial acme-service package"], { cwd: projectDir })

process.stdout.write(`${projectDir}\n`)
