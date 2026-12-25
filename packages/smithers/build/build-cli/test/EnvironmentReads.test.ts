import * as Fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import * as EnvironmentReads from "../src/internal/EnvironmentReads.ts"
import * as Reads from "../src/internal/ObservedReads.ts"
import { parseModules } from "../src/internal/ParseModule.ts"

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
  it.each(["write", "reopen", "read-write"])("tracks environment reads of newly created source (%s)", (mode) => {
    const root = Fs.realpathSync(Fs.mkdtempSync(join(tmpdir(), "smithers-env-")))
    roots.push(root)
    const file = join(root, "bundle.js")
    Fs.writeFileSync(file, "process.env.SHA")
    const flags = mode === "read-write" ? "O_RDWR" : "O_WRONLY"
    const lines = [
      "10 newfstatat(AT_FDCWD, \"bundle.js\", 0x1, AT_SYMLINK_NOFOLLOW) = -1 ENOENT (No such file or directory)",
      `10 openat(AT_FDCWD, "bundle.js", ${flags}|O_CREAT|O_TRUNC, 0644) = 3`
    ]
    if (mode === "reopen") lines.push("10 openat(AT_FDCWD, \"bundle.js\", O_RDONLY) = 4")
    const result = Reads.record(Reads.read(() => lines, root), {
      root,
      ignore: [],
      startedMs: Infinity,
      variables: { values, text: "npm ci", ignored: () => new Set() }
    })
    if ("refusal" in result) throw new Error(result.refusal)
    expect(result.reads).toContainEqual(["bundle.js", Reads.measure(file), "-"])
    expect(result.variables ?? []).toEqual(mode === "write" ? [] : [["SHA", Reads.heldAs("a")]])
  })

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
    "let env; ({ env = process.env } = options); env.SHA",
    "let rest; ({ ...rest } = options); const copy = { ...rest }; process.env.SHA",
    "let item; for (item of items) use(item); process.env.SHA",
    "const label = 'ok'; export { label }; process.env.SHA",
    "const proc = await import('node:process'); proc.env.SHA",
    "const { env } = await import('process'); env.SHA",
    "const vars = other ?? process.env; vars.SHA",
    "const vars = other || process.env; vars.SHA",
    "const vars = useBun ? Bun.env : process.env; vars.SHA",
    "const g = flag ? globalThis : globalThis.globalThis; g.process.env.SHA",
    "function inspect(vars = process.env) { if (vars) check(vars.SHA) }",
    "function inspect({ env } = process) { return env.SHA }",
    "const { vars = process.env } = options; while (vars) { check(vars.SHA); break }",
    "for (let vars = process.env; vars; ) { check(vars.SHA); break }",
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
    "let ref; ({ env: { ['SHA']: ref } = {} } = Bun)"
  ])("tracks only the selected variable in %s", (source) => {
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
    "const key = 'SHA'; for (const key of ['MORE']) { void key }; process.env[key]"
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
        use(first, cwd(), ref, SHA_LONG)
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

  it("stops parsing once a batch or an uncertain read captures every name", () => {
    const batches: Array<number> = []
    const collect = () =>
      EnvironmentReads.collect(["SHA", "MORE"], (inputs) => {
        batches.push(inputs.length)
        return parseModules(inputs)
      })
    const first = collect()
    const text = Buffer.from("process.env.SHA; process.env.MORE")
    for (let n = 0; n < 130; n++) first.source(n + ".js", text)
    expect([...first.finish()]).toEqual(["SHA", "MORE"])
    expect(batches).toEqual([128])
    const second = collect()
    second.source("first.ts", text)
    second.uncertain()
    expect([...second.finish()]).toEqual(["SHA", "MORE"])
    expect(batches).toEqual([128])
  })

  it("keeps the same file digests before and after every variable is retained", () => {
    const large = "process.env." + "x".repeat(EnvironmentReads.sourceLimit)
    const small = "process.env.SHA"
    const { result, root } = record({ "a.js": large, "b.js": small })
    const before = record({ "b.js": small, "z.js": large }).result
    const state = (r: typeof result) => r.reads.find(([path]) => path === "b.js")?.[1]
    expect(result.variables?.map(([name]) => name)).toEqual(Object.keys(values).sort())
    expect(state(result)).toBe(Reads.measure(join(root, "b.js")))
    expect(state(result)).toBe(state(before))
    expect(Reads.changed(result, root, undefined, undefined, undefined, values)).toBeUndefined()
    Fs.writeFileSync(join(root, "b.js"), small + " + 1")
    expect(Reads.changed(result, root, undefined, undefined, undefined, values)).toContain("b.js")
  })

  it("resolves local constants within their own scope without guessing dynamic keys", () => {
    const { result } = record({
      "file.cts": `
        const key = "SHA"
        function nested() { const key = "MORE"; return process.env[key] }
        const vars = process.env
        const { [key]: x } = vars
        void x
      `
    })
    expect(result.variables?.map(([name]) => name)).toEqual(["MORE", "SHA"])
  })

  const allVariables = ["MISSING", "MORE", "SHA", "SHA_LONG", "UNRELATED"]

  it.each([
    ["mixed global and process aliases", "const g = flag ? globalThis : process; g.env?.SHA"],
    ["mixed environment and global aliases", "const vars = flag ? process.env : globalThis; vars.SHA"],
    ["named export of environment", "const vars = process.env; export { vars as values }"],
    ["named export of process", "import proc from 'process'; export { proc }"],
    ["dynamic process binding", "const { [key]: value } = process"],
    ["process passed to a binary expression", "const name = process.env + suffix"],
    ["unresolved nested target", "({ env: holder.vars } = process)"],
    ["dynamic bracket read", "const k = getKey(); process.env[k]"],
    ["dynamic template index", "import proc, { cwd } from 'node:process'; proc.env[`prefix_${cwd()}`]"],
    ["computed non-constant index", "const [first] = ['MORE']; process.env[first + suffix]"],
    ["dynamic for..of loop", "const keys = []; for (const key of keys) process.env[key]"],
    ["dynamic in check", "const k = getKey(); if (k in process.env) use()"],
    ["dynamic destructuring key", "const k = getKey(); const { [k]: v } = process.env; void v"],
    ["object rest on process", "const { ...rest } = process; use(rest)"],
    ["object rest on process.env", "const { SHA, ...rest } = process.env; void [SHA, rest]"],
    ["object rest assignment on import.meta.env", "let ref, others; ({ SHA: ref, ...others } = import.meta.env)"],
    ["object spread from process.env", "const copy = { ...process.env }; void copy"],
    ["object spread from process", "const copy = { ...process }; void copy"],
    ["Object.keys(process.env)", "Object.keys(process.env)"],
    ["Object.entries alias", "const vars = process.env; Object.entries(vars)"],
    ["helper escape of process.env", "function readEnv(e) { return e }; readEnv(process.env)"],
    ["helper escape of process", "function readProc(p) { return p.env.UNRELATED }; readProc(process)"],
    ["array capture of process.env", "const box = [process.env]; box[0].UNRELATED"],
    ["object property capture of process.env", "const cfg = { env: process.env }; cfg.env.UNRELATED"],
    ["exporting process.env", "export const leaked = process.env"],
    ["export default process.env", "export default process.env"],
    ["returning process.env", "function f() { return process.env }; f()"],
    ["for..in over process.env", "for (const k in process.env) void k"],
    ["assigning process.env to object property", "const obj = {}; obj.e = process.env"],
    ["dynamic bracket on process", "const prop = getProp(); process[prop]"],
    ["un-awaited dynamic import of node:process", "import('node:process').then((p) => p.env.UNRELATED)"]
  ])("conservatively keeps all candidates on %s", (_label, source) => {
    const { result, root } = record({ "check.ts": source })
    expect(result.variables?.map(([name]) => name)).toEqual(allVariables)
    expect(
      Reads.changed(result, root, undefined, undefined, undefined, { ...values, UNRELATED: "changed" })
    ).toBe("the variable UNRELATED has another value")
  })

  it("tracks computed 'e'+'nv' runtime access and ignores safe non-env runtime idioms", () => {
    const computed = record({
      "computed.ts": `
        process["e" + "nv"].SHA
        globalThis["pro" + "cess"]["e" + "nv"]["MORE"]
      `
    })
    expect(computed.result.variables?.map(([name]) => name)).toEqual(["MORE", "SHA"])

    const computedDynamic = record({
      "computed-dyn.ts": `
        const k = getKey()
        Bun["e" + "nv"][k]
      `
    })
    expect(computedDynamic.result.variables?.map(([name]) => name)).toEqual(allVariables)

    const safeIdioms = record({
      "safe.ts": `
        if (typeof process !== "undefined" && process.env && !process.env === false) {
          const arg = process.argv[0]
          const dir = process.cwd()
          const sym = globalThis[Symbol.for("app.state")]
          if (process.env.SHA === "a") void [arg, dir, sym, import.meta.url]
          if (process.env === undefined) process.exit(1)
        }
      `
    })
    expect(safeIdioms.result.variables?.map(([name]) => name)).toEqual(["SHA"])
  })
})
