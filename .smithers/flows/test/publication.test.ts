import assert from "node:assert/strict"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { test, type TestContext } from "node:test"
import { commandRunner } from "../release-support/io.ts"
import { operations } from "../release-support/operations.ts"
import { type Candidate, ReleaseError } from "../release-support/schema.ts"
import type { ReleaseGateSet } from "../release/gates/flow.ts"
import { publishedPackages } from "../release/pack-release.mjs"
import { candidateIntegrity, consumerTags, integrity } from "../release/publish-release.mjs"
import { releaseGateCommand, releaseGates } from "../release/release-gates.mjs"
import { releaseInput, repository } from "./fixtures.ts"

// Each package takes its consumer tags: `smithers-ci` takes `latest` with `next` on a
// prerelease. `release/publish-release.test.mjs` pins `consumerTags`.
const consumerTagCount = (packages: ReadonlyArray<{ name: string; version: string }>) =>
  packages.flatMap(consumerTags).length

const fixture = async (
  test: TestContext,
  options: { gates?: ReleaseGateSet; version?: string; tagRead?: () => string; newNames?: ReadonlySet<string> } = {}
) => {
  const repo = await repository(test)
  const version = options.version ?? repo.evidence.version
  await writeFile(join(repo.root, "pnpm-workspace.yaml"), "packages:\n  - \"packages/*\"\n")
  for (const [index, name] of publishedPackages.entries()) {
    const directory = name === "@smthrs/cli" ? "smithers" : `package-${index}`
    await mkdir(join(repo.root, "packages", directory), { recursive: true })
    await writeFile(
      join(repo.root, "packages", directory, "package.json"),
      JSON.stringify({ name, version, smthrs: { group: "engine" } })
    )
  }
  repo.git("add", ".")
  repo.git("commit", "-m", "release roster fixture")
  const sourceSha = repo.git("rev-parse", "HEAD")
  const directory = `.flows/releases/npm/${version}/${sourceSha}`
  await mkdir(join(repo.root, directory), { recursive: true })
  const packages = publishedPackages.map((name, index) => ({
    name,
    version,
    filename: `package-${index}.tgz`,
    integrity: integrity(Buffer.from(name))
  }))
  for (const entry of packages) await writeFile(join(repo.root, directory, entry.filename), entry.name)
  const manifest = { schemaVersion: 1, source: { sha: sourceSha, tag: `v${version}`, dirty: false }, packages }
  const hash = candidateIntegrity(manifest)
  const candidate: Candidate = {
    directory,
    digest: hash,
    sourceSha,
    version,
    packageCount: packages.length,
    approvalPrompt: ""
  }
  await writeFile(join(repo.root, directory, "manifest.json"), JSON.stringify(packages))
  await writeFile(join(repo.root, directory, "release-manifest.json"), JSON.stringify(manifest))
  for (const runtime of ["26.4.0"]) {
    const smoke = { schemaVersion: 1, status: "passed", candidateIntegrity: hash, toolchain: { node: `v${runtime}` } }
    await writeFile(join(repo.root, directory, `smoke-node-${runtime}.json`), JSON.stringify(smoke))
    await writeFile(join(repo.root, directory, "smoke-evidence.json"), JSON.stringify(smoke))
  }
  // The receipt the checks step produces and the pack step files; verification refuses a candidate without it.
  const gates = options.gates ?? { inventory: releaseGates, exceptions: [] }
  await writeFile(
    join(repo.root, directory, "gate-evidence.json"),
    JSON.stringify({ ran: gates.inventory.map((gate) => gate.name), exceptions: gates.exceptions })
  )
  const registry = new Map(packages.slice(0, -1).map((entry) => [`${entry.name}@${version}`, entry.integrity]))
  const publishes: string[][] = []
  const promotions: string[][] = []
  const versionViews = new Set<string>()
  const tags = new Map<string, string>()
  const tagRead = options.tagRead
  const newNames = options.newNames
  const ops = operations({
    root: repo.root,
    gates,
    run: async (command, args, options) => {
      if (command === "git") return commandRunner(repo.root)(command, args, options)
      assert.ok(command === "pnpm" || command === "npm")
      if (args[0] === "dist-tag") {
        assert.equal(command, "npm")
        assert.equal(registry.size, packages.length)
        assert.equal(versionViews.size, packages.length)
        promotions.push([...args])
        return ""
      }
      if (args[0] === "view" && args[2]?.startsWith("dist-tags.")) {
        assert.equal(command, "npm")
        if (tagRead) return tagRead()
        const current = tags.get(`${args[1]}:${args[2].slice("dist-tags.".length)}`)
        return current === undefined ? "" : JSON.stringify(current)
      }
      if (args[0] === "view" && args[2] === "name") {
        assert.equal(command, "npm")
        if (newNames?.has(args[1]!)) throw new ReleaseError({ step: "registry", message: "E404" })
        return JSON.stringify(args[1])
      }
      if (args[0] === "view") {
        const value = registry.get(args[1]!)
        if (value === undefined) throw new ReleaseError({ step: "registry", message: "ERR_PNPM_FETCH_404" })
        if (args[2] === "version") {
          assert.equal(command, "npm")
          versionViews.add(args[1]!)
          return JSON.stringify(version)
        }
        return JSON.stringify(value)
      }
      assert.equal(args[0], "publish")
      publishes.push([...args])
      const entry = packages.find((item) => basename(args[1]!) === item.filename)!
      assert.ok(entry)
      registry.set(`${entry.name}@${version}`, entry.integrity)
      return ""
    }
  })
  const input = releaseInput(
    { phase: "publish", dryRun: false, requireContentApproval: false, provenance: false },
    version
  )
  return { ...repo, directory, candidate, packages, registry, publishes, promotions, tags, ops, input }
}

test("the publisher rechecks both runtime receipts and publishes only missing exact packages", async (test) => {
  const state = await fixture(test)
  const verified = await state.ops.verifyCandidate({ input: state.input, candidate: state.candidate })
  // The fixture stocks the registry with every package but the last, so exactly one is
  // pending out of the whole roster. The roster's size is `release/pack-release.mjs`'s
  // decision and `release/pack-release.test.mjs` pins it; restating it here too would
  // only mean a third file to edit whenever a package joins or leaves the release.
  assert.match(verified.approvalPrompt, new RegExp(`1 pending of ${publishedPackages.length} packages\\.`))
  const result = await state.ops.publish({ input: state.input, candidate: verified })
  assert.deepEqual(result.published, [state.packages.at(-1)!.name])
  assert.equal(state.publishes.length, 1)
  assert.ok(state.publishes[0]!.includes("--provenance=false"))
  assert.equal(state.publishes[0]![state.publishes[0]!.indexOf("--tag") + 1], "staging")
  assert.equal(state.promotions.length, consumerTagCount(state.packages))
  assert.deepEqual(state.promotions.at(-1), ["dist-tag", "add", `smthrs@${state.input.version}`, "next"])
  await state.ops.publish({ input: state.input, candidate: verified })
  assert.equal(state.publishes.length, 1)
})

for (const version of ["1.0.0", "1.0.0-rc.2"]) {
  test(`a local release never moves a newer consumer tag back (${version})`, async (test) => {
    const state = await fixture(test, { version })
    const tag = version.includes("-") ? "next" : "latest"
    const [first, ...rest] = state.packages
    state.tags.set(`${first!.name}:${tag}`, version.includes("-") ? "1.0.0-rc.10" : "2.0.0")
    const verified = await state.ops.verifyCandidate({ input: state.input, candidate: state.candidate })
    assert.ok(
      verified.approvalPrompt.includes(version.includes("-") ? "(next, plus latest for smithers-ci)" : "(latest)")
    )
    const result = await state.ops.publish({ input: state.input, candidate: verified })
    assert.deepEqual(result.published, [state.packages.at(-1)!.name])
    assert.deepEqual(
      state.promotions,
      rest.flatMap((entry) =>
        consumerTags(entry).map((consumer) => ["dist-tag", "add", `${entry.name}@${version}`, consumer])
      )
    )
  })
}

test("local publication accepts absent tags but refuses failed or invalid tag reads", async (test) => {
  const absent = await fixture(test, {
    tagRead: () => {
      throw new Error("E404")
    }
  })
  await absent.ops.publish({ input: absent.input, candidate: absent.candidate })
  assert.equal(absent.promotions.length, consumerTagCount(absent.packages))
  for (
    const tagRead of [
      () => {
        throw new Error("E403")
      },
      () => "not-json",
      () => "E404",
      () => JSON.stringify("not-semver")
    ]
  ) {
    const state = await fixture(test, { tagRead })
    await assert.rejects(state.ops.publish({ input: state.input, candidate: state.candidate }))
    assert.deepEqual(state.promotions, [])
  }
})

test("verification reads the gate receipt into the approval prompt and refuses a candidate without one or with another inventory's", async (test) => {
  const state = await fixture(test)
  const verified = await state.ops.verifyCandidate({ input: state.input, candidate: state.candidate })
  assert.match(
    verified.approvalPrompt,
    new RegExp(`Gates: ${releaseGates.length} passed\\. Every release\\.yml gate ran on this host\\.`)
  )
  assert.match(verified.approvalPrompt, /gate-evidence\.json/)
  // A receipt from a shorter inventory is not this release's proof.
  const receipt = join(state.root, state.directory, "gate-evidence.json")
  await writeFile(receipt, JSON.stringify({ ran: releaseGates.slice(1).map((gate) => gate.name), exceptions: [] }))
  await assert.rejects(
    state.ops.verifyCandidate({ input: state.input, candidate: state.candidate }),
    /Gate evidence does not match the release inventory/
  )
  await assert.rejects(
    state.ops.publish({ input: state.input, candidate: state.candidate }),
    /Gate evidence does not match the release inventory/
  )
  assert.equal(state.publishes.length, 0)
  await rm(receipt)
  await assert.rejects(
    state.ops.verifyCandidate({ input: state.input, candidate: state.candidate }),
    /Missing gate evidence/
  )
  assert.equal(state.publishes.length, 0)
})

test("a declared exception reaches the approval prompt by name and reason", async (test) => {
  // Inject a foreign-host partition so the prompt's reporting is independent of this test host.
  const skipped = releaseGates.find((gate) => gate.target === "//packages/smithers/flows/jj-wasm:wasmReproducibility")!
  const exception = {
    name: skipped.name,
    command: releaseGateCommand(skipped),
    reason: "this host has no wasm32 target"
  }
  const state = await fixture(test, {
    gates: { inventory: releaseGates.filter((gate) => gate !== skipped), exceptions: [exception] }
  })
  const verified = await state.ops.verifyCandidate({ input: state.input, candidate: state.candidate })
  assert.match(
    verified.approvalPrompt,
    new RegExp(`Gates: ${releaseGates.length - 1} passed\\. 1 release\\.yml gate\\(s\\) did NOT run on this host`)
  )
  assert.match(verified.approvalPrompt, /Rebuild and byte-compare flows_jj\.wasm: this host has no wasm32 target/)
  assert.doesNotMatch(verified.approvalPrompt, /Every release\.yml gate ran/)
})

test("verification refuses a new unscoped name before the approval prompt", async (test) => {
  // The fixture's registry lacks only the last package's version, so only its name is read.
  const pending = publishedPackages.at(-1)!
  assert.ok(!pending.startsWith("@"), `${pending} is unscoped`)
  const state = await fixture(test, { newNames: new Set([pending]) })
  await assert.rejects(
    state.ops.verifyCandidate({ input: state.input, candidate: state.candidate }),
    (error) => String(error).includes(`npm has no package named ${pending}. `)
  )
  await assert.rejects(
    state.ops.publish({ input: state.input, candidate: state.candidate }),
    /npm has no package named/
  )
  assert.equal(state.publishes.length, 0)
})

test("registry conflicts, tampered smoke receipts and stale source each refuse the whole publication", async (test) => {
  const state = await fixture(test)
  const entry = state.packages[0]!
  state.registry.set(`${entry.name}@${entry.version}`, "sha512-other-bytes")
  await assert.rejects(
    state.ops.publish({ input: state.input, candidate: state.candidate }),
    /Registry integrity mismatch/
  )
  assert.equal(state.publishes.length, 0)
  state.registry.set(`${entry.name}@${entry.version}`, entry.integrity)
  await writeFile(
    join(state.root, state.directory, "smoke-node-26.4.0.json"),
    JSON.stringify({ status: "passed", candidateIntegrity: "wrong", toolchain: { node: "v26.4.0" } })
  )
  await assert.rejects(state.ops.publish({ input: state.input, candidate: state.candidate }), /Missing verified Node/)
  assert.equal(state.publishes.length, 0)
  await writeFile(join(state.root, "README.md"), "Changed source\n")
  state.git("add", "README.md")
  state.git("commit", "-m", "intervening source change")
  await assert.rejects(state.ops.publish({ input: state.input, candidate: state.candidate }), /Source HEAD changed/)
  assert.equal(state.publishes.length, 0)
})
