/**
 * Plan-time eligibility and fail-closed fixed-point selection for automatic
 * TypeScript `declarationDeps` narrowing.
 *
 * When a nonincremental compiler consumer (`Typecheck` with `buildMode: false`
 * and `incremental: false`, `DtsBuild(tsc)`, or non-bundling `TsBuild(tsc)`)
 * omits `declarationDeps`, this module narrows eligible `deps` producers
 * (`DtsBuild(tsc)` and `TsBuild(tsc)`) to declaration-unit boundaries while
 * preserving explicit opt-out (`declarationDeps: []` or
 * `SMTHRS_DECLARATION_DEPS_AUTO=0`) and fail-closed full-key fallback on any
 * unproven, source-first, incremental, same-package, or unclosed boundary.
 *
 * @since 1.0.0
 * @private
 */

import * as Input from "@smthrs/targets/Input"
import type * as Workspace from "../Workspace.ts"
import type { PackageNode } from "./PackageOptions.ts"
import { byCodeUnit } from "./Text.ts"
import {
  inspectProducerManifest,
  inspectProducerTsconfig,
  isWithinDir,
  normalizeWorkspaceRel,
  type ProducerScope,
  verifyConsumerDeclarationBoundary
} from "./TsDeclarationBoundary.ts"

/**
 * Environment variable disabling automatic `declarationDeps` narrowing when
 * set to `0`, `false`, `off`, or `no` (case-insensitive).
 *
 * @category constants
 * @since 1.0.0
 */
export const autoDeclarationDepsEnvVar = "SMTHRS_DECLARATION_DEPS_AUTO"

/**
 * True when `environment` explicitly disables automatic `declarationDeps`
 * narrowing.
 *
 * @category guards
 * @since 1.0.0
 */
export const isAutoDeclarationDepsDisabled = (
  environment: Readonly<Record<string, string | undefined>>
): boolean => {
  const raw = environment[autoDeclarationDepsEnvVar]
  if (raw === undefined) return false
  const normalized = raw.trim().toLowerCase()
  return normalized === "0" || normalized === "false" || normalized === "off" || normalized === "no"
}

/**
 * One candidate `deps` edge evaluated for automatic declaration-boundary
 * narrowing.
 *
 * @category models
 * @since 1.0.0
 */
export interface AutoDeclarationCandidate<T> {
  readonly target: T
  readonly node: PackageNode
}

/**
 * One candidate edge skipped during automatic narrowing, with the exact
 * fail-closed reason it remained a full runtime dependency.
 *
 * @category models
 * @since 1.0.0
 */
export interface AutoDeclarationSkip {
  readonly label: string
  readonly reason: string
}

/**
 * Outcome of plan-time automatic `declarationDeps` narrowing for one consumer.
 *
 * @category models
 * @since 1.0.0
 */
export interface AutoDeclarationSelection<T> {
  readonly mode: "auto" | "disabled-by-env" | "consumer-ineligible"
  readonly reason: string | undefined
  readonly eligible: ReadonlyArray<AutoDeclarationCandidate<T>>
  readonly skipped: ReadonlyArray<AutoDeclarationSkip>
}

interface QualifiedProducer {
  readonly transitiveProducerLabels: ReadonlyArray<string>
  readonly producerScopes: ReadonlyArray<ProducerScope>
}

const readOwn = (value: unknown, key: string): unknown => {
  if (typeof value !== "object" || value === null) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined
}

const resolvePackageDir = (attrs: unknown, packagePath: string): string => {
  const cwd = readOwn(attrs, "cwd")
  const raw = typeof cwd === "string" ? Input.resolvePath("", cwd) : packagePath
  return normalizeWorkspaceRel(raw)
}

const tsconfigRelOf = (
  attrs: unknown,
  declaredInputs: ReadonlyArray<Workspace.ExpandedInput>
): string | undefined => {
  const tsconfig = readOwn(attrs, "tsconfig")
  if (typeof tsconfig !== "object" || tsconfig === null) return undefined
  return declaredInputs.find((input) => input.declaration === tsconfig)?.files[0]?.path
}

const producerOutputDirsOf = (node: PackageNode): ReadonlyArray<string> => {
  const raw = node.declaredOutputs !== undefined
    ? node.declaredOutputs.paths.map((path) => Input.resolvePath(node.declaredOutputs!.cwd, path))
    : node.outDirs
  return raw.map(normalizeWorkspaceRel).filter((dir) => dir !== "").sort(byCodeUnit)
}

const isIsolatedInternalFilegroup = (
  startLabel: string,
  producerDir: string,
  nodes: ReadonlyMap<string, PackageNode>
): boolean => {
  const seen = new Set<string>()
  const stack: Array<string> = [startLabel]
  while (stack.length > 0) {
    const currentLabel = stack.pop()!
    if (seen.has(currentLabel)) continue
    seen.add(currentLabel)
    const dep = nodes.get(currentLabel)
    if (dep === undefined || dep.rule !== "Filegroup") return false
    if (dep.outDirs.length > 0 || dep.outFiles.length > 0) return false
    for (const input of dep.declaredInputs) {
      if (input.declaration._tag === "GitDiff") return false
      for (const file of input.files) {
        if (file.link !== undefined || !isWithinDir(file.path, producerDir)) return false
      }
    }
    for (const next of dep.dependencies) stack.push(next)
  }
  return true
}

const inspectCandidateProducer = (
  node: PackageNode,
  nodes: ReadonlyMap<string, PackageNode>,
  workspaceRoot: string,
  consumerPackageDir: string,
  seen: Set<string>
): { readonly ok: true; readonly qualified: QualifiedProducer } | {
  readonly ok: false
  readonly reason: string
} => {
  if (seen.has(node.label)) return { ok: false, reason: `producer-cycle:${node.label}` }
  seen.add(node.label)
  if (node.rule !== "DtsBuild" && node.rule !== "TsBuild") {
    return { ok: false, reason: `producer-rule-ineligible:${node.rule}` }
  }
  const toolName = readOwn(readOwn(node.attrs, "tool"), "name")
  if (toolName !== "tsc") return { ok: false, reason: "producer-tool-not-tsc" }
  if (node.refusal !== undefined) return { ok: false, reason: "producer-refused" }
  if (!node.cacheable || readOwn(node.attrs, "cache") === false) {
    return { ok: false, reason: "producer-not-cacheable" }
  }
  if (node.sandbox === "none") return { ok: false, reason: "producer-sandbox-none" }
  const producerPackageDir = resolvePackageDir(node.attrs, node.packagePath)
  if (producerPackageDir === "") return { ok: false, reason: "root-package-producer-not-isolated" }
  if (consumerPackageDir !== "" && isWithinDir(consumerPackageDir, producerPackageDir)) {
    return { ok: false, reason: `same-or-nested-producer-package:${producerPackageDir}` }
  }
  const outDirs = producerOutputDirsOf(node)
  if (outDirs.length === 0) return { ok: false, reason: "no-output-directories" }
  const producerTsconfigRel = tsconfigRelOf(node.attrs, node.declaredInputs)
  const tsconfigVerdict = inspectProducerTsconfig(workspaceRoot, producerTsconfigRel, {
    requireDeclaration: node.rule === "TsBuild"
  })
  if (!tsconfigVerdict.ok) return { ok: false, reason: tsconfigVerdict.reason }
  const manifestRel = `${producerPackageDir}/package.json`
  const manifest = inspectProducerManifest(workspaceRoot, producerPackageDir, outDirs, manifestRel)
  if (!manifest.ok) return { ok: false, reason: manifest.reason! }

  const declDepSet = new Set(node.declarationDepLabels ?? [])
  const transitiveLabels = new Set<string>([node.label])
  const scopesByLabel = new Map<string, ProducerScope>([[node.label, {
    label: node.label,
    packageDir: producerPackageDir,
    outDirs,
    manifestPath: manifest.presentPath
  }]])
  for (const depLabel of node.dependencies) {
    if (declDepSet.has(depLabel)) {
      const upstreamNode = nodes.get(depLabel)
      if (upstreamNode === undefined) {
        return { ok: false, reason: `missing-upstream-producer:${depLabel}` }
      }
      const upstream = inspectCandidateProducer(upstreamNode, nodes, workspaceRoot, consumerPackageDir, seen)
      if (!upstream.ok) {
        return { ok: false, reason: `unclosed-upstream-declaration:${depLabel}:${upstream.reason}` }
      }
      for (const label of upstream.qualified.transitiveProducerLabels) transitiveLabels.add(label)
      for (const scope of upstream.qualified.producerScopes) scopesByLabel.set(scope.label, scope)
    } else if (!isIsolatedInternalFilegroup(depLabel, producerPackageDir, nodes)) {
      return { ok: false, reason: `unclosed-upstream-dependency:${depLabel}` }
    }
  }
  // Only the current ancestry denotes a cycle. Siblings may share a producer.
  seen.delete(node.label)
  return {
    ok: true,
    qualified: {
      transitiveProducerLabels: [...transitiveLabels].sort(byCodeUnit),
      producerScopes: [...scopesByLabel.values()].sort((left, right) => byCodeUnit(left.label, right.label))
    }
  }
}

/**
 * Selects the maximal fail-closed subset of `candidates` that satisfy both
 * producer and consumer closed declaration-boundary invariants at plan time.
 *
 * Any candidate failing producer qualification or consumer boundary checks
 * promotes to the consumer's runtime dependency subgraph and triggers a
 * fixed-point re-check of remaining candidates, preventing partial boundary
 * leaks. Execution in `PackageRunner` still re-verifies live emitted bytes and
 * confinement as defense-in-depth.
 *
 * @category declarations
 * @since 1.0.0
 */
export const selectAutoDeclarationDeps = <T>(options: {
  readonly workspaceRoot: string
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly consumerPackagePath: string
  readonly consumerAttrs: unknown
  readonly consumerDeclaredInputs: ReadonlyArray<Workspace.ExpandedInput>
  readonly candidates: ReadonlyArray<AutoDeclarationCandidate<T>>
  readonly runtimeDepLabels: ReadonlyArray<string>
  readonly nodes: ReadonlyMap<string, PackageNode>
}): AutoDeclarationSelection<T> => {
  const skipAll = (
    mode: "disabled-by-env" | "consumer-ineligible",
    reason: string
  ): AutoDeclarationSelection<T> => ({
    mode,
    reason,
    eligible: [],
    skipped: options.candidates.map((candidate) => ({ label: candidate.node.label, reason }))
  })
  if (isAutoDeclarationDepsDisabled(options.environment)) return skipAll("disabled-by-env", "env-opt-out")
  if (readOwn(options.consumerAttrs, "cache") === false) {
    return skipAll("consumer-ineligible", "consumer-cache-false")
  }
  if (readOwn(options.consumerAttrs, "sandbox") === "none") {
    return skipAll("consumer-ineligible", "consumer-sandbox-none")
  }
  const consumerTsconfigRel = tsconfigRelOf(options.consumerAttrs, options.consumerDeclaredInputs)
  if (consumerTsconfigRel === undefined) {
    return skipAll("consumer-ineligible", "consumer-missing-tsconfig")
  }

  const consumerPackageDir = resolvePackageDir(options.consumerAttrs, options.consumerPackagePath)
  const exposedPaths = new Set<string>()
  const exposedDirs = new Set<string>()
  const exposedLinks: Array<{ readonly path: string; readonly target: string }> = []
  const addFile = (file: Input.FileDigest): void => {
    if (file.link !== undefined) exposedLinks.push({ path: file.path, target: file.link })
    else exposedPaths.add(file.path)
  }
  for (const input of options.consumerDeclaredInputs) {
    for (const file of input.files) addFile(file)
  }

  const runtimeDepLabels = new Set<string>()
  const addRuntimeSubgraph = (startLabels: ReadonlyArray<string>): void => {
    const stack = [...startLabels]
    while (stack.length > 0) {
      const depLabel = stack.pop()!
      if (runtimeDepLabels.has(depLabel)) continue
      runtimeDepLabels.add(depLabel)
      const dep = options.nodes.get(depLabel)
      if (dep === undefined) continue
      for (const dir of producerOutputDirsOf(dep)) exposedDirs.add(dir)
      for (const file of dep.outFiles) exposedPaths.add(file)
      if (dep.rule === "Filegroup") {
        for (const input of dep.declaredInputs) {
          if (input.declaration._tag === "GitDiff") continue
          for (const file of input.files) addFile(file)
        }
      }
      for (const next of dep.dependencies) stack.push(next)
    }
  }
  addRuntimeSubgraph(options.runtimeDepLabels)

  const skipped: Array<AutoDeclarationSkip> = []
  const remaining = new Map<
    string,
    { readonly candidate: AutoDeclarationCandidate<T>; readonly qualified: QualifiedProducer }
  >()
  for (const candidate of options.candidates) {
    const inspected = inspectCandidateProducer(
      candidate.node,
      options.nodes,
      options.workspaceRoot,
      consumerPackageDir,
      new Set()
    )
    if (!inspected.ok) {
      skipped.push({ label: candidate.node.label, reason: inspected.reason })
      addRuntimeSubgraph([candidate.node.label])
    } else {
      remaining.set(candidate.node.label, { candidate, qualified: inspected.qualified })
    }
  }

  let changed = true
  while (changed) {
    changed = false
    const consumerExposedPaths = [...exposedPaths]
    const consumerExposedDirs = [...exposedDirs]
    for (const [declLabel, entry] of [...remaining.entries()]) {
      const verdict = verifyConsumerDeclarationBoundary({
        workspaceRoot: options.workspaceRoot,
        consumerTsconfigRel,
        consumerExposedPaths,
        consumerExposedDirs,
        consumerExposedLinks: exposedLinks,
        runtimeDepLabels,
        unit: {
          closed: true,
          reason: undefined,
          transitiveProducerLabels: entry.qualified.transitiveProducerLabels,
          producerScopes: entry.qualified.producerScopes
        }
      })
      if (!verdict.ok) {
        remaining.delete(declLabel)
        skipped.push({ label: declLabel, reason: verdict.reason })
        addRuntimeSubgraph([declLabel])
        changed = true
      }
    }
  }

  return {
    mode: "auto",
    reason: undefined,
    eligible: [...remaining.values()].map((entry) => entry.candidate),
    skipped
  }
}
