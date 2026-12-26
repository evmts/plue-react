// Run from the installed workspace with node --import vibelang/register --test packages/rpc/test/WorkspaceContracts.test.mjs.
// Keep the build system and the consuming host out of the portable RPC suite's dependency graph.
import { Smithers } from "@smthrs/targets"
import { Redacted, Result } from "effect"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { createModelProbe, withRoute } from "../../smithers/agent/model-host/src/index.ts"
import { Package } from "../PACKAGE.ts"
import { ConfiguredModel } from "../src/index.ts"
import cuts from "../src/catalog/cuts.json" with { type: "json" }

test("local catalog discovery agrees with RPC, including inventory overflow", () => {
  const env = Object.fromEntries(Array.from({ length: 59 }, (_, index) => [
    `SMITHERS_MODEL_KEY_TEST_${index}_ORIGIN`, "http://localhost:4010"
  ]))
  const catalog = createModelProbe({ env, egress: false }).catalog()
  assert.deepEqual(catalog.seats, ConfiguredModel.modelSeatsOf("local"))
  assert.deepEqual(ConfiguredModel.ModelCatalogSchema.parse(catalog), catalog)
})

test("accepted generation plans construct the host route at the planned URL without dispatch", () => {
  const docker = "http://host.docker.internal:4010"
  for (const baseUrl of [
    docker, "http://localhost:4010", "http://127.42.0.1:4010", "http://[::1]:4010",
    "https://host.docker.internal:4010", "https://models.example"
  ]) {
    const credential = "FIXTURE"
    const listings = [{ name: credential, present: true, origins: [baseUrl] }]
    for (const protocol of ConfiguredModel.MODEL_PROTOCOLS) {
      if (protocol === "evaluation") continue
      const extraBody = { region: "eu" }
      const result = ConfiguredModel.planModelBinding({ protocol, baseUrl, modelId: "demo", credential, extraBody }, listings)
      if (baseUrl === docker) {
        assert.deepEqual(result, { ok: false, failure: { code: "endpoint_forbidden" } })
        continue
      }
      assert.equal(result.ok, true)
      const fixture = Redacted.make(JSON.stringify({ accessToken: "fixture", accountId: "example" }))
      const route = Result.getOrThrow(withRoute(result.plan, fixture, ({ endpoint, extraBody }) => ({
        url: endpoint.url, extraBody
      })))
      assert.deepEqual(route, { url: result.plan.url, extraBody })
    }
  }
})

// Expand real declarations over an isolated tree so restoring a removed file cannot change a checkout.
const declaredPaths = async (root, target) => {
  const paths = new Set()
  const visit = async (current) => {
    const { attrs, dependencies, inputs, target } = Smithers.Target.metadata(current)
    const anchor = target === "Filegroup" && attrs.cwd !== "." ? attrs.cwd : "packages/rpc"
    for (const input of inputs) {
      if (input._tag === "File") paths.add(Smithers.Input.resolvePath(anchor, input.path))
      if (input._tag === "Glob") {
        for (const path of await Smithers.Input.expandGlob(root, anchor, input)) paths.add(path)
      }
    }
    for (const dependency of dependencies) {
      if (Smithers.Target.metadata(dependency).target === "Filegroup") await visit(dependency)
    }
  }
  await visit(target)
  return [...paths]
}

test("each independent read changes the consuming target's declared inputs", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rpc-inputs-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const put = async (path, text) => {
    const file = join(root, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, text)
  }
  const declaration = "packages/rpc/scripts/refresh-failure-codes.d.mts"
  const setup = ["coverage-teardown", "test-process-environment", "vitest-root-temp"]
    .map((name) => `packages/repo-targets/test-utils/${name}.mjs`)
  const project = ["packages/rpc/tsconfig.json", "packages/rpc/tsconfig.test.json"]
  const inputs = {
    check: [declaration, ...project],
    bench: [...setup, ...project],
    unitTests: [
      ...setup, ...project, declaration, "packages/rpc/src/catalog/cuts.json", "packages/rpc/README.md",
      ".smithers/factory.json", "apps/tui/docs/README.md", ...cuts.deferred.flatMap((row) => row.sourcePaths)
    ]
  }
  for (const path of new Set(Object.values(inputs).flat())) await put(Smithers.Input.resolvePath("", path), "before")
  for (const [name, expected] of Object.entries(inputs)) {
    const target = Package[name]
    assert.equal(Smithers.Target.metadata(target).attrs.cache, false)
    const paths = await declaredPaths(root, target)
    const before = await Smithers.Input.digestFiles(root, paths)
    for (const path of expected) {
      assert.ok(paths.includes(path), `${name} is missing ${path}`)
      await put(path, "after")
      assert.notDeepEqual(await Smithers.Input.digestFiles(root, paths), before, path)
      await put(path, "before")
    }
  }
  const retired = [...cuts.rows.flatMap((row) => row.sourcePaths), "packages/rpc/testdata/live-doc/fixture.json"]
  const initial = await declaredPaths(root, Package.unitTests)
  for (const path of retired) {
    assert.ok(!initial.includes(path), path)
    await put(Smithers.Input.resolvePath("", path), "restored")
  }
  const restored = await declaredPaths(root, Package.unitTests)
  for (const path of retired) assert.ok(restored.includes(path), path)
})
