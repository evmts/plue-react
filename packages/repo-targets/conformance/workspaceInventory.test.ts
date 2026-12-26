import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { readWorkspaceInventory } from "./readWorkspaceInventory.ts"

it("includes declared config-less packages and skips undeclared manifests and installed dependencies", () => {
  const root = mkdtempSync(join(tmpdir(), "smithers-workspace-inventory-"))
  try {
    writeFileSync(join(root, "pnpm-workspace.yaml"), `packages:
  - packages/*
  - packages/smithers/*
  - packages/smithers/flows/*
  - '!packages/smithers/flows/excluded'
`)
    for (const name of [
      "smithers",
      "smithers/flows",
      "smithers/flows/new-engine",
      "smithers/flows/new-engine/template",
      "smithers/flows/new-engine/dist/cjs",
      "smithers/flows/excluded",
      "smithers/node_modules/installed"
    ]) {
      const path = join(root, "packages", name)
      mkdirSync(path, { recursive: true })
      writeFileSync(join(path, "package.json"), JSON.stringify({ name, smthrs: { group: "engine" } }))
    }
    writeFileSync(join(root, "packages/smithers/flows/vitest.config.ts"), "export default {}")
    const inventory = readWorkspaceInventory(root)
    assert.equal(inventory.packagesDir, join(root, "packages"))
    assert.deepEqual(inventory.manifests.map(({ name }) => name), [
      "smithers",
      "smithers/flows",
      "smithers/flows/new-engine"
    ])
    assert.deepEqual(inventory.packages, inventory.manifests.map(({ name }) => name))
    assert.equal(inventory.configs.find(({ name }) => name === "smithers/flows/new-engine")?.source, "")
    assert.equal(inventory.configs.find(({ name }) => name === "smithers/flows")?.source, "export default {}")
    assert.equal(inventory.manifests[2]?.manifest.smthrs?.group, "engine")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("finds declared members below a manifestless group and exempts only the named SWE-bench eval", () => {
  const root = mkdtempSync(join(tmpdir(), "smithers-workspace-inventory-"))
  try {
    const group = "smithers/agent/harness/benchmarks"
    const sibling = `${group}/new-package`
    const evalPath = `${group}/swebench`
    writeFileSync(join(root, "pnpm-workspace.yaml"), `packages:
  - packages/${group}/*
  - packages/${sibling}
  - apps/*
`)
    const members = {
      [`packages/${evalPath}`]: "@smthrs/eval-swebench",
      [`packages/${sibling}`]: "@smthrs/new-package",
      "apps/example": "@smthrs/example"
    }
    for (const [dir, name] of Object.entries(members)) {
      const path = join(root, dir)
      mkdirSync(path, { recursive: true })
      writeFileSync(join(path, "package.json"), JSON.stringify({ name, private: true, smthrs: { group: "tooling" } }))
    }
    const { manifests, packages, configs } = readWorkspaceInventory(root)
    assert.deepEqual(manifests.map(({ name }) => name), [sibling, evalPath])
    assert.equal(manifests[1]?.path, join(root, "packages", evalPath, "package.json"))
    assert.equal(manifests[1]?.manifest.name, "@smthrs/eval-swebench")
    assert.deepEqual(packages, [sibling])
    assert.deepEqual(configs, [{ name: sibling, path: join(root, "packages", sibling, "vitest.config.ts"), source: "" }])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("keeps non-library members in the full inventory used by barrel and containment checks", () => {
  const inventory = readWorkspaceInventory()
  for (
    const name of [
      "rpc",
      "smithers/ui",
      "smithers/ui/ui-styleguide",
      "smithers/ui/repo-view",
      "smithers/ui/terminal-frame",
      "smithers/ui/ui-css",
      "smithers/build/infra",
      "smithers/agent/regression",
      "smithers/agent/harness/benchmarks/swebench"
    ]
  ) {
    const member = inventory.manifests.find((entry) => entry.name === name)
    assert.ok(member, name)
    assert.equal(member.manifest.private, true, name)
    assert.ok(!inventory.packages.includes(name), name)
    assert.ok(!inventory.configs.some((config) => config.name === name), name)
  }
  assert.ok(inventory.packages.includes("smithers/flows"))
  assert.ok(inventory.packages.includes("smithers/flows/kernel"))
})

for (const name of ["repo-view", "terminal-frame"]) {
  it(`the private ${name} UI package retains its source exports and enforced Bun coverage`, () => {
    const { packagesDir, manifests } = readWorkspaceInventory()
    const directory = join(packagesDir, "smithers/ui", name)
    const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"))
    assert.ok(manifests.some((entry) => entry.name === `smithers/ui/${name}`))
    assert.equal(manifest.private, true)
    assert.deepEqual(manifest.exports["."], {
      types: "./src/index.ts", import: "./src/index.ts", default: "./src/index.ts"
    })
    // A path, not a bare word: Bun reads `test` as a filter over every file
    // below the package, which takes in repo-view's browser/ probes too.
    const unitDirectory = "./test"
    assert.equal(manifest.scripts.test, `bun test --isolate ${unitDirectory}`)
    const config = readFileSync(join(directory, "bunfig.toml"), "utf8")
    assert.match(config, /^coverage = true$/m)
    assert.match(config, /^coverageThreshold = \{ lines = 1\.0, functions = 1\.0 \}$/m)
    const declaration = readFileSync(join(directory, "PACKAGE.ts"), "utf8")
    assert.match(declaration, /const unitTests = Smithers\.NodeTest\(\{\s*runtime: Smithers\.Runtime\.Bun\(/)
    assert.ok(declaration.includes(`runner: Smithers.testSuite([${JSON.stringify(unitDirectory)}], { isolate: true })`))
    assert.match(declaration, /targets: \{[\s\S]*?\bunitTests\b/)
  })
}

it("the private ui-css kit keeps its Bun suite behind the scalar 100% coverage gate", () => {
  const { packagesDir } = readWorkspaceInventory()
  const directory = join(packagesDir, "smithers/ui/ui-css")
  const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"))
  assert.equal(manifest.private, true)
  assert.equal(manifest.publishConfig, undefined)
  assert.equal(manifest.scripts.test, "bun test tests")
  const config = readFileSync(join(directory, "bunfig.toml"), "utf8")
  assert.match(config, /^coverage = true$/m)
  assert.match(config, /^coverageThreshold = 1$/m)
  const declaration = readFileSync(join(directory, "PACKAGE.ts"), "utf8")
  assert.match(declaration, /const unitTests = Smithers\.NodeTest\(\{\s*runtime: Smithers\.Runtime\.Bun\(/)
  assert.match(declaration, /targets: \{[\s\S]*?\bunitTests\b/)
})
