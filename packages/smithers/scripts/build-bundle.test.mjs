/**
 * The one file a published `smthrs` runs: the rules that keep it behaving as
 * the separate modules do, each on a small real tree, and the real bundle.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { build } from "esbuild"
import { builtinModules, createRequire, registerHooks } from "node:module"
import { tmpdir } from "node:os"
import nativePath, { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import vibelang from "vibelang-unplugin/esbuild"
import { originFile, packageRoot, resolveFrom, resolveHooks } from "../bin/bundle-origin.mjs"
import {
  buildBundle,
  buildFastBundle,
  buildOwnedModules,
  buildOwnedPackages,
  buildPrinting,
  dependencyChains,
  externalPackages,
  inliningRefusal,
  locating,
  nodeResolution,
  optionalProbes,
  ownedModules,
  ownedPackages,
  packageName,
  packageOf,
  packViewer,
  publicSpecifiers,
  publishedPath,
  rewriteLocation
} from "./build-bundle.mjs"

const cliRoot = fileURLToPath(new URL("../", import.meta.url))

/** Writes a tree of files under a new temporary directory and removes it afterwards. */
const withTree = async (files, body) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "smthrs-bundle-")))
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), typeof text === "string" ? text : JSON.stringify(text))
    }
    return await body(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const installDependencies = (source, destination) => {
  // A single junction to node_modules leaves hoisted dependencies behind
  // and can chain directory links through another volume on Windows. Resolve
  // each direct dependency and required peer before relocating the CLI.
  const bundle = pathToFileURL(join(source, "dist/bundle-build/bin.js")).href
  const { dependencies, peerDependencies, peerDependenciesMeta } = JSON.parse(readFileSync(join(source, "package.json"), "utf8"))
  const peers = Object.keys(peerDependencies ?? {}).filter((name) => !peerDependenciesMeta?.[name]?.optional)
  for (const name of new Set([...Object.keys(dependencies), ...peers])) {
    const link = join(destination, "node_modules", name)
    mkdirSync(dirname(link), { recursive: true })
    symlinkSync(packageRoot(bundle, [name]), link, "junction")
  }
}

test("the temporary CLI installation preserves local and hoisted dependencies across relocation", () =>
  withTree({
    "checkout/cli/package.json": {
      dependencies: { "@smthrs/build-cli": "1", outer: "1" },
      peerDependencies: { effect: "1", outer: "1", optional: "1" },
      peerDependenciesMeta: { optional: { optional: true } }
    },
    "checkout/node_modules/effect/package.json": { name: "effect" },
    "checkout/cli/node_modules/outer/package.json": { name: "outer" },
    "checkout/node_modules/@smthrs/build-cli/package.json": { name: "@smthrs/build-cli" },
    "installed/cli/package.json": { name: "@smthrs/cli" }
  }, (root) => {
    const destination = join(root, "installed/cli")
    installDependencies(join(root, "checkout/cli"), destination)
    const bundle = pathToFileURL(join(destination, "dist/bundle-build/bin.js")).href
    assert.equal(packageRoot(bundle, ["effect"]), join(root, "checkout/node_modules/effect"))
    assert.equal(packageRoot(bundle, ["outer"]), join(root, "checkout/cli/node_modules/outer"))
    assert.equal(packageRoot(bundle, ["@smthrs/build-cli"]), join(root, "checkout/node_modules/@smthrs/build-cli"))
  }))

/** `@smthrs/cli` installed with a dependency `outer`, which brings its own `inner`. */
const installation = {
  "package.json": { name: "@smthrs/cli", version: "1.0.0" },
  "dist/bundle/bin.js": "",
  "src/a.js": "",
  "node_modules/outer/package.json": { name: "outer", version: "1.2.3", type: "module" },
  "node_modules/outer/index.js": "export default \"outer\"\n",
  "node_modules/outer/node_modules/inner/package.json": { name: "inner", version: "4.5.6", type: "module", exports: "./index.js" },
  "node_modules/outer/node_modules/inner/index.js": "export default \"inner of outer\"\n"
}

test("a specifier names its package, scoped or not", () => {
  assert.equal(packageName("effect"), "effect")
  assert.equal(packageName("effect/Schema"), "effect")
  assert.equal(packageName("@smthrs/targets"), "@smthrs/targets")
  assert.equal(packageName("@smthrs/targets/Shell"), "@smthrs/targets")
})

test("a module is published where its package publishes it", () =>
  withTree({
    "packages/first/package.json": { name: "@smthrs/first", version: "1.0.0" },
    "packages/first/dist/esm/package.json": { type: "module" },
    "packages/first/src/deep/Thing.ts": "",
    "packages/first/src/View.tsx": "",
    "packages/first/src/Flow.vibe": "",
    "packages/first/scripts/tool.mjs": "",
    "node_modules/third/package.json": { name: "third", version: "2.0.0" },
    "node_modules/third/src/index.ts": ""
  }, (root) => {
    const first = packageOf(join(root, "packages/first/src/deep/Thing.ts"))
    assert.equal(first.manifest.name, "@smthrs/first")
    // `dist/esm/package.json` names no package, so the search goes on above it.
    assert.equal(packageOf(join(root, "packages/first/dist/esm/x.js")).root, first.root)
    assert.equal(publishedPath(first, join(root, "packages/first/src/deep/Thing.ts")), "dist/esm/deep/Thing.js")
    assert.equal(publishedPath(first, join(root, "packages/first/src/View.tsx")), "dist/esm/View.js")
    assert.equal(publishedPath(first, join(root, "packages/first/src/Flow.vibe")), "dist/esm/Flow.js")
    assert.equal(publishedPath(first, join(root, "packages/first/scripts/tool.mjs")), "scripts/tool.mjs")
    // Another publisher's `src` is published as it is.
    const third = packageOf(join(root, "node_modules/third/src/index.ts"))
    assert.equal(publishedPath(third, join(root, "node_modules/third/src/index.ts")), "src/index.ts")
    assert.throws(() => packageOf("/nowhere/at/all.js"), /is in no package/)
  }))

test("a private adapter's modules are published inside the CLI's own vendor file", () => {
  const adapter = { root: "/x/node_modules/@effect/platform-node", manifest: { name: "@effect/platform-node", version: "4.0.0" } }
  assert.equal(publishedPath(adapter, "/x/node_modules/@effect/platform-node/dist/NodeServices.js"), "dist/vendor/platform-node.js")
})

test("a module that asks where it is gets the address it is published at", async () => {
  const rewritten = await rewriteLocation("export const here = import.meta.url\nexport const beside = import.meta.dirname\n", "pkg@1.0.0", "dist/a.js", "js")
  assert.ok(rewritten.startsWith("const __smthrsMeta = __smthrsOriginMeta(\"pkg@1.0.0\", \"dist/a.js\");\n"))
  assert.match(rewritten, /here = __smthrsMeta\.url/)
  assert.match(rewritten, /beside = __smthrsMeta\.directory/)

  const commonjs = await rewriteLocation("module.exports = [__dirname, __filename, import.meta.filename, import.meta.resolve(\"x\")]\n", "pkg@1.0.0", "lib/b.cjs", "js")
  assert.match(commonjs, /\[__smthrsMeta\.directory, __smthrsMeta\.file, __smthrsMeta\.file, __smthrsMeta\.resolve\("x"\)\]/)

  const typed = await rewriteLocation("export const here: string = import.meta.url\n", "@smthrs/first", "dist/esm/a.js", "ts")
  assert.match(typed, /here = __smthrsMeta\.url/)
  assert.doesNotMatch(typed, /: string/)

  const script = await rewriteLocation("#!/usr/bin/env node\nconsole.log(import.meta.url)\n", "pkg@1.0.0", "bin.js", "js")
  assert.ok(script.startsWith("#!/usr/bin/env node\nconst __smthrsMeta = "))
})

test("a module that sets its JSX runtime keeps that setting when it asks where it is", async () => {
  const source = "/** @jsxImportSource @smthrs/registry/Prompt */\nexport const here = import.meta.url\nexport const node = <box />\n"
  const rewritten = await rewriteLocation(source, "pkg@1.0.0", "dist/a.js", "tsx")
  assert.ok(rewritten.startsWith("/** @jsxImportSource @smthrs/registry/Prompt */\nconst __smthrsMeta = "))
  assert.match(rewritten, /here = __smthrsMeta\.url/)
})

test("the bundle picks the file of a package that Node picks", () =>
  withTree({
    "package.json": { type: "module" },
    "entry.js": [
      "import imported from \"dual\"",
      "import both from \"sync\"",
      "import shaped from \"shaped\"",
      "const required = await import(\"./commonjs.cjs\")",
      "globalThis.seen = { imported, required: required.default, both, shaped }"
    ].join("\n"),
    "commonjs.cjs": "module.exports = require(\"dual\")\n",
    "node_modules/dual/package.json": { name: "dual", version: "1.0.0", exports: { ".": { import: "./esm.mjs", require: "./cjs.cjs" } } },
    "node_modules/dual/esm.mjs": "export default \"the ES entry\"\n",
    "node_modules/dual/cjs.cjs": "module.exports = \"the CommonJS entry\"\n",
    "node_modules/sync/package.json": { name: "sync", version: "1.0.0", exports: { ".": { "module-sync": "./sync.mjs", import: "./import.mjs" } } },
    "node_modules/sync/sync.mjs": "export default \"module-sync\"\n",
    "node_modules/sync/import.mjs": "export default \"import\"\n",
    "node_modules/shaped/package.json": { name: "shaped", version: "1.0.0", main: "main.cjs", module: "module.mjs" },
    "node_modules/shaped/main.cjs": "module.exports = \"main\"\n",
    "node_modules/shaped/module.mjs": "export default \"module\"\n"
  }, async (root) => {
    const native = await import(pathToFileURL(join(root, "entry.js")).href).then(() => globalThis.seen)
    assert.deepEqual(native, { imported: "the ES entry", required: "the CommonJS entry", both: "module-sync", shaped: "main" })
    delete globalThis.seen
    await build({ entryPoints: [join(root, "entry.js")], outfile: join(root, "out.mjs"), bundle: true, format: "esm", platform: "node", logLevel: "silent", ...nodeResolution })
    await import(pathToFileURL(join(root, "out.mjs")).href)
    assert.deepEqual(globalThis.seen, native)
    delete globalThis.seen
  }))

test("a module that hides its requires from the bundler is refused by name", () => {
  const universal = "(function (factory) { if (typeof module === \"object\") { var v = factory(require, exports); } })(function (require, exports) {})"
  assert.match(inliningRefusal(universal, "/x/lib/umd/main.js"), /\/x\/lib\/umd\/main\.js passes require to a function/)
  assert.equal(inliningRefusal("const fs = require(\"node:fs\")\nmodule.exports = fs\n", "/x/plain.js"), undefined)
})

test("a VibeLang module that asks where it is gets the address it is published at", () =>
  withTree({
    "packages/first/package.json": { name: "@smthrs/first", version: "1.0.0", type: "module" },
    "packages/first/tsconfig.json": { compilerOptions: { module: "esnext", moduleResolution: "bundler", target: "es2022", lib: ["es2022"], types: [] } },
    "packages/first/src/Where.vibe": "export const where: string = (import.meta as any).url\n"
  }, async (root) => {
    const directory = join(root, "packages/first")
    const { outputFiles: [output] } = await build({
      entryPoints: [join(directory, "src/Where.vibe")],
      write: false,
      bundle: true,
      format: "esm",
      platform: "node",
      logLevel: "silent",
      absWorkingDir: directory,
      external: ["effect", "vibelang-runtime", "vibelang-runtime/*"],
      plugins: [locating(vibelang({ root: directory }))]
    })
    assert.match(output.text, /__smthrsOriginMeta\("@smthrs\/first", "dist\/esm\/Where\.js"\)/)
    assert.doesNotMatch(output.text, /import\.meta\.url/)
  }))

test("the same words in a string, a comment or a module's own declaration are left alone", async () => {
  assert.equal(await rewriteLocation("export const one = 1\n", "pkg@1.0.0", "a.js", "js"), undefined)
  assert.equal(await rewriteLocation("// import.meta.url\nexport const text = \"import.meta.url and __dirname\"\n", "pkg@1.0.0", "a.js", "js"), undefined)
  assert.equal(await rewriteLocation("const __dirname = \"/fixed\"\nexport const where = __dirname\n", "pkg@1.0.0", "a.js", "js"), undefined)
  assert.equal(await rewriteLocation("export const own = object.__dirname\n", "pkg@1.0.0", "a.js", "js"), undefined)
})

test("an export map's public specifiers are its named entries and what each pattern reaches", () =>
  withTree({
    "dist/index.js": "",
    "dist/Open.js": "",
    "dist/deep/Nested.js": "",
    "dist/internal/Hidden.js": "",
    "dist/Open.d.ts": "",
    "data/table.json": "{}",
    "src/Typed.ts": "",
    "src/Typed.d.ts": ""
  }, (root) => {
    assert.deepEqual(
      publicSpecifiers("pkg", root, {
        ".": { types: "./dist/index.d.ts", import: { default: "./dist/index.js" } },
        "./package.json": "./package.json",
        "./Named": { default: "./dist/Open.js" },
        "./table": "./data/table.json",
        "./types": { types: "./dist/Open.d.ts" },
        "./*": "./dist/*.js",
        "./internal/*": null
      }),
      ["pkg", "pkg/Named", "pkg/Open", "pkg/deep/Nested", "pkg/index"]
    )
    assert.deepEqual(publicSpecifiers("pkg", root, { "./typed/*": "./src/*.ts" }), ["pkg/typed/Typed"])
  }))

test("a package is reached from the CLI by the names that install it, shortest chain first", () =>
  withTree(installation, (root) => {
    const metafile = {
      inputs: {
        "smthrs-bundle:entry": { imports: [{ path: "src/a.js", original: "./src/a.js" }] },
        "src/a.js": {
          imports: [
            { path: "node_modules/outer/index.js", original: "outer" },
            { path: "node:fs", original: "node:fs", external: true },
            { path: "src/b.js", original: "./b.js" }
          ]
        },
        "node_modules/outer/index.js": {
          imports: [
            { path: "node_modules/outer/node_modules/inner/index.js", original: "inner" },
            { path: "left-outside", original: "left-outside", external: true }
          ]
        },
        "node_modules/outer/node_modules/inner/index.js": { imports: [{ path: "node_modules/outer/index.js", original: "outer" }] }
      }
    }
    assert.deepEqual([...dependencyChains(metafile, root)], [
      ["@smthrs/cli", []],
      ["outer@1.2.3", ["outer"]],
      ["inner@4.5.6", ["outer", "inner"]]
    ])
  }))

test("an inlined module's address is found where a package manager installed its package", () =>
  withTree(installation, (root) => {
    const bundle = pathToFileURL(join(root, "dist/bundle/bin.js")).href
    assert.equal(packageRoot(bundle, []), root)
    assert.equal(packageRoot(bundle, ["outer"]), join(root, "node_modules/outer"))
    assert.equal(packageRoot(bundle, ["outer", "inner"]), join(root, "node_modules/outer/node_modules/inner"))
    assert.equal(originFile(bundle, ["outer", "inner"], "index.js"), join(root, "node_modules/outer/node_modules/inner/index.js"))
    assert.throws(() => packageRoot(bundle, ["outer", "absent"]), /absent is not installed where .*outer can import it\. Reinstall @smthrs\/cli\./)
  }))

test("a package left outside the bundle resolves from the package that imports it", () =>
  withTree(installation, async (root) => {
    const bundle = pathToFileURL(join(root, "dist/bundle/bin.js")).href
    const hooks = registerHooks(resolveHooks(bundle))
    try {
      // `inner` is installed for `outer` alone: nothing above `outer` can import it.
      await assert.rejects(import(pathToFileURL(join(root, "src/absent.js")).href))
      assert.equal((await import("smthrs-from:outer!inner")).default, "inner of outer")
      assert.equal((await import("smthrs-from:outer!node:path")).default, nativePath)
    } finally {
      hooks.deregister()
    }
  }))

test("a require left outside the bundle resolves from the package that requires it", () =>
  withTree({
    ...installation,
    // A different version where a walk up from the CLI would find it first.
    "node_modules/inner/package.json": { name: "inner", version: "9.9.9", type: "module", exports: "./index.js" },
    "node_modules/inner/index.js": "export default \"hoisted inner\"\n"
  }, (root) => {
    const bundle = pathToFileURL(join(root, "dist/bundle/bin.js")).href
    const hooks = registerHooks(resolveHooks(bundle))
    try {
      const required = createRequire(bundle)
      assert.equal(required("smthrs-from:outer!inner").default, "inner of outer")
      assert.equal(required("smthrs-from:outer!node:path"), nativePath)
      assert.throws(() => required("smthrs-from:outer!absent"), { code: "MODULE_NOT_FOUND" })
    } finally {
      hooks.deregister()
    }
  }))

test("a module's own resolve answers as the installed module would", () =>
  withTree(installation, (root) => {
    const outer = pathToFileURL(join(root, "node_modules/outer/index.js")).href
    const resolve = (specifier) => import.meta.resolve(specifier)
    assert.equal(resolveFrom(outer, "inner", resolve), pathToFileURL(join(root, "node_modules/outer/node_modules/inner/index.js")).href)
    assert.equal(resolveFrom(outer, "./beside.js", resolve), pathToFileURL(join(root, "node_modules/outer/beside.js")).href)
    assert.throws(() => resolveFrom(outer, "absent-package", resolve), { code: "ERR_MODULE_NOT_FOUND" })
    // The hook that answered is gone: the same question asked plainly resolves from this file.
    assert.throws(() => import.meta.resolve("inner"), { code: "ERR_MODULE_NOT_FOUND" })
  }))

const sources = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sources(join(directory, entry.name)) : /\.(?:ts|js)$/.test(entry.name) ? [join(directory, entry.name)] : []
  )

test("every package the CLI owns for a workspace's imports is in the bundle's table", () => {
  const owned = new Set([...Object.values(ownedPackages).flat(), ...Object.values(ownedModules).flat()])
  // What the resolver owns by itself.
  const resolver = readFileSync(join(cliRoot, "build/build-cli/src/effect-resolution.js"), "utf8")
  const builtIn = JSON.parse(/const cliOwnedPackages = (\[[^\]]*\])/.exec(resolver)[1])
  assert.ok(builtIn.length > 0)
  // What a command adds: `installEffectResolution({ "<name>": import.meta.url, ... })`.
  const registered = sources(join(cliRoot, "src")).flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(/installEffectResolution\(\{([^}]*)\}/g)].flatMap(([, body]) =>
      [...body.matchAll(/"([^"]+)":/g)].map(([, name]) => name)
    )
  )
  assert.ok(registered.includes("@smthrs/agent"))
  for (const name of ["effect", ...builtIn, ...registered]) {
    assert.ok(owned.has(name), `${name} is owned by the CLI and missing from the bundle's table`)
  }
})

test("the real program bundles into one file that imports only what its packages install", { timeout: 600_000 }, async () => {
  const outdir = mkdtempSync(join(tmpdir(), "smthrs-bundle-real-"))
  try {
    const { metafile, chains } = await buildBundle({ outdir, logLevel: "silent" })
    assert.deepEqual(readdirSync(outdir), ["bin.js"])
    const text = readFileSync(join(outdir, "bin.js"), "utf8")
    assert.doesNotMatch(text, /__SMTHRS_CHAINS__/)
    // A workspace file's imports are answered from this table.
    for (const specifier of ["effect", "effect/Schema", "@smthrs/targets", "@smthrs/flow", "@smthrs/agent", "@smthrs/evals", "@smthrs/registry/Prompt/jsx-runtime"]) {
      assert.ok(text.includes(`[${JSON.stringify(specifier)}, () => `), `${specifier} is not in the bundle's table`)
    }
    // Each entry names the file its module is published as.
    assert.match(text, /\["effect\/Schema", \(\) => [^\n]*__smthrsOriginMeta\("effect@[^"]+", "dist\/Schema\.js"\)\]/)
    assert.match(text, /\["@smthrs\/targets", \(\) => [^\n]*__smthrsOriginMeta\("@smthrs\/targets", "dist\/esm\/[^"]+\.js"\)\]/)
    // The package a chain ends at, found the way the running bundle finds it.
    const installed = pathToFileURL(join(cliRoot, "dist/bundle/bin.js")).href
    const declares = (chain, name) => {
      const manifest = JSON.parse(readFileSync(join(packageRoot(installed, chain), "package.json"), "utf8"))
      return [manifest.dependencies, manifest.peerDependencies, manifest.optionalDependencies].some((group) => group?.[name] !== undefined)
    }
    const [output] = Object.values(metafile.outputs)
    let outside = 0
    for (const { path, external } of output.imports) {
      if (!external || path.startsWith("node:") || path.startsWith("bun:") || builtinModules.includes(path)) continue
      if (path === "../../bin/bundle-origin.mjs" || optionalProbes.includes(packageName(path))) continue
      outside += 1
      const from = /^smthrs-from:([^!]*)!(.*)$/.exec(path)
      const name = packageName(from === null ? path : from[2])
      assert.ok(externalPackages.includes(name), `${path} is left outside the bundle and is not a package the bundle leaves outside`)
    }
    assert.ok(outside > 0)
    // Each import the file carries names its importer by a chain of installed names, never by a version.
    for (const [, chain, specifier] of text.matchAll(/["']smthrs-from:([^!"']*)!([^"']+)["']/g)) {
      assert.doesNotMatch(chain, /@\d/)
      assert.ok(declares(chain.split(","), packageName(specifier)), `${chain} does not declare ${specifier}`)
    }
    assert.deepEqual(chains.get("@smthrs/cli"), [])
    assert.deepEqual(chains.get("@smthrs/build-cli"), ["@smthrs/build-cli"])
  } finally {
    rmSync(outdir, { recursive: true, force: true })
  }
})

test("dependencyChains supports custom owner lists and vibelang-prefixed inputs", () =>
  withTree({
    ...installation,
    "src/Flow.vibe": ""
  }, (root) => {
    const metafile = {
      inputs: {
        "smthrs-bundle:entry": { imports: [{ path: "vibelang:src/Flow.vibe", original: "./src/Flow.vibe" }] },
        "vibelang:src/Flow.vibe": {
          imports: [{ path: "node_modules/outer/index.js", original: "outer" }]
        },
        "node_modules/outer/index.js": {
          imports: [{ path: "node_modules/outer/node_modules/inner/index.js", original: "inner" }]
        }
      }
    }
    assert.deepEqual([...dependencyChains(metafile, root, ["packages/smithers/build/build-cli"])], [
      ["@smthrs/cli", []],
      ["outer@1.2.3", ["outer"]],
      ["inner@4.5.6", ["outer", "inner"]]
    ])
  }))

test("the lightweight build bundle owns every build-cli shared package and omits agent-only owned packages", () => {
  const owned = new Set([...Object.values(buildOwnedPackages).flat(), ...Object.values(buildOwnedModules).flat()])
  const resolver = readFileSync(join(cliRoot, "build/build-cli/src/effect-resolution.js"), "utf8")
  const builtIn = JSON.parse(/const cliOwnedPackages = (\[[^\]]*\])/.exec(resolver)[1])
  assert.ok(builtIn.length > 0)
  for (const name of ["effect", ...builtIn, "@smthrs/registry/Prompt/jsx-runtime"]) {
    assert.ok(owned.has(name), `${name} is required in the lightweight build bundle's shared table`)
  }
  for (const omitted of ["@smthrs/agent", "@smthrs/integrations", "@smthrs/patterns", "@smthrs/evals", "@smthrs/scorers"]) {
    assert.ok(!owned.has(omitted), `${omitted} should stay out of the lightweight build bundle's shared table`)
  }
})

test("package.json declares and packs both precompiled bundles", () => {
  const manifest = JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8"))
  assert.equal(manifest.smthrs?.bundle, "./dist/bundle/bin.js")
  assert.equal(manifest.smthrs?.buildBundle, "./dist/bundle-build/bin.js")
  assert.ok(manifest.files.includes("bin/**/*.mjs"))
  assert.ok(manifest.files.includes("dist/**/*.js"))
})

test("the build bundle preserves the exact scripts and styles of both Effect API viewers", async () => {
  const effect = packageOf(fileURLToPath(import.meta.resolve("effect"))).root
  for (const name of ["Scalar", "Swagger"]) {
    const path = join(effect, "dist/http-api/internal", `httpApi${name}.js`)
    const source = readFileSync(path, "utf8")
    const packed = await packViewer(source)
    assert.ok(Buffer.byteLength(packed) < Buffer.byteLength(source) / 2, name)
    assert.equal(packed, await packViewer(source))
    await withTree({ "viewer.mjs": packed }, async (root) => {
      const original = await import(pathToFileURL(path).href)
      const loaded = await import(pathToFileURL(join(root, "viewer.mjs")).href)
      assert.deepEqual(Object.keys(loaded), Object.keys(original))
      for (const key of Object.keys(original)) assert.equal(loaded[key], original[key])
    })
  }
})

test("the viewer packer leaves unfamiliar expressions and unpaired surrogates alone", async () => {
  for (const source of [
    "export const javascript=load();",
    'export const css="x" + "y";',
    'export const css="\\ud800";',
    'export const other="text";',
    'export const javascript="a"; export const css=load();',
    'export const css="x"; console.log(css);',
    'export let css="x";',
    'const css="x";',
    '/* export const css="x";\n */',
    'export const css="unclosed;'
  ]) assert.equal(await packViewer(source), source)
})

test("compact build output keeps diagnostic names and line breaks", async () => {
  const contents = Array.from({ length: 64 }, (_, i) =>
    `export function checkTarget${i}() {
      return "an input with  two spaces"
    }`
  ).join("\n")
  const { outputFiles } = await build({ stdin: { contents }, format: "esm", write: false, ...buildPrinting })
  const code = outputFiles[0].text
  assert.ok(code.length < contents.length)
  assert.ok(code.trim().split("\n").length > 1)
  const commands = await import(`data:text/javascript,${encodeURIComponent(code)}`)
  assert.equal(commands.checkTarget17.name, "checkTarget17")
  assert.equal(commands.checkTarget17(), "an input with  two spaces")
})

// Match a single emitted tuple. The printer can wrap a row or put many
// rows on one line. Never borrow the origin of a following entry.
const buildTable = (text) => {
  const entries = new Map()
  const tuple = /\[\s*"([^"\n]+)"\s*,\s*\(\s*\)\s*=>\s*[^\[\]]+?,\s*__smthrsOriginMeta\(\s*"([^"\n]+)"\s*,\s*"([^"\n]+)"\s*\)\s*\]/g
  // A line limit can split a string literal using a JS line continuation.
  for (const [, specifier, owner, path] of text.replace(/\\\r?\n/g, "").matchAll(tuple)) {
    entries.set(specifier, { owner, path })
  }
  return entries
}

test("build table checks bind a lazy import to its own origin across printer line breaks", () => {
  const rows = buildTable(
    '["missing",()=>load()],["com\\\npact",()=>init(),__smthrsOriginMeta("pkg","dist/a\\\r\n.js")],\n' +
    '["spaced", () => (init(), load()),\n __smthrsOriginMeta("other", "dist/b.js")]'
  )
  assert.deepEqual([...rows], [
    ["compact", { owner: "pkg", path: "dist/a.js" }],
    ["spaced", { owner: "other", path: "dist/b.js" }]
  ])
})

test("the lightweight build bundle is smaller, deterministic, and omits the unified command tree", { timeout: 600_000 }, async () => {
  const fullOutdir = mkdtempSync(join(tmpdir(), "smthrs-bundle-full-"))
  const firstOutdir = mkdtempSync(join(tmpdir(), "smthrs-bundle-build-a-"))
  const secondOutdir = mkdtempSync(join(tmpdir(), "smthrs-bundle-build-b-"))
  try {
    const built = await buildBundle({ outdir: fullOutdir, buildOutdir: firstOutdir, logLevel: "silent" })
    assert.ok(built.build !== undefined)
    const second = await buildFastBundle({ outdir: secondOutdir, logLevel: "silent" })
    assert.deepEqual(readdirSync(firstOutdir), ["bin.js"])
    assert.deepEqual(readdirSync(secondOutdir), ["bin.js"])

    const fullText = readFileSync(join(fullOutdir, "bin.js"), "utf8")
    const fastText = readFileSync(join(firstOutdir, "bin.js"), "utf8")
    const secondText = readFileSync(join(secondOutdir, "bin.js"), "utf8")
    // Exercise the loader as well as the standalone transform.
    const outputs = Object.values(second.metafile.outputs)
    const assets = outputs.flatMap(({ inputs }) =>
      Object.entries(inputs).filter(([file]) => /httpApi(?:Scalar|Swagger)\.js$/.test(file))
    )
    assert.equal(assets.length, 2)
    for (const [file, { bytesInOutput }] of assets) {
      assert.ok(bytesInOutput < readFileSync(nativePath.resolve(cliRoot, file)).length / 2, file)
    }
    assert.equal(fastText, secondText, "buildFastBundle output must be deterministic")
    assert.ok(
      Buffer.byteLength(fastText) < Buffer.byteLength(fullText),
      `expected fast build bundle (${Buffer.byteLength(fastText)} B) to be smaller than full bundle (${Buffer.byteLength(fullText)} B)`
    )
    assert.doesNotMatch(fastText, /__SMTHRS_CHAINS__/)
    assert.match(fastText, /export\s*\{[^}]*\brunBuild\b/)
    assert.match(fastText, /export\s*\{[^}]*\bopenBuildSession\b/)
    // The session and one-shot command must use the same implementation fingerprint.
    // Exercise built bytes from an installed layout outside the source checkout.
    await withTree({
      "cli/package.json": { name: "@smthrs/cli", type: "module" },
      "cli/bin/bundle-origin.mjs": readFileSync(join(cliRoot, "bin/bundle-origin.mjs"), "utf8"),
      "cli/dist/bundle-build/bin.js": fastText,
      "work/.smithers/WORKSPACE.ts": `import { Smithers as S } from "@smthrs/targets"
export const Workspace = S.Workspace("session", {
  repository: "https://example.invalid/session",
  cache: S.Cache({ directory: ".flows" }),
  host: S.Host({ bins: ["sh"] })
})`,
      "work/PACKAGE.ts": `import { Smithers as S } from "@smthrs/targets"
export const Package = S.Package({ targets: {
  check: S.Shell.Test({ shell: "test -s input", data: [S.file("//input")], sandbox: "none" })
} })`,
      "work/dispatch.mjs": `
import { registerHooks } from "node:module"
import { writeFileSync } from "node:fs"
import { resolveHooks } from "../cli/bin/bundle-origin.mjs"
const url = new URL("../cli/dist/bundle-build/bin.js", import.meta.url).href
registerHooks(resolveHooks(url))
const bundle = await import(url)
const args = ["ci", "//:check", "--json"]
if (process.argv[2] === "session") {
  const session = bundle.openBuildSession()
  for (const value of ["a", "b"]) {
    writeFileSync("input", value)
    let output = ""
    const code = await session.execute({
      args, environment: process.env, signal: new AbortController().signal,
      stdout: { write: (text) => { output += text }, isTTY: false },
      stderr: process.stderr
    })
    if (code !== 0) throw Error(output)
    console.log(JSON.stringify(JSON.parse(output)))
  }
} else {
  await bundle.runBuild({ args })
}`
    }, (root) => {
      installDependencies(cliRoot, join(root, "cli"))
      const invoke = (mode) => {
        const run = spawnSync(process.execPath, ["dispatch.mjs", mode], {
          cwd: join(root, "work"),
          env: { HOME: root, PATH: process.env.PATH },
          encoding: "utf8",
          timeout: 90_000
        })
        assert.equal(run.status, 0, run.stderr + run.stdout)
        const reports = mode === "session" ? run.stdout.trim().split("\n") : [run.stdout]
        return reports.map((line) => {
          const report = JSON.parse(line)
          assert.ok(report.results?.length === 1, line)
          return report.results[0].status
        })
      }
      assert.deepEqual(invoke("session"), ["ran", "ran"])
      assert.deepEqual(invoke("one-shot"), ["hit"])
    })


    // Shared declaration packages resolve from the lightweight bundle's table with their published addresses.
    const table = buildTable(fastText)
    for (const specifier of ["effect", "effect/Schema", "@smthrs/targets", "@smthrs/plan", "@smthrs/core", "@smthrs/flow", "@smthrs/registry/Prompt/jsx-runtime"]) {
      assert.ok(table.has(specifier), `${specifier} is not in the build bundle's table`)
    }
    assert.match(table.get("effect/Schema").owner, /^effect@.+$/)
    assert.equal(table.get("effect/Schema").path, "dist/Schema.js")
    assert.equal(table.get("@smthrs/targets").owner, "@smthrs/targets")
    assert.match(table.get("@smthrs/targets").path, /^dist\/esm\/.+\.js$/)
    assert.ok(table.size > 500, `expected > 500 shared module entries, got ${table.size}`)

    // Shared targets and journal code import database and control helpers.
    // The unified entry and its optional command groups must stay out.
    const inputs = Object.keys(built.build.metafile.inputs).map((entry) => entry.replaceAll("\\", "/"))
    const forbidden = [
      "src/Cli.ts",
      "src/NodeControl.ts",
      "src/cli/TargetApprovals.ts",
      "src/internal/backend/catalog.mvp.json",
      "src/internal/backend/ProductApi.ts",
      "agent/src/",
      "agent/evals/src/",
      "agent/scorers/src/",
      "gateway/src/",
      "mcp/src/",
      "migrate/src/",
      "flows/patterns/src/"
    ]
    for (const pattern of forbidden) {
      assert.deepEqual(
        inputs.filter((input) => pattern === "src/Cli.ts" ? input === pattern : input.includes(pattern)),
        [],
        `lightweight build bundle unexpectedly pulled in ${pattern}`
      )
    }

    // External imports resolve through `bundle-origin.mjs` from `dist/bundle-build/bin.js` cleanly.
    const installed = pathToFileURL(join(cliRoot, "dist/bundle-build/bin.js")).href
    const declares = (chain, name) => {
      const manifest = JSON.parse(readFileSync(join(packageRoot(installed, chain), "package.json"), "utf8"))
      return [manifest.dependencies, manifest.peerDependencies, manifest.optionalDependencies].some((group) => group?.[name] !== undefined)
    }
    const [output] = Object.values(built.build.metafile.outputs)
    let outside = 0
    for (const { path, external } of output.imports) {
      if (!external || path.startsWith("node:") || path.startsWith("bun:") || builtinModules.includes(path)) continue
      if (path === "../../bin/bundle-origin.mjs" || optionalProbes.includes(packageName(path))) continue
      outside += 1
      const from = /^smthrs-from:([^!]*)!(.*)$/.exec(path)
      const name = packageName(from === null ? path : from[2])
      assert.ok(externalPackages.includes(name), `${path} is left outside the build bundle and is not an allowed external package`)
    }
    assert.ok(outside > 0)
    for (const [, chain, specifier] of fastText.matchAll(/["']smthrs-from:([^!"']*)!([^"']+)["']/g)) {
      assert.doesNotMatch(chain, /@\d/)
      assert.ok(declares(chain.split(","), packageName(specifier)), `${chain} does not declare ${specifier}`)
    }
    assert.deepEqual(built.build.chains.get("@smthrs/cli"), [])
    assert.deepEqual(built.build.chains.get("@smthrs/build-cli"), ["@smthrs/build-cli"])
    assert.deepEqual(second.chains.get("@smthrs/cli"), [])
  } finally {
    rmSync(fullOutdir, { recursive: true, force: true })
    rmSync(firstOutdir, { recursive: true, force: true })
    rmSync(secondOutdir, { recursive: true, force: true })
  }
})
