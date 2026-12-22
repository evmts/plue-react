import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseIgnore, walkFiles } from "./check-tracked-hygiene.mjs"
const root = fileURLToPath(new URL("../../../", import.meta.url))

// Use the repository's existing ignore-aware walk: the lifecycle CI runner
// provides Node, but does not promise an external search executable (#3460).
function references(directory, checks) {
  const groups = Object.entries(checks)
  // A missing search root is a broken gate, never a clean scan.
  for (const path of new Set(groups.flatMap(([, check]) => check.paths))) lstatSync(join(directory, path))
  const rules = parseIgnore(readFileSync(join(directory, ".gitignore"), "utf8"))
  const matches = Object.fromEntries(groups.map(([name]) => [name, []]))
  for (const path of walkFiles(directory, rules)) {
    if (path.endsWith(".lock")) continue
    const scoped = groups.filter(([, check]) => check.paths.some(scope => path === scope || path.startsWith(`${scope}/`)))
    // Do not follow dependency or fixture symlinks outside the checkout.
    if (!scoped.length || !lstatSync(join(directory, path)).isFile()) continue
    const content = readFileSync(join(directory, path), "utf8")
    if (content.includes("\0")) continue
    for (const [name, { patterns }] of scoped) {
      if (!patterns.some(pattern => content.includes(pattern))) continue
      for (const [index, line] of content.split("\n").entries()) {
        if (patterns.some(pattern => line.includes(pattern))) matches[name].push(`${path}:${index + 1}:${line}`)
      }
    }
  }
  return matches
}

// All four checks inspect the same checkout. Walk it once per process and
// keep only findings, with each policy's original search roots and line numbers.
const checks = {
  image: {
    paths: [".github", ".smithers/flows", "apps", "packages", "PACKAGE.ts", ".smithers/target-index.json"],
    patterns: [
      "distribution/" + "Dockerfile",
      "ghcr.io/smithersai/" + "smithers",
      "docker-web-" + "selfhost",
      "SMITHERS_MODE_MATRIX_" + "IMAGE"
    ]
  },
  lifecycle: {
    paths: [".github", ".smithers/flows", "apps", "packages"],
    patterns: [
      "distribution/" + "lib.sh",
      "distribution/" + "backup.sh",
      "distribution/" + "restore.sh",
      "distribution/" + "upgrade.sh",
      "SMITHERS_" + "BACKUP_ROOT",
      "SMITHERS_LIB" + "="
    ]
  },
  location: {
    paths: [".github", "apps", "packages", ".smithers/flows", "PACKAGE.ts"],
    patterns: [
      "distribution/" + "flow-host-manifest",
      "distribution/" + "licenses",
      "distribution/" + "install-cli",
      "distribution/" + "build-cli",
      "distribution/" + "backend_build_test",
      "fake-coding-" + "provider",
      "fake-todo-" + "provider",
      "fake-todo-" + "turns",
      "distribution/" + "homebrew-spike"
    ]
  }
}
let findings
function consumers() {
  return findings ??= references(root, checks)
}

const removed = ["distribution/" + "Dockerfile", ...["entrypoint.sh", "publish-image.sh", "publish-image.test.mjs", "test-image.sh"].map(name => `distribution/${name}`)]
test("removed image files are absent", () => {
  for (const file of removed) assert.equal(existsSync(`${root}/${file}`), false, file)
})
test("active consumers contain no deleted image or launcher references", () => {
  const found = consumers().image
  assert.deepEqual(found, [], found.join("\n"))
})
test("retired lifecycle scripts are absent and no active consumer runs them", () => {
  // T-INS-07 ported their guards to the backend; `smthrs host` owns the lifecycle.
  for (const name of ["backup.sh", "restore.sh", "upgrade.sh", "lib.sh", "distribution_test.go"]) assert.equal(existsSync(`${root}/distribution/${name}`), false, name)
  const found = consumers().lifecycle
  assert.deepEqual(found, [], found.join("\n"))
})
test("distribution files live beside their callers and no top-level distribution folder returns", () => {
  // The CLI release installer sits with the CLI package's build scripts (#4086).
  for (const file of ["packages/smithers/scripts/build-cli.mjs", "packages/smithers/scripts/install-cli.mjs"]) {
    assert.ok(existsSync(`${root}/${file}`), file)
  }
  // Model doubles are @smthrs/testing's public API (CachedModel, ScriptedModel,
  // BuiltinScript, smthrs-model-server), never a repo-only folder (#4086).
  assert.equal(existsSync(`${root}/distribution`), false, "distribution/ must not return; put a test double in @smthrs/testing")
  const found = consumers().location
  assert.deepEqual(found, [], found.join("\n"))
})

test("distribution checks run without an external search executable", () => {
  // A fresh test runner must not inherit the parent's child-runner context.
  const env = { ...process.env, PATH: "" }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "--test-name-pattern=^(removed image files|active consumers|retired lifecycle scripts|distribution files live)", fileURLToPath(import.meta.url)], {
    cwd: root, env, encoding: "utf8", timeout: 30_000
  })
  assert.equal(result.error, undefined, result.error?.message)
  assert.match(result.stdout, /^# tests 4$/m, "the child must execute all four distribution checks")
  assert.equal(result.status, 0, `${result.stdout ?? ""}${result.stderr ?? ""}`)
})

test("reference checks retain findings and ignore generated files without following symlinks", t => {
  const directory = mkdtempSync(join(tmpdir(), "distribution-contract-"))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  mkdirSync(join(directory, "apps/nested"), { recursive: true })
  mkdirSync(join(directory, "apps/node_modules"))
  mkdirSync(join(directory, ".github/workflows"), { recursive: true })
  writeFileSync(join(directory, ".gitignore"), "node_modules/\n")
  writeFileSync(join(directory, "apps/nested/consumer.js"), "first line\nretired/image\n")
  writeFileSync(join(directory, ".github/workflows/.hidden.yml"), "retired/launch\n")
  writeFileSync(join(directory, "apps/node_modules/ignored.js"), "retired/image")
  writeFileSync(join(directory, "apps/ignored.lock"), "retired/image")
  writeFileSync(join(directory, "apps/binary"), "\0retired/image")
  writeFileSync(join(directory, "outside.js"), "retired/image")
  symlinkSync(join(directory, "outside.js"), join(directory, "apps/link.js"))
  const paths = ["apps", ".github"]
  const results = references(directory, {
    all: { paths, patterns: ["retired/image", "retired/launch"] },
    apps: { paths: ["apps"], patterns: ["retired/image", "retired/launch", "image"] },
    absent: { paths, patterns: ["absent/reference"] },
    other: { paths: [".github"], patterns: ["retired/image"] }
  })
  assert.deepEqual(results.all, [
    ".github/workflows/.hidden.yml:1:retired/launch",
    "apps/nested/consumer.js:2:retired/image"
  ])
  assert.deepEqual(results.apps, ["apps/nested/consumer.js:2:retired/image"])
  assert.deepEqual(results.absent, [])
  assert.deepEqual(results.other, [])
  assert.throws(() => references(directory, { bad: { paths: ["missing"], patterns: ["retired/image"] } }), { code: "ENOENT" })
})
