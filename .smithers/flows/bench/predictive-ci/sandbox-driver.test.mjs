/**
 * Security, isolation and contract tests for `sandbox-driver.mjs` and
 * `recipes.json`. Zero third-party repository execution on host.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { evaluatorInputs } from "./receipt.mjs"
import { buildResourceProfile, containerArgs, image, recipeFor, runArm } from "./sandbox-driver.mjs"

const recipes = JSON.parse(readFileSync(new URL("./recipes.json", import.meta.url), "utf8"))
const corpus = JSON.parse(
  readFileSync(new URL("../../../../packages/ci/benchmarks/predictive-repos.json", import.meta.url), "utf8")
)

const validOpts = {
  backend: "container",
  cachePolicy: "cold-cold",
  cpus: 4,
  memoryMb: 4096,
  pidsLimit: 512,
  timeoutSec: 1800,
  workers: 4
}

describe("sandbox-driver isolation policy and pinned recipes", () => {
  it("pins the container base image by immutable SHA-256 digest", () => {
    assert.match(image, /@sha256:[0-9a-f]{64}$/)
  })

  it("ships reviewed recipes matching pinned corpus commits with zero eliza references", () => {
    assert.ok(Array.isArray(recipes) && recipes.length >= 10)
    const corpusByRepo = new Map(corpus.map((entry) => [entry.repo, entry]))
    for (const recipe of recipes) {
      assert.doesNotMatch(JSON.stringify(recipe), /eliza/i)
      assert.match(recipe.commit, /^[0-9a-f]{40}$/)
      assert.match(recipe.baseCommit, /^[0-9a-f]{40}$/)
      assert.match(recipe.manager, /^pnpm@[0-9]+\.[0-9]+\.[0-9]+$/)
      assert.ok(Array.isArray(recipe.scripts) && recipe.scripts.length >= 2)
      assert.equal(recipe.scripts.at(recipe.buildLast ? -1 : 0), "build")
      assert.equal(new Set(recipe.scripts).size, recipe.scripts.length)
      const pin = corpusByRepo.get(recipe.repo)
      assert.ok(pin, `recipe ${recipe.repo} exists in predictive-repos.json`)
      assert.equal(recipe.commit, pin.commit, `recipe ${recipe.repo} commit matches pinned corpus`)
      assert.deepEqual(recipeFor({ repo: recipe.repo, commit: recipe.commit }), recipe)
    }
    assert.equal(recipeFor({ repo: "Effect-TS/effect", commit: "0".repeat(40) }), undefined)
    assert.throws(() => recipeFor({ repo: "elizaOS/eliza", commit: "0".repeat(40) }), /Forbidden repository/i)
    assert.throws(() => recipeFor({ repo: "org/elizaos-plugin", commit: "0".repeat(40) }), /Forbidden repository/i)
  })

  it("enforces cold-cold Docker isolation, positive resource bounds and deterministic profile digests", () => {
    const a = buildResourceProfile(validOpts)
    const b = buildResourceProfile(validOpts)
    const c = buildResourceProfile({ ...validOpts, cpus: 2 })

    assert.equal(a.profile.backend, "container")
    assert.equal(a.profile.cachePolicy, "cold-cold")
    assert.equal(a.profile.workers, 1)
    assert.equal(a.profile.remoteSpendAllowed, false)
    assert.equal(a.profile.hostExecutionAllowedForThirdParty, false)
    assert.match(a.digest, /^[0-9a-f]{64}$/)
    assert.equal(a.digest, b.digest)
    assert.notEqual(a.digest, c.digest)

    for (
      const bad of [
        { ...validOpts, backend: "self-local" },
        { ...validOpts, backend: "cfbox" },
        { ...validOpts, cachePolicy: "warm-warm-equivalent" }
      ]
    ) {
      assert.throws(() => buildResourceProfile(bad), /cold-cold Docker isolation/i)
    }

    for (
      const bad of [
        { ...validOpts, cpus: 0 },
        { ...validOpts, memoryMb: -1 },
        { ...validOpts, pidsLimit: 1.5 },
        { ...validOpts, timeoutSec: 0 },
        { ...validOpts, workers: 0 }
      ]
    ) {
      assert.throws(() => buildResourceProfile(bad), /positive integer/i)
    }
  })

  it("builds bounded, non-root, zero-host-mount and zero-secret Docker arguments", () => {
    const { profile } = buildResourceProfile(validOpts)
    const args = containerArgs(profile, "ephemeral-vol-1", "smthrs-bench-test")
    const joined = args.join(" ")

    assert.ok(args.includes("--rm"))
    assert.ok(args.includes("--init"))
    assert.ok(joined.includes("--cap-drop ALL"))
    assert.ok(joined.includes("--security-opt no-new-privileges"))
    assert.ok(joined.includes("--cpus 4"))
    assert.ok(joined.includes("--memory 4096m"))
    assert.ok(joined.includes("--pids-limit 512"))
    assert.ok(joined.includes("--user node"))
    assert.ok(joined.includes("--env CI=true"))
    assert.ok(joined.includes("--volume ephemeral-vol-1:/home/node"))
    assert.ok(joined.includes("--workdir /home/node"))

    // Zero host mounts, zero Docker socket, zero host credentials.
    const volumeValues = args.flatMap((arg, idx) => (arg === "--volume" ? [args[idx + 1]] : []))
    assert.deepEqual(volumeValues, ["ephemeral-vol-1:/home/node"])
    assert.doesNotMatch(joined, /docker\.sock|\.ssh|\.npmrc|GITHUB_TOKEN|NPM_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY/i)
  })

  it("refuses unreviewed, incomplete, duplicate or malformed script lists before spawning Docker", () => {
    const { profile } = buildResourceProfile(validOpts)
    const effect = recipes.find((r) => r.repo === "Effect-TS/effect")
    assert.ok(effect)

    assert.throws(
      () => runArm({ repo: "Effect-TS/effect", commit: "0".repeat(40) }, profile, ["build", "lint"], "baseline"),
      /Missing or incomplete pinned recipe/i
    )
    assert.throws(
      () => runArm({ repo: effect.repo, commit: effect.commit }, profile, ["build"], "baseline"),
      /Missing or incomplete pinned recipe/i
    )
    assert.throws(
      () => runArm({ repo: effect.repo, commit: effect.commit }, profile, ["lint", "build", "check"], "baseline"),
      /Missing or incomplete pinned recipe/i
    )
    assert.throws(
      () => runArm({ repo: effect.repo, commit: effect.commit }, profile, ["build", "build", "lint"], "baseline"),
      /Missing or incomplete pinned recipe/i
    )
    assert.throws(
      () => runArm({ repo: effect.repo, commit: effect.commit }, profile, ["build", "lint", "evil"], "baseline"),
      /Missing or incomplete pinned recipe/i
    )
    assert.throws(
      () => runArm({ repo: "elizaOS/eliza", commit: effect.commit }, profile, ["build", "lint"], "baseline"),
      /Forbidden repository/i
    )
  })
})

it("distinguishes compiled historical evaluation from package builds and source-only replay", (t) => {
  const repoRoot = mkdtempSync(join(tmpdir(), "benchmark-inputs-"))
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }))
  const write = (folder, name, value) => {
    mkdirSync(join(repoRoot, folder), { recursive: true })
    writeFileSync(join(repoRoot, folder, name), value)
  }
  const src = "packages/ci/src/predictive", dist = "packages/ci/dist/esm/predictive"
  write(src, "Policy.ts", "export const revision = 1")
  write(".smithers/flows/bench/predictive-ci", "flow.ts", "export const flow = 1")
  const request = { repoRoot, mode: "historical-replay", skipBuild: false }
  const fresh = evaluatorInputs({ ...request, mode: "fresh-paired" })
  assert.equal(fresh.benchmarkCode, "source")
  assert.equal(fresh.inputSha256.compiledHistory, null)
  assert.deepEqual(evaluatorInputs({ ...request, skipBuild: true }), fresh)
  write(dist, "BenchmarkHistorical.js", "export const revision = 2")
  const built = evaluatorInputs(request)
  assert.equal(built.benchmarkCode, "source+compiled-history")
  assert.match(built.inputSha256.compiledHistory, /^[0-9a-f]{64}$/)
  assert.notEqual(built.predictorSha256, fresh.predictorSha256)
  write(src, "Policy.ts", "export const revision = 3")
  assert.notEqual(evaluatorInputs(request).predictorSha256, built.predictorSha256)
  write(dist, "BenchmarkHistorical.js", "export const revision = 4")
  assert.notEqual(evaluatorInputs(request).inputSha256.compiledHistory, built.inputSha256.compiledHistory)
})
