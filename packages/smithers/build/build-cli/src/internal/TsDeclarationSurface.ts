/**
 * Compiler-emitted closed declaration units and injective early-cutoff key
 * helpers for TypeScript producer targets (`DtsBuild` and non-bundling `tsc`
 * `TsBuild`).
 *
 * Every uncertain case fails closed: symlinks, unreadable entries, missing
 * declarations for emitted JavaScript, stray non-declaration outputs,
 * source-first `package.json` entrypoints, incremental/composite tsconfigs,
 * root-level producers, unproven or unkeyed producers, or unclosed upstream
 * dependencies all mark `closed: false` so consumers fall back to the
 * producer's full runtime key.
 *
 * @since 1.0.0
 * @private
 */

import { createHash } from "node:crypto"
import * as Fs from "node:fs"
import * as NodePath from "node:path"
import type * as Planner from "../Planner.ts"
import { byCodeUnit } from "./Text.ts"
import {
  type BoundaryVerdict,
  hashInjective,
  inspectProducerManifest,
  inspectProducerTsconfig,
  isDeclarationFile,
  normalizeWorkspaceRel,
  type ProducerScope,
  verifyConsumerDeclarationBoundary
} from "./TsDeclarationBoundary.ts"

export { type BoundaryVerdict, type ProducerScope, verifyConsumerDeclarationBoundary }

/**
 * Format tag included in every closed declaration-unit digest.
 *
 * @category constants
 * @since 1.0.0
 */
export const declarationSurfaceFormat = "smthrs-dts-unit/1"

/**
 * Prefix marking a declaration-only dependency placeholder in a planned key
 * template. Execution replaces each sentinel with either `dts-unit:<digest>`
 * (when the producer emitted a verified closed declaration unit and the
 * consumer satisfies the enforced declaration boundary) or the producer's full
 * settled runtime key (fail-closed fallback).
 *
 * @category constants
 * @since 1.0.0
 */
export const declarationDepSentinelPrefix = "{smthrs:declaration-dep:"

/**
 * Builds the key-template sentinel for one declaration-only dependency label.
 *
 * @category keys
 * @since 1.0.0
 */
export const declarationDepSentinel = (label: string): string => `${declarationDepSentinelPrefix}${label}}`

/**
 * Replaces every {@link declarationDepSentinel} placeholder in `template`
 * (strictly within `{ _tag: "Target", key }` references inside `inputs.attrs`
 * and matching `{ label, key }` rows inside `inputs.dependencies`) with its
 * settled digest. Ordinary string attrs are never rewritten.
 *
 * @category keys
 * @since 1.0.0
 */
export const keyMaterialWithDeclarationDeps = (
  template: Planner.KeyMaterial,
  resolved: Readonly<Record<string, string>>
): Planner.KeyMaterial => {
  const sentinelToValue = new Map<string, string>()
  for (const [label, value] of Object.entries(resolved)) {
    sentinelToValue.set(declarationDepSentinel(label), value)
  }
  const replaceAttrTargets = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(replaceAttrTargets)
    if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>
      const keys = Object.keys(record)
      if (keys.length === 2 && record["_tag"] === "Target" && typeof record["key"] === "string") {
        const settled = sentinelToValue.get(record["key"])
        if (settled !== undefined) return { _tag: "Target", key: settled }
      }
      const out: Record<string, unknown> = {}
      for (const key of keys) out[key] = replaceAttrTargets(record[key])
      return out
    }
    return value
  }
  const inputs = template.inputs as Readonly<Record<string, unknown>>
  const rawDeps = inputs["dependencies"]
  const dependencies = Array.isArray(rawDeps)
    ? rawDeps.map((row) => {
      if (typeof row === "object" && row !== null && "label" in row && "key" in row) {
        const entry = row as { readonly label: string; readonly key: string }
        const settled = resolved[entry.label]
        if (settled !== undefined && entry.key === declarationDepSentinel(entry.label)) {
          return { label: entry.label, key: settled }
        }
      }
      return row
    })
    : rawDeps
  return {
    ...template,
    inputs: {
      ...inputs,
      attrs: replaceAttrTargets(inputs["attrs"]),
      dependencies
    }
  }
}

const sha256Text = (text: string): string => createHash("sha256").update(text).digest("hex")
const sha256Bytes = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")
const isDeclarationMapFile = (relPath: string): boolean => /\.d\.[cm]?ts\.map$/i.test(relPath)
const isEmittedJsFile = (relPath: string): boolean => /\.[cm]?js$/i.test(relPath)
const isJsMapFile = (relPath: string): boolean => /\.[cm]?js\.map$/i.test(relPath)

const expectedDtsSiblings = (jsPath: string): ReadonlyArray<string> => {
  if (jsPath.endsWith(".mjs")) return [`${jsPath.slice(0, -4)}.d.mts`, `${jsPath.slice(0, -4)}.d.ts`]
  if (jsPath.endsWith(".cjs")) return [`${jsPath.slice(0, -4)}.d.cts`, `${jsPath.slice(0, -4)}.d.ts`]
  return [`${jsPath.slice(0, -3)}.d.ts`]
}

/**
 * Canonicalizes compiler-emitted declaration text for surface hashing.
 *
 * Strips ONLY a single trailing `//# sourceMappingURL=...` comment line at EOF
 * and normalizes CRLF line endings to LF. JSDoc comments, `/// <reference>`
 * directives, ambient declarations, overload ordering, and string/template
 * literal contents are preserved verbatim.
 *
 * @category declarations
 * @since 1.0.0
 */
export const normalizeDeclarationText = (text: string): string => {
  const lf = text.replace(/\r\n/g, "\n")
  const stripped = lf.replace(/(?:^|\n)\/\/[#@]\s*sourceMappingURL=[^\r\n]+\s*$/, "")
  const trimmed = stripped.replace(/\n+$/, "")
  return trimmed === "" ? "" : `${trimmed}\n`
}

/**
 * The measured, transitively closed declaration unit of one compiler producer
 * (`DtsBuild` or non-bundling `tsc` `TsBuild`).
 *
 * @category models
 * @since 1.0.0
 */
export interface ClosedDeclarationUnit {
  readonly format: typeof declarationSurfaceFormat
  readonly digest: string
  readonly closed: boolean
  readonly reason: string | undefined
  readonly fileCount: number
  readonly files: ReadonlyArray<{ readonly path: string; readonly digest: string }>
  readonly boundaryFiles: ReadonlyArray<string>
  readonly transitiveProducerLabels: ReadonlyArray<string>
  readonly producerScopes: ReadonlyArray<ProducerScope>
  readonly missingDeclarationForJs: ReadonlyArray<string>
}

/**
 * Upstream dependency record supplied when computing a producer's transitively
 * closed declaration unit.
 *
 * @category models
 * @since 1.0.0
 */
export interface UpstreamDependencyUnit {
  readonly label: string
  readonly unit?: ClosedDeclarationUnit | undefined
  readonly isolatedInternalOnly?: boolean | undefined
}

const walkClosedOutputs = (
  workspaceRoot: string,
  outDirs: ReadonlyArray<string>
): { readonly files: Array<string>; readonly failure: string | undefined } => {
  const found = new Set<string>()
  for (const rawDir of outDirs) {
    const relDir = normalizeWorkspaceRel(rawDir)
    if (relDir === "") return { files: [], failure: "empty-output-directory" }
    let rootStat: Fs.Stats
    try {
      rootStat = Fs.lstatSync(NodePath.join(workspaceRoot, relDir))
    } catch {
      return { files: [], failure: `missing-output-dir:${relDir}` }
    }
    if (rootStat.isSymbolicLink()) return { files: [], failure: `symlink-in-output:${relDir}` }
    if (rootStat.isFile()) {
      found.add(relDir)
      continue
    }
    if (!rootStat.isDirectory()) return { files: [], failure: `non-regular-output:${relDir}` }
    const stack: Array<string> = [relDir]
    while (stack.length > 0) {
      const dir = stack.pop()!
      let entries: Array<Fs.Dirent>
      try {
        entries = Fs.readdirSync(NodePath.join(workspaceRoot, dir), { withFileTypes: true })
      } catch {
        return { files: [], failure: `unreadable-output-dir:${dir}` }
      }
      for (const entry of entries) {
        const child = `${dir}/${entry.name}`
        let childStat: Fs.Stats
        try {
          childStat = Fs.lstatSync(NodePath.join(workspaceRoot, child))
        } catch {
          return { files: [], failure: `unreadable-output:${child}` }
        }
        if (childStat.isSymbolicLink()) return { files: [], failure: `symlink-in-output:${child}` }
        if (childStat.isDirectory()) stack.push(child)
        else if (childStat.isFile()) found.add(child)
        else return { files: [], failure: `non-regular-output:${child}` }
      }
    }
  }
  return { files: [...found].sort(byCodeUnit), failure: undefined }
}

/**
 * Re-measures the exact on-disk files granted by an active
 * {@link ClosedDeclarationUnit}'s `boundaryFiles` so `CacheEvidence` verifies
 * live workspace bytes before reuse and detects mid-run tampering.
 *
 * Returns `{ ok: true, digest }` when every boundary file is still a regular
 * file matching the unit's boundary shape, or `{ ok: false, reason }` if any
 * file vanished, turned into a symlink, or could not be read.
 *
 * @category declarations
 * @since 1.0.0
 */
export const measureBoundaryFiles = (
  workspaceRoot: string,
  unit: Pick<ClosedDeclarationUnit, "digest" | "boundaryFiles">
): { readonly ok: true; readonly digest: string } | { readonly ok: false; readonly reason: string } => {
  const rows: Array<{ readonly path: string; readonly digest: string }> = []
  for (const rawPath of [...unit.boundaryFiles].sort(byCodeUnit)) {
    const rel = normalizeWorkspaceRel(rawPath)
    const abs = NodePath.join(workspaceRoot, rel)
    let st: Fs.Stats
    try {
      st = Fs.lstatSync(abs)
    } catch {
      return { ok: false, reason: `missing-boundary-file:${rel}` }
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, reason: `nonregular-boundary-file:${rel}` }
    }
    try {
      const digest = isDeclarationFile(rel)
        ? sha256Text(normalizeDeclarationText(Fs.readFileSync(abs, "utf8")))
        : sha256Bytes(Fs.readFileSync(abs))
      rows.push({ path: rel, digest })
    } catch {
      return { ok: false, reason: `unreadable-boundary-file:${rel}` }
    }
  }
  return {
    ok: true,
    digest: hashInjective({ format: declarationSurfaceFormat, unitDigest: unit.digest, rows })
  }
}

/**
 * Digests the compiler-emitted closed declaration unit under `outDirs` plus
 * complete manifest bytes of `manifestRel` and every transitive closed
 * upstream declaration unit.
 *
 * @category declarations
 * @since 1.0.0
 */
export const digestClosedDeclarationUnit = (options: {
  readonly workspaceRoot: string
  readonly label: string
  readonly packageDir: string
  readonly outDirs: ReadonlyArray<string>
  readonly manifestRel?: string | undefined
  readonly producerTsconfigRel?: string | undefined
  readonly mode: "dts-only" | "tsc-emit"
  readonly upstreamDependencies?: ReadonlyArray<UpstreamDependencyUnit> | undefined
}): ClosedDeclarationUnit => {
  const normPkgDir = normalizeWorkspaceRel(options.packageDir)
  const normOutDirs = options.outDirs.map(normalizeWorkspaceRel).filter((dir) => dir !== "").sort(byCodeUnit)
  const failClosed = (
    reason: string,
    missingDeclarationForJs: ReadonlyArray<string> = [],
    files: ReadonlyArray<{ readonly path: string; readonly digest: string }> = []
  ): ClosedDeclarationUnit => ({
    format: declarationSurfaceFormat,
    digest: hashInjective({ format: declarationSurfaceFormat, closed: false, label: options.label, reason, files }),
    closed: false,
    reason,
    fileCount: files.length,
    files,
    boundaryFiles: [],
    transitiveProducerLabels: [options.label],
    producerScopes: [],
    missingDeclarationForJs
  })

  if (normPkgDir === "") return failClosed("root-package-producer-not-isolated")
  if (normOutDirs.length === 0) return failClosed("no-output-directories")
  const tsconfigVerdict = inspectProducerTsconfig(options.workspaceRoot, options.producerTsconfigRel)
  if (!tsconfigVerdict.ok) return failClosed(tsconfigVerdict.reason)

  const walked = walkClosedOutputs(options.workspaceRoot, normOutDirs)
  if (walked.failure !== undefined) return failClosed(walked.failure)

  const allFilesSet = new Set(walked.files)
  const dtsFiles: Array<{ readonly path: string; readonly digest: string }> = []
  const missingDeclarationForJs: Array<string> = []
  const boundaryFilesSet = new Set<string>()
  for (const rel of walked.files) {
    if (isDeclarationFile(rel)) {
      let text: string
      try {
        text = Fs.readFileSync(NodePath.join(options.workspaceRoot, rel), "utf8")
      } catch {
        return failClosed(`unreadable-declaration:${rel}`)
      }
      dtsFiles.push({ path: rel, digest: sha256Text(normalizeDeclarationText(text)) })
      boundaryFilesSet.add(rel)
    } else if (isDeclarationMapFile(rel) || (options.mode === "tsc-emit" && isJsMapFile(rel))) {
      // Excluded from digest and consumer sandbox boundary so source-map line shifts never defeat early cutoff.
    } else if (options.mode === "tsc-emit" && isEmittedJsFile(rel)) {
      if (!expectedDtsSiblings(rel).some((candidate) => allFilesSet.has(candidate))) {
        missingDeclarationForJs.push(rel)
      }
    } else {
      return failClosed(`unexpected-file-in-output:${rel}`)
    }
  }
  if (missingDeclarationForJs.length > 0) {
    return failClosed(`missing-declaration-for-js:${missingDeclarationForJs[0]}`, missingDeclarationForJs, dtsFiles)
  }
  if (dtsFiles.length === 0) return failClosed("no-declarations-emitted")

  const manifest = inspectProducerManifest(options.workspaceRoot, normPkgDir, normOutDirs, options.manifestRel)
  if (!manifest.ok) return failClosed(manifest.reason ?? "invalid-manifest", [], dtsFiles)
  if (manifest.presentPath !== undefined) boundaryFilesSet.add(manifest.presentPath)

  const upstreamDigests: Array<{ readonly label: string; readonly digest: string }> = []
  const transitiveLabels = new Set<string>([options.label])
  const scopesByLabel = new Map<string, ProducerScope>([[options.label, {
    label: options.label,
    packageDir: normPkgDir,
    outDirs: normOutDirs,
    manifestPath: manifest.presentPath
  }]])
  for (const dep of options.upstreamDependencies ?? []) {
    if (dep.unit !== undefined) {
      if (!dep.unit.closed) {
        return failClosed(`unclosed-upstream-declaration:${dep.label}:${dep.unit.reason ?? "unknown"}`, [], dtsFiles)
      }
      upstreamDigests.push({ label: dep.label, digest: dep.unit.digest })
      for (const file of dep.unit.boundaryFiles) boundaryFilesSet.add(file)
      for (const prodLabel of dep.unit.transitiveProducerLabels) transitiveLabels.add(prodLabel)
      for (const scope of dep.unit.producerScopes) scopesByLabel.set(scope.label, scope)
    } else if (dep.isolatedInternalOnly !== true) {
      return failClosed(`unclosed-upstream-dependency:${dep.label}`, [], dtsFiles)
    }
  }
  upstreamDigests.sort((left, right) => byCodeUnit(left.label, right.label))

  const digest = hashInjective({
    format: declarationSurfaceFormat,
    closed: true,
    manifestDigest: manifest.digest,
    files: dtsFiles,
    upstreamDigests
  })
  return {
    format: declarationSurfaceFormat,
    digest,
    closed: true,
    reason: undefined,
    fileCount: dtsFiles.length,
    files: dtsFiles,
    boundaryFiles: [...boundaryFilesSet].sort(byCodeUnit),
    transitiveProducerLabels: [...transitiveLabels].sort(byCodeUnit),
    producerScopes: [...scopesByLabel.values()].sort((left, right) => byCodeUnit(left.label, right.label)),
    missingDeclarationForJs: []
  }
}
