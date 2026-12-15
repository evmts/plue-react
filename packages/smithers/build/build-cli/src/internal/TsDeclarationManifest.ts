/**
 * Producer `package.json` manifest verifier and shared path/hash helpers for
 * TypeScript closed declaration units.
 *
 * Ensures producer manifests expose no source-first `.ts`/`.vibe` entrypoints,
 * keep all declaration targets and relative `#imports` inside emitted
 * `outDirs`, and are hashed over their complete bytes.
 *
 * @since 1.0.0
 * @private
 */

import { createHash } from "node:crypto"
import * as Fs from "node:fs"
import * as NodePath from "node:path"
import { posix } from "./Text.ts"

/**
 * Result of inspecting a producer package's `package.json` for declaration
 * boundary soundness.
 *
 * @category models
 * @since 1.0.0
 */
export interface ManifestInspection {
  readonly ok: boolean
  readonly reason: string | undefined
  readonly digest: string
  readonly presentPath: string | undefined
}

/**
 * Type-tagged, length-delimited injective encoder preserving object key order.
 */
const encodeInjective = (value: unknown, out: Array<string>): void => {
  if (value === undefined) out.push("u;")
  else if (value === null) out.push("n;")
  else if (typeof value === "boolean") out.push(value ? "b1;" : "b0;")
  else if (typeof value === "number") {
    const rendered = Object.is(value, -0) ? "-0" : String(value)
    out.push(`d${rendered.length}:${rendered}`)
  } else if (typeof value === "string") {
    out.push(`s${value.length}:${value}`)
  } else if (Array.isArray(value)) {
    out.push(`a${value.length}:`)
    for (const item of value) encodeInjective(item, out)
  } else if (typeof value === "object") {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
    out.push(`o${keys.length}:`)
    for (const key of keys) {
      out.push(`s${key.length}:${key}`)
      encodeInjective(record[key], out)
    }
  } else {
    const rendered = String(value)
    out.push(`x${rendered.length}:${rendered}`)
  }
}

/**
 * Computes an injective SHA-256 hex digest over structured data without
 * relying on non-injective `JSON.stringify` keys.
 *
 * @category keys
 * @since 1.0.0
 */
export const hashInjective = (value: unknown): string => {
  const parts: Array<string> = []
  encodeInjective(value, parts)
  return createHash("sha256").update(parts.join("")).digest("hex")
}

/**
 * True when a path names a TypeScript declaration file (`.d.ts`, `.d.mts`, `.d.cts`).
 *
 * @category guards
 * @since 1.0.0
 */
export const isDeclarationFile = (relPath: string): boolean => /\.d\.[cm]?ts$/i.test(relPath)

/**
 * True when a path names a TypeScript/VibeLang source file rather than a
 * compiled declaration file.
 *
 * @category guards
 * @since 1.0.0
 */
export const isSourceCodeTarget = (target: string): boolean =>
  /\.(?:tsx?|mts|cts|vibex?)$/i.test(target) && !isDeclarationFile(target)

/**
 * Normalizes a workspace-relative path to clean POSIX form (`""` for root).
 *
 * @category paths
 * @since 1.0.0
 */
export const normalizeWorkspaceRel = (rel: string): string => {
  const cleaned = posix(rel).replace(/^\.\//, "").replace(/\/+$/, "")
  return cleaned === "." ? "" : cleaned
}

/**
 * True when normalized `path` equals `dir` or lies strictly beneath `dir`.
 *
 * @category paths
 * @since 1.0.0
 */
export const isWithinDir = (path: string, dir: string): boolean => {
  const normPath = normalizeWorkspaceRel(path)
  const normDir = normalizeWorkspaceRel(dir)
  if (normDir === "") return true
  return normPath === normDir || normPath.startsWith(`${normDir}/`)
}

/**
 * Returns the workspace-relative POSIX path of `absPath` if contained inside
 * `root`, or `undefined` when it escapes `root`.
 *
 * @category paths
 * @since 1.0.0
 */
export const containedRelative = (root: string, absPath: string): string | undefined => {
  const rel = posix(NodePath.relative(root, absPath))
  if (rel === "" || rel === ".") return ""
  if (rel === ".." || rel.startsWith("../") || NodePath.isAbsolute(rel)) return undefined
  return rel
}

/**
 * Strips the wildcard tail of a pattern so its static directory prefix can be
 * resolved conservatively.
 *
 * @category paths
 * @since 1.0.0
 */
export const stripWildcardTail = (pattern: string): string => {
  const star = pattern.indexOf("*")
  if (star === -1) return pattern
  const prefix = pattern.slice(0, star)
  const slash = prefix.lastIndexOf("/")
  return slash === -1 ? "." : prefix.slice(0, slash) || "."
}

const sourceConditionNames = new Set(["source", "development", "dev"])

const resolvePackageTarget = (
  workspaceRoot: string,
  packageDir: string,
  rawTarget: string
): string | undefined => {
  const pkgAbs = packageDir === "" ? workspaceRoot : NodePath.join(workspaceRoot, packageDir)
  const rel = containedRelative(workspaceRoot, NodePath.resolve(pkgAbs, stripWildcardTail(rawTarget)))
  if (rel === undefined) return undefined
  if (packageDir !== "" && !isWithinDir(rel, packageDir)) return undefined
  return rel
}

const inspectExportsNode = (
  workspaceRoot: string,
  packageDir: string,
  outDirs: ReadonlyArray<string>,
  node: unknown,
  requireInsideOutDirs: boolean,
  allowBareSpecifiers: boolean,
  depth = 0
): string | undefined => {
  if (depth > 12) return "manifest-exports-too-deep"
  if (node === null || node === undefined) return undefined
  if (typeof node === "string") {
    if (allowBareSpecifiers && !node.startsWith(".") && !node.startsWith("/")) return undefined
    if (node === "./package.json" || node === "package.json") return undefined
    if (isSourceCodeTarget(node)) return `source-first-manifest:${node}`
    const resolved = resolvePackageTarget(workspaceRoot, packageDir, node)
    if (resolved === undefined) return `manifest-target-escapes-package:${node}`
    const insideOut = outDirs.some((outDir) => isWithinDir(resolved, outDir))
    if ((requireInsideOutDirs || isDeclarationFile(node)) && !insideOut) {
      return `manifest-target-outside-declarations:${node}`
    }
    return undefined
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const problem = inspectExportsNode(
        workspaceRoot,
        packageDir,
        outDirs,
        item,
        requireInsideOutDirs,
        allowBareSpecifiers,
        depth + 1
      )
      if (problem !== undefined) return problem
    }
    return undefined
  }
  if (typeof node === "object") {
    const record = node as Record<string, unknown>
    const keys = Object.keys(record)
    const isSubpathMap = keys.some((key) => key.startsWith(".") || key.startsWith("#"))
    // Only an unconditional string `types` target shadows later sibling
    // conditions; a nested conditional `types` object or array may fail to
    // match and fall through to later keys.
    const typesIndex = !isSubpathMap ? keys.findIndex((key) => key === "types" && typeof record[key] === "string") : -1
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]!
      if (!isSubpathMap && sourceConditionNames.has(key)) return `source-condition-in-exports:${key}`
      const shadowedByEarlierTypes = typesIndex !== -1 && index > typesIndex
      const childRequireOut = isSubpathMap
        ? true
        : key === "types"
        ? true
        : !shadowedByEarlierTypes && requireInsideOutDirs
      const problem = inspectExportsNode(
        workspaceRoot,
        packageDir,
        outDirs,
        record[key],
        childRequireOut,
        allowBareSpecifiers,
        depth + 1
      )
      if (problem !== undefined) return problem
    }
    return undefined
  }
  return "manifest-invalid-exports"
}

const inspectTypesVersions = (
  workspaceRoot: string,
  packageDir: string,
  outDirs: ReadonlyArray<string>,
  node: unknown,
  depth = 0
): string | undefined => {
  if (depth > 8) return "manifest-typesVersions-too-deep"
  if (node === null || node === undefined) return undefined
  if (typeof node === "string") {
    if (isSourceCodeTarget(node)) return `source-first-manifest:${node}`
    const resolved = resolvePackageTarget(workspaceRoot, packageDir, node)
    if (resolved === undefined || !outDirs.some((outDir) => isWithinDir(resolved, outDir))) {
      return `manifest-typesVersions-outside-declarations:${node}`
    }
    return undefined
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const problem = inspectTypesVersions(workspaceRoot, packageDir, outDirs, item, depth + 1)
      if (problem !== undefined) return problem
    }
    return undefined
  }
  if (typeof node === "object") {
    for (const value of Object.values(node as Record<string, unknown>)) {
      const problem = inspectTypesVersions(workspaceRoot, packageDir, outDirs, value, depth + 1)
      if (problem !== undefined) return problem
    }
    return undefined
  }
  return "manifest-invalid-typesVersions"
}

/**
 * Inspects a producer's `package.json` to ensure all resolution fields honor
 * its emitted declaration boundary, and returns the SHA-256 digest of the
 * complete manifest bytes granted to consumers.
 *
 * @category declarations
 * @since 1.0.0
 */
export const inspectProducerManifest = (
  workspaceRoot: string,
  packageDir: string,
  outDirs: ReadonlyArray<string>,
  manifestRel: string | undefined
): ManifestInspection => {
  if (manifestRel === undefined) return { ok: true, reason: undefined, digest: "none", presentPath: undefined }
  const normManifest = normalizeWorkspaceRel(manifestRel)
  const manifestAbs = NodePath.join(workspaceRoot, normManifest)
  const invalid = (reason: string): ManifestInspection => ({
    ok: false,
    reason,
    digest: "invalid",
    presentPath: undefined
  })
  let st: Fs.Stats
  try {
    st = Fs.lstatSync(manifestAbs)
  } catch {
    const baseAbs = packageDir === "" ? workspaceRoot : NodePath.join(workspaceRoot, packageDir)
    for (const name of ["index.ts", "index.tsx", "index.mts", "index.cts", "index.vibe", "index.vibex"]) {
      if (Fs.existsSync(NodePath.join(baseAbs, name))) return invalid(`source-root-index:${name}`)
    }
    return { ok: true, reason: undefined, digest: "none", presentPath: undefined }
  }
  if (st.isSymbolicLink() || !st.isFile()) return invalid(`manifest-symlink-or-nonregular:${normManifest}`)
  let rawBytes: Buffer
  let parsed: Record<string, unknown>
  try {
    rawBytes = Fs.readFileSync(manifestAbs)
    const raw: unknown = JSON.parse(rawBytes.toString("utf8"))
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return invalid(`manifest-invalid-json:${normManifest}`)
    }
    parsed = raw as Record<string, unknown>
  } catch {
    return invalid(`manifest-unreadable:${normManifest}`)
  }
  const checkTargetField = (field: string, value: unknown, requireOut: boolean): ManifestInspection | undefined => {
    if (value === undefined) return undefined
    if (typeof value !== "string") return invalid(`manifest-invalid-field:${field}`)
    if (isSourceCodeTarget(value)) return invalid(`source-first-manifest:${field}:${value}`)
    if (requireOut) {
      const resolved = resolvePackageTarget(workspaceRoot, packageDir, value)
      if (resolved === undefined || !outDirs.some((outDir) => isWithinDir(resolved, outDir))) {
        return invalid(`manifest-target-outside-declarations:${field}:${value}`)
      }
    }
    return undefined
  }
  for (const field of ["types", "typings"] as const) {
    const fail = checkTargetField(field, parsed[field], true)
    if (fail !== undefined) return fail
  }
  if (parsed["typesVersions"] !== undefined) {
    const tvProblem = inspectTypesVersions(workspaceRoot, packageDir, outDirs, parsed["typesVersions"])
    if (tvProblem !== undefined) return invalid(tvProblem)
  }
  const hasExplicitTypeSurface = parsed["exports"] !== undefined ||
    typeof parsed["types"] === "string" || typeof parsed["typings"] === "string" ||
    parsed["typesVersions"] !== undefined
  for (const field of ["main", "module"] as const) {
    const fail = checkTargetField(field, parsed[field], !hasExplicitTypeSurface)
    if (fail !== undefined) return fail
  }
  if (parsed["exports"] !== undefined) {
    const expProblem = inspectExportsNode(workspaceRoot, packageDir, outDirs, parsed["exports"], true, false)
    if (expProblem !== undefined) return invalid(expProblem)
  }
  if (parsed["imports"] !== undefined) {
    const impProblem = inspectExportsNode(workspaceRoot, packageDir, outDirs, parsed["imports"], true, true)
    if (impProblem !== undefined) return invalid(impProblem)
  }
  const digest = createHash("sha256").update(rawBytes).digest("hex")
  return { ok: true, reason: undefined, digest, presentPath: normManifest }
}
