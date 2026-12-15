#!/usr/bin/env node
/**
 * Step 1 (`bench/predictive-ci/build-smithers`): builds Smithers (`smithers-ci`
 * and verifies CLI binaries) from scratch and records a build receipt in
 * `<out>/build-receipt.json`.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseStepArgs } from "./args.mjs"

const opts = parseStepArgs(process.argv.slice(2))
mkdirSync(opts.outDir, { recursive: true })
if (readdirSync(opts.outDir).length !== 0) throw new Error("Benchmark output directory must be empty")

const run = (cmd, args, cwd = opts.repoRoot) => {
  const started = performance.now()
  execFileSync(cmd, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024
  })
  return Math.max(0, performance.now() - started)
}

const gitHead = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: opts.repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim()
  } catch {
    return "unknown"
  }
})()

const started = performance.now()
let buildMs = 0

if (!opts.skipBuild) {
  // Build smithers-ci from scratch using its declared package build script.
  const { buildLibrary } = await import("../../../../packages/repo-targets/scripts/build-library.mjs")
  const before = performance.now()
  await buildLibrary(join(opts.repoRoot, "packages/ci"), { commonJsPlatform: "node", declarationTimeoutMs: 600000 })
  buildMs = performance.now() - before
}

// Verify both smithers-ci and smthrs CLIs load cleanly against this checkout.
const ciBin = join(opts.repoRoot, "packages/ci/bin/smithers-ci.mjs")
const smthrsBin = join(opts.repoRoot, "packages/smithers/bin/smithers.mjs")
if (!existsSync(ciBin)) throw new Error(`Missing smithers-ci binary at ${ciBin}`)
if (!existsSync(smthrsBin)) throw new Error(`Missing smthrs binary at ${smthrsBin}`)

const ciVerifyMs = run(process.execPath, [ciBin, "predict", "--help"])
const smthrsVerifyMs = run(process.execPath, [smthrsBin, "--help"])

const built = join(opts.repoRoot, "packages/ci/dist/esm/predictive")
const source = join(opts.repoRoot, "packages/ci/src/predictive")
const library = opts.skipBuild ? source : built
const artifactHash = createHash("sha256")
for (const name of readdirSync(library).sort()) {
  if (/\.(js|ts|vibe)$/.test(name)) artifactHash.update(name).update(readFileSync(join(library, name)))
}
const dirty = gitHead !== "unknown" &&
  execFileSync("git", [
      "status",
      "--porcelain",
      "--",
      "packages/ci/src/predictive",
      ".smithers/flows/bench/predictive-ci"
    ], { cwd: opts.repoRoot, encoding: "utf8" }).length > 0
const receipt = {
  dirty,
  benchmarkCode: opts.skipBuild ? "source" : "built",
  predictorSha256: artifactHash.digest("hex"),
  smithersCommit: gitHead,
  builtFromScratch: !opts.skipBuild,
  buildMs: Number(buildMs.toFixed(2)),
  ciVerifyMs: Number(ciVerifyMs.toFixed(2)),
  smthrsVerifyMs: Number(smthrsVerifyMs.toFixed(2)),
  totalStepMs: Number((performance.now() - started).toFixed(2)),
  ciBin,
  smthrsBin,
  verifiedAt: new Date().toISOString()
}

writeFileSync(join(opts.outDir, "build-receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`)
process.stdout.write(
  `[bench/predictive-ci:build] commit=${gitHead.slice(0, 12)} built=${!opts
    .skipBuild} buildMs=${receipt.buildMs} ciVerifyMs=${receipt.ciVerifyMs}\n`
)
