/**
 * Builds `smithers-ci`: the published dual ESM/CJS library (`dist/esm`,
 * `dist/cjs`, `dist/vendor`) and the split Node CLI bundle (`dist/bundle/cli.js`
 * + lazy command chunks) that `bin/smithers-ci.mjs` runs in published installs.
 *
 * The bundle keeps `smithers-ci`'s library exports untouched and follows the
 * same location- and origin-preserving rules as `@smthrs/cli`:
 * 1. Inlined modules keep their published address (`bin/bundle-origin.mjs`).
 * 2. Packages left external resolve from their importing package (`smthrs-from:`).
 * 3. `vibelang-runtime` is inlined so published bundles carry no runtime hook
 *    dependency, while native/dynamic packages stay external.
 * 4. Code splitting keeps heavy optional subcommands (`worktree`, `mcp`,
 *    `check`, `predict`, and the lazy `@smthrs/cli/NodeControl` AI judge) in
 *    separate chunks so frequent invocations like `inventory` stay small and
 *    avoid loading `node:sqlite` or QuickJS WASM.
 */
import { build, transform } from "esbuild"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { builtinModules } from "node:module"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import vibelang from "vibelang-unplugin/esbuild"
import { buildLibrary, emptyDirectory } from "../../repo-targets/scripts/build-library.mjs"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

/**
 * Packages left external in `dist/bundle/`. Each has native code, its own
 * loader, files resolved dynamically at runtime, or runs only under Bun.
 */
export const externalPackages = [
  "@anthropic-ai/claude-agent-sdk",
  "@effect/platform-bun",
  "@opentui/core",
  "@opentui/react",
  "@parcel/watcher",
  "@smthrs/platform-bun",
  "@swc/core",
  "better-sqlite3",
  "electrobun",
  "electron",
  "esbuild",
  // Its `main` passes `require` to a factory, so the bundler cannot see what it loads.
  "jsonc-parser",
  "lightningcss",
  "react",
  "sharp",
  "tsx",
  "typescript",
  "typescript-7",
  "vibelang"
]

/** Optional dependency probes whose absence callers already catch. */
export const optionalProbes = ["bufferutil", "utf-8-validate", "pg-native", "pg-cloudflare", "cpu-features", "pnpapi"]

const builtin = (specifier) =>
  specifier.startsWith("node:") || specifier.startsWith("bun:") || builtinModules.includes(specifier)

const bare = (specifier) => !specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("#")

/** The package name a bare specifier names: `@scope/name` or `name`. */
export const packageName = (specifier) => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/")

const posix = (path) => path.split(sep).join("/")

const manifests = new Map()

/** The nearest named package above a file: its directory and manifest. */
export const packageOf = (file) => {
  for (let directory = dirname(file);; directory = dirname(directory)) {
    let found = manifests.get(directory)
    if (found === undefined) {
      const path = join(directory, "package.json")
      found = null
      if (existsSync(path)) {
        const manifest = JSON.parse(readFileSync(path, "utf8"))
        // `dist/esm/package.json` and `dist/cjs/package.json` only declare module type.
        if (typeof manifest.name === "string") found = { root: directory, manifest }
      }
      manifests.set(directory, found)
    }
    if (found !== null) return found
    if (dirname(directory) === directory) throw new Error(`${file} is in no package`)
  }
}

const firstParty = (found) =>
  (found.manifest.name === "smithers-ci" || found.manifest.name.startsWith("@smthrs/")) &&
  !found.root.includes(`${sep}node_modules${sep}`)

/**
 * The Effect platform adapters `smithers-ci` publishes inside its own
 * `dist/vendor` and does not depend on (`smthrs.privateEffectAdapters`).
 */
const privateAdapters = new Set(
  JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).smthrs?.privateEffectAdapters ?? []
)

/** A package's key in the bundle: its name, with its version when it is not first-party. */
export const keyOf = (found) =>
  privateAdapters.has(found.manifest.name)
    ? "smithers-ci"
    : firstParty(found)
    ? found.manifest.name
    : `${found.manifest.name}@${found.manifest.version}`

/**
 * The path a module is published at, inside its package. A first-party source
 * `src/a/B.ts` (or `.tsx`, `.vibe`) is published as `dist/esm/a/B.js`. A
 * private adapter's modules are published inside `smithers-ci`, under
 * `dist/vendor`. Every other file is published where it is.
 */
export const publishedPath = (found, file) => {
  if (privateAdapters.has(found.manifest.name)) return `dist/vendor/${found.manifest.name.split("/")[1]}.js`
  const path = posix(relative(found.root, file))
  if (!firstParty(found) || !path.startsWith("src/")) return path
  return `dist/esm/${path.slice("src/".length).replace(/\.(?:tsx?|mts|vibe)$/, ".js")}`
}

/** The comments that set how a module's JSX compiles, which a transform does not keep. */
const jsxPragmas = (source) => source.match(/\/\*[*\s]*@jsx\w*\s[^*]*\*+\//g)?.join("\n") ?? ""

const locationPattern = /\bimport\.meta\.(?:url|dirname|filename|resolve)\b|(?<![.\w$])__(?:dirname|filename)\b/

const locations = {
  "import.meta.url": "__smthrsMeta.url",
  "import.meta.dirname": "__smthrsMeta.directory",
  "import.meta.filename": "__smthrsMeta.file",
  "import.meta.resolve": "__smthrsMeta.resolve",
  __dirname: "__smthrsMeta.directory",
  __filename: "__smthrsMeta.file"
}

/**
 * Gives a module that asks where it is the address it is published at.
 * Returns undefined when the module asks nothing.
 */
export const rewriteLocation = async (source, key, path, loader) => {
  if (!locationPattern.test(source)) return undefined
  const { code } = await transform(source, {
    loader,
    define: locations,
    jsx: "preserve",
    tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
    logLevel: "silent"
  })
  if (!/\b__smthrsMeta\b/.test(code)) return undefined
  const shebang = code.startsWith("#!") ? code.indexOf("\n") + 1 : 0
  const pragmas = jsxPragmas(source)
  const declaration = `${pragmas === "" ? "" : `${pragmas}\n`}const __smthrsMeta = __smthrsOriginMeta(${
    JSON.stringify(key)
  }, ${JSON.stringify(path)});\n`
  return `${code.slice(0, shebang)}${declaration}${code.slice(shebang)}`
}

const loaders = { ".ts": "ts", ".tsx": "tsx", ".mts": "ts", ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx" }

/**
 * Why a module cannot be inlined, or undefined when it can. A module that
 * passes `require` to a function loads files the bundler never sees.
 */
export const inliningRefusal = (source, path) =>
  /\bfactory\(\s*require\s*,\s*exports\s*\)/.test(source)
    ? `${path} passes require to a function, so its files cannot be bundled. Add its package to externalPackages.`
    : undefined

const located = async (source, path, loader) => {
  const found = packageOf(path)
  const contents = await rewriteLocation(source, keyOf(found), publishedPath(found, path), loader)
  return contents === undefined
    ? undefined
    : { contents, loader: loader.endsWith("x") ? "jsx" : "js", resolveDir: dirname(path) }
}

/** Wraps a loader plugin (such as VibeLang) so its loaded modules keep their published address. */
export const locating = (plugin) => ({
  name: `${plugin.name}-located`,
  setup: (context) =>
    plugin.setup({
      ...context,
      onLoad: (options, load) =>
        context.onLoad(options, async (args) => {
          const result = await load(args)
          if (typeof result?.contents !== "string") return result
          const moved = await located(result.contents, args.path, result.loader ?? "js")
          return moved === undefined ? result : { ...result, ...moved }
        })
    })
})

const overlay = (externals) => ({
  name: "ci-overlay",
  setup(context) {
    context.onResolve({ filter: /\.node$/ }, ({ path, importer, namespace }) => {
      if ((namespace !== "file" && namespace !== "vibelang") || !existsSync(importer)) return { path, external: true }
      if (!bare(path)) {
        const resolved = resolve(dirname(importer), path)
        const from = packageOf(resolved)
        const published = `./${publishedPath(from, resolved)}`
        return keyOf(from) === "smithers-ci"
          ? { path: published, external: true }
          : { path: `smthrs-from:${keyOf(from)}!${published}`, external: true }
      }
      const from = packageOf(importer)
      return keyOf(from) === "smithers-ci"
        ? { path, external: true }
        : { path: `smthrs-from:${keyOf(from)}!${path}`, external: true }
    })
    context.onResolve({ filter: /^[^./#]/ }, ({ path, importer, namespace }) => {
      if (builtin(path) || path.startsWith("ci-bundle:")) return undefined
      const name = packageName(path)
      if (!externals.has(name) && !optionalProbes.includes(name)) return undefined
      if (
        (namespace !== "file" && namespace !== "vibelang") ||
        optionalProbes.includes(name) ||
        !existsSync(importer)
      ) {
        return { path, external: true }
      }
      const from = packageOf(importer)
      // The bundle lives inside `smithers-ci`, so its own direct imports resolve as written.
      return keyOf(from) === "smithers-ci"
        ? { path, external: true }
        : { path: `smthrs-from:${keyOf(from)}!${path}`, external: true }
    })
    context.onLoad({ filter: /\.(?:[cm]?js|tsx?|mts|jsx)$/, namespace: "file" }, ({ path }) => {
      const source = readFileSync(path, "utf8")
      const refusal = inliningRefusal(source, path)
      return refusal === undefined
        ? located(source, path, loaders[/\.[^.]+$/.exec(path)[0]])
        : { errors: [{ text: refusal }] }
    })
  }
})

/** Virtual CLI dispatcher entry for `dist/bundle/cli.js` with lazy command chunks. */
const dispatcher = (entry) => [
  `export const runBundled = async (args, cwd, environment, entryPath) => {`,
  `  if (args[0] === "worktree" || args[0] === "sandbox") {`,
  `    const { runWorkspaceCommand } = await import("${entry("worktree/Command.vibe")}")`,
  `    return await runWorkspaceCommand(args, cwd, environment)`,
  `  }`,
  `  if (args[0] === "github") {`,
  `    const { github } = await import("${entry("live/GitHub.vibe")}")`,
  `    return await github(args.slice(1), environment)`,
  `  }`,
  `  if (args[0] === "compare") {`,
  `    const { compare } = await import("${entry("live/Compare.vibe")}")`,
  `    return await compare(args.slice(1))`,
  `  }`,
  `  if (args[0] === "reproduce") {`,
  `    const { reproduce } = await import("${entry("live/Check.vibe")}")`,
  `    return await reproduce(args.slice(1), cwd, environment)`,
  `  }`,
  `  if (args[0] === "setup") {`,
  `    const { setup } = await import("${entry("live/Setup.vibe")}")`,
  `    return await setup(args.slice(1), cwd, environment)`,
  `  }`,
  `  if (args[0] === "check") {`,
  `    const { check } = await import("${entry("live/Check.vibe")}")`,
  `    return await check(args.slice(1), cwd, environment)`,
  `  }`,
  `  if (args[0] === "predict") {`,
  `    const { predict } = await import("${entry("predictive/Cli.vibe")}")`,
  `    return await predict(args.slice(1), cwd, environment)`,
  `  }`,
  `  if (args[0] === "mcp") {`,
  `    const { serve } = await import("${entry("mcp/Server.vibe")}")`,
  `    return await serve(args.slice(1), cwd, entryPath, {`,
  `      state: environment.XDG_STATE_HOME,`,
  `      strict: environment.SMITHERS_CI_REQUIRE_JAIL === "1"`,
  `    })`,
  `  }`,
  `  const [{ main }, { listenTo }] = await Promise.all([`,
  `    import("${entry("cli/main.vibe")}"),`,
  `    import("${entry("cli/Signals.ts")}")`,
  `  ])`,
  `  return await main(args, cwd, environment, listenTo(process))`,
  `}`,
  ""
].join("\n")

export const bundleEntrySource = dispatcher((file) => `./src/${file}`)
export const bundleEntryEsm = dispatcher((file) => `./dist/esm/${file.replace(/\.(?:ts|vibe)$/, ".js")}`)

const entryModule = (contents) => ({
  name: "ci-bundle-entry",
  setup(context) {
    context.onResolve({ filter: /^ci-bundle:/ }, ({ path }) => ({
      path: path.slice("ci-bundle:".length),
      namespace: "ci-bundle"
    }))
    context.onLoad({ filter: /^entry$/, namespace: "ci-bundle" }, () => ({
      resolveDir: packageRoot,
      loader: "js",
      contents
    }))
  }
})

/**
 * The dependency chain from `smithers-ci` to every package in the bundle: the
 * names to resolve in turn, each from the package before it. Shortest chain
 * first, then lexicographically, for deterministic output.
 */
export const dependencyChains = (metafile, cwd) => {
  const edges = new Map()
  const edge = (from, name, to) => {
    if (from === to) return
    const out = edges.get(from) ?? new Map()
    if (!out.has(name)) out.set(name, to)
    edges.set(from, out)
  }
  // esbuild prefixes files transformed by the VibeLang plugin with its
  // namespace. They still import from the package containing the source.
  const keyOfInput = (input) => {
    const file = resolve(cwd, input.replace(/^vibelang:/, ""))
    return existsSync(file) ? keyOf(packageOf(file)) : undefined
  }
  for (const [input, { imports }] of Object.entries(metafile.inputs)) {
    for (const { path, original, external } of imports) {
      if (external || original === undefined || !bare(original) || builtin(original)) continue
      const to = keyOfInput(path)
      if (to === undefined) continue
      const from = input === "ci-bundle:entry" ? "smithers-ci" : keyOfInput(input)
      if (from !== undefined) edge(from, packageName(original), to)
    }
  }
  const root = "smithers-ci"
  const chains = new Map([[root, []]])
  let frontier = [root]
  while (frontier.length > 0) {
    const next = []
    for (const from of frontier.sort()) {
      for (const [name, to] of [...(edges.get(from) ?? [])].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
        if (chains.has(to)) continue
        chains.set(to, [...chains.get(from), name])
        next.push(to)
      }
    }
    frontier = next
  }
  return chains
}

const banner = [
  `import { createRequire as __smthrsCreateRequire } from "node:module";`,
  `import { originFile as __smthrsOriginFile, resolveFrom as __smthrsResolveFrom } from "../../bin/bundle-origin.mjs";`,
  `import { dirname as __smthrsDirname } from "node:path";`,
  `import { pathToFileURL as __smthrsFileUrl } from "node:url";`,
  `const require = __smthrsCreateRequire(import.meta.url);`,
  `const __smthrsChains = __SMTHRS_CHAINS__;`,
  `const __smthrsOriginMeta = (key, path) => {`,
  `  const meta = {`,
  `    get file() { return __smthrsOriginFile(import.meta.url, __smthrsChains[key], path) },`,
  `    get directory() { return __smthrsDirname(meta.file) },`,
  `    get url() { return __smthrsFileUrl(meta.file).href },`,
  `    resolve: (specifier) => __smthrsResolveFrom(meta.url, specifier, (probe) => import.meta.resolve(probe))`,
  `  };`,
  `  return meta;`,
  `};`
].join("\n")

/** How Node picks a package's file: `main` and Node's export conditions. */
export const nodeResolution = { mainFields: ["main"], conditions: ["module-sync", "node-addons"] }

/** Warnings that mean an inlined module will look for a file the bundle does not hold. */
const fatalWarnings = new Set(["require-resolve-not-external", "unsupported-require-call"])

const prepareBundle = async (entry, { logLevel = "warning", outdir = resolve(packageRoot, "dist/bundle") } = {}) => {
  const result = await build({
    entryPoints: { cli: "ci-bundle:entry" },
    outdir,
    absWorkingDir: packageRoot,
    bundle: true,
    splitting: true,
    // Shrink the chunks each CLI start reads. Keep names for errors and
    // bound line lengths so source excerpts stay useful.
    minifyWhitespace: true,
    lineLimit: 240,
    chunkNames: "chunk-[name]-[hash]",
    format: "esm",
    platform: "node",
    target: "node22",
    ...nodeResolution,
    banner: { js: banner },
    metafile: true,
    write: false,
    logLevel,
    logOverride: Object.fromEntries([...fatalWarnings].map((id) => [id, "error"])),
    plugins: [entryModule(entry), locating(vibelang({ root: packageRoot })), overlay(new Set(externalPackages))]
  })
  if (result.errors.length > 0) throw new Error("The smithers-ci CLI bundle failed to build")
  return { result, outdir }
}

const writeBundle = ({ result, outdir }) => {
  const chains = dependencyChains(result.metafile, packageRoot)
  const chainOf = (key) => {
    const chain = chains.get(key)
    if (chain === undefined) throw new Error(`No dependency chain from smithers-ci reaches ${key}`)
    return chain
  }
  emptyDirectory(outdir)
  mkdirSync(outdir, { recursive: true })
  for (const file of result.outputFiles) {
    const used = new Set()
    const text = file.text
      .replace(/__smthrsOriginMeta\s*\(\s*("(?:[^"\\]|\\.)*")\s*,\s*/g, (call, key) => {
        used.add(JSON.parse(key))
        return call
      })
      .replace(/(["'])smthrs-from:([^!"']+)!/g, (_, quote, key) => `${quote}smthrs-from:${chainOf(key).join(",")}!`)
    const table = Object.fromEntries([...used].sort().map((key) => [key, chainOf(key)]))
    writeFileSync(file.path, text.replace("__SMTHRS_CHAINS__", () => JSON.stringify(table)))
  }
  return { metafile: result.metafile, chains, files: result.outputFiles.map((file) => file.path) }
}

const isDirectExecution = () => {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

// A standalone bundle request always starts from source. A checkout may have stale dist files.
export const buildBundle = async (options) => writeBundle(await prepareBundle(bundleEntrySource, options))

/**
 * Reuse the library compiler's output for local modules. Bundle before the
 * library rewrites adapter imports to dist/vendor, or workspace dependencies
 * and the CLI would inline separate copies. Write the chunks afterwards so
 * the library's relocation pass never scans or edits them.
 */
export const buildDistribution = async (options) => {
  let bundle
  await buildLibrary(packageRoot, {
    commonJsPlatform: "node",
    beforeAdapterRelocation: async () => {
      bundle = await prepareBundle(bundleEntryEsm, options)
    }
  })
  return writeBundle(bundle)
}

if (isDirectExecution()) await buildDistribution()
