import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import ts from "typescript"
import {
  compilePackage,
  copyInputDeclarations,
  packageCompiler,
  portableDeclarationFiles
} from "../../../packages/repo-targets/scripts/build-library.mjs"
import { buildPrivateEffectAdapters } from "../../../packages/repo-targets/scripts/private-effect-adapters.mjs"
import { repoRoot } from "../../../packages/repo-targets/scripts/workspace-packages.mjs"
import {
  apiSurface,
  assertApiBaseline,
  canonicalDeclaration,
  compileDeclarations,
  withDeclarationBuild
} from "./check-api-baseline.mjs"

it("bounds declaration compilers and visits each package exactly once", async () => {
  const members = ["a", "b", "c", "d", "e"]
  for (const slots of [1, 2, 8]) {
    const seen = []
    let active = 0, peak = 0
    await compileDeclarations(members, async (member) => {
      seen.push(member)
      peak = Math.max(peak, ++active)
      await Promise.resolve()
      active--
    }, slots)
    assert.deepEqual(seen, members)
    assert.equal(peak, Math.min(slots, members.length))
    assert.equal(active, 0)
  }
  await assert.rejects(compileDeclarations(members, () => {}, 0), /positive worker count/)
})

it("drains active declarations before cleanup and reports the earliest failed package in workspace order", async () => {
  const events = []
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const run = compileDeclarations(["first", "second", "untouched"], async (member) => {
    events.push(member)
    if (member === "first") await gate
    events.push("failed " + member)
    throw new Error(member)
  }, 2).finally(() => events.push("cleanup"))
  const checked = assert.rejects(run, /^Error: first$/)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(events, ["first", "second", "failed second"])
  release()
  await checked
  assert.deepEqual(events, ["first", "second", "failed second", "failed first", "cleanup"])
})

it("keeps real compiler diagnostics and never compares a partially emitted workspace", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "smithers-api-failure-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - \"packages/*\"\n")
  for (const name of ["broken", "valid"]) {
    const member = join(root, "packages", name)
    mkdirSync(join(member, "src"), { recursive: true })
    writeFileSync(join(member, "package.json"), JSON.stringify({
      name: "@smthrs/" + name,
      publishConfig: { exports: { ".": "./dist/esm/index.js" } }
    }))
    writeFileSync(join(member, "tsconfig.json"), JSON.stringify({
      compilerOptions: { rootDir: "src", skipLibCheck: true, types: [] },
      include: ["src"]
    }))
    symlinkSync(join(repoRoot, "node_modules"), join(member, "node_modules"), "dir")
    writeFileSync(join(member, "src/index.ts"), "export const count: number = " + (name === "broken" ? "false" : "1"))
  }
  await assert.rejects(
    withDeclarationBuild(root, () => assert.fail("must not compare partial output")),
    /@smthrs\/broken: declaration emit with tsc failed:[\s\S]*TS2322/
  )
  writeFileSync(join(root, "packages/broken/src/index.ts"), "export const count: number = 2")
  const surface = await withDeclarationBuild(root, (output) => apiSurface(root, output))
  assert.deepEqual(Object.keys(surface), ["@smthrs/broken", "@smthrs/valid"])
})

it("detects signature changes through private declarations even when export paths stay fixed", () => {
  const root = mkdtempSync(join(tmpdir(), "smithers-api-baseline-"))
  const write = (name, text) => {
    mkdirSync(join(root, name, ".."), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  try {
    write("pnpm-workspace.yaml", "packages:\n  - \"packages/*\"\n")
    write(
      "packages/example/package.json",
      JSON.stringify({ name: "@smthrs/example", publishConfig: { exports: { ".": "./dist/esm/index.js" } } })
    )
    assert.throws(() => apiSurface(root), /ENOENT/)
    write("packages/example/dist/esm/index.d.ts", "export type { Options } from \"./internal/options.js\"\n")
    write("packages/example/dist/esm/internal/options.d.ts", "export interface Options { retries?: number }\n")
    const baseline = apiSurface(root)
    assert.doesNotThrow(() => assertApiBaseline(baseline, apiSurface(root)))
    write("packages/example/dist/esm/internal/options.d.ts", "export interface Options { retries: number }\n")
    assert.throws(() => assertApiBaseline(baseline, apiSurface(root)), /@smthrs\/example/)
    assert.throws(() => assertApiBaseline(baseline, {}), /@smthrs\/example/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("normalizes the actual migration version stamp while retaining independent literals", () => {
  const root = mkdtempSync(join(tmpdir(), "smithers-api-baseline-version-"))
  const dir = "packages/smithers/migrate"
  const release = (version, protocol = "1.0.0") => {
    writeFileSync(
      join(root, dir, "package.json"),
      JSON.stringify({
        name: "@smthrs/migrate",
        version,
        publishConfig: { exports: { ".": "./dist/esm/flow/Cli.js" } }
      })
    )
    writeFileSync(
      join(root, dir, "dist/esm/flow/Cli.d.ts"),
      `export declare const version = "${version}";\nexport declare const protocol: "${protocol}";\n`
    )
    writeFileSync(
      join(root, dir, "dist/esm/Report.d.ts"),
      `export declare const tool: { readonly name: "@smthrs/migrate"; readonly version: "${version}" };\n`
    )
    writeFileSync(
      join(root, dir, "dist/esm/flow/Archive.d.ts"),
      `export declare const smithersVersion = "${version}";\n`
    )
    return apiSurface(root)
  }
  try {
    writeFileSync(join(root, "pnpm-workspace.yaml"), `packages:\n  - "${dir}"\n`)
    mkdirSync(join(root, dir, "dist/esm/flow"), { recursive: true })
    const baseline = release("1.0.0")
    assert.doesNotThrow(() => assertApiBaseline(baseline, release("1.1.0")))
    assert.throws(() => assertApiBaseline(baseline, release("1.1.0", "1.1.0")), /@smthrs\/migrate/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("hashes the same portable Schema.Json declaration as the release compiler", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "smithers-api-json-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const member = join(root, "packages/example")
  mkdirSync(join(member, "src"), { recursive: true })
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - \"packages/*\"\n")
  writeFileSync(
    join(member, "package.json"),
    JSON.stringify({
      name: "@smthrs/example",
      type: "module",
      publishConfig: { exports: { ".": "./dist/esm/index.js" } }
    })
  )
  writeFileSync(
    join(member, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        skipLibCheck: true,
        declaration: true,
        rootDir: "src",
        outDir: "dist/esm"
      },
      include: ["src"]
    })
  )
  symlinkSync(join(repoRoot, "node_modules"), join(member, "node_modules"), "dir")
  writeFileSync(join(member, "src/index.ts"), "import { Schema } from \"effect\"; export const schema = Schema.Json;")
  compilePackage(member)
  const file = "packages/example/dist/esm/index.d.ts"
  const shipped = readFileSync(join(root, file), "utf8")
  assert.match(shipped, /typeof .*\.Json\)/)
  assert.doesNotMatch(shipped, /JsonValueSchema/)
  await withDeclarationBuild(root, (output) => {
    assert.equal(readFileSync(join(output, file), "utf8"), shipped)
    assert.deepEqual(apiSurface(root, output), apiSurface(root))
  })
})

it("emits the build-cli release declaration surface with its package compiler and copied declarations", async () => {
  const root = mkdtempSync(join(tmpdir(), "smithers-api-build-cli-"))
  const packageRoot = join(repoRoot, "packages/smithers/build/build-cli")
  const memberDir = "packages/build-cli"
  const releaseRoot = join(root, "release")
  const releaseDir = join(releaseRoot, memberDir, "dist/esm")
  try {
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - \"packages/*\"\n")
    mkdirSync(join(root, "packages"))
    symlinkSync(packageRoot, join(root, memberDir), "dir")

    // scripts/build.mjs compiles with packageCompiler: vibelang, because
    // build-cli's workspace dependencies hold VibeLang sources tsc cannot read.
    const compiler = packageCompiler(packageRoot)
    assert.equal(compiler.name, "vibelang")
    const result = spawnSync(process.execPath, [
      compiler.path,
      "-p",
      join(packageRoot, "tsconfig.json"),
      "--outDir",
      releaseDir
    ], { cwd: packageRoot, encoding: "utf8" })
    assert.equal(result.status, 0, `build-cli release compiler failed:\n${result.stdout}${result.stderr}`)

    copyInputDeclarations(join(packageRoot, "src"), releaseDir)
    portableDeclarationFiles(releaseDir)
    await buildPrivateEffectAdapters(packageRoot, { distRoot: join(releaseRoot, memberDir, "dist") })

    const releaseSurface = apiSurface(root, releaseRoot)
    assert.deepEqual(Object.keys(releaseSurface), ["@smthrs/build-cli"])
    const releaseDeclarations = releaseSurface["@smthrs/build-cli"].declarations
    assert.ok(releaseDeclarations["effect-resolution.d.ts"])
    assert.ok(releaseDeclarations["internal/js-extension-siblings.d.ts"])
    assert.ok(releaseDeclarations["../vendor/platform-node.d.ts"])
    assert.ok(releaseDeclarations["../vendor/node-shared/NodeFileSystem.d.ts"])

    await withDeclarationBuild(root, async (emittedRoot) => {
      assert.deepEqual(apiSurface(root, emittedRoot), releaseSurface)
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("emits a VibeLang package's release declarations with vibelang", async () => {
  const root = mkdtempSync(join(tmpdir(), "smithers-api-vibe-"))
  try {
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - \"packages/*\"\n")
    mkdirSync(join(root, "packages"))
    // @smthrs/errors holds SmithersError.vibe, which tsc cannot read.
    symlinkSync(join(repoRoot, "packages/errors"), join(root, "packages/errors"), "dir")
    await withDeclarationBuild(root, async (emittedRoot) => {
      const surface = apiSurface(root, emittedRoot)["@smthrs/errors"]
      assert.ok(surface.declarations["SmithersError.d.ts"], Object.keys(surface.declarations).join(", "))
      const text = readFileSync(join(emittedRoot, "packages/errors/dist/esm/SmithersError.d.ts"), "utf8")
      assert.match(text, /export declare class SmithersError/)
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/** Emits one in-memory program's declarations with the real TypeScript emitter. */
const emitDeclarations = (files) => {
  const options = {
    declaration: true,
    emitDeclarationOnly: true,
    strict: true,
    noLib: true,
    types: [],
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext
  }
  const host = ts.createCompilerHost(options)
  const output = {}
  host.getSourceFile = (name, language) =>
    files[name] === undefined ? undefined : ts.createSourceFile(name, files[name], language)
  host.fileExists = (name) => files[name] !== undefined
  host.readFile = (name) => files[name]
  host.writeFile = (name, text) => {
    output[name] = text
  }
  ts.createProgram(Object.keys(files), options, host).emit()
  return output
}

it("keeps equivalent inferred union order from the real emitter out of the drift gate", () => {
  const api = "export const status = (ok: boolean, n: number) => ok ? \"ready\" : n > 0 ? \"busy\" : \"idle\"\n"
  const alone = emitDeclarations({ "/p/api.ts": api })["/p/api.d.ts"]
  // An unrelated module earlier in the same program creates the literal
  // types first, so the emitter prints the same union in another order.
  const beside = emitDeclarations({
    "/p/other.ts": "export const seen: \"idle\" | \"busy\" = \"idle\"\n",
    "/p/api.ts": api
  })["/p/api.d.ts"]
  assert.notEqual(alone, beside)
  assert.equal(alone.replace(/"\w+" \| "\w+" \| "\w+"/, "U"), beside.replace(/"\w+" \| "\w+" \| "\w+"/, "U"))
  assert.equal(canonicalDeclaration(alone), canonicalDeclaration(beside))
  const changed = emitDeclarations({
    "/p/api.ts": api.replace("\"busy\"", "\"working\"")
  })["/p/api.d.ts"]
  assert.notEqual(canonicalDeclaration(changed), canonicalDeclaration(alone))
})

it("refuses a compiler-elided return type even when recording a new API baseline", () => {
  const declaration = "export declare const make: () => {\n  annotate(): /*elided*/ any;\n};"
  assert.throws(() => canonicalDeclaration(declaration, "jobs/Agent.d.ts"), /jobs\/Agent\.d\.ts:2: TypeScript elided/)
  const explicit = declaration.replace("/*elided*/ any", "any")
  assert.doesNotThrow(() => canonicalDeclaration(explicit))
  const example = 'export type Example = "/*elided*/ any";'
  assert.equal(canonicalDeclaration(example), example)
})

it("canonicalizes inferred member order but keeps every order-sensitive or real change", () => {
  const same = (left, right) => assert.equal(canonicalDeclaration(left), canonicalDeclaration(right))
  const differ = (left, right) => assert.notEqual(canonicalDeclaration(left), canonicalDeclaration(right))
  same(
    "export declare const make: () => {\n    name: string;\n    count: number;\n    run(): void;\n};",
    "export declare const make: () => {\n    run(): void;\n    count: number;\n    name: string;\n};"
  )
  same(
    "export type Event = { readonly _tag: \"b\"; x: 1 | 2 } | { readonly _tag: \"a\" };",
    "export type Event = { readonly _tag: \"a\" } | { x: 2 | 1; readonly _tag: \"b\" };"
  )
  // A member's own leading comment moves with it; moving the comment differs.
  same(
    "export declare const make: () => {\n    /** Name. */\n    name: string;\n    /** Maximum calls. */\n    maxCalls?: number;\n};",
    "export declare const make: () => {\n    /** Maximum calls. */\n    maxCalls?: number;\n    /** Name. */\n    name: string;\n};"
  )
  differ(
    "export declare const make: () => {\n    /** Name. */\n    name: string;\n    maxCalls?: number;\n};",
    "export declare const make: () => {\n    name: string;\n    /** Name. */\n    maxCalls?: number;\n};"
  )
  // Text outside inferred unions and type literals is kept verbatim.
  const verbatim =
    "/// <reference types=\"node\" />\n/** Doc. */\nexport interface I {\n    b: 1;\n    a: 2;\n}\n// trailing\n"
  assert.equal(canonicalDeclaration(verbatim), verbatim)
  // Adjacent generic brackets are copied, never rescanned as a shift token.
  const generic = "export declare const make: (jobs: number) => Effect<<A>(body: A) => A, never>;\n"
  assert.equal(canonicalDeclaration(generic), generic)
  // Overloads, call and construct signatures are order-sensitive.
  differ(
    "export type F = { on(event: \"a\"): 1; on(event: string): 2 };",
    "export type F = { on(event: string): 2; on(event: \"a\"): 1 };"
  )
  differ(
    "export type F = { (x: \"a\"): 1; (x: string): 2 };",
    "export type F = { (x: string): 2; (x: \"a\"): 1 };"
  )
  differ(
    "export declare function f(x: \"a\"): 1;\nexport declare function f(x: string): 2;",
    "export declare function f(x: string): 2;\nexport declare function f(x: \"a\"): 1;"
  )
  // Authored interfaces and tuples keep their written order.
  differ("export interface I { a: 1; b: 2 }", "export interface I { b: 2; a: 1 }")
  differ("export type T = [string, number];", "export type T = [number, string];")
  // Real signature and export changes still differ.
  differ("export type T = { a?: number };", "export type T = { a: number };")
  differ("export type T = \"a\" | \"b\";", "export type T = \"a\" | \"c\";")
  differ("export declare const a: 1;\nexport declare const b: 2;", "export declare const a: 1;")
  differ("/** Old. */\nexport declare const a: 1;", "/** New. */\nexport declare const a: 1;")
})

it("binds freshly emitted private adapter declarations and leaves workspace output untouched", async () => {
  const root = mkdtempSync(join(tmpdir(), "smithers-api-private-adapters-"))
  const member = join(root, "packages/example")
  const current = JSON.parse(readFileSync(join(repoRoot, "packages/smithers/package.json"), "utf8"))
  let emitted
  try {
    writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - \"packages/*\"\n")
    mkdirSync(join(member, "src"), { recursive: true })
    mkdirSync(join(member, "dist/esm"), { recursive: true })
    writeFileSync(
      join(member, "package.json"),
      JSON.stringify({
        name: "@smthrs/private-example",
        type: "module",
        smthrs: current.smthrs,
        dependencies: {
          effect: current.dependencies.effect,
          ...Object.fromEntries(
            ["undici", "redis", "ws", "@types/ws"].map((name) => [name, current.dependencies[name]])
          )
        },
        peerDependencies: { effect: "^" + current.devDependencies.effect },
        devDependencies: current.devDependencies,
        publishConfig: {
          exports: { ".": { import: { types: "./dist/esm/index.d.ts", default: "./dist/esm/index.js" } } }
        }
      })
    )
    writeFileSync(
      join(member, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          skipLibCheck: true,
          declaration: true,
          // Every release package sets it; vibelang (TypeScript 7) requires it.
          rootDir: "src"
        },
        include: ["src"]
      })
    )
    symlinkSync(join(repoRoot, "packages/smithers/node_modules"), join(member, "node_modules"), "dir")
    writeFileSync(
      join(member, "src/index.ts"),
      "export {layer} from \"@effect/platform-node/NodeFileSystem\";export {layer as bunLayer} from \"@effect/platform-bun/BunServices\";"
    )
    const sentinel = "export declare const workspaceWasUntouched: unique symbol;"
    writeFileSync(join(member, "dist/esm/index.d.ts"), sentinel)
    await withDeclarationBuild(root, async (output) => {
      emitted = output
      const baseline = apiSurface(root, output)
      const declarations = baseline["@smthrs/private-example"].declarations
      assert.ok(declarations["index.d.ts"])
      assert.ok(declarations["../vendor/node/NodeFileSystem.d.ts"])
      assert.ok(declarations["../vendor/bun/BunServices.d.ts"])
      assert.match(
        readFileSync(join(output, "packages/example/dist/esm/index.d.ts"), "utf8"),
        /\.\.\/vendor\/node\/NodeFileSystem\.js/
      )
      assert.equal(readFileSync(join(member, "dist/esm/index.d.ts"), "utf8"), sentinel)
      assert.equal(existsSync(join(member, "dist/vendor")), false)
      writeFileSync(
        join(output, "packages/example/dist/vendor/node/NodeFileSystem.d.ts"),
        "export declare const changedPrivateAPI: number;"
      )
      assert.throws(() => assertApiBaseline(baseline, apiSurface(root, output)), /@smthrs\/private-example/)
    })
    assert.equal(existsSync(emitted), false)
    assert.equal(readFileSync(join(member, "dist/esm/index.d.ts"), "utf8"), sentinel)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
