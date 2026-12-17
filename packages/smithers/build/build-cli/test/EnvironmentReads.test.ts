import * as Fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import * as EnvironmentReads from "../src/internal/EnvironmentReads.ts"
import * as Reads from "../src/internal/ObservedReads.ts"

const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) Fs.rmSync(root, { recursive: true, force: true })
})

const values = { SHA: "a", SHA_LONG: "b", MISSING: undefined, UNRELATED: "private-value", MORE: "" }
const record = (files: Record<string, string>, overrides: Partial<Reads.Variables> = {}) => {
  const root = Fs.realpathSync(Fs.mkdtempSync(join(tmpdir(), "smithers-env-")))
  roots.push(root)
  const lines = Object.entries(files).map(([path, text]) => {
    Fs.writeFileSync(join(root, path), text)
    return `10 openat(AT_FDCWD<${root}>, ${JSON.stringify(path)}, O_RDONLY) = 3`
  })
  const result = Reads.record(Reads.read(() => lines, root), {
    root,
    ignore: [],
    startedMs: Infinity,
    variables: { values, text: "node test.js", ignored: () => new Set(), ...overrides }
  })
  if ("refusal" in result) throw new Error(result.refusal)
  return { result, root }
}

describe("environment dependencies in observed source", () => {
  it("matches complete shell variable names", () => {
    const { result } = record({ "test.js": "noop()" }, { text: "echo \"$SHA_LONG\" \"${MISSING-}\"" })
    expect(result.variables?.map(([name]) => name)).toEqual(["MISSING", "SHA_LONG"])
  })

  it("records exact reads and ignores comments, strings, types and longer names", () => {
    const { result, root } = record({
      "test.ts": `
        // process.env.UNRELATED
        const example = "process.env.MORE"
        type T = typeof process.env.SHA
        if (process.env?.SHA_LONG) check()
        process.env["MISSING"]
      `
    })
    expect(result.variables).toEqual([["MISSING", "-"], ["SHA_LONG", Reads.heldAs("b")]])
    expect(JSON.stringify(result)).not.toContain(values.UNRELATED)
    const changed = (env: Reads.Variables["values"]) =>
      Reads.changed(result, root, undefined, undefined, undefined, env)
    expect(changed({ ...values, SHA: "x", UNRELATED: "" })).toBeUndefined()
    expect(changed({ ...values, MISSING: "" })).toBe("the variable MISSING has another value")
    expect(changed({ ...values, SHA_LONG: "z" })).toBe("the variable SHA_LONG has another value")
  })

  it.each([0, Infinity])("counts syntax even in ignored tools and data files with search threshold %s", (limit) => {
    const { result } = record({
      "tool.cjs": "const prefix = \"SH\"; const key = prefix + \"A\"; process.env[key]",
      "data.tsx": "const { MORE: local = \"\", MISSING } = (process.env as NodeJS.ProcessEnv)!",
      "spec.mjs": "Bun.env[`SHA_LONG`]; import.meta.env?.MORE"
    }, {
      byValue: ["SHA_LONG"],
      ignored: (paths) => new Set(paths),
      readAsData: ["data.tsx"],
      searchFirstAbove: limit
    })
    expect(result.variables).toEqual([
      ["MISSING", "-"],
      ["MORE", Reads.heldAs("")],
      ["SHA", Reads.heldAs("a")],
      ["SHA_LONG", Reads.heldAs("b")]
    ])
  })

  it("follows imports, object aliases, membership checks and static template indexes", () => {
    const { result } = record({
      "test.mts": `
        import proc, { env as vars } from "node:process"
        import * as sys from "process"
        const key = "SHA"
        const { env: local } = require("node:process")
        const name = "MISSING"
        if (name in vars) report(local[key])
        sys.env.MORE
        proc["env"][\`\${key}_LONG\`]
        globalThis.process.env.NOT_GIVEN
        function unrelated(process: unknown) { return process.env.UNRELATED }
      `
    })
    expect(result.variables?.map(([name]) => name)).toEqual(["MISSING", "MORE", "SHA", "SHA_LONG"])
  })

  it("bounds compiler batches and keeps all candidates if a compiler cannot read the source", () => {
    const batch = EnvironmentReads.collect(["SHA", "MORE"])
    for (let n = 0; n < 129; n++) batch.source(n + ".js", Buffer.from("process.env.SHA"))
    batch.source("types.d.ts", Buffer.from("process.env.MORE"))
    expect([...batch.finish()]).toEqual(["SHA"])
    const broken = EnvironmentReads.collect(["SHA", "MORE"], () => {
      throw new Error("compiler unavailable")
    })
    broken.source("test.ts", Buffer.from("process.env.SHA"))
    expect([...broken.finish()]).toEqual(["SHA", "MORE"])
    const large = EnvironmentReads.collect(["SHA", "MORE"])
    const bytes = Buffer.alloc(EnvironmentReads.sourceLimit + 1)
    bytes.write("process.env.SHA")
    large.source("bundle.mjs", bytes)
    expect([...large.finish()]).toEqual(["SHA", "MORE"])
  })

  it("resolves local constants within their own scope without guessing dynamic keys", () => {
    const { result } = record({
      "file.cts": `
        const key = "SHA"
        function nested() { const key = "MORE"; return process.env[key] }
        const vars = process.env
        const { [key]: x, ...rest } = vars
        const name = get("UNRELATED")
        vars[name]
      `
    })
    expect(result.variables?.map(([name]) => name)).toEqual(["MORE", "SHA"])
  })
})
