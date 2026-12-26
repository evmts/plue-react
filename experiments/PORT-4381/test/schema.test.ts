import assert from "node:assert/strict"
import { test } from "node:test"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { analyze, type Module } from "../src/module.ts"
import { declarationOf, toJson } from "../src/schema.ts"

const moduleOf = (file: string, source: string): Module => {
  const analysis = analyze(file, new TextEncoder().encode(source))
  assert.ok("module" in analysis, "the test's own source must parse")
  return analysis.module
}
const read = (payload: string, before = "", others: Record<string, string> = {}) => {
  const files = new Map(Object.entries(others).map(([name, source]) => [name, moduleOf(name, source)]))
  return declarationOf(
    moduleOf(
      "/flow.ts",
      `import { Flow } from "@smthrs/flow"\nimport * as Schema from "effect/Schema"\n${before}\nexport default Flow.make("t", { description: "d", payload: ${payload}, body })`
    ),
    (_from, specifier) => files.get(specifier)
  )!
}
const properties = (payload: string, before?: string, others?: Record<string, string>) => {
  const declaration = read(payload, before, others)
  assert.equal(declaration.opaque, undefined)
  return declaration.input!.schema.properties
}

test("constants, spreads, checks and imports are followed", () => {
  assert.deepEqual(properties(`Schema.Struct({ ...common, size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX * 2 })) })`, `import { common } from "./common.ts"\nconst MAX = 5`, {
    "./common.ts": `import { Schema } from "effect"\nexport const common = { mode: Schema.Literals(["a", "b"]) } as const`
  }), {
    mode: { type: "string", enum: ["a", "b"] },
    size: { type: "integer", minimum: 1, maximum: 10 }
  })
})

test("a helper that only returns an expression is applied, each time with its own arguments", () => {
  assert.deepEqual(
    properties(
      `{ a: withDefault(Schema.String, "x"), b: withDefault(Schema.Boolean, true) }`,
      `import * as Effect from "effect/Effect"
const withDefault = <S extends Schema.Top>(schema: S, value: unknown) =>
  Schema.withDecodingDefaultKey(Effect.succeed(value))(Schema.withConstructorDefault(Effect.succeed(value))(schema))`
    ),
    { a: { type: "string" }, b: { type: "boolean" } }
  )
})

test("schema classes are listed by reference", () => {
  const { input } = read("Schema.Struct({ item: Item })", `class Item extends Schema.Class<Item>("Item")({ id: Schema.String }) {}`)
  assert.equal(Object.keys(input!.definitions).length, 1)
})

test("nothing a module wrote is run", () => {
  const { opaque } = read(`Schema.Struct({ a: Schema.String.check(Schema.makeFilter((value) => { throw new Error("ran") })) })`)
  assert.equal(opaque, undefined)
  for (const payload of ["process.env", "Schema.Struct(build())", "globalThis.schema", "Schema.String.pipe(change)"]) {
    const refused = read(payload, "const build = () => { globalThis.ran = true; return {} }\nconst change = (schema) => schema")
    assert.equal(refused.input, undefined, payload)
    assert.match(refused.opaque!, /\/flow\.ts:\d+:\d+/, payload)
  }
  assert.equal("ran" in globalThis, false)
})

test("values defined by themselves, and endless helpers, are refused", () => {
  assert.match(read("loop", "const loop = Schema.Struct({ loop })").opaque!, /defined by itself/)
  assert.match(read("again(1)", "const again = (n) => again(n)").opaque!, /Too much|Maximum call stack/)
})

test("problems carry their place", () => {
  const analysis = analyze("/x.ts", new TextEncoder().encode("const a = 1\nconst = 2\n"))
  assert.ok("problem" in analysis)
  assert.deepEqual([analysis.problem.line, analysis.problem.column], [2, 7])
})

test("2,000 random schemas read the same as they evaluate", () => {
  let seed = 4381
  const pick = (count: number) => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0
    return (seed >>> 8) % count
  }
  const leaf = () =>
    [
      "Schema.String",
      "Schema.NonEmptyString",
      "Schema.Number",
      "Schema.Int",
      "Schema.Finite",
      "Schema.Boolean",
      "Schema.Null",
      `Schema.Literal(${pick(2) === 0 ? pick(9) : JSON.stringify(`l${pick(9)}`)})`,
      `Schema.Literals(["a", "b", "c${pick(9)}"])`,
      `Schema.String.check(Schema.isMinLength(${pick(5)}), Schema.isMaxLength(${5 + pick(5)}))`,
      `Schema.String.check(Schema.isPattern(/^[a-${"wxyz"[pick(4)]}]+$/))`,
      `Schema.Int.check(Schema.isBetween({ minimum: ${-pick(9)}, maximum: 10 + ${pick(9)} }))`,
      `Schema.String.check(Schema.makeFilter((value) => value.length > ${pick(9)}, { message: "too short" }))`,
      `Schema.String.annotate({ description: \`field \${${pick(9)}}\` })`
    ][pick(14)]!
  const schema = (depth: number): string =>
    depth === 0 ? leaf() : [
      leaf,
      () => struct(depth - 1),
      () => `Schema.Array(${schema(depth - 1)})`,
      () => `Schema.NullOr(${schema(depth - 1)})`,
      () => `Schema.Union([${schema(depth - 1)}, ${schema(depth - 1)}])`,
      () => `Schema.Record(Schema.String, ${schema(depth - 1)})`,
      () => `Schema.Tuple([${schema(depth - 1)}, ${schema(depth - 1)}])`
    ][pick(7)]!()
  const field = (depth: number) =>
    [
      () => schema(depth),
      () => `Schema.optionalKey(${schema(depth)})`,
      () => `Schema.optional(${schema(depth)})`,
      () => `withDefault(${leaf()}, "x")`
    ][pick(4)]!()
  const struct = (depth: number) =>
    `Schema.Struct({ ${pick(2) === 0 ? "...common, " : ""}${
      Array.from({ length: 1 + pick(4) }, (_, index) => `f${index}: ${field(depth)}`).join(", ")
    } })`
  const before = `import * as Effect from "effect/Effect"
const common = { shared: Schema.optionalKey(Schema.String) }
const withDefault = (schema, value) => Schema.withDecodingDefaultKey(Effect.succeed(value))(schema)`
  for (let round = 0; round < 2_000; round++) {
    const source = struct(3)
    const actual = new Function("Schema", "Effect", `${before.replace(/^import.*$/m, "")}\nreturn ${source}`)(Schema, Effect)
    const { input, opaque } = read(source, before)
    assert.equal(opaque, undefined, source)
    assert.deepEqual(input, toJson(actual), source)
  }
})
