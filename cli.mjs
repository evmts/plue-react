#!/usr/bin/env node
// The preview installs its own tools via pnpm dlx. Project scripts, tests
// and the lockfile remain the responsibility of the owning workspace.
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs"
import { isDeepStrictEqual, parseArgs } from "node:util"
import { digest } from "./inputs.mjs"
import { workspace } from "./workspace.mjs"

const json = file => JSON.parse(readFileSync(file, "utf8"))
const manifest = "package.json"
const local = name => existsSync(name) && lstatSync(name).isFile()
const examples = {
  "effect": {
    label: "Effect core and isolated Vitest projects",
    config: "vitest.config.ts",
    hash: "216a139493fb77cb25960bb493cf3fa240b02f814aeec66c3162de17415a1957",
    root: "packages/effect", tests: "packages/effect/test", bin: "vitest",
    // Avoid running several GC-heavy cases on the same event loop.
    args: ["run", "--project", "effect", "--project", "effect-isolated", "--maxConcurrency=1"]
  },
  "t3code": {
    label: "T3 Code Web unit tests with Vite+",
    config: "apps/web/vite.config.ts",
    hash: "62a4e0a536816895fd66e884384ade5c96ccbf078a184f8f9a39024d3fdd7af3",
    root: "apps/web", tests: "apps/web/src", bin: "vp",
    args: ["test", "run", "--project", "unit"],
    // The unit project's setupFiles in the reviewed config. Every test loads
    // them, so whatever they and the config import is an input of every test.
    setup: ["apps/web/test/i18n.ts", "packages/shared/src/testing/longTempDir.ts",
      "packages/shared/src/testing/providerEnv.ts", "packages/shared/src/testing/gitEnv.ts"]
  },
  "whatsabi": {
    label: "WhatsABI ESM, CJS, declarations and offline Vitest tests",
    config: "vite.config.ts",
    hash: "5e242b42f3f1b356e9b16f63a19dfd31c21bae7ce2f2f844c593b65108d45dfc"
  }
}

function discover(pkg) {
  if (pkg.name === "@shazow/whatsabi" && pkg.scripts?.test === "vitest run") return "whatsabi"
  if (pkg.name === "@t3tools/monorepo" && local("apps/web/package.json") &&
    json("apps/web/package.json").name === "@t3tools/web") return "t3code"
  if (pkg.scripts?.test === "vitest" && local("packages/effect/package.json") &&
    json("packages/effect/package.json").name === "effect") return "effect"
  throw Error("No supported pnpm example matches this workspace. Leave required CI in place.")
}

function configured(before, id, pin) {
  const pkg = JSON.parse(before)
  if (pkg.smithers !== undefined || pkg.scripts.smithers !== undefined || existsSync(".smithers/affected.json"))
    throw Error("Smithers is already configured. Review the existing setup.")
  if (typeof pin !== "string" || !/^[\da-f]{40}$/.test(pin)) throw Error("Expected a pinned preview commit.")
  const settings = { example: id }
  if (id === "whatsabi") {
    // describe_cached always registers these suites, even with SKIP_CACHED.
    Object.assign(settings, {
      projects: ["esm", "cjs", "types"].map(format => ({
        config: "tsconfig." + format + ".json", ...(format === "types" ? {} : { manifest: "package." + format + ".json" })
      })),
      env: { SKIP_CACHED: "1" },
      testNamePattern: "^(?!.*(?:detecting zero selector|loaders: ABILoader suite))",
      testTimeout: 15000
    })
  }
  const script = "pnpm --package=https://codeload.github.com/smithersai/smithers/tar.gz/" + pin + " dlx smithers"
  // Preserve indentation, unrelated ordering and even multi-line string arrays.
  const indent = before.match(/\n([ \t]+)"scripts": *\{/u)?.[1]
  if (!indent || !Object.keys(pkg.scripts).length) throw Error("Expected a formatted scripts object.")
  const addition = JSON.stringify(settings, null, indent).replaceAll("\n", "\n" + indent)
  const next = before.replace(/"scripts": *\{/, () =>
    '"smithers": ' + addition + ',\n' + indent + '"scripts": {\n' + indent.repeat(2) + '"smithers": "' + script + '",')
  if (!isDeepStrictEqual(JSON.parse(next), { ...pkg, smithers: settings, scripts: { ...pkg.scripts, smithers: script } }))
    throw Error("Unable to preserve the original manifest.")
  return next
}

async function main() {
  const { values, positionals: [verb, ...rest] } = parseArgs({ allowPositionals: true, options: {
    "test-timeout": { type: "string" },
    report: { type: "string" }, pin: { type: "string" }, base: { type: "string" }, write: { type: "boolean" },
    watch: { type: "boolean" }, "dry-run": { type: "boolean" }, explain: { type: "boolean" }, help: { type: "boolean" }
  } })
  if (values.help || !verb) return console.log("smithers init | affected [--base REV] [--dry-run] [--explain] | check\nEffect only: affected and check accept --test-timeout MS")
  if (rest.length || !["init", "affected", "check"].includes(verb)) throw Error("Expected init, affected or check.")
  if (!local(manifest) || !local("pnpm-lock.yaml")) throw Error("Run at the pnpm project root.")
  const pkg = json(manifest)
  const id = discover(pkg)
  const example = examples[id]
  const timeout = values["test-timeout"]
  if (timeout !== undefined) {
    if (id !== "effect" || verb === "init") throw Error("--test-timeout requires Effect affected or check.")
    if (!/^[1-9][0-9]*$/.test(timeout) || Number(timeout) > 2147483647)
      throw Error("Expected a positive Vitest timeout in milliseconds up to 2147483647.")
  }
  const matched = local(example.config) && digest(example.config) === example.hash
  if (id === "whatsabi" && (!matched ||
    digest("src/__tests__/env.ts") !== "62ee23502b1946d96bcc84d33ef0d97a9ed77a7c64f2e0aa745e9a55ba9ade55"))
    throw Error("Review the changed WhatsABI offline setup before using this example.")
  if (verb === "init") {
    if (!matched) throw Error("Review the changed test configuration before using this example.")
    if (values.write) {
      const before = readFileSync(manifest, "utf8")
      const next = configured(before, id, values.pin)
      writeFileSync(manifest, next)
    }
    console.log(example.label + ". " + (values.write ? "Configured package.json." : "Preview only.") +
      " No scripts ran. CI and pnpm-lock.yaml are unchanged. Install with pnpm install --frozen-lockfile, then run pnpm smithers affected.")
    return
  }
  if (pkg.smithers?.example !== id) throw Error("Run Smithers setup for this workspace first.")
  if (id === "whatsabi") {
    if (values.report || values.base || values["dry-run"] || values.explain || verb === "check")
      throw Error("Use pnpm smithers affected [--watch]. This adapter tracks edits since the previous successful build.")
    return (await import("./run.mjs")).run(values.watch)
  }
  if (values.watch) throw Error("This Vitest project supports one-shot selection. Use its own test script for watch mode.")
  // On the very first edit the user hasn't committed the setup yet.
  // Only discard that exact, reproducible change to the manifest.
  const setupOnly = before => {
    const pin = pkg.scripts?.smithers?.match(/tar\.gz\/([a-f0-9]{40}) dlx smithers$/)?.[1]
    const base = JSON.parse(before)
    if (!pin || base.smithers !== undefined || !base.scripts || base.scripts.smithers !== undefined) return false
    return configured(before, id, pin) === readFileSync(manifest, "utf8")
  }
  const args = timeout === undefined ? example.args : [...example.args, "--testTimeout=" + timeout]
  await workspace({ ...example, args, id, setupOnly }, { ...values, full: verb === "check" || !matched, unreviewed: verb === "affected" && !matched })
}

main().catch(error => {
  console.error("[smithers]", error.message)
  process.exitCode = 1
})
