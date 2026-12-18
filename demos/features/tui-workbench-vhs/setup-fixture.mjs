#!/usr/bin/env node
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const baseDir = process.argv[2]
const repoRoot = process.argv[3]
if (!baseDir || !repoRoot) {
  throw new Error("Usage: setup-fixture.mjs <fixtureDir> <repoRoot>")
}

const projectDir = join(baseDir, "acme-tui")
const binDir = join(baseDir, "bin")
mkdirSync(projectDir, { recursive: true })
mkdirSync(binDir, { recursive: true })

import { createRequire } from "node:module"
const require = createRequire(resolve(repoRoot, "package.json"))
const vibelangBun = require.resolve("vibelang/bun")
const fixtureEntry = resolve(repoRoot, "apps/tui/e2e/main-view-fixture.tsx")
const shimPath = join(binDir, "smthrs-tui")
writeFileSync(
  shimPath,
  `#!/bin/sh\nexec bun --preload "${vibelangBun}" "${fixtureEntry}" "$@"\n`,
  "utf8"
)
chmodSync(shimPath, 0o755)

process.stdout.write(`${projectDir}\n`)
