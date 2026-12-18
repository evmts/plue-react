/**
 * Installs the process-wide module resolvers required by declaration evaluation.
 *
 * Targets, the planner, and the flow engine exchange values branded by Effect's
 * runtime symbols. A linked workspace can otherwise load another physical
 * `effect` installation—even at the same version—and hand the engine schemas
 * it cannot interpret. Declaration modules therefore resolve every `effect` bare
 * import from the CLI package that owns the runtime.
 *
 * The CLI also owns the declaration surface. Resolving
 * `@smthrs/targets` from here lets a globally installed `smithers-build` bootstrap a
 * repository before dependencies are installed; requiring it to install the
 * package would make generated package.json files circular to create.
 *
 * ## Hook order
 *
 * Two resolve hooks are registered, because the two jobs want opposite
 * positions in the chain. Node runs resolve hooks newest first, and tsx
 * registers a fresh namespace loader for every declaration module this CLI
 * evaluates.
 *
 * {@link parentHooks} pins a CLI-owned specifier, and has to run BEFORE tsx's
 * loader: tsx reads the namespace to apply from the `parentURL` it was handed
 * and stamps it onto whatever the rest of the chain returns, so a rewrite
 * performed underneath tsx changes the package the module is read from but not
 * the namespace it lands in. It is therefore re-registered after every tsx
 * registration; {@link importDeclarationModule} is what keeps that true.
 *
 * {@link formatHooks} pins a declaration module's format and identity, and has
 * to run AFTER tsx's loader, because both rules read what tsx resolved. It
 * stays where it was first registered and is never moved.
 *
 * ## Declaration module format
 *
 * The format hook below reports `format: "module"` for every declaration, so a
 * workspace whose nearest `package.json` declares no `type` still evaluates
 * its declaration as an ES module — but that override reaches tsx only when
 * these hooks were registered before tsx's loader was created. An evaluation
 * path that misses that window (a bootstrap that touches tsx first, or a
 * nested require from an already-CommonJS module) falls back to tsx's own
 * classification and evaluates it through the CommonJS bridge. Registering
 * tsx's public ESM loader once also covers nested, non-namespaced
 * requires through Node's synchronous hooks. Its global CommonJS loader
 * transpiles even built ESM dependencies during require(), creating a second
 * Effect schema runtime beside native ESM imports. Namespaced CommonJS
 * bridges remain registered for explicit declaration imports. tsx owns
 * TypeScript and file-URL handling; this package does not
 * patch Node's private CommonJS resolver. CommonJS callers must install their
 * dependencies where ordinary Node resolution can find them.
 *
 * ## VibeLang sources
 *
 * A workspace package's exports name its source, and a migrated package's
 * source is VibeLang (`.vibe`), which only `vibelang/register` loads. The
 * resolvers install it first, so its hooks sit innermost. They handle `.vibe`
 * URLs and a `.vibe` module's own relative imports only, and read neither
 * tsx's namespace nor the re-parented `parentURL`, so they compose with the
 * hooks here in either order: an entry that imports `vibelang/register`
 * before or after these resolvers gets the same modules.
 *
 * @since 0.1.0
 */
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import * as NodeModule from "node:module"
const { createRequire, isBuiltin } = NodeModule
const registerHooks = (hooks) => NodeModule.registerHooks(hooks)
import * as NodePath from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { register as registerCommonJs } from "tsx/cjs/api"
import { register as registerModule } from "tsx/esm/api"

const installation = Symbol.for("smthrs/effect-resolution-installed")
const typescriptBootstrap = Symbol.for("smthrs/effect-resolution-typescript-bootstrap")
const registration = Symbol.for("smthrs/effect-resolution-registration")
const ownership = Symbol.for("smthrs/effect-resolution-ownership")
const buildModuleParameter = "smithers-build-module"
const bundle = Symbol.for("smthrs/bundle")
const admittedBuildModules = Symbol.for("smthrs/effect-resolution-build-modules")
const declarationImports = Symbol.for("smthrs/effect-resolution-declaration-imports")

/**
 * This file's own URL with every query stripped.
 *
 * `import.meta.url` is not it. A declaration module imports the CLI's modules,
 * so tsx evaluates a second copy of this file inside that module's namespace
 * and the copy's `import.meta.url` carries `?tsx-namespace=`. Resolving from
 * that URL asks tsx for `effect` in the very namespace this resolver exists to
 * escape. The bare path names one installation from every copy.
 *
 * This is the request-side half of the single-instance guard;
 * {@link withoutNamespace} is the result-side half. Either one alone holds the
 * bare specifiers, which is why removing just this one changes nothing
 * measurable. It is kept because the other half depends on resolving
 * {@link effectRoot}, and a host layout where that resolution fails would
 * otherwise leave the bare specifiers unguarded.
 */
const cliParentUrl = (() => {
  const url = new URL(import.meta.url)
  url.search = ""
  url.hash = ""
  return url.href
})()

/**
 * The bare specifiers the CLI owns, resolved from this file, not the importer.
 *
 * A package belongs here when two physical copies of it would disagree, not
 * merely when it is shared. `effect` holds schema sentinels compared by
 * identity. `@smthrs/plan` keeps each node's continuation and mapper in a
 * module-level `WeakMap` keyed by the AST object, so a second copy has a second
 * table: the node is registered in one and read from the other, and the graph
 * walk reports the continuation as missing with a message that blames
 * serialization. `@smthrs/core` and `@smthrs/flow` build and read those same
 * nodes, so they resolve from here for the same reason.
 */
const ownerOf = (specifier) => {
  if (specifier === "effect" || specifier.startsWith("effect/")) return cliParentUrl
  for (const [name, owner] of globalThis[ownership]) {
    if (specifier === name || specifier.startsWith(`${name}/`)) return owner
  }
  return cliOwnedPackages.some((name) => specifier === name || specifier.startsWith(`${name}/`))
    ? cliParentUrl
    : undefined
}

/**
 * The file an owned specifier names when this CLI runs as one file, or
 * `undefined` when it does not or the file does not hold the module.
 *
 * A published `@smthrs/cli` runs `dist/bundle/bin.js`, which holds Effect and
 * the owned packages inside it and publishes them as `globalThis[bundle]`:
 * `modules` maps each public specifier to a function returning that module's
 * exports, and `addresses` to the file the module is published as. An owned
 * import resolves to that file, the URL it has without the bundle, so
 * `import.meta.resolve` still answers a path. {@link bundledSpecifier} is what
 * then loads the bundle's instance in its place.
 */
const bundledUrl = (specifier) => globalThis[bundle]?.addresses.get(specifier)?.url

const bundledFiles = new WeakMap()

/**
 * The bundle's specifier for a file URL, or `undefined` when the bundle does
 * not hold that file. Every way of reaching the file gets the one instance:
 * an owned import, a generated file that names the URL, and a `require` that
 * ordinary resolution leads to it.
 */
const bundledSpecifier = (url) => {
  const table = globalThis[bundle]
  if (table === undefined || !url.startsWith("file:")) return undefined
  let files = bundledFiles.get(table)
  if (files === undefined) {
    files = new Map([...table.addresses].map(([specifier, address]) => [address.url, specifier]))
    bundledFiles.set(table, files)
  }
  const end = url.search(/[?#]/)
  return files.get(end === -1 ? url : url.slice(0, end))
}

/**
 * The module that stands for an owned file: every export of the bundle's own
 * instance, under the same names. A name is read once, when the importing
 * module first loads it; the owned packages assign no export after they
 * initialize.
 */
const bundledSource = (specifier) => {
  const names = Object.keys(globalThis[bundle].modules.get(specifier)())
  return [
    `const exports = globalThis[Symbol.for(${JSON.stringify(bundle.description)})].modules.get(${
      JSON.stringify(specifier)
    })()`,
    ...names.map((name, index) => `const export${index} = exports[${JSON.stringify(name)}]`),
    `export { ${
      names.map((name, index) => `export${index} as ${name === "default" ? "default" : JSON.stringify(name)}`).join(
        ", "
      )
    } }`
  ].join("\n")
}

/** Workspace packages whose module-level state is compared by identity. */
const cliOwnedPackages = ["@smthrs/targets", "@smthrs/plan", "@smthrs/core", "@smthrs/flow"]

/** This package's root, the directory that holds `src` and `dist`. */
const packageRootUrl = new URL("../", cliParentUrl).href

/**
 * The Effect platform adapters a published install carries in `dist/vendor`:
 * each package name with its barrel file and the directory of its modules.
 *
 * The manifest declares them as `smthrs.privateEffectAdapters`. The build
 * inlines the pinned adapters and rewrites `dist` to import them, so the
 * published package has no `@effect/platform-node` dependency (#3093). This
 * executable runs the shipped TypeScript sources, which still name the
 * package, so in an installed consumer every one of those imports failed with
 * `ERR_MODULE_NOT_FOUND` and `smithers-build --version` could not start.
 */
const vendoredAdapters = new Map([
  ["@effect/platform-node", ["platform-node.js", "node"]],
  ["@effect/platform-node-shared", ["platform-node-shared.js", "node-shared"]]
])

/**
 * The vendored file a private adapter specifier names, or `undefined` when the
 * specifier is not one or this installation carries no vendored copy.
 *
 * {@link parentHooks} asks only after ordinary resolution has failed, and only
 * for an import made from this package. A checkout therefore keeps resolving
 * the real development dependency, whatever an old build left in `dist`.
 */
const vendoredAdapter = (specifier) => {
  for (const [name, [barrel, modules]] of vendoredAdapters) {
    const path = specifier === name
      ? barrel
      : specifier.startsWith(`${name}/`)
      ? `${modules}/${specifier.slice(name.length + 1)}.js`
      : undefined
    if (path === undefined) continue
    const url = new URL(`dist/vendor/${path}`, packageRootUrl)
    return existsSync(fileURLToPath(url)) ? url.href : undefined
  }
  return undefined
}

/** tsx's marker for the CommonJS virtual module it wraps a CJS `.ts` file in. */
const commonjsVirtualParameter = "tsx-commonjs-virtual-query"

/** tsx's marker for the module registry one `tsImport` call evaluates into. */
const namespaceParameter = "tsx-namespace"

/** How tsx spells a scoped import to the resolvers: this prefix and a JSON object. */
const tsxImport = "tsx://"

/**
 * The directory holding the Effect installation this CLI runs on.
 *
 * A bare `effect` import is pinned by rewriting `parentURL`, but a declaration
 * module may also import one of these files by absolute URL — a declaration that
 * writes `import.meta.resolve("effect/Schema")` into a generated file does.
 * That specifier names the right file already; what it lacks is protection
 * from tsx stamping a namespace onto the result and producing a second
 * instance of it. This root is what lets {@link withoutNamespace} recognize
 * the resolutions that must stay on one instance.
 *
 * This is the only rule covering that absolute-URL import, which the CLI's own
 * fixtures write with `import.meta.resolve("effect/Schema")`: the
 * specifier is not bare, so re-parenting never sees it. Removing this rule puts
 * a second Effect instance back into such a workspace.
 *
 * Only Effect is pinned this way. Effect ships built JavaScript, so a
 * namespace-free URL still loads; `@smthrs/targets` ships TypeScript sources
 * whose namespaced form only tsx's loader compiles, and stripping a namespace
 * it already carries hands Node a file it cannot parse. Two copies of the
 * target definitions interoperate as long as both build their schemas out of
 * one Effect.
 */
const effectRoot = (() => {
  try {
    return NodePath.dirname(createRequire(cliParentUrl).resolve("effect/package.json")) + NodePath.sep
  } catch {
    // A host without the package resolves nothing through it either.
    return undefined
  }
})()

/** Strips tsx's namespace from a resolution that must stay on one instance. */
const withoutNamespace = (url) => {
  if (effectRoot === undefined || !url.startsWith("file:") || !url.includes(namespaceParameter)) return url
  const parsed = new URL(url)
  if (!parsed.searchParams.has(namespaceParameter)) return url
  if (!fileURLToPath(`${parsed.protocol}//${parsed.host}${parsed.pathname}`).startsWith(effectRoot)) return url
  parsed.searchParams.delete(namespaceParameter)
  return parsed.href
}

/**
 * The declaration module a resolved URL names, as a `file:` URL with no query.
 *
 * tsx re-encodes a nested import's own query into the pathname
 * (`…/PACKAGE.ts%3Fnamespace=…`) and appends its search parameters, so neither
 * the href nor the raw pathname ends in the file's extension. Cutting at the
 * encoded query first makes the match hold for a nested declaration module,
 * not only for the one an import started at.
 *
 * Returns `undefined` for everything that is not a declaration module.
 */
const fileModuleBase = (url) => {
  if (!url.startsWith("file:")) return undefined
  const parsed = new URL(url)
  const encoded = parsed.pathname.search(/%3F/i)
  const filePart = encoded === -1 ? parsed.pathname : parsed.pathname.slice(0, encoded)
  return `file://${parsed.host}${filePart}`
}

const buildModuleBase = (url) => {
  const base = fileModuleBase(url)
  if (base === undefined) return undefined
  const parsed = new URL(url)
  if (parsed.searchParams.get(buildModuleParameter) === "1" || globalThis[admittedBuildModules]?.has(base)) return base
  const pathname = decodeURIComponent(new URL(base).pathname)
  // File flows and the registry's content-pinned load siblings are authored
  // ES modules too, even when their repository declares type: commonjs.
  // PACKAGE.ts, WORKSPACE.ts, and the .smithers/*.ts siblings WORKSPACE.ts
  // imports are declaration modules. So is the plain workspace file,
  // .smithers/WORKSPACE.smithers: JavaScript under a name Node cannot place,
  // so the format pinned here is also what lets it load at all.
  // All are authored as ES modules regardless of the host repository's
  // package.json `type`, so their format is pinned here.
  const declaration = /\/\.smithers-[a-f0-9]{64}-[^/]+\.ts$/.test(pathname) ||
    /\/flows\/[^/]+\/flow\.ts$/.test(pathname) ||
    pathname.endsWith("/PACKAGE.ts") ||
    pathname.endsWith("/WORKSPACE.ts") ||
    pathname.endsWith("/.smithers/WORKSPACE.smithers") ||
    (pathname.includes("/.smithers/") && pathname.endsWith(".ts"))
  return declaration ? base : undefined
}

/**
 * The resolution a declaration module gets: the ES-module format, always.
 *
 * On Node 22.19.0, which this repository once pinned, tsx answers a declaration
 * module whose nearest package.json declares no `type` with a CommonJS virtual
 * module. That module is a second instance of a file the ES-module graph may
 * already hold, so a workspace mixing `type` declarations across its packages
 * loaded one PACKAGE.ts twice and reported the shared targets it exports as
 * unowned. Rewriting the URL back to the plain file drops tsx's virtual wrapper
 * and leaves one instance per file, which is what a newer Node already does.
 */
const asBuildModule = (resolved, base) => {
  const parsed = new URL(resolved.url)
  if (!parsed.searchParams.has(commonjsVirtualParameter)) return { ...resolved, format: "module" }
  const rewritten = new URL(base)
  for (const [name, value] of parsed.searchParams) {
    if (name !== commonjsVirtualParameter) rewritten.searchParams.set(name, value)
  }
  return { ...resolved, url: rewritten.href, format: "module" }
}

/**
 * Pins every CLI-owned specifier to this installation. Runs before tsx's
 * loader; see the hook-order note above.
 */
const parentHooks = {
  resolve(specifier, context, nextResolve) {
    // CommonJS consumers must install their ordinary dependencies. Node 26
    // also sends require() through these synchronous hooks.
    const owner = ownerOf(specifier)
    const bundled = owner !== undefined && !context.conditions.includes("require") ? bundledUrl(specifier) : undefined
    if (bundled !== undefined) return { url: bundled, format: "module", shortCircuit: true }
    let resolved
    try {
      resolved = !context.conditions.includes("require") && owner !== undefined
        ? nextResolve(specifier, { ...context, parentURL: owner })
        : nextResolve(specifier, context)
    } catch (error) {
      const vendored = error?.code === "ERR_MODULE_NOT_FOUND" && !context.conditions.includes("require") &&
          context.parentURL?.startsWith(packageRootUrl)
        ? vendoredAdapter(specifier)
        : undefined
      if (vendored === undefined) throw error
      resolved = nextResolve(vendored, context)
    }
    const url = withoutNamespace(resolved.url)
    return url === resolved.url ? resolved : { ...resolved, url }
  },
  load(url, context, nextLoad) {
    const specifier = bundledSpecifier(url)
    return specifier === undefined
      ? nextLoad(url, context)
      : { format: "module", source: bundledSource(specifier), shortCircuit: true }
  }
}

/**
 * The parent hooks as this process registers them. Only a CLI that runs as
 * one file has modules to load in place of files, so only it gets the load
 * hook: every other process keeps the hooks it had.
 */
const ownedHooks = () => globalThis[bundle] === undefined ? { resolve: parentHooks.resolve } : parentHooks

/**
 * Pins a declaration module's format and identity. Runs after tsx's loader;
 * see the hook-order note above.
 */
// Format admission only; no alternate declaration or execution graph.
const declarationHelpers = new Set()
const formatHooks = {
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context)
    // Native require resolution can omit the format. Mark builtins before
    // tsx's namespace hook, which otherwise stamps a query onto node: URLs
    // and sends them through its file loader.
    if (isBuiltin(resolved.url)) return { ...resolved, format: "builtin" }
    let base = buildModuleBase(resolved.url)
    // Relative typed helpers are part of the admitted declaration's ESM
    // evaluation. A CommonJS package default must not move their imports into
    // the ordinary require graph, which has no bootstrap package ownership.
    const parent = context.parentURL === undefined ? undefined : fileModuleBase(context.parentURL)
    const helper = fileModuleBase(resolved.url)
    if (
      base === undefined && parent !== undefined && helper !== undefined &&
      (buildModuleBase(context.parentURL) !== undefined || declarationHelpers.has(parent)) &&
      // tsx resolves directory indexes to file: URLs before this hook.
      (specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("file:")) &&
      /\.(?:ts|tsx|mts)$/.test(new URL(helper).pathname) && !new URL(helper).pathname.includes("/node_modules/")
    ) {
      declarationHelpers.add(helper)
      base = helper
    }
    return base === undefined ? resolved : asBuildModule(resolved, base)
  }
}

/**
 * Re-registers {@link parentHooks} so it runs before every hook registered so
 * far.
 *
 * Each tsx namespace loader wraps this resolver and derives its namespace from
 * the importer it was handed, so `effect` imported from a declaration lands in
 * that declaration's namespace and `effect` imported from the CLI lands in the
 * CLI's — two physical module instances whose schema internals do not
 * interoperate. Moving this resolver back to the front after each tsx
 * registration restores the single instance: tsx then reads the rewritten
 * `parentURL`, which names one installation and carries no namespace, and
 * leaves the resolution alone.
 * @slop
 */
const reassert = () => {
  globalThis[registration].deregister()
  globalThis[registration] = registerHooks(ownedHooks())
}

/**
 * The namespace one evaluation of a declaration module runs in: the module's
 * URL and how many times this process has evaluated it. Each evaluation gets
 * its own module instances, and a start that loads the same files gives them
 * the same addresses as the last start. Node keys compiled code by address, so
 * that start reuses what the last one kept and adds nothing.
 */
const declarationNamespace = (url) => {
  const imports = globalThis[declarationImports] ??= new Map()
  const count = (imports.get(url) ?? 0) + 1
  imports.set(url, count)
  return `${createHash("sha256").update(url).digest("hex").slice(0, 16)}-${count}`
}

/**
 * Answers one URL with the given source, whether or not a file is there. A
 * scoped import from tsx reaches the resolver as `tsx://<JSON>`, naming the URL
 * and its namespace. Putting the namespace in the answer is what makes tsx place
 * everything the module imports in that namespace.
 */
const sourceHooks = (url, namespace, source) => {
  const base = fileModuleBase(url)
  // Two evaluations of one URL can be in flight at once; each answers only its own.
  const own = (loaded) =>
    fileModuleBase(loaded) === base && new URL(loaded).searchParams.get(namespaceParameter) === namespace
  return {
    resolve: (specifier, context, nextResolve) => {
      const scoped = specifier.startsWith(tsxImport) ? JSON.parse(specifier.slice(tsxImport.length)) : undefined
      return scoped?.specifier === url && scoped.namespace === namespace
        ? { url: `${url}?${namespaceParameter}=${scoped.namespace}`, format: "module", shortCircuit: true }
        : nextResolve(specifier, context)
    },
    load: (loaded, context, nextLoad) =>
      own(loaded)
        ? { format: "module", source, shortCircuit: true }
        : nextLoad(loaded, context)
  }
}

/**
 * Answers the files changed since a revision with the text they held at it,
 * for one evaluation's namespace only.
 *
 * `revision.changed` holds the absolute path of every changed file and
 * `revision.texts` the text of each one the revision holds. A changed file
 * with no text there was added since, or is not a module the revision can
 * supply, so loading it is refused: the evaluation never mixes in a file as
 * it is now. A file deleted since no longer resolves, so an import of one the
 * revision holds is resolved here to the place it had.
 *
 * TypeScript is handed to Node, which erases its types. A module whose
 * TypeScript needs more than erasing is refused by Node.
 */
const revisionHooks = (namespace, revision) => {
  const scoped = (url) =>
    url !== undefined && url.startsWith("file:") && new URL(url).searchParams.get(namespaceParameter) === namespace
  return {
    resolve: (specifier, context, nextResolve) => {
      try {
        return nextResolve(specifier, context)
      } catch (cause) {
        if (!scoped(context.parentURL) || !/^(?:\.\.?\/|file:)/.test(specifier)) throw cause
        const named = fileURLToPath(new URL(specifier, fileModuleBase(context.parentURL)))
        // An import may spell a TypeScript module by the JavaScript name it compiles to.
        const held = [named, named.replace(/\.(m?)js$/, ".$1ts")].find((path) => revision.texts.has(path))
        if (held === undefined) throw cause
        return {
          url: `${pathToFileURL(held).href}?${namespaceParameter}=${namespace}`,
          format: "module",
          shortCircuit: true
        }
      }
    },
    load: (loaded, context, nextLoad) => {
      const path = scoped(loaded) ? fileURLToPath(fileModuleBase(loaded)) : undefined
      if (path === undefined || !revision.changed.has(path)) return nextLoad(loaded, context)
      const source = revision.texts.get(path)
      if (source === undefined) {
        throw Object.assign(new Error(`${path} changed since the revision, which holds no module there`), {
          code: "ERR_MODULE_NOT_FOUND"
        })
      }
      const format = /\.m?ts$/.test(path) ? "module-typescript" : path.endsWith(".json") ? "json" : context.format
      return { format, source, shortCircuit: true }
    }
  }
}

/**
 * Evaluates one declaration module through tsx with the parent resolver in
 * front of tsx's namespace loader. With `source`, the module is that text at
 * `url`, and no file needs to exist there. With `revision`, every file changed
 * since that revision is read as the revision held it; see {@link revisionHooks}.
 *
 * `tsImport` registers that loader and imports in one call, which leaves no
 * point at which the resolver can be moved back to the front. The two steps
 * are taken separately here for that reason. The loader stays registered
 * afterwards, as `tsImport` leaves it, so a module the declaration imports
 * lazily still resolves.
 * @slop
 */
export const importDeclarationModule = async (url, parentURL, source, revision) => {
  installEffectResolution()
  const namespace = declarationNamespace(url)
  // Both halves, as `tsImport` registers them. The CommonJS half is what
  // answers a `require` that a declaration module reaches through the
  // CommonJS bridge, and it must know this namespace or the request arrives
  // carrying a namespace nothing resolves.
  registerCommonJs({ namespace })
  const loader = registerModule({ namespace, parentURL, tsconfig: false })
  reassert()
  const answering = source === undefined ? undefined : registerHooks(sourceHooks(url, namespace, source))
  const revising = revision === undefined ? undefined : registerHooks(revisionHooks(namespace, revision))
  try {
    return await loader.import(url, parentURL)
  } finally {
    revising?.deregister()
    answering?.deregister()
  }
}

/**
 * Installs `vibelang/register`, this package's optional peer, strictly from
 * this CLI installation (`cliParentUrl`) and never from `process.cwd()`, so
 * an untrusted repository's `node_modules/vibelang/register` can never execute
 * unjailed. Without it installed here, Node refuses a `.vibe` import with
 * `ERR_UNKNOWN_FILE_EXTENSION`, which names the file.
 *
 * The hook module registers itself as it evaluates, and Node loads an ES
 * module synchronously through `require`, so this runs before the first
 * declaration resolves. A process that imported it already gets that same
 * module back.
 */
const installVibeLang = () => {
  const require = createRequire(cliParentUrl)
  try {
    require.resolve("vibelang/register")
  } catch {
    return
  }
  // The specifier is spelled again, not passed as a variable, so a syntax-only
  // dependency closure follows this import instead of calling it dynamic.
  require("vibelang/register")
}

/**
 * Installs the resolvers once per process.
 * @slop
 */
export const installEffectResolution = (packages = {}, options = {}) => {
  globalThis[ownership] ??= new Map()
  for (const [name, owner] of Object.entries(packages)) {
    const url = new URL(owner)
    url.search = ""
    url.hash = ""
    globalThis[ownership].set(name, url.href)
  }
  if (globalThis[installation] !== true) {
    // Oldest first, so VibeLang's hooks sit innermost, the format hook behind
    // tsx, and the parent hook in front of it. See the hook-order note above.
    installVibeLang()
    registerHooks(formatHooks)
    globalThis[registration] = registerHooks(ownedHooks())
    // Promotion belongs to the first installation, even when a different
    // physical copy completes it. Older, fully installed resolvers have no
    // pending promotion and keep their original process-wide ownership.
    globalThis[typescriptBootstrap] = () => {
      registerModule({ tsconfig: false })
      reassert()
      globalThis[typescriptBootstrap] = undefined
    }
    Object.defineProperty(globalThis, installation, {
      configurable: false,
      enumerable: false,
      value: true,
      writable: false
    })
  }
  // A Node-native executable can load its own erasable TypeScript before
  // enabling declaration transforms. A later ordinary installation promotes
  // that bootstrap without replacing its identity hooks or VibeLang runtime.
  if (!options.deferTypeScript) {
    // The ESM loader supports ordinary typed CommonJS bridges through Node's
    // public hooks without transpiling native Effect modules during require().
    globalThis[typescriptBootstrap]?.()
  }
}

/**
 * Marks one admitted declaration URL for ES-module evaluation.
 * @slop
 */
export const buildModuleUrl = (url) => {
  const marked = new URL(url)
  marked.searchParams.set(buildModuleParameter, "1")
  // tsx resolves the query-free file before restoring its namespace and the
  // admission marker. Keep the explicit admission visible to the inner format
  // hook, including when another physical resolver copy installed that hook.
  const base = fileModuleBase(marked.href)
  if (base !== undefined) (globalThis[admittedBuildModules] ??= new Set()).add(base)
  return marked.href
}
