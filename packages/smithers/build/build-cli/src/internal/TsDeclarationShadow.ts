/**
 * Shadow-only named-export fingerprint evaluator for TypeScript declaration
 * boundaries.
 *
 * Compares full {@link ClosedDeclarationUnit} digests, naive import-name
 * filtering, guarded named-export fingerprinting, and actual full-compiler
 * outcomes. Structurally shadow-only: every {@link NamedExportShadowEvaluation}
 * carries `shadowAuthorizesHit: false` and never produces or modifies a cache
 * key.
 *
 * @since 1.0.0
 * @private
 */

import * as Fs from "node:fs"
import * as NodePath from "node:path"
import { byCodeUnit } from "./Text.ts"
import { type ConsumerImportHazardKind, extractConsumerImportDemand } from "./TsDeclarationConsumerDemand.ts"
import {
  type DeclarationExportSurface,
  type DeclarationSurfaceHazardKind,
  extractDeclarationExportSurface
} from "./TsDeclarationExports.ts"
import { isDeclarationFile, normalizeWorkspaceRel } from "./TsDeclarationManifest.ts"
import type { ClosedDeclarationUnit } from "./TsDeclarationSurface.ts"

/**
 * Format tag embedded in every shadow evaluation record.
 *
 * @category constants
 * @since 1.0.0
 */
export const declarationShadowFormat = "smthrs-dts-shadow-eval/1"

/**
 * Environment variable opting a run into shadow-only named-export evaluation
 * logging (never alters cache keys or authorizes hits).
 *
 * @category constants
 * @since 1.0.0
 */
export const declarationShadowEnvVar = "SMTHRS_DECLARATION_SHADOW"

/**
 * True when `environment` enables shadow-only named-export evaluation.
 *
 * @category guards
 * @since 1.0.0
 */
export const isDeclarationShadowEnabled = (
  environment: Readonly<Record<string, string | undefined>>
): boolean => {
  const raw = environment[declarationShadowEnvVar]
  if (raw === undefined) return false
  const normalized = raw.trim().toLowerCase()
  return normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes"
}

/**
 * Every reason guarded named-export shadow evaluation refuses to predict a hit.
 *
 * @category models
 * @since 1.0.0
 */
export type ShadowHazardKind =
  | DeclarationSurfaceHazardKind
  | ConsumerImportHazardKind
  | "unit-not-closed"
  | "missing-package-name"
  | "manifest-changed"
  | "transitive-upstream-changed"
  | "transitive-type-dependency"
  | "unmapped-subpath"
  | "unresolved-export"

/**
 * One soundness hazard recorded during shadow evaluation.
 *
 * @category models
 * @since 1.0.0
 */
export interface ShadowHazard {
  readonly kind: ShadowHazardKind
  readonly source: "baseline" | "candidate" | "consumer" | "boundary"
  readonly detail: string
}

/**
 * Verdict comparing a shadow predictor against both the authoritative full
 * declaration-unit digest and the ground-truth compiler result.
 *
 * @category models
 * @since 1.0.0
 */
export type ShadowOutcome =
  | "agree-hit"
  | "agree-miss"
  | "potential-saving"
  | "conservative-miss"
  | "unsound-false-hit-detected"

/**
 * Producer declaration snapshot captured before or after an edit.
 *
 * @category models
 * @since 1.0.0
 */
export interface NamedExportShadowSnapshot {
  readonly unit: Pick<ClosedDeclarationUnit, "digest" | "closed" | "files" | "transitiveProducerLabels">
  readonly producerPackageDir: string
  readonly manifestText: string | undefined
  readonly producerFiles: ReadonlyArray<{ readonly path: string; readonly text: string }>
  readonly upstreamUnitDigests?: Readonly<Record<string, string>> | undefined
}

/**
 * Input to {@link evaluateNamedExportShadow}.
 *
 * @category models
 * @since 1.0.0
 */
export interface NamedExportShadowInput {
  readonly consumerLabel: string
  readonly producerLabel: string
  readonly baseline: NamedExportShadowSnapshot
  readonly candidate: NamedExportShadowSnapshot
  readonly consumerFiles: ReadonlyArray<{ readonly path: string; readonly text: string }>
  /** Ground-truth verdict: true when full compilation outcome or diagnostics changed. */
  readonly actualCompilerOutcomeChanged: boolean
}

/**
 * Shadow-only evaluation record. Structurally incapable of authorizing a hit
 * (`shadowAuthorizesHit` is statically `false`).
 *
 * @category models
 * @since 1.0.0
 */
export interface NamedExportShadowEvaluation {
  readonly format: typeof declarationShadowFormat
  readonly shadowAuthorizesHit: false
  readonly consumerLabel: string
  readonly producerLabel: string
  readonly packageName: string | undefined
  readonly fullUnitChanged: boolean
  readonly actualCompilerOutcomeChanged: boolean
  readonly wouldSkipWithNaiveNameFilter: boolean
  readonly wouldSkipWithGuardedShadow: boolean
  readonly naiveOutcome: ShadowOutcome
  readonly guardedOutcome: ShadowOutcome
  readonly importedExports: ReadonlyArray<string>
  readonly changedExports: ReadonlyArray<string>
  readonly changedImportedExports: ReadonlyArray<string>
  readonly hazards: ReadonlyArray<ShadowHazard>
}

/**
 * Aggregate metrics across a corpus of shadow evaluations.
 *
 * @category models
 * @since 1.0.0
 */
export interface ShadowEvaluationSummary {
  readonly total: number
  readonly fullUnitMisses: number
  readonly guardedPotentialSavings: number
  readonly guardedConservativeMisses: number
  readonly guardedAgreeHits: number
  readonly guardedAgreeMisses: number
  readonly guardedFalseHits: number
  readonly naiveFalseHits: number
  readonly hazardCounts: Readonly<Record<string, number>>
}

const parseManifestObject = (text: string | undefined): Record<string, unknown> | undefined => {
  if (text === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

const resolveManifestTargetPath = (producerPackageDir: string, rawTarget: string): string | undefined => {
  if (rawTarget.includes("*") || !isDeclarationFile(rawTarget)) return undefined
  const base = normalizeWorkspaceRel(producerPackageDir)
  const joined = NodePath.posix.normalize(base === "" ? rawTarget : `${base}/${rawTarget}`)
  if (joined === ".." || joined.startsWith("../")) return undefined
  return joined
}

const extractTypesTarget = (node: unknown): string | undefined => {
  if (node === null || node === undefined) return undefined
  if (typeof node === "string") return node
  if (Array.isArray(node)) return undefined
  if (typeof node === "object") {
    const record = node as Record<string, unknown>
    if (typeof record["types"] === "string") return record["types"]
    if (typeof record["import"] === "string" && isDeclarationFile(record["import"])) return record["import"]
    if (typeof record["default"] === "string" && isDeclarationFile(record["default"])) return record["default"]
  }
  return undefined
}

/**
 * Unambiguously resolves a package subpath (`"."` or `"./sub"`) through a
 * producer's `package.json` to a single workspace-relative `.d.{ts,mts,cts}`
 * file, or returns `undefined` when wildcarded, conditional, or absent.
 *
 * @category declarations
 * @since 1.0.0
 */
export const resolveSubpathDeclarationFile = (
  manifest: Record<string, unknown> | undefined,
  producerPackageDir: string,
  subpath: string
): string | undefined => {
  if (manifest === undefined || manifest["typesVersions"] !== undefined) return undefined
  const exportsField = manifest["exports"]
  if (exportsField !== undefined) {
    if (typeof exportsField === "string") {
      return subpath === "." ? resolveManifestTargetPath(producerPackageDir, exportsField) : undefined
    }
    if (typeof exportsField !== "object" || exportsField === null || Array.isArray(exportsField)) return undefined
    const record = exportsField as Record<string, unknown>
    const keys = Object.keys(record)
    const isSubpathMap = keys.some((key) => key.startsWith("."))
    const entry = isSubpathMap ? record[subpath] : subpath === "." ? record : undefined
    const target = extractTypesTarget(entry)
    return target === undefined ? undefined : resolveManifestTargetPath(producerPackageDir, target)
  }
  if (subpath !== ".") return undefined
  const topLevel = typeof manifest["types"] === "string"
    ? manifest["types"]
    : typeof manifest["typings"] === "string"
    ? manifest["typings"]
    : undefined
  return topLevel === undefined ? undefined : resolveManifestTargetPath(producerPackageDir, topLevel)
}

const classifyShadowOutcome = (
  wouldSkip: boolean,
  fullUnitChanged: boolean,
  actualCompilerOutcomeChanged: boolean
): ShadowOutcome => {
  if (wouldSkip && actualCompilerOutcomeChanged) return "unsound-false-hit-detected"
  if (!fullUnitChanged && wouldSkip) return "agree-hit"
  if (fullUnitChanged && wouldSkip) return "potential-saving"
  if (actualCompilerOutcomeChanged) return "agree-miss"
  return "conservative-miss"
}

const diffSurfaceExports = (
  baseline: DeclarationExportSurface,
  candidate: DeclarationExportSurface
): ReadonlyArray<string> => {
  const changed = new Set<string>()
  const allPaths = new Set([...Object.keys(baseline.modules), ...Object.keys(candidate.modules)])
  for (const modulePath of allPaths) {
    const baseExports = baseline.modules[modulePath]?.exports ?? {}
    const candExports = candidate.modules[modulePath]?.exports ?? {}
    const names = new Set([...Object.keys(baseExports), ...Object.keys(candExports)])
    for (const name of names) {
      if (baseExports[name]?.digest !== candExports[name]?.digest) changed.add(`${modulePath}#${name}`)
    }
  }
  return [...changed].sort(byCodeUnit)
}

const upstreamDigestsChanged = (
  baseline: NamedExportShadowSnapshot,
  candidate: NamedExportShadowSnapshot
): boolean => {
  const baseMap = baseline.upstreamUnitDigests
  const candMap = candidate.upstreamUnitDigests
  if (baseMap === undefined || candMap === undefined) {
    return baseline.unit.transitiveProducerLabels.length > 1 || candidate.unit.transitiveProducerLabels.length > 1
  }
  const keys = new Set([...Object.keys(baseMap), ...Object.keys(candMap)])
  for (const key of keys) {
    if (baseMap[key] !== candMap[key]) return true
  }
  return false
}

const dedupeShadowHazards = (hazards: ReadonlyArray<ShadowHazard>): ReadonlyArray<ShadowHazard> => {
  const byKey = new Map<string, ShadowHazard>()
  for (const hazard of hazards) {
    const key = `${hazard.source}\u0000${hazard.kind}\u0000${hazard.detail}`
    if (!byKey.has(key)) byKey.set(key, hazard)
  }
  return [...byKey.keys()].sort(byCodeUnit).map((key) => byKey.get(key)!)
}

/**
 * Evaluates named-export-level declaration fingerprints in shadow mode against
 * both the authoritative full {@link ClosedDeclarationUnit} and the ground-truth
 * compiler outcome.
 *
 * Always sets `shadowAuthorizesHit: false`. Any producer or consumer soundness
 * hazard (re-exports, ambient globals, module augmentations, triple-slash
 * directives, namespace/dynamic imports, transitive type dependencies, manifest
 * changes, or unmapped subpaths) forces `wouldSkipWithGuardedShadow: false`.
 *
 * @category declarations
 * @since 1.0.0
 */
export const evaluateNamedExportShadow = (
  input: NamedExportShadowInput
): NamedExportShadowEvaluation => {
  const fullUnitChanged = input.baseline.unit.digest !== input.candidate.unit.digest
  const hazards: Array<ShadowHazard> = []

  if (!input.baseline.unit.closed) {
    hazards.push({ kind: "unit-not-closed", source: "baseline", detail: input.producerLabel })
  }
  if (!input.candidate.unit.closed) {
    hazards.push({ kind: "unit-not-closed", source: "candidate", detail: input.producerLabel })
  }

  const baseManifest = parseManifestObject(input.baseline.manifestText)
  const candManifest = parseManifestObject(input.candidate.manifestText)
  const baseName = typeof baseManifest?.["name"] === "string" && baseManifest["name"] !== ""
    ? baseManifest["name"]
    : undefined
  const candName = typeof candManifest?.["name"] === "string" && candManifest["name"] !== ""
    ? candManifest["name"]
    : undefined
  const packageName = baseName !== undefined && baseName === candName ? baseName : undefined
  if (packageName === undefined) {
    hazards.push({ kind: "missing-package-name", source: "boundary", detail: input.producerLabel })
  }
  if (input.baseline.manifestText !== input.candidate.manifestText) {
    hazards.push({ kind: "manifest-changed", source: "boundary", detail: input.producerLabel })
  }
  if (upstreamDigestsChanged(input.baseline, input.candidate)) {
    hazards.push({ kind: "transitive-upstream-changed", source: "boundary", detail: input.producerLabel })
  }

  const baselineSurface = extractDeclarationExportSurface(input.baseline.producerFiles)
  const candidateSurface = extractDeclarationExportSurface(input.candidate.producerFiles)
  for (const hazard of baselineSurface.hazards) {
    hazards.push({ kind: hazard.kind, source: "baseline", detail: `${hazard.file}:${hazard.detail}` })
  }
  for (const hazard of candidateSurface.hazards) {
    hazards.push({ kind: hazard.kind, source: "candidate", detail: `${hazard.file}:${hazard.detail}` })
  }

  const changedExports = diffSurfaceExports(baselineSurface, candidateSurface)
  const importedExports: Array<string> = []
  const changedImportedExports: Array<string> = []
  let unresolvedImportedExport = false

  if (packageName !== undefined) {
    const demand = extractConsumerImportDemand(input.consumerFiles, packageName)
    for (const hazard of demand.hazards) {
      hazards.push({ kind: hazard.kind, source: "consumer", detail: `${hazard.file}:${hazard.specifier}` })
    }
    for (const [subpath, names] of Object.entries(demand.importsBySubpath)) {
      const baseDts = resolveSubpathDeclarationFile(baseManifest, input.baseline.producerPackageDir, subpath)
      const candDts = resolveSubpathDeclarationFile(candManifest, input.candidate.producerPackageDir, subpath)
      if (baseDts === undefined || candDts === undefined || baseDts !== candDts) {
        hazards.push({ kind: "unmapped-subpath", source: "boundary", detail: `${packageName}:${subpath}` })
        unresolvedImportedExport = true
        for (const name of names) importedExports.push(`${subpath}#${name}`)
        continue
      }
      const baseMod = baselineSurface.modules[baseDts]
      const candMod = candidateSurface.modules[candDts]
      for (const name of names) {
        const key = `${subpath}#${name}`
        importedExports.push(key)
        const baseExport = baseMod?.exports[name]
        const candExport = candMod?.exports[name]
        if (baseExport === undefined || candExport === undefined) {
          hazards.push({ kind: "unresolved-export", source: "boundary", detail: `${candDts}#${name}` })
          unresolvedImportedExport = true
          changedImportedExports.push(key)
          continue
        }
        for (const ref of [...baseExport.referencedImports, ...candExport.referencedImports]) {
          hazards.push({
            kind: "transitive-type-dependency",
            source: "boundary",
            detail: `${key}->${ref.specifier}#${ref.importedName}`
          })
        }
        if (baseExport.digest !== candExport.digest) changedImportedExports.push(key)
      }
    }
  }

  const dedupedHazards = dedupeShadowHazards(hazards)
  const sortedImported = [...new Set(importedExports)].sort(byCodeUnit)
  const sortedChangedImported = [...new Set(changedImportedExports)].sort(byCodeUnit)
  const wouldSkipWithNaiveNameFilter = packageName !== undefined &&
    !unresolvedImportedExport &&
    sortedChangedImported.length === 0
  const wouldSkipWithGuardedShadow = dedupedHazards.length === 0 && sortedChangedImported.length === 0

  return {
    format: declarationShadowFormat,
    shadowAuthorizesHit: false,
    consumerLabel: input.consumerLabel,
    producerLabel: input.producerLabel,
    packageName,
    fullUnitChanged,
    actualCompilerOutcomeChanged: input.actualCompilerOutcomeChanged,
    wouldSkipWithNaiveNameFilter,
    wouldSkipWithGuardedShadow,
    naiveOutcome: classifyShadowOutcome(
      wouldSkipWithNaiveNameFilter,
      fullUnitChanged,
      input.actualCompilerOutcomeChanged
    ),
    guardedOutcome: classifyShadowOutcome(
      wouldSkipWithGuardedShadow,
      fullUnitChanged,
      input.actualCompilerOutcomeChanged
    ),
    importedExports: sortedImported,
    changedExports,
    changedImportedExports: sortedChangedImported,
    hazards: dedupedHazards
  }
}

/**
 * Reads a producer's manifest and declaration files for one settled
 * {@link ClosedDeclarationUnit} from `workspaceRoot` for shadow evaluation.
 *
 * @category declarations
 * @since 1.0.0
 */
export const readSnapshotFromWorkspace = (options: {
  readonly workspaceRoot: string
  readonly producerPackageDir: string
  readonly unit: Pick<ClosedDeclarationUnit, "digest" | "closed" | "files" | "transitiveProducerLabels">
  readonly upstreamUnitDigests?: Readonly<Record<string, string>> | undefined
}): NamedExportShadowSnapshot => {
  const pkgDir = normalizeWorkspaceRel(options.producerPackageDir)
  const manifestRel = pkgDir === "" ? "package.json" : `${pkgDir}/package.json`
  let manifestText: string | undefined
  try {
    manifestText = Fs.readFileSync(NodePath.join(options.workspaceRoot, manifestRel), "utf8")
  } catch {
    manifestText = undefined
  }
  const producerFiles: Array<{ readonly path: string; readonly text: string }> = []
  for (const row of options.unit.files) {
    if (!isDeclarationFile(row.path)) continue
    try {
      producerFiles.push({
        path: row.path,
        text: Fs.readFileSync(NodePath.join(options.workspaceRoot, row.path), "utf8")
      })
    } catch {
      // Missing or unreadable files leave the snapshot incomplete and fail closed in evaluation.
    }
  }
  return {
    unit: options.unit,
    producerPackageDir: pkgDir,
    manifestText,
    producerFiles,
    ...(options.upstreamUnitDigests === undefined ? {} : { upstreamUnitDigests: options.upstreamUnitDigests })
  }
}

/**
 * Aggregates shadow evaluation verdicts and hazard counts over a corpus of
 * evaluations.
 *
 * @category declarations
 * @since 1.0.0
 */
export const summarizeShadowEvaluations = (
  evaluations: ReadonlyArray<NamedExportShadowEvaluation>
): ShadowEvaluationSummary => {
  let fullUnitMisses = 0
  let guardedPotentialSavings = 0
  let guardedConservativeMisses = 0
  let guardedAgreeHits = 0
  let guardedAgreeMisses = 0
  let guardedFalseHits = 0
  let naiveFalseHits = 0
  const counts = new Map<string, number>()

  for (const row of evaluations) {
    if (row.fullUnitChanged) fullUnitMisses += 1
    if (row.guardedOutcome === "potential-saving") guardedPotentialSavings += 1
    else if (row.guardedOutcome === "conservative-miss") guardedConservativeMisses += 1
    else if (row.guardedOutcome === "agree-hit") guardedAgreeHits += 1
    else if (row.guardedOutcome === "agree-miss") guardedAgreeMisses += 1
    else guardedFalseHits += 1
    if (row.naiveOutcome === "unsound-false-hit-detected") naiveFalseHits += 1
    for (const hazard of row.hazards) {
      counts.set(hazard.kind, (counts.get(hazard.kind) ?? 0) + 1)
    }
  }

  const hazardCounts: Record<string, number> = {}
  for (const kind of [...counts.keys()].sort(byCodeUnit)) {
    hazardCounts[kind] = counts.get(kind)!
  }

  return {
    total: evaluations.length,
    fullUnitMisses,
    guardedPotentialSavings,
    guardedConservativeMisses,
    guardedAgreeHits,
    guardedAgreeMisses,
    guardedFalseHits,
    naiveFalseHits,
    hazardCounts
  }
}
