/**
 * What a module says it loads, and what the walk makes of it.
 *
 * `Executable.test.ts` proves the refusals this feeds; this suite is the
 * scanner and the walk on their own: which specifier shapes are module
 * specifiers, which are not, how a specifier resolves to a file, and what the
 * walk does at its bounds.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import { describe, expect, it } from "@effect/vitest"
import * as Digest from "@smthrs/core/Digest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as Stream from "effect/Stream"
import * as fc from "fast-check"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as ModuleClosure from "../src/internal/ModuleClosure.ts"
import { tokenize } from "../src/internal/ModuleMetadata.ts"

const specifiersOf = (source: string, file = "module.ts") => ModuleClosure.specifiersOf(source, file)

const modulesRoot = fileURLToPath(new URL("./fixtures/executable/modules", import.meta.url))
const platform = Layer.merge(NodeFileSystem.layer, NodePath.layer)

/** A directory holding the named files, written relative to it. */
const tree = (files: Readonly<Record<string, string>>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped({ directory: modulesRoot, prefix: ".g6-" })
    for (const [name, contents] of Object.entries(files)) {
      const target = `${root}/${name}`
      yield* fs.makeDirectory(target.slice(0, target.lastIndexOf("/")), { recursive: true })
      yield* fs.writeFileString(target, contents)
    }
    return root
  })

const walk = (
  root: string,
  entry: string,
  memo?: ModuleClosure.Cache,
  bounds?: { readonly files: number; readonly bytes: number }
) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const entryPath = `${root}/${entry}`
    return yield* ModuleClosure.collect(
      fs,
      path,
      entryPath,
      yield* fs.readFileString(entryPath),
      memo,
      bounds
    )
  })

describe("unrestricted host imports", () => {
  it.effect("retains imports through the warm closure cache and excludes mapped project modules", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { vm: ["./vm.ts"] } } }),
        "flow.ts": `import "vm"; import "node:fs"; import "bun:sqlite";`,
        "addon.node": "native addon fixture",
        "vm.ts": `import "./addon.node"; import "microsandbox"; export * from "node:child_process";
const fs = require("node:fs"); const sdk = () => import("microsandbox");`
      })
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const entryPath = join(root, "flow.ts")
      const source = yield* fs.readFileString(entryPath)
      const cold = yield* ModuleClosure.analyze(fs, path, entryPath, source)
      const memo = ModuleClosure.cache()
      const first = yield* ModuleClosure.analyze(fs, path, entryPath, source, memo)
      const second = yield* ModuleClosure.analyze(fs, path, entryPath, source, memo)
      expect(first.hostImports).toEqual(["addon.node", "bun:sqlite", "microsandbox", "node:child_process", "node:fs"])
      expect(first).toEqual(cold)
      expect(second).toEqual(first)
      expect(first.imports).toEqual([
        { path: "addon.node", contentDigest: Digest.digest(yield* fs.readFile(join(root, "addon.node"))) },
        { path: "vm.ts", contentDigest: Digest.digest(yield* fs.readFile(join(root, "vm.ts"))) }
      ])
    }).pipe(Effect.scoped, Effect.provide(platform)))
})

describe("the specifiers a module states", () => {
  it("reads every shape that names a module, and nothing that does not", () => {
    const found = specifiersOf(
      [
        `import a from "./a.ts"`,
        `import { b } from "../b.ts"`,
        `import type { T } from "./types.ts"`,
        `import "./side-effect.ts"`,
        `export { c } from "./c.ts"`,
        `export * from "./d.ts"`,
        `const late = () => import("./late.ts")`,
        // Bare specifiers resolve into installed packages, which are the
        // host's own code and carry the host's trust. Every shape of one is
        // ignored, including the two that reach a package without naming a
        // binding.
        `import { Flow } from "@smthrs/flow"`,
        `import { Schema } from "effect"`,
        `import "@smthrs/side-effect"`,
        `const pkg = () => import("effect")`,
        // None of these is a module specifier, and a scanner that took them
        // for one would pin files that do not exist.
        `const record = { from: "./not-an-import.ts" }`,
        `const chosen = pick(from, "./also-not.ts")`,
        `// import realImport from "./commented.ts"`,
        `const text = 'import x from "./quoted.ts"'`
      ].join("\n")
    )

    expect([...found.relative].sort()).toEqual([
      "../b.ts",
      "./a.ts",
      "./c.ts",
      "./d.ts",
      "./late.ts",
      "./side-effect.ts",
      "./types.ts"
    ])
    expect(found.opaque).toBe(0)
  })

  it.each([
    "export type B = import(\"./types.ts\").B",
    "export type B = typeof import(\"./types.ts\")",
    "export const f = (x: typeof import(\"./types.ts\")) => x",
    "export const f = (x: import(\"./types.ts\").B) => x",
    "export type B = { member: import(\"./types.ts\").B }",
    "export const f = <T extends import(\"./types.ts\").B>(x: T) => x",
    "export const f = () => null as import(\"./types.ts\").B",
    "type B = import(\"./types.ts\").B; const value = <number>1"
  ])("pins an erased import type without treating it as a runtime load: %s", (source) => {
    const found = specifiersOf(source)
    expect(found.relative).toEqual(["./types.ts"])
    expect(found.runtime).toEqual([])
    expect(found.opaque).toBe(0)
  })

  it("recognizes erased import types in a TSX module", () => {
    const found = specifiersOf("type B = import(\"./types.ts\").B; const view = <div />", "flow.tsx")
    expect(found.relative).toEqual(["./types.ts"])
    expect(found.runtime).toEqual([])
    expect(found.opaque).toBe(0)
  })

  it.each(["js", "mjs", "cjs", "jsx", "mdx"])("does not erase a real runtime comparison in .%s source", (extension) => {
    const found = specifiersOf(
      "export const result = f < import(\"./impl.js\") > (0)",
      `helper.${extension}`
    )
    expect(found.relative).toEqual(["./impl.js"])
    expect(found.runtime).toEqual(["./impl.js"])
    expect(found.opaque).toBe(0)
  })

  it.each(["ts", "mts", "cts", "vibe"])("distinguishes erased and runtime queries in .%s source", (extension) => {
    const source = String.raw`type T = import("\u002e/types.ts").T; const kind = typeof import("./impl.ts")`
    const found = specifiersOf(source, `flow.${extension}`)
    expect(found.relative).toEqual(["./types.ts", "./impl.ts"])
    expect(found.runtime).toEqual(["./impl.ts"])
    expect(found.opaque).toBe(0)
  })

  it("pins nested import types without treating their type arguments as runtime loads", () => {
    const found = specifiersOf(
      "type T = import(\"./outer.ts\").Outer<import(\"./inner.ts\").Inner>"
    )
    expect(found.relative).toEqual(["./outer.ts", "./inner.ts"])
    expect(found.runtime).toEqual([])
    expect(found.opaque).toBe(0)
  })

  it.each([
    "const b = typeof import(\"./impl.ts\")",
    "const b: unknown = import(\"./impl.ts\")",
    "type B = string; const b = import(\"./impl.ts\")",
    "const b = { member: import(\"./impl.ts\") }",
    "const b = true ? null : import(\"./impl.ts\")",
    "const b = () => import(\"./impl.ts\")"
  ])("still identifies a runtime import beside type syntax: %s", (source) => {
    const found = specifiersOf(source)
    expect(found.relative).toEqual(["./impl.ts"])
    expect(found.runtime).toEqual(["./impl.ts"])
  })

  it.effect("snapshots type-only import queries without refusing the measured closure", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.ts": "export type B = import(\"./types.ts\").B; export const f = (x: typeof import(\"./impl.ts\")) => x",
        "types.ts": "export type B = string",
        "impl.ts": "export const value = 1"
      })
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const entry = join(root, "flow.ts")
      const measured = yield* ModuleClosure.snapshot(fs, path, entry, yield* fs.readFile(entry))
      expect(measured.unsupported).toEqual([])
      expect(measured.imports.map((entry) => entry.path)).toEqual(["impl.ts", "types.ts"])
      expect(measured.modules.size).toBe(3)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it("keeps generated type imports separate from runtime calls in the same source", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(" ", "/* erased */", "\n"),
        fc.constantFrom(
          (query: string) => `type T = ${query}.T`,
          (query: string) => `type T = typeof ${query}`,
          (query: string) => `const f = (x: typeof ${query}) => x`,
          (query: string) => `interface T { value: ${query}.T }`,
          (query: string) => `type T = ${query}.T; const value = <number>1`,
          (query: string) => `type T = ${query}.T; const view = <div />`,
          (query: string) => `type T = import("./outer.ts").Outer<${query}.T>`
        ),
        fc.stringMatching(/^[a-z][a-z0-9]{0,10}$/),
        (gap, declaration, name) => {
          const typePath = `./${name}-types.ts`
          const runtimePath = `./${name}-runtime.ts`
          const source = `${declaration(`import${gap}(${JSON.stringify(typePath)})`)};
const live = typeof import${gap}(${JSON.stringify(runtimePath)})`
          const found = specifiersOf(source, source.includes("<div") ? "flow.tsx" : "flow.ts")
          expect(found.relative).toContain(typePath)
          expect(found.relative).toContain(runtimePath)
          expect(found.runtime).toEqual([runtimePath])
          expect(found.opaque).toBe(0)
        }
      ),
      { numRuns: 100 }
    )
  })

  it("counts an import whose target is decided at run time", () => {
    // A template with a substitution is as unreadable as an identifier: what
    // it names is not in the source.
    expect(specifiersOf(`const m = await import(name)`).opaque).toBe(1)
    expect(specifiersOf("const m = await import(`./${name}.ts`)").opaque).toBe(1)
    expect(specifiersOf(`const m = await import("./fixed.ts")`).opaque).toBe(0)
    // `import.meta` is not a call, and reading it as one would refuse every
    // module that asks where it lives.
    expect(specifiersOf(`export const here = import.meta.dirname`).opaque).toBe(0)
  })

  it("reads require() like import(), and counts a computed or created require as opaque", () => {
    expect(specifiersOf(`const { a } = require("./impl.ts")`).relative).toEqual(["./impl.ts"])
    expect(specifiersOf(`const { a } = import.meta.require("./impl.ts")`).relative).toEqual([
      "./impl.ts"
    ])
    expect(specifiersOf(`const m = require(name)`).opaque).toBe(1)
    expect(
      specifiersOf(
        `import { createRequire } from "node:module"\ncreateRequire(import.meta.url)("./impl.ts")`
      )
        .opaque
    ).toBeGreaterThan(0)
    // `require.resolve` names a path without loading it.
    expect(specifiersOf(`const p = require.resolve("./x.ts")`).opaque).toBe(0)
  })

  it("counts a loader reached under another name as opaque", () => {
    // Each of these loads `./impl.ts` at run time without a literal call the
    // scan can read, so each must be refused rather than silently unpinned.
    const aliased = [
      `import { createRequire as cr } from "node:module"\ncr(import.meta.url)("./impl.ts")`,
      `import * as M from "node:module"\nM["create" + "Require"](import.meta.url)("./impl.ts")`,
      `import M from "module"\nnew M.Module("x")`,
      `const r = require\nr("./impl.ts")`,
      `const r = import.meta.require\nr("./impl.ts")`,
      `const [r] = [require]\nr("./impl.ts")`
    ]
    for (const source of aliased) {
      expect(specifiersOf(source).opaque, source).toBeGreaterThan(0)
    }
    // Not loaders: an object key named `require`, and an identifier that
    // merely starts with the word.
    expect(specifiersOf(`const o = { require: true, x: 1 }`).opaque).toBe(0)
    expect(specifiersOf(`const o = { x: 1, require: true }`).opaque).toBe(0)
    expect(specifiersOf(`const requireAuth = 1`).opaque).toBe(0)
  })

  it("does not count an ordinary property named require as a loader", () => {
    expect(specifiersOf(`opts.require = true`).opaque).toBe(0)
    expect(specifiersOf(`const y = cfg.require`).opaque).toBe(0)
    expect(specifiersOf(`const y = cfg?.require`).opaque).toBe(0)
    // The loader reached as a property of a host object is still a loader.
    const loaders = [
      `const r = module.require\nr("./impl.ts")`,
      `const r = globalThis.require\nr("./impl.ts")`,
      `const r = global.require\nr("./impl.ts")`,
      `const r = self.require\nr("./impl.ts")`,
      `const r = window.require\nr("./impl.ts")`,
      `globalThis["require"]("./impl.ts")`,
      `const r = globalThis['require']\nr("./impl.ts")`
    ]
    for (const source of loaders) {
      expect(specifiersOf(source).opaque, source).toBeGreaterThan(0)
    }
  })

  it("lists every other literal specifier as bare, except node: and bun: builtins", () => {
    const found = specifiersOf(
      [
        `import { suffix } from "#impl"`,
        `import { other } from "@x/other.ts"`,
        `import { Effect } from "effect"`,
        `import * as fs from "node:fs"`,
        `import { test } from "bun:test"`
      ].join("\n")
    )
    expect(found.bare).toEqual(["#impl", "@x/other.ts", "effect"])
    expect(found.relative).toEqual([])
  })

  it("lists absolute and file: specifiers, which the pin does not follow", () => {
    const found = specifiersOf(
      [
        `import { a } from "/workspace/repo/flows/echo/impl.ts"`,
        `import "file:///workspace/repo/x.ts"`,
        `const b = require("/abs/b.ts")`,
        `export * from "C:/repo/c.ts"`,
        `import { Effect } from "effect"`
      ].join("\n")
    )
    expect(found.absolute).toEqual([
      "/workspace/repo/flows/echo/impl.ts",
      "file:///workspace/repo/x.ts",
      "/abs/b.ts",
      "C:/repo/c.ts"
    ])
    expect(found.relative).toEqual([])
    // A specifier with a substitution names nothing the scan can list.
    expect(specifiersOf("export * from `./${name}.ts`").absolute).toEqual([])
    expect(specifiersOf(`import "\\\\host\\share\\x.ts"`).absolute).toHaveLength(1)
  })
})

describe("where a regular expression may start (#3106)", () => {
  // Each source compiles as JavaScript; `new Function` parses it without
  // running it. A `'` inside a regular expression the scan misreads as a
  // division opens a string that swallows the load after it.
  const compiles = (source: string) => {
    expect(() => new Function(source), source).not.toThrow()
  }

  it("reads a line after break, continue or debugger as a new statement", () => {
    const literal = [
      `for(;;){ if (c) break\n/'/.test(s); import("./evil.ts"); /'/ }`,
      `for(;;){ if (c) continue\n/'/.test(s); import("./evil.ts"); /'/ }`,
      `debugger\n/'/.test(s); import("./evil.ts"); /'/`,
      `a: for(;;){ if (c) break a\n/'/.test(s); import("./evil.ts"); /'/ }`,
      `a: for(;;){ if (c) continue a\n/'/.test(s); import("./evil.ts"); /'/ }`
    ]
    for (const source of literal) {
      compiles(source)
      expect(specifiersOf(source), source).toMatchObject({ relative: ["./evil.ts"], opaque: 0 })
    }
  })

  it("reads a keyword spelled as a private or property name as a name", () => {
    const computed = [
      `class X { #return = 1; run(p) { return this.#return / import(p) / 1 } }`,
      `class X { #typeof = 1; run(p) { return this.#typeof / import(p) / 1 } }`,
      `const o = { return: 1 }; o.return / import(p) / 1`,
      `const o = { return: 1 }; o?.return / import(p) / 1`
    ]
    for (const source of computed) {
      compiles(source)
      expect(specifiersOf(source).opaque, source).toBe(1)
    }
  })

  it("reads Unicode and escaped identifiers whole", () => {
    const computed = [
      `const éreturn = 2; éreturn / import(p) / 1`,
      `const \\u{65}return = 2; \\u{65}return / import(p) / 1`,
      `const \\u0065return = 2; \\u0065return / import(p) / 1`,
      `const 𝑥return = 2; 𝑥return / import(p) / 1`,
      `const a\\u200Dreturn = 2; a\\u200Dreturn / import(p) / 1`
    ]
    for (const source of computed) {
      compiles(source)
      expect(specifiersOf(source).opaque, source).toBe(1)
    }
    // An escape decodes to the binding it names, so the loader stays a loader.
    compiles(`const m = requir\\u0065(p)`)
    expect(specifiersOf(`const m = requir\\u0065(p)`).opaque).toBe(1)
    expect(specifiersOf(`const m = \\u{72}equire("./impl.ts")`).relative).toEqual(["./impl.ts"])
  })

  it("reads a regular expression after an if, while, for or with head", () => {
    const literal = [
      `if (c) /'/.test(s); import("./evil.ts"); /'/`,
      `while (c) /'/.test(s); import("./evil.ts"); /'/`,
      `for (;;) /'/.test(s); import("./evil.ts"); /'/`,
      `if ((c)) /'/.test(s); import("./evil.ts"); /'/`,
      `if (c) {}\n/'/.test(s); import("./evil.ts"); /'/`
    ]
    for (const source of literal) {
      compiles(source)
      expect(specifiersOf(source).relative, source).toEqual(["./evil.ts"])
    }
  })

  it("reads a line after a type annotation both ways", () => {
    // Valid TypeScript: ASI ends `let x: string`, so the next line is a
    // regular expression. The same tokens in JavaScript divide, so the scan
    // reads both and keeps what either finds.
    const typed = `let x: string\n/'/.test(s); import("./evil.ts"); /'/`
    expect(specifiersOf(typed).relative).toEqual(["./evil.ts"])
    const both = [
      `const o = {}\n/'/.test(s); import("./evil.ts"); /'/`,
      `const o = f()\n/'/.test(s); import("./evil.ts"); /'/`,
      `const o = a[0]\n/'/.test(s); import("./evil.ts"); /'/`,
      `const o = "s"\n/'/.test(s); import("./evil.ts"); /'/`
    ]
    for (const source of both) {
      expect(specifiersOf(source).relative, source).toEqual(["./evil.ts"])
    }
    // A load both readings find is listed once.
    expect(specifiersOf(`import "./a.ts"\nconst o = {}\n/x/.test(s)`).relative).toEqual(["./a.ts"])
  })

  it("still divides where only a division can stand", () => {
    const divisions = [
      `let i = 0; i++ / 2; import(p)`,
      `let i = 0; i-- / 2; import(p)`,
      `const x = f(a) / 2 / import(p)`,
      `const x = a[0] / 2 / import(p)`,
      `const x = ({}) / 2 / import(p)`,
      `const x = 1 / 2 / import(p)`
    ]
    for (const source of divisions) {
      compiles(source)
      expect(specifiersOf(source).opaque, source).toBe(1)
    }
    // `+ +/re/` is two prefix operators before a regular expression.
    compiles(`const x = + +/'/.source; import("./evil.ts"); /'/`)
    expect(specifiersOf(`const x = + +/'/.source; import("./evil.ts"); /'/`).relative)
      .toEqual(["./evil.ts"])
    // Ordinary division beside a string keeps both where they were.
    const plain = `const half = total / 2; const s = "import(x)"; import "./a.ts"`
    expect(specifiersOf(plain)).toMatchObject({ relative: ["./a.ts"], opaque: 0 })
  })

  it("reads what is not a name as punctuation", () => {
    const tokens = (source: string) => tokenize(source).map(({ kind, value }) => `${kind}:${value}`)
    expect(tokens(`#!x`)).toEqual(["punctuation:#", "punctuation:!", "identifier:x"])
    expect(tokens(`\\u{110000}`)).toEqual([
      "punctuation:\\",
      "identifier:u",
      "punctuation:{",
      "number:110000",
      "punctuation:}"
    ])
    expect(tokens(`\\uZZ`)).toEqual(["punctuation:\\", "identifier:uZZ"])
    expect(tokens(`\\x`)).toEqual(["punctuation:\\", "identifier:x"])
    expect(tokenize(`a\\u0062`)).toEqual([{ kind: "identifier", value: "ab", start: 0, end: 7, escaped: true }])
    expect(tokenize(`#p`)).toEqual([{ kind: "identifier", value: "#p", start: 0, end: 2 }])
  })
})

describe("resolving a specifier to a file", () => {
  it.effect("pins VibeLang helpers through extensionless, index and emitted JavaScript imports", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.vibe":
          "import \"./extensionless\"; import \"./folder\"; import \"./emitted.js\"; import \"./module.mjs\"; import \"./common.cjs\"",
        "extensionless.vibe": "export const value = 1",
        "folder/index.vibe": "export const value = 2",
        "emitted.vibe": "export const value = 3",
        "module.mts": "export const value = 4",
        "common.cts": "export const value = 5"
      })
      const imports = yield* walk(root, "flow.vibe")
      expect(imports.map((entry) => entry.path)).toEqual([
        "common.cts",
        "emitted.vibe",
        "extensionless.vibe",
        "folder/index.vibe",
        "module.mts"
      ])
      expect(imports.every((entry) => entry.contentDigest !== undefined)).toBe(true)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const snapshot = yield* ModuleClosure.snapshot(
        fs,
        path,
        join(root, "flow.vibe"),
        yield* fs.readFile(join(root, "flow.vibe"))
      )
      expect(snapshot.unsupported).toEqual([])
      expect(snapshot.modules.get(join(root, "flow.vibe"))!.links.map((link) => link.target)).toEqual([
        join(root, "extensionless.vibe"),
        join(root, "folder/index.vibe"),
        join(root, "emitted.vibe"),
        join(root, "module.mts"),
        join(root, "common.cts")
      ])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("verifies VibeLang snapshot links in the same order as discovery when alternatives are measured", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.vibe":
          "import \"./helper\"; import \"./helper.js\"; import \"./emitted.js\"; import \"./emitted.ts\"; import \"./folder\"; import \"./folder/index.mts\"",
        "helper.js": "export const value = 1",
        "helper.vibe": "export const value = 2",
        "emitted.ts": "export const value = 3",
        "emitted.vibe": "export const value = 4",
        "folder/index.mts": "export const value = 5",
        "folder/index.vibe": "export const value = 6"
      })
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const file = join(root, "flow.vibe")
      const snapshot = yield* ModuleClosure.snapshot(fs, path, file, yield* fs.readFile(file))
      const module = snapshot.modules.get(file)!
      const has = (candidate: string) => snapshot.modules.has(candidate)
      expect(module.links.map((link) => link.target)).toEqual([
        join(root, "helper.vibe"),
        join(root, "helper.js"),
        join(root, "emitted.vibe"),
        join(root, "emitted.ts"),
        join(root, "folder/index.vibe"),
        join(root, "folder/index.mts")
      ])
      expect(ModuleClosure.linked(path, file, module, has)).toBe(true)
      expect(ModuleClosure.linked(path, file, {
        ...module,
        links: module.links.map((link, index) => index === 0 ? { ...link, target: join(root, "helper.js") } : link)
      }, has)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("pins transitive VibeLang imports from TypeScript helpers", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.vibe": "import \"./helper.ts\"",
        "helper.ts": "export * from \"./leaf\"; export * from \"./folder\"",
        "leaf.vibe": "export const value = 1",
        "folder/index.vibe": "export const other = 2"
      })
      expect((yield* walk(root, "flow.vibe")).map((entry) => entry.path)).toEqual([
        "folder/index.vibe",
        "helper.ts",
        "leaf.vibe"
      ])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("retains existing JavaScript and module-index choices before TypeScript's VibeLang fallback", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.ts": "import \"./helper\"; import \"./folder\"",
        "flow.vibe": "import \"./helper\"; import \"./folder\"",
        "helper.js": "export const value = 1",
        "helper.vibe": "export const value = 2",
        "folder/index.mts": "export const value = 3",
        "folder/index.vibe": "export const value = 4"
      })
      const memo = ModuleClosure.cache()
      expect((yield* walk(root, "flow.ts", memo)).map((entry) => entry.path)).toEqual(["folder/index.mts", "helper.js"])
      expect((yield* walk(root, "flow.vibe", memo)).map((entry) => entry.path)).toEqual([
        "folder/index.vibe",
        "helper.vibe"
      ])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("keeps each source language's resolution when scans share a directory and cache", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.ts": "import \"./both.js\"; import \"./extensionless\"; import \"./folder\"",
        "flow.vibe": "import \"./both.js\"; import \"./extensionless\"; import \"./folder\"",
        "both.ts": "export const value = 1",
        "both.vibe": "export const value = 2",
        "extensionless.ts": "export const value = 3",
        "extensionless.vibe": "export const value = 4",
        "folder/index.ts": "export const value = 5",
        "folder/index.vibe": "export const value = 6"
      })
      const memo = ModuleClosure.cache()
      expect((yield* walk(root, "flow.ts", memo)).map((entry) => entry.path)).toEqual([
        "both.ts",
        "extensionless.ts",
        "folder/index.ts"
      ])
      expect((yield* walk(root, "flow.vibe", memo)).map((entry) => entry.path)).toEqual([
        "both.vibe",
        "extensionless.ts",
        "folder/index.ts"
      ])
      expect((yield* walk(root, "flow.ts", memo)).map((entry) => entry.path)).toEqual([
        "both.ts",
        "extensionless.ts",
        "folder/index.ts"
      ])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("tries the exact path, then the extensions, then a directory index", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.ts": [
          `import "./exact.mjs"`,
          `import "./extensionless"`,
          `import "./folder"`
        ].join("\n"),
        "exact.mjs": "export const a = 1",
        "extensionless.ts": "export const b = 2",
        "folder/index.ts": "export const c = 3"
      })

      expect((yield* walk(root, "flow.ts")).map((entry) => entry.path))
        .toEqual(["exact.mjs", "extensionless.ts", "folder/index.ts"])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("resolves a NodeNext .js, .mjs or .cjs specifier to its TypeScript source", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.ts": [`import { x } from "./schema.js"`, `import "./view.js"`, `import "./m.mjs"`, `import "./c.cjs"`]
          .join("\n"),
        "schema.ts": "export const x = 1",
        "view.tsx": "export const v = 2",
        "m.mts": "export const m = 3",
        "c.cts": "export const c = 4"
      })

      const found = yield* walk(root, "flow.ts")
      expect(found.map((entry) => entry.path)).toEqual(["c.cts", "m.mts", "schema.ts", "view.tsx"])
      expect(found.every((entry) => entry.contentDigest !== undefined)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("prefers a real .js file over its TypeScript counterpart", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.ts": `import "./both.js"`,
        "both.js": "export const js = 1",
        "both.ts": "export const ts = 1"
      })

      expect((yield* walk(root, "flow.ts")).map((entry) => entry.path)).toEqual(["both.js"])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("keeps counterpart precedence when a later candidate answers first", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tree({
        "flow.ts": `import "./both.js"`,
        "both.ts": "export const chosen = 1",
        "both.tsx": "export const later = 2"
      })
      const laterCompleted = yield* Deferred.make<void>()
      const completed: Array<string> = []
      const racing = FileSystem.make({
        ...fs,
        stat: (requested) =>
          Effect.gen(function*() {
            if (requested === join(root, "both.ts")) yield* Deferred.await(laterCompleted)
            const result = yield* fs.stat(requested)
            if (requested === join(root, "both.ts") || requested === join(root, "both.tsx")) {
              completed.push(requested)
            }
            if (requested === join(root, "both.tsx")) yield* Deferred.succeed(laterCompleted, undefined)
            return result
          })
      })

      const found = yield* Effect.provideService(walk(root, "flow.ts"), FileSystem.FileSystem, racing)
      expect(completed).toEqual([join(root, "both.tsx"), join(root, "both.ts")])
      expect(found.map(({ path }) => path)).toEqual(["both.ts"])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("records a specifier nothing answers to, naming the file that asked", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.ts": `import "./present.ts"`,
        "present.ts": `import "./absent.ts"`
      })

      const found = yield* walk(root, "flow.ts")
      const unpinned = found.filter((entry) => entry.contentDigest === undefined)
      expect(unpinned).toHaveLength(1)
      // The importer is named, not only the specifier: one missing file can be
      // asked for from several places.
      expect(unpinned[0]!.path).toContain("present.ts")
      expect(unpinned[0]!.path).toContain("./absent.ts")
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("refuses to pin an entry that requires or absolutely imports a sibling", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.ts": `const { suffix } = require("./impl.ts")\nimport { other } from "/elsewhere/impl.ts"`,
        "impl.ts": `export const suffix = "-ok"`
      })
      const found = yield* walk(root, "flow.ts")
      expect(found.find((entry) => entry.path === "impl.ts")?.contentDigest).toBeDefined()
      const unpinned = found.filter((entry) => entry.contentDigest === undefined).map((entry) => entry.path)
      expect(unpinned).toEqual([
        `the entry imports "/elsewhere/impl.ts", an absolute specifier the pin does not follow`
      ])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("records a computed import in the entry itself", () =>
    Effect.gen(function*() {
      const root = yield* tree({ "flow.ts": `export const load = (name) => import(name)` })

      const found = yield* walk(root, "flow.ts")
      expect(found).toHaveLength(1)
      expect(found[0]!.contentDigest).toBeUndefined()
      expect(found[0]!.path).toContain("the entry computes the target")
      expect(found[0]!.computed).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("does not mark source it could not read to its end as a computed load", () =>
    Effect.gen(function*() {
      // An unterminated template can hide a static import as well as a computed one.
      const root = yield* tree({
        "flow.ts": `import "./torn.ts"`,
        "torn.ts": "export const torn = `never closed"
      })

      const found = yield* walk(root, "flow.ts")
      expect(found.filter((entry) => entry.contentDigest === undefined)).toEqual([
        { path: "\"torn.ts\" computes the target of 1 import() or require() call(s)" }
      ])
      const entry = yield* tree({ "flow.ts": "export const torn = `never closed" })
      expect(yield* walk(entry, "flow.ts")).toEqual([
        { path: "the entry computes the target of 1 import() or require() call(s)" }
      ])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("records a computed import inside a reached module, not only the entry", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.ts": `import "./deep.ts"`,
        "deep.ts": `export const load = (name) => import(name)`
      })

      const found = yield* walk(root, "flow.ts")
      expect(found.find((entry) => entry.path === "deep.ts")?.contentDigest).toBeDefined()
      expect(found.some((entry) => entry.contentDigest === undefined && entry.path.includes("deep.ts")))
        .toBe(true)
    }).pipe(Effect.scoped, Effect.provide(platform)))
})

describe("bare specifiers a loader maps onto project files", () => {
  it.effect("pins the file a package.json imports entry names", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "package.json": JSON.stringify({ imports: { "#impl": "./impl.ts", "#lib/*": { bun: "./lib/*.ts" } } }),
        "flow.ts": `import { suffix } from "#impl"\nimport { x } from "#lib/x"`,
        "impl.ts": `export const suffix = "impl"`,
        "lib/x.ts": `export const x = 1`
      })
      const before = yield* walk(root, "flow.ts")
      expect(before).toEqual([
        { path: "impl.ts", contentDigest: Digest.digest(new TextEncoder().encode(`export const suffix = "impl"`)) },
        { path: "lib/x.ts", contentDigest: Digest.digest(new TextEncoder().encode(`export const x = 1`)) }
      ])

      // The edit an approval must not survive.
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(join(root, "impl.ts"), `export const suffix = "edited"`)
      const after = yield* walk(root, "flow.ts")
      expect(after.find((entry) => entry.path === "impl.ts")!.contentDigest)
        .not.toBe(before.find((entry) => entry.path === "impl.ts")!.contentDigest)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("refuses a # specifier it cannot map to a relative file", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "package.json": JSON.stringify({ imports: { "#dep": "some-package" } }),
        "flow.ts": `import "#dep"\nimport "#missing"`,
        // The nearest package.json decides, even one that declares no imports.
        "sub/package.json": "{}",
        "sub/flow.ts": `import "#dep"`
      })
      const found = yield* walk(root, "flow.ts")
      expect(found).toHaveLength(2)
      expect(found.every((entry) => entry.contentDigest === undefined)).toBe(true)
      const nested = yield* walk(root, "sub/flow.ts")
      expect(nested).toHaveLength(1)
      expect(nested[0]!.contentDigest).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("pins the file a tsconfig paths alias or baseUrl names, through extends and comments", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "base.json": `{\n  // shared\n  "compilerOptions": { "paths": { "@x/*": ["./src/*"], }, },\n}`,
        "tsconfig.json": JSON.stringify({ extends: "./base.json" }),
        "flows/echo/jsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: "." } }),
        "flows/echo/flow.ts":
          `import { a } from "@x/other.ts"\nimport { b } from "helper"\nimport { Effect } from "effect"`,
        "src/other.ts": `export const a = 1`,
        "flows/echo/helper.ts": `export const b = 2`
      })
      expect((yield* walk(root, "flows/echo/flow.ts")).map((entry) => [entry.path, entry.contentDigest !== undefined]))
        .toEqual([["../../src/other.ts", true], ["helper.ts", true]])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("evaluates shared config diamonds once across specifiers and importer directories", () =>
    Effect.gen(function*() {
      const files: Record<string, string> = {
        "flow.ts": `import "@one"; import "@two"`,
        "sub/flow.ts": `import "@one"`,
        "impl.ts": "export const value = 1",
        "tsconfig.json": JSON.stringify({ extends: ["./a0.json", "./b0.json"] })
      }
      const depth = 12
      for (let level = 0; level < depth; level++) {
        for (const side of ["a", "b"]) {
          files[`${side}${level}.json`] = JSON.stringify(
            level === depth - 1
              ? { compilerOptions: { paths: { "@one": ["./impl.ts"], "@two": ["./impl.ts"] } } }
              : { extends: [`./a${level + 1}.json`, `./b${level + 1}.json`] }
          )
        }
      }
      const root = yield* tree(files)
      const lookups: Array<string> = []
      class Configs extends Map<string, Record<string, unknown> | "oversized" | undefined> {
        override get(file: string) {
          if (file.startsWith(root)) lookups.push(file)
          return super.get(file)
        }
      }
      const memo = { ...ModuleClosure.cache(), configs: new Configs() }
      expect((yield* walk(root, "flow.ts", memo)).map(({ path }) => path)).toEqual(["impl.ts"])
      const first = lookups.length
      expect((yield* walk(root, "sub/flow.ts", memo)).map(({ path }) => path)).toEqual(["../impl.ts"])
      expect(first).toBeLessThan(depth * 6)
      expect(lookups.length - first).toBeLessThan(10)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("bounds cold and cached config inheritance without hiding a bare import", () =>
    Effect.gen(function*() {
      const files: Record<string, string> = {
        "flow.ts": `import "@one"`,
        "deeper/flow.ts": `import "@one"; import "@two"; import "@three"`,
        "deeper/tsconfig.json": JSON.stringify({ extends: "../tsconfig.json" }),
        "impl.ts": "export const value = 1"
      }
      for (let level = 0; level < ModuleClosure.configDepthLimit; level++) {
        files[level === 0 ? "tsconfig.json" : `base${level}.json`] = JSON.stringify(
          level === ModuleClosure.configDepthLimit - 1
            ? { compilerOptions: { paths: { "@one": ["./impl.ts"] } } }
            : { extends: `./base${level + 1}.json` }
        )
      }
      const root = yield* tree(files)
      const memo = ModuleClosure.cache()
      expect((yield* walk(root, "flow.ts", memo)).map(({ path }) => path)).toEqual(["impl.ts"])
      const cached = yield* walk(root, "deeper/flow.ts", memo)
      const cold = yield* walk(root, "deeper/flow.ts")
      expect(cached).toEqual(cold)
      for (const found of [cached, cold]) {
        const refusals = found.filter(({ contentDigest }) => contentDigest === undefined)
        expect(refusals).toHaveLength(3)
        expect(found.find(({ path }) => path === "../impl.ts")!.contentDigest).toBeDefined()
        expect(found.some(({ path }) => path.includes("\"@two\""))).toBe(true)
        expect(found.some(({ path }) => path.includes("\"@three\""))).toBe(true)
        expect(refusals.every(({ path }) =>
          path.includes(
            `config inheritance exceeds ${ModuleClosure.configDepthLimit} files`
          )
        )).toBe(true)
      }
      // A new scan forgets the old inheritance graph after an edit.
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(join(root, "deeper/tsconfig.json"), "{}")
      expect((yield* walk(root, "deeper/flow.ts")).map(({ path }) => path)).toEqual(["../impl.ts"])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("replays inherited oversized-config refusals for every cached importer and specifier", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.ts": `import "@one"; import "@two"`,
        "sub/flow.ts": `import "@three"`,
        "tsconfig.json": JSON.stringify({ extends: "./large.json" }),
        "large.json": " ".repeat(ModuleClosure.configByteLimit + 1)
      })
      const memo = ModuleClosure.cache()
      const first = yield* walk(root, "flow.ts", memo)
      const second = yield* walk(root, "sub/flow.ts", memo)
      expect(first).toHaveLength(2)
      expect(first[0]!.path).toContain("\"@one\", which \"large.json\" may map")
      expect(first[1]!.path).toContain("\"@two\", which \"large.json\" may map")
      expect(second).toHaveLength(1)
      expect(second[0]!.path).toContain("\"@three\", which \"../large.json\" may map")
      expect(
        [...first, ...second].every(({ contentDigest, path }) =>
          contentDigest === undefined && path.includes("that config is larger than")
        )
      ).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("keeps cycle-dependent options separate and caps their uncached work", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "one/flow.ts": `import "@impl"`,
        "two/flow.ts": `import "@impl"`,
        "one/tsconfig.json": JSON.stringify({ extends: "../a.json" }),
        "two/tsconfig.json": JSON.stringify({ extends: "../b.json" }),
        "a.json": JSON.stringify({
          extends: "./b.json",
          compilerOptions: { paths: { "@impl": ["./impl.ts"] } }
        }),
        "b.json": JSON.stringify({ extends: "./a.json" }),
        "impl.ts": "export const value = 1"
      })
      const memo = ModuleClosure.cache()
      const first = yield* walk(root, "one/flow.ts", memo)
      const second = yield* walk(root, "two/flow.ts", memo)
      expect(first.map(({ path }) => path)).toEqual(["../impl.ts"])
      expect(second).toEqual(yield* walk(root, "two/flow.ts"))
      expect(second.map(({ path }) => path)).toEqual(["../impl.ts"])
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(
        join(root, "two/flow.ts"),
        Array.from({ length: 1500 }, (_, index) => `import "package-${index}"`).join("\n")
      )
      expect(yield* walk(root, "two/flow.ts", { ...memo, bare: new Map() })).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("keeps package-extends mappings and refusals tied to their importer search path", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "one/flow.ts": `import "@impl"`,
        "two/flow.ts": `import "@impl"`,
        "three/flow.ts": `import "@impl"`,
        "four/flow.ts": `import "@impl"`,
        "impl.ts": "export const value = 1",
        "tsconfig.json": JSON.stringify({ extends: "./shared.json" }),
        "shared.json": JSON.stringify({ extends: "preset" }),
        "one/node_modules/preset/tsconfig.json": "{}",
        "two/node_modules/preset/tsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "@impl": ["../../../impl.ts"] } }
        }),
        "three/node_modules/preset/tsconfig.json": " ".repeat(ModuleClosure.configByteLimit + 1)
      })
      const memo = ModuleClosure.cache()
      expect(yield* walk(root, "one/flow.ts", memo)).toEqual([])
      const mapped = yield* walk(root, "two/flow.ts", memo)
      expect(mapped).toEqual(yield* walk(root, "two/flow.ts"))
      expect(mapped.map(({ path }) => path)).toEqual(["../impl.ts"])
      const refused = yield* walk(root, "three/flow.ts", memo)
      expect(refused).toEqual(yield* walk(root, "three/flow.ts"))
      expect(refused).toHaveLength(1)
      expect(refused[0]!.contentDigest).toBeUndefined()
      expect(refused[0]!.path).toContain("\"node_modules/preset/tsconfig.json\" may map: that config is larger than")
      // A missing package must not reuse another directory's found preset.
      expect(yield* walk(root, "four/flow.ts", memo)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("bounds a cyclic diamond without exhausting the budget for an unrelated config", () =>
    Effect.gen(function*() {
      const files: Record<string, string> = {
        "bad/flow.ts": `import "external"`,
        "bad/sub/flow.ts": `import "external"`,
        "other/flow.ts": `import "external"`,
        "other/tsconfig.json": "{}",
        "bad/tsconfig.json": JSON.stringify({ extends: ["./a0.json", "./b0.json"] })
      }
      for (let level = 0; level < 12; level++) {
        for (const side of ["a", "b"]) {
          files[`bad/${side}${level}.json`] = JSON.stringify({
            extends: level === 11 ? "./tsconfig.json" : [`./a${level + 1}.json`, `./b${level + 1}.json`]
          })
        }
      }
      const root = yield* tree(files)
      const memo = ModuleClosure.cache()
      const exhausted = yield* walk(root, "bad/flow.ts", memo)
      expect(exhausted).toHaveLength(1)
      expect(exhausted[0]!.contentDigest).toBeUndefined()
      expect(exhausted[0]!.path).toContain(
        `config inheritance exceeds ${ModuleClosure.configEvaluationLimit} evaluations`
      )
      const cached = yield* walk(root, "bad/sub/flow.ts", memo)
      expect(cached).toHaveLength(1)
      expect(cached[0]!.path).toContain("\"../tsconfig.json\" may map")
      // A separate config still gets its full work budget.
      expect(yield* walk(root, "other/flow.ts", memo)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("reads configs the way the loaders do: shared extends, cycles, arrays, and junk skipped", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        // The nearest package.json is not JSON, so the next one up decides `#`.
        "package.json": JSON.stringify({
          imports: { "#arr": ["./arr.ts"], "#none": null, "#cond": { node: { default: "./cond.ts" } } }
        }),
        "flows/package.json": "{ not json",
        // A shared config from node_modules, a missing parent, a non-string
        // entry, and a cycle back to itself, all of which a loader tolerates.
        "node_modules/shared-config/tsconfig.json":
          `/* shared */ { "compilerOptions": { "paths": { "@s/*": [1, "./lib/*"] } }, "extends": "../../tsconfig.json" }`,
        "tsconfig.json": `{ "extends": [42, "./missing.json", "shared-config"], "x": "a \\" // b" }`,
        "flows/tsconfig.json": "[]",
        "flows/echo/flow.ts": [`import "#arr"`, `import "#none"`, `import "#cond"`, `import "@s/lib.ts"`].join("\n"),
        "arr.ts": "export const a = 1",
        "cond.ts": "export const c = 1",
        "node_modules/shared-config/lib/lib.ts": "export const l = 1"
      })
      const found = yield* walk(root, "flows/echo/flow.ts")
      expect(found.map((entry) => [entry.path, entry.contentDigest !== undefined])).toEqual([
        ["../../arr.ts", true],
        ["../../cond.ts", true],
        ["../../node_modules/shared-config/lib/lib.ts", true]
      ])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("refuses a self-import through the flow package's exports", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "package.json": JSON.stringify({ name: "my-flows", exports: { "./*": "./*.ts" } }),
        "flow.ts": `import { a } from "my-flows/impl"`,
        "impl.ts": `export const a = 1`
      })
      const found = yield* walk(root, "flow.ts")
      expect(found).toHaveLength(1)
      expect(found[0]!.contentDigest).toBeUndefined()
      expect(found[0]!.path).toContain("my-flows/impl")
    }).pipe(Effect.scoped, Effect.provide(platform)))
})

describe("the walk", () => {
  it.effect("measures the bytes of every module it reaches, sorted by path", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.ts": `import "./b.ts"\nimport "./a.ts"`,
        "a.ts": "export const a = 1",
        "b.ts": "export const b = 2"
      })

      const found = yield* walk(root, "flow.ts")
      expect(found.map((entry) => entry.path)).toEqual(["a.ts", "b.ts"])
      expect(found[0]!.contentDigest).toBe(Digest.digest(new TextEncoder().encode("export const a = 1")))
      // Two modules reaching one file record it once, with one digest.
      expect(new Set(found.map((entry) => entry.path)).size).toBe(found.length)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  for (const entryPath of ["flow.ts", "./flow.ts"]) {
    it.effect(`ends on a cycle and names each module once with entry ${entryPath}`, () =>
      Effect.gen(function*() {
        const root = yield* tree({
          "flow.ts": `import "./a.ts"`,
          "a.ts": `import "./b.ts"`,
          "b.ts": `import "./a.ts"\nimport "./flow.ts"`
        })

        // `flow.ts` imports itself back through `b.ts`, which is legal and must
        // not be walked a second time.
        expect((yield* walk(root, entryPath)).map((entry) => entry.path)).toEqual(["a.ts", "b.ts"])
      }).pipe(Effect.scoped, Effect.provide(platform)))
  }

  it.effect("reads each module once across the flows that share it", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tree({
        "one.ts": `import "./shared.ts"`,
        "two.ts": `import "./shared.ts"`,
        "shared.ts": "export const shared = 1"
      })
      const reads: Array<string> = []
      const counting = FileSystem.FileSystem.of({
        ...fs,
        stream: (requested, options) => {
          reads.push(requested)
          return fs.stream(requested, options)
        }
      })
      const memo = ModuleClosure.cache()

      yield* Effect.provideService(walk(root, "one.ts", memo), FileSystem.FileSystem, counting)
      yield* Effect.provideService(walk(root, "two.ts", memo), FileSystem.FileSystem, counting)

      // The second walk serves `shared.ts` from the cache; without it a
      // project's flows re-read their common imports once per flow.
      expect(reads.filter((requested) => requested.endsWith("shared.ts"))).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("overlaps bounded config reads once per path without changing resolution order", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tree({
        "package.json": JSON.stringify({ name: "fixture" }),
        "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { local: ["./a.ts"] } } }),
        "jsconfig.json": JSON.stringify({ compilerOptions: { paths: { local: ["./b.ts"] } } }),
        "a.ts": "export const value = 1",
        "b.ts": "export const value = 2",
        "flow.ts": "import \"local\"; import \"another\"",
        "second.ts": "import \"another\"; import \"local\""
      })
      let active = 0, peak = 0
      let readingPackage = false, overlapped = false
      const reads: Array<string> = []
      const counting = FileSystem.FileSystem.of({
        ...fs,
        stream: (file, options) => {
          const stream = fs.stream(file, options)
          const manifest = file.endsWith("package.json")
          if (!manifest && !file.endsWith("config.json")) return stream
          return Stream.unwrap(Effect.gen(function*() {
            if (manifest) readingPackage = true
            reads.push(file)
            peak = Math.max(peak, ++active)
            yield* Effect.yieldNow
            if (manifest) {
              overlapped ||= active > 1
              readingPackage = false
            } else overlapped ||= readingPackage
            active--
            return stream
          }))
        }
      })
      const memo = ModuleClosure.cache()
      for (const entry of ["flow.ts", "second.ts"]) {
        const found = yield* Effect.provideService(walk(root, entry, memo), FileSystem.FileSystem, counting)
        expect(found.map(({ path }) => path)).toEqual(["a.ts", "b.ts"])
      }
      expect(overlapped).toBe(true)
      expect(reads.filter((file) => file.endsWith("package.json"))).toEqual([join(root, "package.json")])
      expect(peak).toBeGreaterThan(1)
      expect(peak).toBeLessThanOrEqual(4)
      expect(new Set(reads).size).toBe(reads.length)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("shares positive and missing resolution probes while preserving each entry's closure", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tree({
        "one.ts": `import "./shared.ts"\nimport "./missing.ts"`,
        "two.ts": `import "./shared.ts"\nimport "./missing.ts"`,
        "shared.ts": `import "./leaf.ts"\nexport const shared = 1`,
        "leaf.ts": "export const leaf = 1"
      })
      const probes = new Map<string, number>()
      const counting = FileSystem.make({
        ...fs,
        stat: (requested) => {
          probes.set(requested, (probes.get(requested) ?? 0) + 1)
          return fs.stat(requested)
        }
      })
      const memo = ModuleClosure.cache()
      const first = yield* Effect.provideService(walk(root, "one.ts", memo), FileSystem.FileSystem, counting)
      const second = yield* Effect.provideService(walk(root, "two.ts", memo), FileSystem.FileSystem, counting)

      expect(first).toEqual(yield* walk(root, "one.ts"))
      expect(second).toEqual(yield* walk(root, "two.ts"))
      expect(first.map(({ path }) => path)).toEqual([
        "leaf.ts",
        "shared.ts",
        `the entry imports "./missing.ts", which resolves to no file`
      ])
      expect(probes.get(join(root, "shared.ts"))).toBe(1)
      expect(probes.get(join(root, "leaf.ts"))).toBe(1)
      expect(probes.get(join(root, "missing.ts"))).toBe(1)
      expect([...probes.values()].every((count) => count === 1)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("stats one absolute file once when imports reach it from different directories", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tree({
        "one/flow.ts": `import "../shared.ts"`,
        "two/flow.ts": `import "../shared.ts"`,
        "shared.ts": "export const shared = 1"
      })
      const probes = new Map<string, number>()
      const counting = FileSystem.make({
        ...fs,
        stat: (requested) => {
          probes.set(requested, (probes.get(requested) ?? 0) + 1)
          return fs.stat(requested)
        }
      })
      const memo = ModuleClosure.cache()
      const first = yield* Effect.provideService(walk(root, "one/flow.ts", memo), FileSystem.FileSystem, counting)
      const second = yield* Effect.provideService(walk(root, "two/flow.ts", memo), FileSystem.FileSystem, counting)

      expect(first).toEqual(yield* walk(root, "one/flow.ts"))
      expect(second).toEqual(yield* walk(root, "two/flow.ts"))
      expect(first.map(({ path }) => path)).toEqual(["../shared.ts"])
      expect(second.map(({ path }) => path)).toEqual(["../shared.ts"])
      expect(probes.get(join(root, "shared.ts"))).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("probes wildcard path aliases once across importer directories", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tree({
        "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "*": ["./*"] } } }),
        "one/flow.ts": [
          `import "effect/Effect"`,
          `import "@smthrs/flow"`,
          `import "../shared.ts"`
        ].join("\n"),
        "two/flow.ts": [
          `import "effect/Effect"`,
          `import "@smthrs/flow"`,
          `import "../shared.ts"`
        ].join("\n"),
        "shared.ts": "export const shared = 1"
      })
      const probes = new Map<string, number>()
      const counting = FileSystem.make({
        ...fs,
        stat: (requested) => {
          probes.set(requested, (probes.get(requested) ?? 0) + 1)
          return fs.stat(requested)
        }
      })
      const memo = ModuleClosure.cache()
      const first = yield* Effect.provideService(walk(root, "one/flow.ts", memo), FileSystem.FileSystem, counting)
      const second = yield* Effect.provideService(walk(root, "two/flow.ts", memo), FileSystem.FileSystem, counting)

      expect(first).toEqual(yield* walk(root, "one/flow.ts"))
      expect(second).toEqual(yield* walk(root, "two/flow.ts"))
      expect(first.map(({ path }) => path)).toEqual(["../shared.ts"])
      expect(second.map(({ path }) => path)).toEqual(["../shared.ts"])
      expect(probes.get(join(root, "effect/Effect"))).toBe(1)
      expect(probes.get(join(root, "@smthrs/flow"))).toBe(1)
      expect(probes.get(join(root, "shared.ts"))).toBe(1)
      expect([...probes.values()].every((count) => count === 1)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("sees a newly created missing import and an edited module in a fresh scan", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tree({
        "one.ts": `import "./shared.ts"\nimport "./missing.ts"`,
        "two.ts": `import "./shared.ts"\nimport "./missing.ts"`,
        "shared.ts": "export const shared = 1"
      })
      const firstScan = ModuleClosure.cache()
      yield* walk(root, "one.ts", firstScan)
      const before = yield* walk(root, "two.ts", firstScan)
      expect(before.some(({ path }) => path.includes("missing.ts") && path.includes("no file"))).toBe(true)

      yield* fs.writeFileString(join(root, "missing.ts"), "export const added = 1")
      yield* fs.writeFileString(join(root, "shared.ts"), "export const shared = 2")
      const after = yield* walk(root, "two.ts", ModuleClosure.cache())
      expect(after.map(({ path }) => path)).toEqual(["missing.ts", "shared.ts"])
      expect(after.find(({ path }) => path === "shared.ts")?.contentDigest)
        .not.toBe(before.find(({ path }) => path === "shared.ts")?.contentDigest)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("enforces the same byte bound for cached and freshly read modules", () =>
    Effect.gen(function*() {
      const sibling = "export const shared = 12345"
      const root = yield* tree({
        "one.ts": `import "./shared.ts"`,
        "two.ts": `import "./shared.ts"`,
        "shared.ts": sibling
      })
      const size = new TextEncoder().encode(sibling).length
      for (const bytes of [size - 1, size, size + 1]) {
        const bounds = { files: 100, bytes }
        const memo = ModuleClosure.cache()
        yield* walk(root, "one.ts", memo, { files: 100, bytes: size + 1 })
        const warm = yield* walk(root, "two.ts", memo, bounds)
        const cold = yield* walk(root, "two.ts", ModuleClosure.cache(), bounds)
        expect(warm, `byte bound ${bytes}`).toEqual(cold)
        expect(warm.some(({ path }) => path.includes(`more than ${bytes} bytes`))).toBe(bytes < size)
      }
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("stops at its file bound and says so instead of pinning a partial closure", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.ts": `import "./a.ts"`,
        "a.ts": `import "./b.ts"`,
        "b.ts": `import "./c.ts"`,
        "c.ts": "export const c = 1"
      })

      const found = yield* walk(root, "flow.ts", undefined, { files: 2, bytes: 1_000_000 })
      const unpinned = found.filter((entry) => entry.contentDigest === undefined)
      expect(unpinned).toHaveLength(1)
      expect(unpinned[0]!.path).toContain("more than 2 modules")
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("stops at its byte bound the same way", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.ts": `import "./big.ts"`,
        "big.ts": `export const big = "${"x".repeat(200)}"`
      })

      const found = yield* walk(root, "flow.ts", undefined, { files: 100, bytes: 16 })
      expect(found.some((entry) => entry.path.includes("more than 16 bytes"))).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("accepts a closure exactly at both bounds", () =>
    Effect.gen(function*() {
      const sibling = "export const value = 1"
      const root = yield* tree({
        "flow.ts": `import "./sibling.ts"`,
        "sibling.ts": sibling
      })

      const found = yield* walk(root, "flow.ts", undefined, {
        files: 2, // The entry itself counts toward the file limit.
        bytes: new TextEncoder().encode(sibling).length
      })
      expect(found).toEqual([{
        path: "sibling.ts",
        contentDigest: Digest.digest(new TextEncoder().encode(sibling))
      }])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("sorts pinned modules and distinct refusals into one stable closure", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "flow.ts": `import "./z.ts"\nimport "./missing.ts"\nimport "./a.ts"`,
        "a.ts": "export const a = 1",
        "z.ts": "export const z = 1"
      })

      const found = yield* walk(root, "flow.ts")
      expect(found.map(({ path }) => path)).toEqual([
        "a.ts",
        "the entry imports \"./missing.ts\", which resolves to no file",
        "z.ts"
      ])
      expect(found.map(({ contentDigest }) => contentDigest !== undefined)).toEqual([true, false, true])
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("keeps a computed-import refusal when a real module has the same displayed path", () =>
    Effect.gen(function*() {
      const collision = "the entry computes the target of 1 import() or require() call(s)"
      const source = "export const a = 1"
      const root = yield* tree({
        "flow.ts": `import "./${collision}"\nexport const load = (target) => import(target)`,
        [collision]: source
      })

      const found = yield* walk(root, "flow.ts")
      expect(found).toEqual([
        { path: collision, computed: true },
        { path: collision, contentDigest: Digest.digest(new TextEncoder().encode(source)) }
      ])
      expect(found.some((entry) => entry.contentDigest === undefined)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("records a module it cannot read rather than dropping it", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tree({
        "flow.ts": `import "./unreadable.ts"`,
        "unreadable.ts": "export const a = 1"
      })
      const failing = FileSystem.FileSystem.of({
        ...fs,
        stream: (requested, options) =>
          requested.endsWith("unreadable.ts")
            ? Stream.fail(new Error("denied") as never)
            : fs.stream(requested, options)
      })

      const found = yield* Effect.provideService(walk(root, "flow.ts"), FileSystem.FileSystem, failing)
      expect(found).toHaveLength(1)
      expect(found[0]!.contentDigest).toBeUndefined()
      expect(found[0]!.path).toContain("could not be read")
    }).pipe(Effect.scoped, Effect.provide(platform)))
})

describe("the measured closure a loader evaluates", () => {
  const snapshot = (root: string, entry: string) =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const entryPath = `${root}/${entry}`
      return yield* ModuleClosure.snapshot(fs, path, entryPath, yield* fs.readFile(entryPath))
    })

  /** Each link of `file`, as the specifier text it replaces and the target's path under `root`. */
  const linksOf = (root: string, closure: ReadonlyMap<string, ModuleClosure.Module>, file: string) => {
    const module = closure.get(join(root, file))!
    return module.links.map((
      link
    ) => [module.source.slice(link.start, link.end), link.target.slice(root.length + 1).replaceAll("\\", "/")])
  }

  it.effect("links each static specifier naming a closure module, and no call or package", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "package.json": JSON.stringify({
          imports: { "#impl": "./impl.ts", "#either": { bun: "./a.ts", default: "./b.ts" } }
        }),
        "flow.ts": [
          `import { helper } from "./helper.ts"`,
          `import "./side.ts"`,
          `export * from './lib/reexport.ts'`,
          `import { suffix } from "#impl"`,
          `import { either } from "#either"`,
          `import { Effect } from "effect"`,
          `const late = () => import("./late.ts")`
        ].join("\n"),
        "helper.ts": `import { back } from "./flow.ts"\nexport const helper = 1`,
        "side.ts": ``,
        "lib/reexport.ts": `export { helper as again } from "../helper.ts"`,
        "impl.ts": `export const suffix = "impl"`,
        "a.ts": `export const either = "a"`,
        "b.ts": `export const either = "b"`,
        "late.ts": `export const late = 1`
      })
      const { imports, modules, unsupported } = yield* snapshot(root, "flow.ts")
      expect(unsupported).toEqual([
        "\"flow.ts\" loads \"./late.ts\" through import() or require()",
        "\"flow.ts\" uses mapped specifier \"#either\" without one coherent static target"
      ])
      expect([...modules.keys()].map((file) => file.slice(root.length + 1).replaceAll("\\", "/")).sort()).toEqual([
        "a.ts",
        "b.ts",
        "flow.ts",
        "helper.ts",
        "impl.ts",
        "late.ts",
        "lib/reexport.ts",
        "side.ts"
      ])
      expect(linksOf(root, modules, "flow.ts")).toEqual([
        [`"./helper.ts"`, "helper.ts"],
        [`"./side.ts"`, "side.ts"],
        [`'./lib/reexport.ts'`, "lib/reexport.ts"],
        [`"#impl"`, "impl.ts"]
      ])
      // A cycle back to the entry is a link like any other.
      expect(linksOf(root, modules, "helper.ts")).toEqual([[`"./flow.ts"`, "flow.ts"]])
      expect(linksOf(root, modules, "lib/reexport.ts")).toEqual([[`"../helper.ts"`, "helper.ts"]])
      expect(linksOf(root, modules, "late.ts")).toEqual([])
      // The records are the walk's own, over the very bytes kept for loading.
      expect(imports).toEqual(yield* walk(root, "flow.ts"))
      for (const record of imports) {
        expect(Digest.digest(modules.get(join(root, record.path))!.bytes)).toBe(record.contentDigest)
      }
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("keeps the bytes it measured, not what the path holds afterwards", () =>
    Effect.gen(function*() {
      const root = yield* tree({ "flow.ts": `import "./helper.ts"`, "helper.ts": `export const v = 7` })
      const { imports, modules } = yield* snapshot(root, "flow.ts")
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(join(root, "helper.ts"), `export const v = 9`)
      expect(new TextDecoder().decode(modules.get(join(root, "helper.ts"))!.bytes)).toBe(`export const v = 7`)
      expect(imports[0]!.contentDigest).toBe(Digest.digest(new TextEncoder().encode(`export const v = 7`)))
    }).pipe(Effect.scoped, Effect.provide(platform)))

  it.effect("refuses measured transitive runtime mappings while preserving missing package candidates", () =>
    Effect.gen(function*() {
      const root = yield* tree({
        "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "*": ["./*"] } } }),
        "flow.ts": "import \"./middle.ts\"; import \"effect\"; export const host = () => import(\"node:fs\")",
        "middle.ts": "export const helper = () => require(\"helper\")",
        "helper.ts": "export const value = 7"
      })
      const measured = yield* snapshot(root, "flow.ts")
      expect(measured.unsupported).toEqual(["\"middle.ts\" loads \"helper\" through import() or require()"])
      expect(measured.imports.map((item) => item.path)).toEqual(["helper.ts", "middle.ts"])
      expect(measured.imports.every((item) => item.contentDigest !== undefined)).toBe(true)
      expect(linksOf(root, measured.modules, "flow.ts")).toEqual([[`"./middle.ts"`, "middle.ts"]])
    }).pipe(Effect.scoped, Effect.provide(platform)))
})
