/** Shared package assembly. Resolve tools from the package being built. */
import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { createRequire } from "node:module"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import ts from "typescript"
import { buildPrivateEffectAdapters } from "./private-effect-adapters.mjs"

/** Module metadata for CommonJS code running on a native Node-compatible host. */
export const nodeCommonJsOptions = {
  platform: "node",
  target: "node22.19",
  define: {
    "import.meta.url": "__smthrsImportMetaUrl",
    "import.meta.dirname": "__dirname",
    "import.meta.resolve": "__smthrsResolve"
  },
  banner: {
    js:
      "\"use strict\"; const __smthrsImportMetaUrl = require(\"node:url\").pathToFileURL(__filename).href; const __smthrsResolve = (id) => require(\"node:url\").pathToFileURL(require.resolve(id)).href;"
  }
}

const files = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    return entry.isDirectory() ? files(path) : [path]
  })

// VibeLang 0.0.13 writes `x.d.ts` beside `x.vibe` or `x.vibex` so stock TypeScript resolves the source. It re-exports
// the source, which no release ships at that path, and the compiler emits that module's real declaration.
const generatedDeclaration = (file) => {
  const stem = file.slice(0, -".d.ts".length)
  if (existsSync(`${stem}.vibe`) || existsSync(`${stem}.vibex`)) return true
  // A rename can leave the compiler's forwarding declaration behind. Only
  // discard the exact self-named forwarder, preserving hand-written inputs.
  const declaration = readFileSync(file, "utf8").trim()
  return ["vibe", "vibex"].some((extension) => declaration === `export * from "./${basename(stem)}.${extension}";`)
}

/** Input declarations are shipped beside generated declarations in every release. */
export const copyInputDeclarations = (source, destination) => {
  for (const file of files(source).filter((file) => file.endsWith(".d.ts") && !generatedDeclaration(file))) {
    const target = join(destination, relative(source, file))
    mkdirSync(dirname(target), { recursive: true })
    cpSync(file, target)
  }
}

// A nested package boundary does not inherit the root's imports map. External
// targets stay external; source targets must address this branch's emitted files.
const commonJsImports = (target, types = false) => {
  if (typeof target === "string") {
    if (!target.startsWith("./")) return target
    const prefix = ["./src/", "./dist/cjs/"].find((prefix) => target.startsWith(prefix))
    if (prefix === undefined) {
      throw new Error(
        `CommonJS import target ${JSON.stringify(target)} must name a compiled ./src/ or ./dist/cjs/ file`
      )
    }
    return `./${target.slice(prefix.length)}`.replace(/(?<!\.d)\.(?:ts|vibe)$/, types ? ".d.ts" : ".js")
  }
  if (target === null) return null
  if (Array.isArray(target)) return target.map((entry) => commonJsImports(entry, types))
  return Object.fromEntries(
    Object.entries(target).map((
      [condition, entry]
    ) => [condition, commonJsImports(entry, types || condition === "types")])
  )
}

/** Each runtime branch needs declarations, module kind and its package imports. */
export const copyCommonJsDeclarations = (packageRoot) => {
  const esm = join(packageRoot, "dist/esm")
  const cjs = join(packageRoot, "dist/cjs")
  for (const source of files(esm).filter((file) => /\.d\.ts(?:\.map)?$/.test(file))) {
    const target = join(cjs, relative(esm, source))
    mkdirSync(dirname(target), { recursive: true })
    cpSync(source, target)
  }
  mkdirSync(cjs, { recursive: true })
  const manifestPath = join(packageRoot, "package.json")
  const { imports } = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {}
  const marker = { type: "commonjs", ...(imports === undefined ? {} : { imports: commonJsImports(imports) }) }
  writeFileSync(join(cjs, "package.json"), `${JSON.stringify(marker)}\n`)
}

/** Whether a source tree holds a VibeLang module. Installs and build output are not sources. */
export const hasVibeSources = (directory) =>
  existsSync(directory) && readdirSync(directory, { withFileTypes: true }).some((entry) =>
    entry.isDirectory()
      ? entry.name !== "node_modules" && entry.name !== "dist" && hasVibeSources(join(directory, entry.name))
      : /\.vibex?$/.test(entry.name)
  )

// The directory Node would load `name` from for a module in `from`, as a real path.
const installedPackage = (from, name) => {
  for (let directory = from;; directory = dirname(directory)) {
    const candidate = join(directory, "node_modules", name)
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate)
    if (dirname(directory) === directory) return undefined
  }
}

/**
 * The packages whose VibeLang sources a package's compile reads: the package
 * itself when its `src` holds a `.vibe` module, and each linked package it
 * depends on whose `src` does, followed transitively. A workspace package's
 * exports name its source, so a `.vibe` module in a dependency reaches every
 * dependent's program, and tsc cannot read it. A package installed under
 * `node_modules` ships JavaScript and is not followed. The package's own
 * development dependencies count, because its sources may import their
 * types; a dependency's do not. Each entry is `{ name, root }`.
 */
export const vibeSourcePackages = (packageRoot) => {
  const found = []
  const seen = new Set()
  const visit = (root, development) => {
    if (seen.has(root)) return
    seen.add(root)
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
    if (hasVibeSources(join(root, "src"))) found.push({ name: manifest.name ?? root, root })
    const names = Object.keys({
      ...manifest.dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
      ...(development ? manifest.devDependencies : {})
    })
    for (const name of names) {
      const dependency = installedPackage(root, name)
      if (dependency !== undefined && !dependency.split(sep).includes("node_modules")) visit(dependency, false)
    }
  }
  visit(realpathSync(packageRoot), true)
  return found
}

/**
 * The compiler a package's build runs, resolved from the package: vibelang
 * when {@link vibeSourcePackages} finds VibeLang sources, else tsc. vibelang
 * is TypeScript 7 on plain TypeScript, so a package with no VibeLang in reach
 * keeps tsc and its declarations.
 */
export const packageCompiler = (packageRoot) => {
  const require = createRequire(join(packageRoot, "package.json"))
  const sources = vibeSourcePackages(packageRoot)
  const name = sources.length > 0 ? "vibelang" : "tsc"
  let manifest
  try {
    manifest = require.resolve(name === "vibelang" ? "vibelang/package.json" : "typescript/package.json")
  } catch (cause) {
    throw new Error(
      name === "vibelang"
        ? `${packageRoot} compiles VibeLang sources (${
          sources.map((source) => source.name).join(", ")
        }), and vibelang is not installed for it: add vibelang to its devDependencies`
        : `${packageRoot} has no typescript installed`,
      { cause }
    )
  }
  return { name, path: join(dirname(manifest), name === "vibelang" ? "bin/vibelang" : "bin/tsc"), sources }
}

/**
 * patches/effect@4.1.1.patch types `Schema.Json` as `JsonValueSchema`, an
 * interface stock effect@4.1.1 does not export. Declarations emitted against the
 * patched copy name it wherever a schema holds `Schema.Json`, and a consumer who
 * installs effect from npm cannot resolve them (TS2694). Each reference becomes
 * `(typeof <namespace>.Json)`: the patched type in this workspace, stock
 * `Codec<Json>` for consumers. A reference this cannot rewrite fails the build
 * rather than ship. Delete it with the patch (patches/README.md).
 */
export const portableEffectDeclarations = (text, file = "declaration") => {
  const rewritten = text.replace(
    /(import\("[^"]+"\)|(?<![\w$.])[A-Za-z_$][\w$]*)\.JsonValueSchema(?![\w$])/g,
    "(typeof $1.Json)"
  )
  if (rewritten.includes("JsonValueSchema")) {
    throw new Error(`${file} still names JsonValueSchema, which only the workspace's patched effect exports`)
  }
  return rewritten
}

export const portableDeclarationFiles = (directory) => {
  if (!existsSync(directory)) return
  for (const file of files(directory).filter((file) => /\.d\.[cm]?ts$/.test(file))) {
    const text = readFileSync(file, "utf8")
    const rewritten = portableEffectDeclarations(text, file)
    if (rewritten !== text) writeFileSync(file, rewritten)
  }
}

/**
 * Runs the package compiler over the package's `tsconfig.json`: the ESM
 * branch, its declarations and maps. The compiler's diagnostics go to this
 * process's output.
 */
export const compilePackage = (packageRoot, { timeoutMs = 90_000 } = {}) => {
  const compiler = packageCompiler(packageRoot)
  if (compiler.name === "vibelang") {
    console.log(
      `compiling with vibelang: VibeLang sources in ${compiler.sources.map((source) => source.name).join(", ")}`
    )
  }
  const result = spawnSync(process.execPath, [compiler.path, "-p", "tsconfig.json"], {
    cwd: packageRoot,
    stdio: "inherit",
    timeout: timeoutMs,
    killSignal: "SIGKILL"
  })
  if (result.error) throw new Error(`package compiler failed: ${result.error.message}`, { cause: result.error })
  if (result.status !== 0) throw new Error(`package compiler exited ${result.status ?? result.signal}`)
  portableDeclarationFiles(join(packageRoot, "dist"))
  return compiler
}

/**
 * Lower literal local imports to the CommonJS branch so that lazy imports
 * receive the same named exports as ESM. Leave package and computed imports
 * alone. Use syntax ranges to preserve strings, templates, and comments.
 */
export const rewriteCommonJsCalls = (text) => {
  const source = ts.createSourceFile("commonjs.js", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const edits = []
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const { expression } = node
      const argument = node.arguments[0]
      const dynamic = expression.kind === ts.SyntaxKind.ImportKeyword
      const requireCall = ts.isIdentifier(expression) && expression.text === "require"
      if ((dynamic || requireCall) && ts.isStringLiteralLike(argument) && /^\.\.?\//.test(argument.text)) {
        const specifier = argument.text.replace(/\.(?:[cm]?ts|[cm]js|vibex?)$/, ".js")
        if (dynamic) {
          edits.push([expression.getStart(source), expression.end, "Promise.resolve().then(() => require"])
          edits.push([node.end, node.end, ")"])
        }
        if (specifier !== argument.text) {
          edits.push([argument.getStart(source), argument.end, JSON.stringify(specifier)])
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return edits.sort((a, b) => b[0] - a[0])
    .reduce((output, [start, end, replacement]) => output.slice(0, start) + replacement + output.slice(end), text)
}

/**
 * Removes `directory` and everything in it, but leaves in place, empty, any
 * directory something is mounted on, and each directory holding one: a
 * confined build is given its output directories as mounts, and a mount point
 * cannot be removed (`EBUSY`), nor its parent while it is there (`ENOTEMPTY`).
 */
export const emptyDirectory = (directory) => {
  // A previous output can be a file or a link, even at the root. Never
  // enumerate the link target when clearing a stale build.
  const stat = lstatSync(directory, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isDirectory()) return rmSync(directory, { force: true })
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) emptyDirectory(path)
    else rmSync(path, { force: true })
  }
  try {
    rmdirSync(directory)
  } catch (cause) {
    if (cause?.code !== "EBUSY" && cause?.code !== "ENOTEMPTY") throw cause
  }
}

export const buildLibrary = async (
  packageRoot,
  { esmOnly = [], declarationTimeoutMs = 90_000, commonJsPlatform = "neutral", beforeAdapterRelocation } = {}
) => {
  const require = createRequire(join(packageRoot, "package.json"))
  const { build } = require("esbuild")
  const src = join(packageRoot, "src")
  const esm = join(packageRoot, "dist/esm")
  // esbuild cannot read .vibe, so a package with VibeLang sources takes its
  // CommonJS from the ESM vibelang emitted. A TypeScript package keeps
  // esbuild over its sources, whichever compiler emitted its ESM.
  const vibe = hasVibeSources(src)
  emptyDirectory(join(packageRoot, "dist"))
  compilePackage(packageRoot, { timeoutMs: declarationTimeoutMs })
  const cjs = join(packageRoot, "dist/cjs")
  copyInputDeclarations(src, esm)
  const input = vibe ? esm : src
  const excluded = new Set(
    esmOnly.map((path) =>
      resolve(
        input,
        vibe
          ? path.replace(/\.(?:[cm]?ts|vibex?)$/, (ext) => ext === ".mts" ? ".mjs" : ext === ".cts" ? ".cjs" : ".js")
          : path
      )
    )
  )
  await build({
    entryPoints: vibe
      ? files(esm).filter((file) => /\.[cm]?js$/.test(file) && !excluded.has(file))
      : files(src).filter((file) => /\.[cm]?ts$/.test(file) && !/\.d\.[cm]?ts$/.test(file) && !excluded.has(file)),
    outbase: input,
    outdir: cjs,
    format: "cjs",
    bundle: false,
    platform: commonJsPlatform,
    target: "es2022",
    sourcemap: true,
    ...(commonJsPlatform === "node" ? nodeCommonJsOptions : {})
  })
  for (const file of files(cjs).filter((file) => file.endsWith(".js"))) {
    const text = readFileSync(file, "utf8")
    const rewritten = rewriteCommonJsCalls(text)
    if (rewritten !== text) writeFileSync(file, rewritten)
  }
  copyCommonJsDeclarations(packageRoot)
  await beforeAdapterRelocation?.()
  await buildPrivateEffectAdapters(packageRoot)
}
