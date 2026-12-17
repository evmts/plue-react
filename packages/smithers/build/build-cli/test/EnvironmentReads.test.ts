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

  it.each([
    "const { env: { SHA } } = process",
    "const { ['env']: { SHA: ref = '' } } = require('node:process')",
    "let SHA; ({ SHA } = process.env)",
    "const out = {}; ({ SHA: out.ref } = process.env)",
    "({ env: vars } = process); vars.SHA",
    "let vars; ({ env: vars } = process); vars.SHA",
    "let env; ({ env } = process); env['SHA']",
    "let vars; { ({ ['env']: vars = {} } = Bun) }; vars.SHA",
    "let vars; vars = process.env; vars.SHA",
    "let vars, other; vars = other = process.env; vars.SHA",
    "let vars; vars ??= process.env; vars.SHA",
    "let vars; vars ||= process.env; vars.SHA",
    "let vars = true; vars &&= process.env; vars.SHA",
    "let vars; const alias = (vars ??= process.env); alias.SHA",
    "let vars; const alias = (vars ??= other); alias.MORE; process.env.SHA",
    "let vars = process; const alias = (vars ||= process.env); alias.env.SHA",
    "let proc = require('process'); let vars = proc.env; vars.SHA",
    "let proc; proc = process; proc.env.SHA",
    "let ref; ({ env: { ['SHA']: ref } = {} } = Bun)",
    "let ref, others; ({ SHA: ref, ...others } = import.meta.env)"
  ])("tracks only the destructured variable in %s", (source) => {
    const { result } = record({ "check.ts": source })
    expect(result.variables).toEqual([["SHA", Reads.heldAs("a")]])
  })

  it.each([
    "let { env: vars } = process; function unused() { vars = process }; if (vars.SHA === '2') fail()",
    "let vars = process; function unused() { vars = process.env }; vars.env.SHA",
    "let vars = process.env; if (false) vars = process; vars['SHA']",
    "let vars = process; if (false) ({ env: vars } = process); const { env: { SHA } } = vars",
    "const key = 'SHA'; function unused() { key = process }; process.env[key]"
  ])("keeps the earlier read when an assignment may not run in %s", (source) => {
    const { result } = record({ "check.ts": source })
    expect(result.variables).toEqual([["SHA", Reads.heldAs("a")]])
  })

  it.each([
    "var { env: vars } = process; if (false) var { nested: { vars } } = {}; if (vars.SHA === '2') fail()",
    "var vars = process.env; if (false) var vars; vars.SHA",
    "var vars = process; if (false) var vars = process.env; vars.env.SHA",
    "var vars; { var vars = process.env }; vars.SHA",
    "function check() { { var { env: vars } = process }; vars.SHA }; typeof vars !== 'undefined' && vars.MORE",
    "const vars = process.env; function check() { var vars; vars.MORE }; vars.SHA",
    "const vars = process.env; for (let vars = {}; false;) vars.MORE; vars.SHA",
    "const vars = process.env; for (const vars in {}) vars.MORE; vars.SHA",
    "const vars = process.env; for (const { nested: { vars } } of []) vars.MORE; vars.SHA",
    "const vars = process.env; try {} catch (vars) { vars.MORE }; vars.SHA",
    "try { throw 0 } catch (vars) { var { env: vars } = process; if (vars.SHA === '2') throw Error() }",
    "try { throw 0 } catch (vars) { { var vars = process.env }; vars.SHA }; vars?.MORE",
    "const key = 'SHA'; for (const key of []) process.env[key]; process.env[key]"
  ])("preserves var identities and isolates lexical declarations in %s", (source) => {
    const { result } = record({ "check.ts": source })
    expect(result.variables).toEqual([["SHA", Reads.heldAs("a")]])
  })

  it("writes a var initializer to the catch parameter and preserves the outer object", () => {
    const { result } = record({
      "check.ts": `
        var vars = process
        try { throw 0 } catch (vars) {
          var { env: vars } = process
          use(vars.SHA)
        }
        use(vars.env.SHA_LONG, vars.MORE)
      `
    })
    expect(result.variables?.map(([name]) => name)).toEqual(["SHA", "SHA_LONG"])
  })

  it("keeps both possible identities through a second alias", () => {
    const { result } = record({
      "check.ts": `
        let source = process
        if (flag) source = process.env
        let alias = source
        alias = source
        const { SHA } = alias
        if ("MORE" in alias) use(SHA)
        alias.env.SHA_LONG
      `
    })
    expect(result.variables?.map(([name]) => name)).toEqual(["MORE", "SHA", "SHA_LONG"])
  })

  it("distinguishes process imports and static keys from unrelated bindings", () => {
    const { result } = record({
      "check.ts": `
        import proc from "process"
        import { env, cwd } from "node:process"
        let vars
        { let vars; ({ env: vars } = proc); vars.SHA }
        vars.MORE
        const [first] = ["MORE"]
        const { "SHA": ref } = env
        const { env: { SHA_LONG } } = other
        if (proc.env[\`prefix_\${cwd()}\`]) use(SHA_LONG)
        if (proc.env[first + suffix]) use(ref)
      `
    })
    expect(result.variables).toEqual([["SHA", Reads.heldAs("a")]])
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
