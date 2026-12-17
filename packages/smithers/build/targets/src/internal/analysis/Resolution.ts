/**
 * Resolve workspace imports against a caller-provided file set.
 *
 * @since 1.0.0
 */

import { compareText, normalizePosix } from "./Paths.ts"
import type { ModuleDependencySyntax } from "./Syntax.ts"

/**
 * Workspace package manifest entry used to resolve bare workspace package
 * imports (such as `@smthrs/flow` or `@smthrs/targets/Vitest`).
 *
 * @category models
 * @since 1.0.0
 */
export interface WorkspacePackageEntry {
  readonly name: string
  readonly dir: string
  readonly mainEntry?: string | undefined
  readonly subpathEntries?: Readonly<Record<string, string>> | undefined
}

const PROBE_EXTS: ReadonlyArray<string> = [".ts", ".tsx", ".vibe", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
const INDEX_FILES: ReadonlyArray<string> = ["index.ts", "index.tsx", "index.vibe", "index.js", "index.jsx"]

const posixDirname = (file: string): string => {
  const slash = file.lastIndexOf("/")
  return slash === -1 ? "" : file.slice(0, slash)
}

const probeFile = (candidate: string, fileSet: ReadonlySet<string>): string | undefined => {
  if (fileSet.has(candidate)) return candidate
  // Map ESM `.js`/`.mjs`/`.cjs` import specifiers to TypeScript/VibeLang siblings.
  const jsSibling = /^(.+)\.(m|c)?js$/.exec(candidate)
  if (jsSibling !== null) {
    const stem = jsSibling[1]!
    const prefix = jsSibling[2] ?? ""
    for (const ext of [`.${prefix}ts`, `.${prefix}tsx`, ".vibe"]) {
      if (fileSet.has(`${stem}${ext}`)) return `${stem}${ext}`
    }
  }
  for (const ext of PROBE_EXTS) {
    if (fileSet.has(`${candidate}${ext}`)) return `${candidate}${ext}`
  }
  for (const idx of INDEX_FILES) {
    const joined = candidate === "" ? idx : `${candidate}/${idx}`
    if (fileSet.has(joined)) return joined
  }
  return undefined
}

/**
 * Resolve one module specifier from `fromFile` strictly against `fileSet` and
 * `workspacePackages` at a single snapshot.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const resolveImportSpecifier = (
  fromFile: string,
  specifier: string,
  fileSet: ReadonlySet<string>,
  workspacePackages: ReadonlyMap<string, WorkspacePackageEntry>
): string | undefined => {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const dir = posixDirname(fromFile)
    const joined = normalizePosix(dir === "" ? specifier : `${dir}/${specifier}`)
    return joined === undefined ? undefined : probeFile(joined, fileSet)
  }
  const exact = workspacePackages.get(specifier)
  if (exact !== undefined && exact.mainEntry !== undefined) {
    return probeFile(exact.mainEntry, fileSet)
  }
  // Scoped or unscoped subpath imports: `@scope/pkg/Sub` or `pkg/Sub`
  const parts = specifier.split("/")
  const pkgName = specifier.startsWith("@") ? (parts.length >= 2 ? `${parts[0]}/${parts[1]}` : "") : parts[0]!
  const subpath = specifier.startsWith("@") ? parts.slice(2).join("/") : parts.slice(1).join("/")
  const pkg = workspacePackages.get(pkgName)
  if (pkg === undefined) return undefined
  if (subpath === "") return pkg.mainEntry === undefined ? undefined : probeFile(pkg.mainEntry, fileSet)
  const explicit = pkg.subpathEntries?.[`./${subpath}`]
  if (explicit !== undefined) return probeFile(explicit, fileSet)
  for (const base of [`${pkg.dir}/src/${subpath}`, `${pkg.dir}/${subpath}`]) {
    const resolved = probeFile(base, fileSet)
    if (resolved !== undefined) return resolved
  }
  return undefined
}

/**
 * One resolved static module or file reference edge from a source file.
 *
 * @category models
 * @since 1.0.0
 */
export interface ResolvedImportEdge {
  readonly target: string
  readonly anyExport: boolean
  readonly names: ReadonlyArray<string>
}

/**
 * Pre-resolved outgoing import and file-reference edges for one module under
 * a specific workspace file set and package manifest map.
 *
 * @category models
 * @since 1.0.0
 */
export interface ResolvedModuleEdges {
  readonly hasOpenImport: boolean
  readonly edges: ReadonlyArray<ResolvedImportEdge>
  readonly directoryRefs: ReadonlyArray<string>
  readonly cwdRefs: ReadonlyArray<string>
}

/**
 * Resolve a module's parsed imports and file references into concrete edges,
 * directory references, working-directory references and open-import status.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const resolveModuleEdges = (
  file: string,
  syntax: ModuleDependencySyntax,
  fileSet: ReadonlySet<string>,
  workspacePackages: ReadonlyMap<string, WorkspacePackageEntry>
): ResolvedModuleEdges => {
  let hasOpenImport = syntax.hasOpenImport
  const edgeByTarget = new Map<string, { anyExport: boolean; readonly names: Set<string> }>()
  const directoryRefs = new Set<string>()
  const cwdRefs = new Set<string>()

  for (const imp of syntax.imports) {
    if (imp.dynamic) {
      hasOpenImport = true
      continue
    }
    let resolved: string | undefined
    if (imp.form === "reference") {
      if (!imp.specifier.startsWith("./") && !imp.specifier.startsWith("../")) {
        cwdRefs.add(imp.specifier)
        continue
      }
      resolved = normalizePosix(posixDirname(file) + "/" + imp.specifier)
      if (resolved === undefined) {
        hasOpenImport = true
        continue
      }
      if (!fileSet.has(resolved)) {
        directoryRefs.add(resolved)
        continue
      }
    } else {
      const specifier = imp.specifier.split(/[?#]/, 1)[0]!
      resolved = resolveImportSpecifier(file, specifier, fileSet, workspacePackages)
      if (resolved === undefined) {
        if (specifier.startsWith(".") || imp.specifier.startsWith("#")) hasOpenImport = true
        continue
      }
    }
    const anyExport = imp.namespaceOrDefault && imp.names.length === 0
    const existing = edgeByTarget.get(resolved)
    if (existing === undefined) {
      edgeByTarget.set(resolved, {
        anyExport,
        names: new Set(anyExport ? [] : imp.names)
      })
    } else if (anyExport) {
      existing.anyExport = true
      existing.names.clear()
    } else if (!existing.anyExport) {
      for (const name of imp.names) existing.names.add(name)
    }
  }

  const edges: Array<ResolvedImportEdge> = []
  for (const [target, info] of edgeByTarget) {
    edges.push({
      target,
      anyExport: info.anyExport,
      names: [...info.names].sort(compareText)
    })
  }

  return {
    hasOpenImport,
    edges,
    directoryRefs: [...directoryRefs].sort(compareText),
    cwdRefs: [...cwdRefs].sort(compareText)
  }
}
