/**
 * Portable `zembed-cell.wasm` resolution and Bun-compile plugin for standalone
 * Smithers TUI executables (`build-tui-binaries.mjs`).
 *
 * `@smthrs/harness/ZembedSandbox` stays portable across browser, workerd, Node
 * and Bun by calling `Runtime.create({ sandbox: {} })` on non-browser hosts.
 * Inside a `bun build --compile` executable, `zembed`'s default disk lookup
 * cannot find `zembed-cell.wasm` inside `$bunfs`. This module embeds the
 * validated WASM file through Bun's `{ type: "file" }` asset import and wraps
 * `"zembed"`'s `Runtime.create` only inside the compiled TUI binary so the
 * embedded module is compiled lazily on first cell execution while preserving
 * explicit caller-supplied `options.module` and every other export.
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"

/** Global registry symbol key holding the embedded `$bunfs` path of `zembed-cell.wasm`. */
export const ZEMBED_WASM_GLOBAL_KEY = "smithers.zembed.wasm"

const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
const EXPORT_CONDITIONS = ["bun", "import", "node", "default"]

/** Verify `bytes` start with the WebAssembly v1 binary header (`\0asm\x01\0\0\0`). */
export const validateWasmBytes = (bytes, sourcePath) => {
  const view = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  if (view.length < WASM_MAGIC.length || !view.subarray(0, WASM_MAGIC.length).equals(WASM_MAGIC)) {
    throw new Error(`Invalid zembed WASM asset (expected WebAssembly v1 header): ${sourcePath}`)
  }
}

/** Verify `wasmPath` exists as a regular file with a valid WebAssembly v1 header. */
export const validateWasmFile = (wasmPath) => {
  if (typeof wasmPath !== "string" || wasmPath === "" || !existsSync(wasmPath) || !statSync(wasmPath).isFile()) {
    throw new Error(`Missing zembed WASM asset: ${String(wasmPath)}`)
  }
  validateWasmBytes(readFileSync(wasmPath), wasmPath)
  return wasmPath
}

const pickExportTarget = (target) => {
  if (typeof target === "string") return target
  if (Array.isArray(target)) {
    for (const item of target) {
      const picked = pickExportTarget(item)
      if (picked !== undefined) return picked
    }
    return undefined
  }
  if (target !== null && typeof target === "object") {
    for (const condition of EXPORT_CONDITIONS) {
      if (Object.hasOwn(target, condition)) {
        const picked = pickExportTarget(target[condition])
        if (picked !== undefined) return picked
      }
    }
  }
  return undefined
}

/** Walk upward from `startDir` to the nearest `package.json` naming `expectedName`. */
export const findPackageRoot = (startDir, expectedName) => {
  for (let current = resolve(startDir); ; current = dirname(current)) {
    const manifestPath = join(current, "package.json")
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, "utf8"))
        if (parsed?.name === expectedName) return current
      } catch {
        // Ignore malformed manifests outside the target package.
      }
    }
    const parent = dirname(current)
    if (parent === current) return undefined
  }
}

/** Resolve the ESM/Bun entry file of a package from its parsed `package.json`. */
export const resolvePackageEntry = (packageRoot, manifest) => {
  const candidates = []
  const { exports: exportMap } = manifest ?? {}
  if (typeof exportMap === "string" || Array.isArray(exportMap)) {
    const picked = pickExportTarget(exportMap)
    if (picked !== undefined) candidates.push(picked)
  } else if (exportMap !== null && typeof exportMap === "object") {
    const rootExport = Object.hasOwn(exportMap, ".") ? exportMap["."] : exportMap
    const picked = pickExportTarget(rootExport)
    if (picked !== undefined) candidates.push(picked)
  }
  if (typeof manifest?.module === "string") candidates.push(manifest.module)
  if (typeof manifest?.main === "string") candidates.push(manifest.main)
  candidates.push("./index.js")
  for (const relativePath of candidates) {
    const candidate = resolve(packageRoot, relativePath)
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return undefined
}

const tryResolve = (resolvers) => {
  for (const attempt of resolvers) {
    try {
      const resolved = attempt()
      if (typeof resolved === "string" && resolved !== "") return resolved
    } catch {
      // Try the next resolution path.
    }
  }
  return undefined
}

/**
 * Portably locate `zembed`'s JS entry and validated `zembed-cell.wasm` asset
 * starting from `apps/tui`'s resolver (`fromApp`), following `@smthrs/harness`
 * under strict pnpm isolation.
 */
export const resolveZembed = (fromApp, options = {}) => {
  const harnessManifestPath = tryResolve([() => fromApp.resolve("@smthrs/harness/package.json")])
  const fromHarness = harnessManifestPath === undefined ? fromApp : createRequire(harnessManifestPath)
  const harnessDir = harnessManifestPath === undefined ? undefined : dirname(harnessManifestPath)

  const wasmPath = tryResolve([
    () => fromHarness.resolve("#zembed.wasm"),
    () => fromHarness.resolve("zembed/zembed-cell.wasm"),
    () => fromApp.resolve("zembed/zembed-cell.wasm")
  ])
  if (wasmPath === undefined) {
    throw new Error(
      "Could not resolve zembed/zembed-cell.wasm from @smthrs/harness. " +
        "Ensure dependencies are installed before running build-tui-binaries.mjs."
    )
  }
  validateWasmFile(wasmPath)

  const resolveBunEntry = options.resolveBunEntry ?? (
    typeof Bun !== "undefined" && typeof Bun.resolveSync === "function"
      ? (specifier, directory) => Bun.resolveSync(specifier, directory)
      : undefined
  )
  const zembedRoot = findPackageRoot(dirname(wasmPath), "zembed")
  const entryPath = tryResolve([
    ...(resolveBunEntry !== undefined && harnessDir !== undefined
      ? [() => resolveBunEntry("zembed", harnessDir)]
      : []),
    ...(zembedRoot === undefined
      ? []
      : [() => resolvePackageEntry(zembedRoot, JSON.parse(readFileSync(join(zembedRoot, "package.json"), "utf8")))]),
    () => fromHarness.resolve("zembed"),
    () => fromApp.resolve("zembed")
  ])
  if (entryPath === undefined || !existsSync(entryPath) || !statSync(entryPath).isFile()) {
    throw new Error(`Could not resolve zembed JavaScript entry alongside ${wasmPath}.`)
  }
  return { wasmPath, entryPath, harnessDir }
}

/**
 * Entry bootstrap snippet that embeds `zembed-cell.wasm` in `$bunfs` without
 * reading or compiling it during startup or `--help`.
 */
export const zembedWasmBootstrap = (wasmPath) => `
import __smithersZembedWasm from ${JSON.stringify(wasmPath)} with { type: "file" };
globalThis[Symbol.for(${JSON.stringify(ZEMBED_WASM_GLOBAL_KEY)})] = __smithersZembedWasm;
`

/**
 * Virtual ESM wrapper around `"zembed"` used inside compiled TUI binaries.
 * Re-exports every sibling binding and supplies the lazily compiled embedded
 * WASM module when `Runtime.create` is called without an explicit `module`.
 */
export const zembedWrapperSource = ({
  entrySpecifier = "__smithers_zembed_entry__",
  globalKey = ZEMBED_WASM_GLOBAL_KEY
} = {}) => `import { readFileSync } from "node:fs"
import * as __zembed from ${JSON.stringify(entrySpecifier)}

export * from ${JSON.stringify(entrySpecifier)}

const __wasmKey = Symbol.for(${JSON.stringify(globalKey)})
let __modulePromise

const __loadModule = () => {
  if (__modulePromise === undefined) {
    const wasmPath = globalThis[__wasmKey]
    if (typeof wasmPath !== "string" || wasmPath === "") return Promise.resolve(undefined)
    __modulePromise = Promise.resolve()
      .then(() => WebAssembly.compile(readFileSync(wasmPath)))
      .catch((error) => {
        __modulePromise = undefined
        throw error
      })
  }
  return __modulePromise
}

const __create = async (options) => {
  if (options !== undefined && options !== null && typeof options === "object" && options.module !== undefined) {
    return __zembed.Runtime.create(options)
  }
  const module = await __loadModule()
  if (module === undefined) return __zembed.Runtime.create(options)
  return __zembed.Runtime.create({ ...(options ?? {}), module })
}

const __wrapRuntime = (raw) => {
  const descriptor = Object.getOwnPropertyDescriptor(raw, "create")
  if (typeof raw === "function" && (descriptor === undefined || descriptor.configurable || descriptor.writable)) {
    return new Proxy(raw, {
      get(target, property, receiver) {
        if (property === "create") return __create
        return Reflect.get(target, property, receiver)
      }
    })
  }
  return Object.create(raw, {
    create: { value: __create, enumerable: true, configurable: true }
  })
}

export const Runtime = __wrapRuntime(__zembed.Runtime)
`

/** Bun build plugin redirecting `"zembed"` imports to the embedded-WASM wrapper. */
export const zembedWasmPlugin = ({ entryPath, wasmPath }) => {
  if (typeof entryPath !== "string" || entryPath === "") {
    throw new Error("zembedWasmPlugin requires a resolved zembed entryPath.")
  }
  if (typeof wasmPath !== "string" || wasmPath === "") {
    throw new Error("zembedWasmPlugin requires a resolved zembed wasmPath.")
  }
  return {
    name: "smithers-zembed-wasm",
    setup(build) {
      build.onResolve({ filter: /^zembed$/ }, () => ({
        path: "__smithers_zembed_wrapper__",
        namespace: "smithers-zembed"
      }))
      const resolveEntry = () => ({
        path: entryPath,
        namespace: "file"
      })
      build.onResolve({ filter: /^__smithers_zembed_entry__$/, namespace: "smithers-zembed" }, resolveEntry)
      build.onResolve({ filter: /^__smithers_zembed_entry__$/, namespace: "file" }, resolveEntry)
      build.onLoad({ filter: /^__smithers_zembed_wrapper__$/, namespace: "smithers-zembed" }, () => ({
        contents: zembedWrapperSource(),
        loader: "js"
      }))
    }
  }
}
