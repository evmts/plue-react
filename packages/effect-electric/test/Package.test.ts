import { ElectricCollection, type ShapeProxy, type ShapeSource } from "@smthrs/effect-electric"
import { Effect, Schema, Stream } from "effect"
import { readFileSync } from "node:fs"
import { findPackageJSON } from "node:module"
import { expect, test } from "vitest"

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8")
const manifest = JSON.parse(read("../package.json")) as {
  name: string
  peerDependencies: Record<string, string>
}

test("the memory-only install lists and resolves every required peer at its exact version", async () => {
  const example = read("../README.md").split("```json\n")[1]!.split("```")[0]!
  expect(JSON.parse(example).dependencies).toEqual({
    [manifest.name]: "workspace:*",
    ...manifest.peerDependencies
  })
  for (const [name, version] of Object.entries(manifest.peerDependencies)) {
    const path = findPackageJSON(name, import.meta.url)
    expect(path, name).toBeDefined()
    expect(JSON.parse(readFileSync(path!, "utf8"))).toMatchObject({ name, version })
  }
  // Import the public entry and construct a collection without persistence or a host-specific SQLite layer.
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const notes = yield* ElectricCollection.make({
      id: "memory-only",
      schema: Schema.Struct({ id: Schema.String }),
      getKey: (row) => row.id,
      shape: { url: "https://electric.test/v1/shape" },
      onValidatedResponse: () => Effect.void
    })
    const receipt: Effect.Effect<void> = notes.currentApplied
    const applied: Stream.Stream<void> = notes.applied
    expect(Effect.isEffect(receipt)).toBe(true)
    expect(Stream.isStream(applied)).toBe(true)
  })))
})

test("the reference includes the receipt, source and guard declarations", () => {
  const api = read("../docs/api.md")
  const source: Pick<ShapeSource.Source, "cacheNamespace"> = { cacheNamespace: "example" }
  const options: Pick<ShapeProxy.Options, "rowAccess"> = {
    rowAccess: { keyColumns: ["id"], allows: () => true }
  }
  const fields = ["onValidatedResponse", "applied", "currentApplied", ...Object.keys(source), ...Object.keys(options)]
  for (const name of fields) {
    expect(api).toMatch(new RegExp(`readonly ${name}\\??:`))
  }
  expect(read("../docs/sync-policy.md")).toContain("409 must-refetch")
})
