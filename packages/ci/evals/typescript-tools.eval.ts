import { computeClosure, loadResolverConfig } from "@smthrs/build-cli/Resolver"
import { resolve } from "node:path"
import { expect, it } from "vitest"

// A green unit test is insufficient if an edit to the guide never selects that test.
// Follow the same literal file references that Smithers follows for file-sized Vitest units.
it("tracks both published pages and the compiled example from the tool guide test", async () => {
  const config = await loadResolverConfig({
    workspaceRoot: resolve(import.meta.dirname, "../../.."),
    tsconfig: "packages/ci/tsconfig.test.json"
  })
  const { result } = await computeClosure({
    config,
    entries: ["packages/ci/test/typescript-tools.test.ts"],
    references: true,
    compiler: false
  })
  expect(result.unresolved).toEqual([])
  expect(result.dynamic).toEqual([])
  expect(result.files.map((file) => file.path)).toEqual(expect.arrayContaining([
    "packages/ci/docs/reference/typescript-tools.md",
    "packages/ci/docs/splash/index.html",
    "packages/ci/test/fixtures/typescript-tools.ts"
  ]))
})
