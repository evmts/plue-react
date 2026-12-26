/**
 * Bundles the `smthrs` executable (`src/bin.ts`) into `dist/bundle/bin.js` and
 * the lightweight CI/build executor fast path into `dist/bundle-build/bin.js`
 * for published installations.
 *
 * A start of the unbundled package resolves, reads and links about 3,000
 * modules before it reads a workspace: 6 to 7 s of CPU. The full program as
 * one file starts in under a third of that, and build/CI invocations (including
 * `smithers-ci replay`) start even faster by loading `dist/bundle-build/bin.js`,
 * which omits the durable control plane, backend catalog, TUI, and agent
 * harnesses. Both bundles sit beside the installed package and change nothing
 * else in it: `dist/esm`, `dist/cjs`, the export map and the dependencies stay
 * what other packages import.
 *
 * Four rules keep both bundles behaving as the separate files did.
 *
 * 1. **An inlined module keeps its own address.** `import.meta.url`,
 *    `__dirname` and `__filename` in an inlined module name the file that
 *    module is published as, found at run time through the dependency chain
 *    from `@smthrs/cli` (`bin/bundle-origin.mjs`). Native helpers, skills, the
 *    TUI and the cache keys the build makes from its own sources read the same
 *    installed files as before.
 * 2. **A package left outside resolves from its importer.** A package with
 *    native code or its own loader stays an import. When the importer is not
 *    `@smthrs/cli`, the import carries the importer's dependency chain
 *    (`smthrs-from:`) and the executable's resolve hook resolves it from that
 *    package, so two installed versions of one package both keep working.
 * 3. **A workspace file shares the bundle's instances.** The packages the CLI
 *    owns for declaration modules (`effect`, `@smthrs/targets`, `@smthrs/plan`,
 *    `@smthrs/core`, `@smthrs/flow`, `@smthrs/agent`, `@smthrs/integrations`,
 *    `@smthrs/patterns`, `@smthrs/evals`, `@smthrs/scorers`, the registry's
 *    JSX runtime) are in the bundle with
 *    every public subpath, each initialized on first use. The bundle publishes
 *    that table on `globalThis` with the file each module is published as.
 *    `@smthrs/build-cli/effect-resolution` resolves those specifiers to those
 *    files and loads the table's instance in their place, so a workspace sees
 *    the same addresses it saw before. The build's cache keys, which hold a
 *    digest of the code that runs, digest the bundle.
 * 4. **A package resolves as Node resolves it.** `import` and `require` each
 *    get Node's export conditions, and a package's entry is its `main`. A
 *    CommonJS module that requires a package with both formats gets the
 *    CommonJS one it was written against.
 *
 * The bundle is not minified: a stack trace names functions, and each module
 * starts with a comment naming its path.
 *
 * Run it alone with `node scripts/build-bundle.mjs`.
 */
import { build, transform } from "esbuild"
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { builtinModules } from "node:module"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { brotliCompressSync, constants } from "node:zlib"
import vibelang from "vibelang-unplugin/esbuild"

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const repositoryRoot = resolve(packageRoot, "../..")

/** The symbol the bundle publishes itself under: its URL and the modules it shares. */
export const bundleKey = "smthrs/bundle"

/**
 * Packages that stay imports. Each has native code, its own loader, files it
 * finds by a path the bundler cannot see, or runs only under Bun.
 *
 * An outside package is loaded when the bundle is, before the bundle can
 * answer an import, so none of these may import Effect or a first-party
 * package: it would get a second copy from disk. `vibelang-runtime` imports
 * Effect and is therefore inlined. A workspace's own `.vibe` modules still
 * load the `vibelang-runtime` their project installs, whose `effect` imports
 * the bundle answers.
 */
export const externalPackages = [
  "@anthropic-ai/claude-agent-sdk",
  "@effect/platform-bun",
  "@opentui/core",
  "@opentui/react",
  "@smthrs/platform-bun",
  "better-sqlite3",
  "electrobun",
  "esbuild",
  // Its `main` passes `require` to a factory, so the bundler cannot see what it loads.
  "jsonc-parser",
  "react",
  "tsx",
  "vibelang"
]

/**
 * Imports that are probes: the importer catches the failure and goes on
 * without the package. They are not dependencies of anything in the bundle.
 */
export const optionalProbes = ["bufferutil", "utf-8-validate", "pg-native", "pg-cloudflare", "cpu-features", "pnpapi"]

/** The packages a declaration module shares with the CLI, by the package that owns the resolution. */
export const ownedPackages = {
  "packages/smithers/build/build-cli": ["effect", "@smthrs/targets", "@smthrs/plan", "@smthrs/core", "@smthrs/flow"],
  "packages/smithers": ["@smthrs/agent", "@smthrs/integrations", "@smthrs/patterns", "@smthrs/evals", "@smthrs/scorers"]
}

/** Owned single modules that are not whole packages. */
export const ownedModules = { "packages/smithers": ["@smthrs/registry/Prompt/jsx-runtime"] }

/** The packages a declaration module shares with the lightweight build bundle. */
export const buildOwnedPackages = {
  "packages/smithers/build/build-cli": ownedPackages["packages/smithers/build/build-cli"]
}

/** Owned single modules shared with the lightweight build bundle. */
export const buildOwnedModules = {
  "packages/smithers": ownedModules["packages/smithers"]
}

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
        // `dist/esm/package.json` only declares a module type.
        if (typeof manifest.name === "string") found = { root: directory, manifest }
      }
      manifests.set(directory, found)
    }
    if (found !== null) return found
    if (dirname(directory) === directory) throw new Error(`${file} is in no package`)
  }
}

const firstParty = (found) => found.manifest.name.startsWith("@smthrs/") && !found.root.includes(`${sep}node_modules${sep}`)

/**
 * The Effect platform adapters `@smthrs/cli` publishes inside its own
 * `dist/vendor` and does not depend on (`smthrs.privateEffectAdapters`).
 */
const privateAdapters = new Set(JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).smthrs.privateEffectAdapters)

/** A package's key in the bundle: its name, with its version when it is not first-party. */
const keyOf = (found) =>
  privateAdapters.has(found.manifest.name)
    ? "@smthrs/cli"
    : firstParty(found)
    ? found.manifest.name
    : `${found.manifest.name}@${found.manifest.version}`

/**
 * The path a module is published at, inside its package. A first-party source
 * `src/a/B.ts` (or `.tsx`, `.vibe`) is published as `dist/esm/a/B.js`. A
 * private adapter's modules are published inside `@smthrs/cli`, in the
 * adapter's file under `dist/vendor`. Every other file is published where it is.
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

/** What a module can ask about its location, and the member of its `__smthrsMeta` that answers. */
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
 *
 * esbuild's own parser replaces `import.meta.url`, `.dirname`, `.filename`,
 * `.resolve`, and a CommonJS module's `__dirname` and `__filename`, with
 * members of one object declared at the module's top, which answers from
 * `bin/bundle-origin.mjs` when it is first asked. A parser, not a text search:
 * the same words in a string, a comment, or a module that declares its own
 * `__dirname` are left alone. Returns undefined when the module asks nothing.
 */
export const rewriteLocation = async (source, key, path, loader) => {
  if (!locationPattern.test(source)) return undefined
  const { code } = await transform(source, {
    loader,
    define: locations,
    jsx: "preserve",
    // Imports stay as written; the bundler decides what is unused.
    tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
    logLevel: "silent"
  })
  if (!/\b__smthrsMeta\b/.test(code)) return undefined
  const shebang = code.startsWith("#!") ? code.indexOf("\n") + 1 : 0
  const pragmas = jsxPragmas(source)
  const declaration = `${pragmas === "" ? "" : `${pragmas}\n`}const __smthrsMeta = __smthrsOriginMeta(${JSON.stringify(key)}, ${JSON.stringify(path)});\n`
  return `${code.slice(0, shebang)}${declaration}${code.slice(shebang)}`
}

const loaders = { ".ts": "ts", ".tsx": "tsx", ".mts": "ts", ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx" }

/**
 * Why a module cannot be inlined, or undefined when it can. A module that
 * passes `require` to a function loads files the bundler never sees: the
 * bundle would fail when the call runs.
 */
export const inliningRefusal = (source, path) =>
  /\bfactory\(\s*require\s*,\s*exports\s*\)/.test(source)
    ? `${path} passes require to a function, so its files cannot be bundled. Add its package to externalPackages.`
    : undefined

/** The contents and loader that give the module at `path` its published address, or undefined when it asks for none. */
const located = async (source, path, loader) => {
  const found = packageOf(path)
  const contents = await rewriteLocation(source, keyOf(found), publishedPath(found, path), loader)
  return contents === undefined ? undefined : { contents, loader: loader.endsWith("x") ? "jsx" : "js", resolveDir: dirname(path) }
}

/**
 * A plugin whose loaded modules also get their published address. esbuild
 * stops at the first plugin that loads a file, so `.vibe` modules, which the
 * VibeLang plugin loads, are located as that plugin returns them.
 */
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

const viewer = /\/effect\/dist\/http-api\/internal\/httpApi(?:Scalar|Swagger)\.js$/

// Effect exposes its API viewers to declarations. Keep their embedded JS
// and CSS in the fingerprinted bundle, but avoid parsing megabytes of text
// on every build. Each string expands only when its module initializes.
export const packViewer = async (source) => {
  const { default: ts } = await import("typescript")
  const file = ts.createSourceFile("viewer.js", source, ts.ScriptTarget.Latest)
  if (file.parseDiagnostics.length > 0 || file.statements.length === 0) return source
  const rows = []
  for (const statement of file.statements) {
    if (
      !ts.isVariableStatement(statement) ||
      !statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ||
      !(statement.declarationList.flags & ts.NodeFlags.Const) ||
      statement.declarationList.declarations.length !== 1
    ) return source
    const { name, initializer } = statement.declarationList.declarations[0]
    if (!ts.isIdentifier(name) || (name.text !== "javascript" && name.text !== "css")) return source
    if (!initializer || !ts.isStringLiteral(initializer) || !initializer.text.isWellFormed()) return source
    rows.push(initializer)
  }
  // Work backwards so each source range stays valid. Preserve all comments.
  let packed = source
  for (const row of rows.reverse()) {
    const data = brotliCompressSync(row.text, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }).toString("base64")
    const expression = `unpackViewer(Buffer.from("${data}", "base64")).toString("utf8")`
    packed = packed.slice(0, row.getStart(file)) + expression + packed.slice(row.end)
  }
  return `import { brotliDecompressSync as unpackViewer } from "node:zlib"\n${packed}`
}

/**
 * Keeps the listed packages outside and gives every inlined module its
 * published address.
 */
const overlay = (externals, compact) => ({
  name: "smthrs-overlay",
  setup(context) {
    context.onResolve({ filter: /^[^./#]/ }, ({ path, importer, namespace }) => {
      if (builtin(path) || path.startsWith("smthrs-bundle:")) return undefined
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
      // The bundle is published inside `@smthrs/cli`, so its own imports resolve as written.
      return keyOf(from) === "@smthrs/cli"
        ? { path, external: true }
        : { path: `smthrs-from:${keyOf(from)}!${path}`, external: true }
    })
    context.onLoad({ filter: /\.(?:[cm]?js|tsx?|mts|jsx)$/, namespace: "file" }, async ({ path }) => {
      const text = readFileSync(path, "utf8")
      const refusal = inliningRefusal(text, path)
      if (refusal !== undefined) return { errors: [{ text: refusal }] }
      const source = compact && viewer.test(posix(path)) ? await packViewer(text) : text
      const rewritten = await located(source, path, loaders[/\.[^.]+$/.exec(path)[0]])
      if (rewritten !== undefined || source === text) return rewritten
      return { contents: source, loader: "js", resolveDir: dirname(path) }
    })
  }
})

const modulePattern = /\.(?:[cm]?js|tsx?|vibe)$/

const moduleFiles = (directory, prefix = "") =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? moduleFiles(join(directory, entry.name), `${prefix}${entry.name}/`)
      : modulePattern.test(entry.name) && !entry.name.endsWith(".d.ts") ? [`${prefix}${entry.name}`] : []
  )

/**
 * Every specifier a package's export map lets a module import: its named
 * entries and, for a `./*` pattern, each file the pattern reaches that no
 * `null` entry closes.
 */
export const publicSpecifiers = (name, root, exports) => {
  const closed = Object.entries(exports).filter(([, target]) => target === null).map(([subpath]) =>
    new RegExp(`^${subpath.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace("*", ".*")}$`)
  )
  const open = (subpath) => !closed.some((pattern) => pattern.test(subpath))
  const specifiers = new Set()
  for (const [subpath, target] of Object.entries(exports)) {
    if (target === null || subpath === "./package.json") continue
    const file = typeof target === "string" ? target : target.import?.default ?? target.default
    if (typeof file !== "string" || !modulePattern.test(file)) continue
    if (!subpath.includes("*")) {
      specifiers.add(subpath === "." ? name : `${name}/${subpath.slice(2)}`)
      continue
    }
    const [before, after] = file.split("*")
    for (const path of moduleFiles(join(root, before))) {
      if (!path.endsWith(after)) continue
      const reached = subpath.replace("*", path.slice(0, path.length - after.length))
      if (open(reached)) specifiers.add(`${name}/${reached.slice(2)}`)
    }
  }
  return [...specifiers].sort()
}

/** The owned specifiers, by the directory they resolve from, paired with ordered owner keys. */
const ownedSpecifiers = (packages = ownedPackages, modules = ownedModules) => {
  const owners = [...new Set([...Object.keys(packages), ...Object.keys(modules)])]
  const owned = new Map()
  for (const owner of owners) {
    const directory = join(repositoryRoot, owner)
    const specifiers = []
    for (const name of packages[owner] ?? []) {
      let root = directory
      while (!existsSync(join(root, "node_modules", name, "package.json"))) root = dirname(root)
      root = realpathSync(join(root, "node_modules", name))
      const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
      // A workspace package's export map names sources; what it publishes is `publishConfig.exports`.
      const published = manifest.publishConfig?.exports
      const exports = published === undefined
        ? manifest.exports
        : Object.fromEntries(Object.entries(manifest.exports).filter(([subpath]) => published[subpath] !== null))
      specifiers.push(...publicSpecifiers(name, root, exports))
    }
    owned.set(directory, [...specifiers, ...(modules[owner] ?? [])])
  }
  return { owners, owned }
}

const fullEntrySource = (tables) => [
  ...tables.map((_, index) => `import { modules as modules${index} } from "smthrs-bundle:owned/${index}"`),
  `const owned = [${tables.map((_, index) => `...modules${index}`).join(", ")}]`,
  `globalThis[Symbol.for(${JSON.stringify(bundleKey)})] = {`,
  `  url: import.meta.url,`,
  `  modules: new Map(owned.map(([specifier, load]) => [specifier, load])),`,
  `  addresses: new Map(owned.map(([specifier, , address]) => [specifier, address]))`,
  `}`,
  `await import("./src/bin.ts")`
].join("\n")

const buildEntrySource = (tables) => [
  `import * as Session from "./src/BuildSession.ts"`,
  ...tables.map((_, index) => `import { modules as modules${index} } from "smthrs-bundle:owned/${index}"`),
  `import * as Audience from "@smthrs/build-cli/Audience"`,
  `import * as BuildCli from "@smthrs/build-cli/Cli"`,
  `import * as Environment from "@smthrs/build-cli/Environment"`,
  `import * as Reporter from "@smthrs/build-cli/Reporter"`,
  `import { installEffectResolution } from "@smthrs/build-cli/effect-resolution"`,
  `import * as Redaction from "@smthrs/journal/Redaction"`,
  `import * as Argv from "./src/cli/Argv.ts"`,
  `import * as Failure from "./src/internal/Failure.ts"`,
  `import { refusal } from "./src/internal/NodeVersion.ts"`,
  `import { packageVersion } from "./src/Version.ts"`,
  `const owned = [${tables.map((_, index) => `...modules${index}`).join(", ")}]`,
  `const bundleTable = {`,
  `  url: import.meta.url,`,
  `  modules: new Map(owned.map(([specifier, load]) => [specifier, load])),`,
  `  addresses: new Map(owned.map(([specifier, , address]) => [specifier, address]))`,
  `}`,
  `const cliBinMeta = __smthrsOriginMeta("@smthrs/cli", "dist/esm/bin.js")`,
  `const defaultApprovalsMeta = __smthrsOriginMeta("@smthrs/cli", "dist/esm/cli/TargetApprovals.js")`,
  `const installRuntime = () => {`,
  `  globalThis[Symbol.for(${JSON.stringify(bundleKey)})] = bundleTable`,
  `  const cliBinUrl = cliBinMeta.url`,
  `  installEffectResolution({`,
  `    "@smthrs/agent": cliBinUrl,`,
  `    "@smthrs/integrations": cliBinUrl,`,
  `    "@smthrs/patterns": cliBinUrl,`,
  `    "@smthrs/registry/Prompt/jsx-runtime": cliBinUrl`,
  `  })`,
  `}`,
  `export const openBuildSession = () => {`,
  `  installRuntime()`,
  `  Session.prepare()`,
  `  return Session`,
  `}`,
  `export const runBuild = async ({ args = process.argv.slice(2), approvalsUrl } = {}) => {`,
  `  const unsupported = refusal(process.versions.node, process.execPath)`,
  `  if (unsupported !== undefined) {`,
  `    process.stderr.write(\`\${unsupported}\\n\`)`,
  `    process.exitCode = 1`,
  `    return`,
  `  }`,
  `  installRuntime()`,
  `  const cliBinUrl = cliBinMeta.url`,
  `  const exitOnPipeClose = () => {`,
  `    process.exit(0)`,
  `  }`,
  `  Reporter.installEpipeHandler(process.stdout, exitOnPipeClose)`,
  `  Reporter.installEpipeHandler(process.stderr, exitOnPipeClose)`,
  `  Environment.anchorSearchPath(process.env, process.cwd())`,
  `  const explicitCache = Environment.takeCache(process.env)`,
  `  const login = explicitCache.cacheLogin`,
  `    ? (await import(new URL("./cli/McpRemote.js", cliBinUrl).href)).cacheFromLogin(process.env, explicitCache.cacheLogin)`,
  `    : undefined`,
  `  const cache = login ?? explicitCache`,
  `  const controller = new AbortController()`,
  `  let interrupted`,
  `  let status = 0`,
  `  const exit = (code) => {`,
  `    if (code !== 0) status = code`,
  `    process.exitCode = interrupted ?? status`,
  `  }`,
  `  const interrupt = (signal, listener) => {`,
  `    interrupted = signal === "SIGINT" ? 130 : 143`,
  `    process.exitCode = interrupted`,
  `    controller.abort(new Error(\`smthrs interrupted by \${signal}\`))`,
  `    queueMicrotask(() => process.removeListener(signal, listener))`,
  `  }`,
  `  const onSigint = () => interrupt("SIGINT", onSigint)`,
  `  const onSigterm = () => interrupt("SIGTERM", onSigterm)`,
  `  process.on("SIGINT", onSigint)`,
  `  process.on("SIGTERM", onSigterm)`,
  `  const stdoutTerminal = Reporter.terminalOf(process.stdout)`,
  `  const stderrTerminal = Reporter.terminalOf(process.stderr)`,
  `  const approvals = {`,
  `    granted: async (request) => {`,
  `      const targetUrl = approvalsUrl ?? defaultApprovalsMeta.url`,
  `      return (await import(targetUrl)).store.granted(request)`,
  `    }`,
  `  }`,
  `  try {`,
  `    const presentation = Audience.fromArguments(args, {`,
  `      env: process.env,`,
  `      stdout: stdoutTerminal.isTTY,`,
  `      stderr: stderrTerminal.isTTY,`,
  `      mcp: false`,
  `    })`,
  `    const cli = BuildCli.makeCli({`,
  `      cliName: "smthrs",`,
  `      cliVersion: packageVersion,`,
  `      cliDescription: "Build workspace targets and operate durable agent flows",`,
  `      ...cache,`,
  `      signal: controller.signal,`,
  `      environment: process.env,`,
  `      stdout: stdoutTerminal,`,
  `      stderr: stderrTerminal,`,
  `      presentation,`,
  `      exit,`,
  `      approvals`,
  `    })`,
  `    const parsed = Argv.parse(args, cli)`,
  `    Object.assign(`,
  `      presentation,`,
  `      Audience.resolve({`,
  `        env: process.env,`,
  `        stdout: stdoutTerminal.isTTY,`,
  `        stderr: stderrTerminal.isTTY,`,
  `        audience: parsed.audience === "auto" || parsed.audience === "human" || parsed.audience === "agent"`,
  `          ? parsed.audience`,
  `          : undefined,`,
  `        silent: parsed.silent || parsed.quiet,`,
  `        verbose: parsed.verbose,`,
  `        formatExplicit: parsed.json || parsed.format !== undefined,`,
  `        mcp: false`,
  `      })`,
  `    )`,
  `    const jsonOutput = parsed.json || parsed.format === "json" || parsed.format === "jsonl"`,
  `    await cli.serve(Audience.incurArguments([...parsed.incurArgv], presentation), {`,
  `      env: process.env,`,
  `      exit,`,
  `      stdout: (text) => stdoutTerminal.write(jsonOutput ? Failure.terminalSafeJson(text) : text)`,
  `    })`,
  `  } catch (cause) {`,
  `    if (interrupted === undefined) {`,
  `      const text = Failure.commandReport(cause, Argv.parse(args).verbose)`,
  `      stderrTerminal.write(\`\${String(Redaction.redactDiagnostic(text))}\\n\`)`,
  `      exit(1)`,
  `    }`,
  `  } finally {`,
  `    process.removeListener("SIGINT", onSigint)`,
  `    process.removeListener("SIGTERM", onSigterm)`,
  `    process.exitCode = interrupted ?? status`,
  `  }`,
  `}`
].join("\n")

/**
 * The bundle's entry and the tables of shared modules, as modules the bundler
 * reads from memory.
 *
 * A table entry is `require` of the module: esbuild turns it into the
 * module's initializer, run on first use, and the object it returns reads the
 * module's live exports. The specifier resolves as an `import`, because a
 * workspace file imports it, and the entry records the file that module is
 * published as.
 */
const entryModules = (owned, entrySource = fullEntrySource) => ({
  name: "smthrs-bundle-entry",
  setup(context) {
    // A persistent session defers the same approval store as a one-shot build.
    // Keep the full command tree out of both until a target requests approval.
    if (entrySource === buildEntrySource) {
      context.onResolve({ filter: /^\.\/internal\/BuildApprovals\.ts$/ }, ({ importer }) =>
        importer === join(packageRoot, "src/BuildSession.ts") ? { path: "approvals", namespace: "smthrs-bundle" } : undefined
      )
      context.onLoad({ filter: /^approvals$/, namespace: "smthrs-bundle" }, () => ({
        loader: "js",
        contents: [
          `const address = __smthrsOriginMeta("@smthrs/cli", "dist/esm/cli/TargetApprovals.js")`,
          `export const lazyTargetApprovals = { granted: async (request) => (await import(address.url)).store.granted(request) }`
        ].join("\n")
      }))
    }
    const tables = [...owned.keys()]
    context.onResolve({ filter: /^smthrs-bundle:/ }, ({ path }) => ({ path: path.slice("smthrs-bundle:".length), namespace: "smthrs-bundle" }))
    context.onLoad({ filter: /^entry$/, namespace: "smthrs-bundle" }, () => ({
      resolveDir: packageRoot,
      loader: "js",
      contents: entrySource(tables)
    }))
    const asImport = (specifier, resolveDir) =>
      context.resolve(specifier, { kind: "import-statement", resolveDir, importer: join(resolveDir, "package.json"), namespace: "file" })
    context.onResolve({ filter: /^[^./]/, namespace: "smthrs-bundle" }, ({ path, kind, resolveDir }) =>
      kind === "require-call" ? asImport(path, resolveDir) : undefined
    )
    context.onLoad({ filter: /^owned\/\d+$/, namespace: "smthrs-bundle" }, async ({ path }) => {
      const directory = tables[Number(path.slice("owned/".length))]
      const rows = await Promise.all(owned.get(directory).map(async (specifier) => {
        const { path: file, errors } = await asImport(specifier, directory)
        if (errors.length > 0) throw new Error(`${specifier} does not resolve from ${directory}: ${errors[0].text}`)
        const found = packageOf(file)
        const name = JSON.stringify(specifier)
        return `  [${name}, () => require(${name}), __smthrsOriginMeta(${JSON.stringify(keyOf(found))}, ${JSON.stringify(publishedPath(found, file))})]`
      }))
      return { resolveDir: directory, loader: "js", contents: `export const modules = [\n${rows.join(",\n")}\n]\n` }
    })
  }
})

/**
 * The dependency chain from `@smthrs/cli` to every package in the bundle: the
 * names to resolve in turn, each from the package before it. Shortest chain
 * first, then by name, so two builds of one tree write the same file.
 */
export const dependencyChains = (metafile, cwd, owners = Object.keys(ownedPackages)) => {
  const edges = new Map()
  const edge = (from, name, to) => {
    if (from === to) return
    const out = edges.get(from) ?? new Map()
    if (!out.has(name)) out.set(name, to)
    edges.set(from, out)
  }
  const keyOfInput = (input) => {
    const normalized = input.startsWith("vibelang:") ? input.slice("vibelang:".length) : input
    return normalized.includes(":") && !existsSync(resolve(cwd, normalized))
      ? undefined
      : keyOf(packageOf(resolve(cwd, normalized)))
  }
  for (const [input, { imports }] of Object.entries(metafile.inputs)) {
    for (const { path, original, external } of imports) {
      if (external || original === undefined || !bare(original) || builtin(original)) continue
      const to = keyOfInput(path)
      if (to === undefined) continue
      // A table of shared modules resolves from the package that owns them.
      const owner = /^smthrs-bundle:owned\/(\d+)$/.exec(input)
      const from = owner !== null
        ? keyOf(packageOf(join(repositoryRoot, owners[Number(owner[1])], "package.json")))
        : input === "smthrs-bundle:entry"
        ? "@smthrs/cli"
        : keyOfInput(input)
      if (from !== undefined) edge(from, packageName(original), to)
    }
  }
  const root = "@smthrs/cli"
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

/**
 * The lines the bundle starts with: `require` for inlined CommonJS, and the
 * object an inlined module asks for its location, which looks nothing up
 * until it is asked.
 */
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

/**
 * How Node picks a package's file: its `main`, and the export conditions Node
 * sets. esbuild adds `import` or `require` by how each module asks.
 */
export const nodeResolution = { mainFields: ["main"], conditions: ["module-sync", "node-addons"] }

/** Warnings that mean an inlined module will look for a file the bundle does not hold. */
const fatalWarnings = new Set(["require-resolve-not-external", "unsupported-require-call"])

const defaultFullOutdir = resolve(packageRoot, "dist/bundle")
const defaultBuildOutdir = resolve(packageRoot, "dist/bundle-build")

// Every build invocation reads and fingerprints the executor, including cache hits.
// Keep identifier names for diagnostics and break long lines for error excerpts.
export const buildPrinting = { minifyWhitespace: true, lineLimit: 240 }

const emitBundle = async ({ entrySource, packages, modules, outdir, logLevel, label }) => {
  const { owners, owned } = ownedSpecifiers(packages, modules)
  const result = await build({
    entryPoints: { bin: "smthrs-bundle:entry" },
    outdir,
    absWorkingDir: packageRoot,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    ...nodeResolution,
    ...(entrySource === buildEntrySource ? buildPrinting : {}),
    banner: { js: banner },
    metafile: true,
    write: false,
    logLevel,
    logOverride: Object.fromEntries([...fatalWarnings].map((id) => [id, "error"])),
    plugins: [
      entryModules(owned, entrySource),
      locating(vibelang({ root: packageRoot })),
      overlay(new Set(externalPackages), entrySource === buildEntrySource)
    ]
  })
  if (result.errors.length > 0) throw new Error(`The ${label} bundle failed to build`)
  const chains = dependencyChains(result.metafile, packageRoot, owners)
  const chainOf = (key) => {
    const chain = chains.get(key)
    if (chain === undefined) throw new Error(`No dependency chain from @smthrs/cli reaches ${key}`)
    return chain
  }
  rmSync(outdir, { recursive: true, force: true })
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
  return { metafile: result.metafile, chains, file: resolve(outdir, "bin.js") }
}

/** Builds the full unified CLI bundle (`dist/bundle/bin.js`). */
export const buildFullBundle = async ({ logLevel = "warning", outdir = defaultFullOutdir } = {}) =>
  emitBundle({
    entrySource: fullEntrySource,
    packages: ownedPackages,
    modules: ownedModules,
    outdir,
    logLevel,
    label: "CLI"
  })

/** Builds the lightweight CI/build executor bundle (`dist/bundle-build/bin.js`). */
export const buildFastBundle = async ({ logLevel = "warning", outdir = defaultBuildOutdir } = {}) =>
  emitBundle({
    entrySource: buildEntrySource,
    packages: buildOwnedPackages,
    modules: buildOwnedModules,
    outdir,
    logLevel,
    label: "CLI build fast-path"
  })

/**
 * Builds the full CLI bundle and, when building into the default location or
 * when `buildOutdir` is supplied, also builds the lightweight build fast-path
 * bundle into its own directory so `Planner.ts` fingerprints each bundle's
 * actual bytes independently.
 */
export const buildBundle = async ({
  logLevel = "warning",
  outdir = defaultFullOutdir,
  buildOutdir = outdir === defaultFullOutdir ? defaultBuildOutdir : undefined
} = {}) => {
  const full = await buildFullBundle({ logLevel, outdir })
  const fast = buildOutdir === undefined ? undefined : await buildFastBundle({ logLevel, outdir: buildOutdir })
  return fast === undefined
    ? { metafile: full.metafile, chains: full.chains }
    : { metafile: full.metafile, chains: full.chains, build: fast }
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await buildBundle()
