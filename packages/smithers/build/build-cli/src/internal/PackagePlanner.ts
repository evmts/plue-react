/**
 * Resolves the package graph and its content identities without executing target bodies.
 *
 * @since 1.0.0
 */

import * as PackageManager from "@smthrs/build/PackageManager"
import * as RuntimeService from "@smthrs/build/Runtime"
import * as AgentTarget from "@smthrs/targets/AgentTarget"
import type * as Anvil from "@smthrs/targets/Anvil"
import * as BundlerTarget from "@smthrs/targets/BundlerTarget"
import * as Cargo from "@smthrs/targets/Cargo"
import * as Compose from "@smthrs/targets/Compose"
import type * as Docker from "@smthrs/targets/Docker"
import type * as DocsCheck from "@smthrs/targets/DocsCheck"
import * as DocsPage from "@smthrs/targets/DocsPage"
import * as Exec from "@smthrs/targets/Exec"
import * as ExecSandbox from "@smthrs/targets/ExecSandbox"
import type * as GitTarget from "@smthrs/targets/GitTarget"
import * as Input from "@smthrs/targets/Input"
import type * as NodeArtifact from "@smthrs/targets/NodeArtifact"
import type * as NpmTarget from "@smthrs/targets/NpmTarget"
import * as RepoTarget from "@smthrs/targets/RepoTarget"
import * as RustToolchain from "@smthrs/targets/RustToolchain"
import * as SafeFs from "@smthrs/targets/SafeFs"
import * as Secret from "@smthrs/targets/Secret"
import * as Shell from "@smthrs/targets/Shell"
import * as Target from "@smthrs/targets/Target"
import * as WorkspaceDeclaration from "@smthrs/targets/WorkspaceDeclaration"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import { braceExpand, minimatch } from "minimatch"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as NodeOs from "node:os"
import * as NodePath from "node:path"
import * as AgentSession from "../AgentSession.ts"
import * as AnvilExec from "../AnvilExec.ts"
import { type CacheStore, openCache } from "../Cache.ts"
import * as Diagnostic from "../Diagnostic.ts"
import * as DockerExec from "../DockerExec.ts"
import { targetToolchain } from "../engine.ts"
import * as FoundryExec from "../FoundryExec.ts"
import * as GitSubmoduleExec from "../GitSubmoduleExec.ts"
import * as GoExec from "../GoExec.ts"
import * as Label from "../Label.ts"
import * as NixExec from "../NixExec.ts"
import * as OverlayExec from "../OverlayExec.ts"
import * as OwnersResolution from "../Owners.ts"
import {
  type CrossingInput,
  CrossPackageGlobReviewInvalid,
  DeclaredInputCrossesPackage,
  DeclaredInputMissing,
  type MissingInput,
  PackageError
} from "../PackageError.ts"
import type * as PackageIndexModule from "../PackageIndex.ts"
import * as PackageTree from "../PackageTree.ts"
import * as Planner from "../Planner.ts"
import * as RepoResolution from "../RepoResolution.ts"
import * as Reporter from "../Reporter.ts"
import * as Resolver from "../Resolver.ts"
import * as StampExec from "../StampExec.ts"
import * as TargetIndex from "../TargetIndex.ts"
import * as Workspace from "../Workspace.ts"
import * as WorkspaceToolchain from "../WorkspaceToolchain.ts"
import * as ApprovalBridge from "./ApprovalBridge.ts"
import { collectTargets } from "./Attrs.ts"
import * as CacheEvidence from "./CacheEvidence.ts"
import * as CoreRuleSelection from "./CoreRuleSelection.ts"
import { declarationLabels } from "./DeclarationLabels.ts"
import * as DigestIndexFile from "./DigestIndexFile.ts"
import * as DprintPlugins from "./DprintPlugins.ts"
import * as EnvironmentReads from "./EnvironmentReads.ts"
import { gitPathspecBatches } from "./GitPathspecBatches.ts"
import * as HostProbes from "./HostProbes.ts"
import * as HostTools from "./HostTools.ts"
import { inputPackage } from "./InputPackage.ts"
import * as InstalledTree from "./InstalledTree.ts"
import * as ObservedReads from "./ObservedReads.ts"
import type {
  CrateRow,
  Mode,
  PackageNode,
  PackagePlan,
  RunOptions,
  TargetApprovals,
  TestOperandPlan,
  TreeInputReads
} from "./PackageOptions.ts"
import * as Path from "./Path.ts"
import type * as RuleContract from "./RuleContract.ts"
import * as RulePolicy from "./RulePolicy.ts"
import * as NativeRules from "./rules/NativeRules.ts"
import * as SdkIdentity from "./SdkIdentity.ts"
import * as ShellWords from "./ShellWords.ts"
import { posix, sha256Hex } from "./Text.ts"
import * as TsDeclarationEligibility from "./TsDeclarationEligibility.ts"
import * as TsDeclarationSurface from "./TsDeclarationSurface.ts"
import * as VitestUnits from "./VitestUnits.ts"

/**
 * Cache-key salt for PACKAGE.ts execution semantics.
 *
 * @category keys
 * @since 0.1.0
 */
export const PACKAGE_EXECUTION_FORMAT = 3

/** Whether a node's workspace snapshot must exclude every concurrent peer.
 * @category execution
 * @since 0.1.0
 */
export const takesExclusiveTreePermit = (
  node: Pick<PackageNode, "rule" | "mode"> & Partial<Pick<PackageNode, "overlays">>
): boolean => node.mode === "write" || RulePolicy.of(node.rule).exclusive === true || (node.overlays?.length ?? 0) > 0

/**
 * The placeholder a bundler build's key template carries in its `bundlerGraph`
 * input. Execution substitutes the resolved graph digest
 * (`bundler-graph:<digest>`) once the resolve node has settled; the plan-time
 * preview substitutes the digest when the cache already holds it and the
 * resolve node's own key otherwise. The digest is added to the graph
 * dependency's key, never substituted for it: that key carries the config and
 * the declared universe (public files, HTML, CSS tool configs, modules only a
 * production compile reaches), which change the bundle without changing the
 * development-mode graph.
 *
 * @category keys
 * @since 0.1.0
 */
export const graphKeySentinel = "{smthrs:bundler-graph-key}"

/**
 * Fills a bundler build's `bundlerGraph` key input, which the template
 * carries as {@link graphKeySentinel}, with the graph key. Every other input,
 * including attr values, is kept as is.
 *
 * @category keys
 * @since 0.1.0
 */
export const keyMaterialWithGraph = (template: Planner.KeyMaterial, key: string): Planner.KeyMaterial => ({
  ...template,
  inputs: { ...(template.inputs as Readonly<Record<string, unknown>>), bundlerGraph: key }
})

/**
 * Key-template sentinel for one closed declaration-unit dependency (`DtsBuild`
 * or `tsc` `TsBuild`). Re-exported from {@link TsDeclarationSurface}.
 *
 * @category keys
 * @since 1.0.0
 */
export const declarationDepSentinel = TsDeclarationSurface.declarationDepSentinel

/**
 * Substitutes settled closed declaration-unit digests (or full producer
 * runtime keys on fail-closed fallback) into a planned target's key template.
 *
 * @category keys
 * @since 1.0.0
 */
export const keyMaterialWithDeclarationDeps = TsDeclarationSurface.keyMaterialWithDeclarationDeps

/**
 * Collects tagged records of one tag inside an attr value.
 *
 * @category internal
 * @since 1.0.0
 */
export const collectTagged = (
  value: unknown,
  tag: string,
  into: Array<Record<string, unknown>>,
  seen: Set<object>
): void => {
  if (typeof value !== "object" || value === null || seen.has(value) || Target.isTarget(value)) return
  seen.add(value)
  if (Array.isArray(value)) {
    for (const entry of value) collectTagged(entry, tag, into, seen)
    return
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return
  if ((value as { readonly _tag?: unknown })._tag === tag) into.push(value as Record<string, unknown>)
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor !== undefined && "value" in descriptor) collectTagged(descriptor.value, tag, into, seen)
  }
}

/**
 * Reads one own attribute without invoking an accessor.
 *
 * @category internal
 * @since 1.0.0
 */
export const attrMember = (attrs: unknown, name: string): unknown => {
  if (typeof attrs !== "object" || attrs === null) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(attrs, name)
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined
}

// Outward rules whose action has no transport in this executor. Refusing in
// the plan keeps `run` from spending gate runs on a target that cannot turn
// green; each rule leaves this refusal when its transport lands.
const notImplementedOutward = (rule: string): string =>
  `${rule}: not implemented by this executor; the plan refuses before any gate or outward effect`

// Non-outward rules with no runner in this executor. `Npm.Downstream` needs an
// isolated remote checkout that applies its overrides; until that runner lands
// the plan refuses it instead of scheduling a node whose only result is a failure.
const notImplementedRunner = (rule: string): string =>
  `${rule}: not implemented by this executor; the plan refuses before it runs`

const attrTargets = (attrs: unknown, name: string): ReadonlyArray<Target.AnyTarget> =>
  collectTargets(attrMember(attrs, name))

/** One resolved tool: the executable path plus its key-material identity. */
interface ResolvedTool {
  readonly path: string
  /** Fixed arguments for a one-shot reference, before the caller's arguments. */
  readonly args?: ReadonlyArray<string> | undefined
  readonly identity: unknown
}

/** A tool that could not be resolved: the typed refusal plus its identity. */
interface RefusedTool {
  readonly refusal: string
  readonly identity: unknown
}

type ToolOutcome = { readonly _tag: "resolved"; readonly tool: ResolvedTool } | {
  readonly _tag: "refused"
  readonly tool: RefusedTool
}

/**
 * Resolves the `.bin` entry name of one `S.NodeModule.Bin` reference.
 *
 * With no explicit `bin` argument the package's own manifest decides, the
 * npm/npx way: a string-form `bin` names the package basename; an object
 * `bin` selects the entry named after the package's unscoped name when the
 * map has one (`knip`, `@biomejs/biome` → `biome`); an object with exactly
 * one entry names its sole key whatever it is called; only a multi-entry
 * map with no package-name entry is ambiguous and requires the explicit
 * second argument. An unreadable manifest falls back to the package
 * basename, which the executable probe then refuses if absent.
 */
const binNameOf = async (
  root: string,
  packageName: string,
  bin: string | undefined
): Promise<{ readonly name: string } | { readonly problem: string }> => {
  if (bin !== undefined) return { name: bin }
  const parts = packageName.split("/")
  const basename = parts[parts.length - 1]!
  let declared: unknown
  try {
    const manifest = NodePath.join(root, "node_modules", ...packageName.split("/"), "package.json")
    declared = (JSON.parse(await Fs.readFile(manifest, "utf8")) as { readonly bin?: unknown }).bin
  } catch {
    return { name: basename }
  }
  if (typeof declared === "string") return { name: basename }
  if (typeof declared === "object" && declared !== null) {
    const names = Object.keys(declared)
    if (names.length === 1) return { name: names[0]! }
    if (names.includes(basename)) return { name: basename }
    if (names.length > 1) {
      return {
        problem: `package ${JSON.stringify(packageName)} exposes ${names.length} binaries (${names.join(", ")}); ` +
          "name one explicitly: S.NodeModule.Bin(package, bin)"
      }
    }
  }
  return { name: basename }
}

// This is invocation metadata, not cache identity: equivalent kind views can
// share a key, but a refresh must retain the view selected by each CI pass.
type PlannedKindNode = PackageNode & { readonly planningKind: Target.Kind | undefined }

interface PlanContext {
  readonly root: string
  readonly cacheDirectory: string
  readonly index: PackageIndexModule.PackageIndex
  readonly signal: AbortSignal | undefined
  readonly log: (line: string) => void
  readonly services: PlanningServices
  readonly flags: Readonly<Record<string, string>>
  readonly managerBinary: string | undefined
  /**
   * The package manager and runtime WORKSPACE.ts declares, filled into every
   * node whose rule names them; see {@link WorkspaceToolchain}.
   */
  readonly workspaceToolchain: WorkspaceToolchain.WorkspaceToolchain
  readonly planningKinds: ReadonlyMap<string, Target.Kind | undefined>
  readonly completedInstallations: ReadonlySet<string>
  readonly deferNodeModules?: boolean
  readonly tools: Map<string, ToolOutcome>
  /** One plan's byte reads only; every invocation allocates a fresh map. */
  readonly toolBytes: Map<string, Promise<string>>
  /** One plan's executable identities, by path and search path. */
  readonly executableIdentities: Map<string, Promise<unknown>>
  /** One plan's PATH lookups, by name and search path. */
  readonly pathLookups: Map<string, string | undefined>
  /** Only the syntax is shared. Resolve each name in the environment of the target that runs it. */
  readonly shellCommands: Map<string, ReadonlyArray<string>>
  /** One plan's host tools, by `PATH`. */
  readonly hostTools: Map<string, Promise<HostTools.HostTools>>
  readonly probes: Map<string, PackageTree.Probe>
  /**
   * Host facts the native planners (Docker, Foundry, Anvil, mise) share across
   * every target of this invocation; keyed by executable, arguments and
   * environment, so a target env override never aliases the workspace probe.
   */
  readonly hostProbes: HostProbes.HostProbes
  readonly nodes: Map<string, PackageNode>
  readonly privateLabels: ReturnType<typeof declarationLabels>
  readonly visiting: Set<Target.AnyTarget>
  readonly ambient: { readonly platform: NodeJS.Platform; readonly [key: string]: unknown }
  /**
   * The mode each selected root is planned under, by label. `mode` is genuine
   * key material and each mode is a distinct view, but the scheduler, the
   * reports, and the cache all key by label, so one invocation plans one node
   * per label. When a Diff or Generate target is both a check-mode dependency
   * (or gate) and a `--write` root in the same invocation, the root's mode is
   * authoritative: the single node runs and applies, which also satisfies the
   * dependent that wanted it green. Cross-invocation mode views stay on
   * distinct keys because each invocation plans the label in exactly one mode.
   */
  readonly rootModes: ReadonlyMap<string, Mode>
  /** The invoker's `--input name=value` payload values, decoded per agent node at plan time. */
  readonly inputs: Readonly<Record<string, string>>
  /** Host and Nix environment used to resolve tools and construct their execution plans. */
  readonly environment: Readonly<Record<string, string | undefined>>
  /** The workspace's resolved Nix environment, when it declares one; its PATH is `environment`'s. */
  readonly nixEnvironment: NixExec.ResolvedEnvironment | undefined
  /** Parsed import rows stay local. Graph digests may also be restored remotely. */
  rowStore: CacheStore | undefined
  store: CacheStore | undefined
  storeWarned: boolean
  /** The remote cache the plan-time store reads through, when one is declared. */
  readonly remoteCache: Workspace.RemoteCacheAccess | undefined
  /** File digests already read, by this plan, an earlier plan of the invocation, or the last invocation. */
  readonly digests: SafeFs.DigestIndex
  /** SDK trees measured by this plan. A null digest marks a tree that could not be keyed. */
  readonly sdkDigests: Map<string, string | null>
  /** Resolve each candidate node_modules directory once within this snapshot, including absent ancestors. */
  readonly installationPaths: Map<string, string | null>
  /** Installed dependency trees measured by this plan, by canonical directory; a failure is kept as its text. */
  readonly installedTrees: Map<string, InstalledTree.Identity | string>
  /** Installed-tree unit digests the last invocation read, answered while each unit's status is unchanged. */
  readonly installedMemory: InstalledTree.Remembered
  /** Package and declared tree input → its digested rows, for this plan or every plan of the invocation. */
  readonly treeInputs: TreeInputReads
  /** Directory reads every glob expansion of this plan, or of the invocation, shares. */
  readonly walks: Input.WalkCache
  /** ImportClosure label → canonical result digest (plan-time, memoized). */
  /** Expanded crate sets, memoized per `S.Cargo.AppSet` label. */
  readonly crateSets: Map<string, ReadonlyArray<CrateRow>>
  /** Successful Go package probes for this measurement of one workspace tree. */
  readonly goLists: NonNullable<GoExec.Context["lists"]>
  readonly closureDigests: Map<string, string>
  /** ImportClosure label → computed closure result (plan-time, memoized). */
  readonly closureResults: Map<string, Compose.ClosureResult>
  /** Bundler resolve label → resolved graph digest (plan-time, memoized). */
  readonly graphDigests: Map<string, string>
  /** Repo.Target declaration → child query result for this operation. */
  readonly repoResolutions: RepoResolution.Resolver
  /** Whether Repo.Target must ask the child CLI for its inert plan. */
  readonly childPlan: boolean
  /** Receives the child CLI's plan output, so it reaches the run's terminals. */
  readonly reporter: Reporter.Reporter
  /** Whether the parent invocation selected write mode. */
  readonly write: boolean
  /** The verb-effective target view, absent only for the bare-label form. */
  readonly kind: Target.Kind | undefined
  /** The durable approvals a `required` target is checked against; absent refuses it. */
  readonly approvals: TargetApprovals | undefined
}

/** Plan-time manifest reads use the same host operation under scoped fault layers.
 * @category services
 * @since 1.0.0
 */
export interface PlanningServices {
  readonly resolveNixEnvironment: (
    options: Parameters<typeof NixExec.resolveEnvironment>[0]
  ) => Effect.Effect<NixExec.ResolvedEnvironment, unknown>
  readonly readCrateManifest: (path: string) => Effect.Effect<string, unknown>
  /** What a plan reads the workspace and a tool's bytes through: the files a key digests and the directories a glob lists. */
  readonly io: SafeFs.Io
  /** Where `PATH` finds a program the plan names, or `undefined`. */
  readonly findOnPath: (name: string, environment: Readonly<Record<string, string | undefined>>) => string | undefined
}
/** Real plan-time host operations.
 * @category services
 * @since 1.0.0
 */
export const planningServicesLive: PlanningServices = {
  resolveNixEnvironment: (options) =>
    Effect.tryPromise({ try: () => NixExec.resolveEnvironment(options), catch: (cause) => cause }),
  readCrateManifest: (path) => Effect.promise(() => Fs.readFile(path, "utf8")),
  io: SafeFs.defaultIo,
  findOnPath: PackageTree.findOnPath
}
/** Invocation-local planning host services.
 * @category services
 * @since 1.0.0
 */
export const PlanningServices = Context.Reference<PlanningServices>(
  "@smthrs/build-cli/PackagePlanner/PlanningServices",
  {
    defaultValue: () => planningServicesLive
  }
)

/**
 * Parsing imports requires the source text and its digest even on a hit. Keep
 * these small rows local so a cold plan never waits for a network round trip
 * per module. Resolve results can avoid a compile and still use the remote tier.
 */
const planStore = async (context: PlanContext, slot: "rowStore" | "store"): Promise<CacheStore | undefined> => {
  if (context[slot] !== undefined) return context[slot]
  if (context.storeWarned) return undefined
  const remote = slot === "store" ? context.remoteCache : undefined
  try {
    context[slot] = await openCache({
      workspaceRoot: context.root,
      cacheDirectory: context.cacheDirectory,
      endpoint: remote?.enabled === false || remote?.peerScope !== undefined ? undefined : remote?.endpoint,
      readToken: remote?.readToken,
      writeToken: remote?.writeToken,
      publishNamespace: remote?.publishNamespace,
      warn: context.log
    })
    return context[slot]
  } catch (cause) {
    context.storeWarned = true
    context.log(`smthrs: plan-time cache unavailable: ${Diagnostic.describe(cause)}`)
    return undefined
  }
}

/**
 * The canonical digest of one closure result: files, packages, and issue
 * rows. Consumers of an ImportClosure key on it.
 *
 * @category keys
 * @since 0.1.0
 */
export const closureResultDigest = (result: Compose.ClosureResult): string =>
  sha256Hex(JSON.stringify({
    files: result.files,
    packages: result.packages,
    unresolved: result.unresolved,
    dynamic: result.dynamic
  }))

/** The implementation context payload accessors expect for one declaration. */
const contextOf = (metadata: Target.Metadata): Target.ImplementationContext => ({
  sourceFile: metadata.sourceFile,
  packageDirectory: metadata.sourceFile === undefined ? undefined : NodePath.dirname(metadata.sourceFile)
})

/**
 * Computes (memoized per label) the closure result of one ImportClosure
 * target. Runs the resolver at plan time: the result digest is what keys the
 * closure's consumers, so an edit to any file in the closure re-keys them
 * while an unrelated edit does not.
 */
const closureResultOf = async (
  context: PlanContext,
  label: string,
  entries: ReadonlyArray<Compose.AnchoredSource>
): Promise<Compose.ClosureResult> => {
  const known = context.closureResults.get(label)
  if (known !== undefined) return known
  const store = await planStore(context, "rowStore")
  const result = await Resolver.closureOfEntries(
    {
      workspaceRoot: context.root,
      cacheDirectory: context.cacheDirectory,
      cache: store
    },
    entries
  )
  context.closureResults.set(label, result)
  context.closureDigests.set(label, closureResultDigest(result))
  return result
}

/**
 * Cache-output shape one bundler resolve stores.
 *
 * @category internal
 * @since 1.0.0
 */
export interface StoredResolve {
  readonly kind: "bundler-resolve"
  readonly result: BundlerTarget.ResolveResult
}

/**
 * Validates the cached bundler graph before it contributes to a key.
 *
 * @category internal
 * @since 1.0.0
 */
export const decodeStoredResolve = (output: unknown): BundlerTarget.ResolveResult | undefined => {
  if (typeof output !== "object" || output === null) return undefined
  if ((output as { readonly kind?: unknown }).kind !== "bundler-resolve") return undefined
  const result = (output as { readonly result?: unknown }).result
  try {
    return Schema.decodeUnknownSync(BundlerTarget.ResolveResult)(result)
  } catch {
    return undefined
  }
}

/**
 * The scratch directory bundler children redirect resolve emit and caches into.
 *
 * @category internal
 * @since 1.0.0
 */
export const bundlerScratchDirectory = (root: string, cacheDirectory: string): string =>
  NodePath.join(root, ...cacheDirectory.split("/"), "bundler-scratch")

/**
 * Reads (memoized per label) the resolved graph digest of one bundler
 * resolve node from the cache, under the resolve node's own key. The digest
 * fills the `bundlerGraph` key input of every `Bundler.Rspack.build`
 * consumer, beside the graph dependency's own key.
 *
 * Plan time is cache-only: the resolve target's universe (relay artifacts
 * and other data producers) may not be materialized before execution, so a
 * plan-time compile could be wrong or fail on a cold tree. With no cached
 * result the build keys conservatively on the resolve target's own key and
 * the execution of the resolve node stores the result for the next
 * invocation.
 */
const graphDigestOf = async (
  context: PlanContext,
  resolveNode: PackageNode
): Promise<string | undefined> => {
  const known = context.graphDigests.get(resolveNode.label)
  if (known !== undefined) return known
  const store = await planStore(context, "store")
  const cached = store === undefined ? null : await store.get(resolveNode.keyPreview)
  if (cached !== null && cached.exitOk) {
    const result = decodeStoredResolve(cached.output)
    if (result !== undefined) {
      context.graphDigests.set(resolveNode.label, result.graphDigest)
      return result.graphDigest
    }
  }
  return undefined
}

const probeOnce = async (
  context: PlanContext,
  path: string,
  args: ReadonlyArray<string> = ["--version"]
): Promise<PackageTree.Probe> => {
  // A declared executable's version probe needs lookup capabilities, never
  // the CLI's credentials. Configuration lookup starts at the workspace just
  // as native target execution does.
  const names = new Set<string>(RuntimeService.lookupEnvironmentNames)
  const environment = Object.fromEntries(
    Object.entries(context.environment).filter(([name, value]) =>
      typeof value === "string" && names.has(context.ambient.platform === "win32" ? name.toUpperCase() : name)
    )
  )
  // A selected interpreter can probe both itself and a script launcher.
  // Share observations only for identical argv and effective lookup env;
  // unrelated target variables never reach the probe or affect its identity.
  const key = JSON.stringify([path, args, Object.entries(environment).sort(([a], [b]) => a.localeCompare(b))])
  const known = context.probes.get(key)
  if (known !== undefined) return known
  const probe = await PackageTree.probeVersion(path, { cwd: context.root, args, environment })
  context.probes.set(key, probe)
  return probe
}

/** Resolves and measures one declared JavaScript tool before native execution. */
const declaredJavaScriptTool = async (
  context: PlanContext,
  tag: string,
  declared: { readonly name: string; readonly executable: string; readonly version?: string | undefined }
): Promise<ToolOutcome> => {
  const executable = declared.executable
  const path = NodePath.isAbsolute(executable)
    ? executable
    : executable.includes(NodePath.sep) || executable.includes("/")
    ? NodePath.resolve(context.root, executable)
    : onPath(context, executable, context.environment)
  const identity = { tag, name: declared.name, requirement: declared.version ?? null, executable }
  if (path === undefined) {
    return {
      _tag: "refused",
      tool: {
        refusal: `workspace ${declared.name} executable ${JSON.stringify(executable)} is not present on PATH`,
        identity
      }
    }
  }
  const probe = await probeOnce(context, path)
  const measured = probe.output.trim()
  const measuredIdentity = { ...identity, path, probe }
  if (declared.version !== undefined) {
    if (
      probe.exitCode !== 0 ||
      !/^v?\d+(?:\.\d+)*(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?(?:\+[0-9A-Za-z][0-9A-Za-z.-]*)?$/.test(measured)
    ) {
      return {
        _tag: "refused",
        tool: {
          refusal: `cannot measure the declared ${declared.name} executable ${JSON.stringify(executable)}`,
          identity: measuredIdentity
        }
      }
    }
    const satisfies = RuntimeService.satisfies(declared.version, measured)
    if (satisfies !== true) {
      return {
        _tag: "refused",
        tool: {
          refusal: satisfies === "unsupported_requirement"
            ? `unsupported workspace ${declared.name} version requirement: ${declared.version}`
            : `workspace declares ${declared.name} ${declared.version}, but ${
              JSON.stringify(executable)
            } runs ${measured}`,
          identity: measuredIdentity
        }
      }
    }
  }
  return { _tag: "resolved", tool: { path, identity: measuredIdentity } }
}

/**
 * Each link from `path` to the file it resolves to, with its target text: a
 * run is given these links and the file, never the directories they sit in.
 */
const linkChain = (path: string): ReadonlyArray<{ readonly path: string; readonly target: string }> => {
  const links: Array<{ readonly path: string; readonly target: string }> = []
  // The file at the end exists: its bytes were read, so the chain has no loop.
  let current = path
  for (;;) {
    const target = (() => {
      try {
        return NodeFs.readlinkSync(current)
      } catch {
        return undefined
      }
    })()
    if (target === undefined) return links
    links.push({ path: current, target })
    current = NodePath.resolve(NodePath.dirname(current), target)
  }
}

/**
 * Identifies executable bytes and their interpreter chain for planning and revalidation.
 *
 * @category internal
 * @since 1.0.0
 */
export const binaryIdentity = (
  context: ExecutableContext,
  path: string,
  ancestors: ReadonlySet<string> = new Set()
): Promise<unknown> => {
  const identities = context.executableIdentities
  if (identities === undefined || ancestors.size > 0) return identifyExecutable(context, path, ancestors)
  const key = JSON.stringify([path, searchPathOf(context.environment)])
  let identity = identities.get(key)
  if (identity === undefined) {
    identity = identifyExecutable(context, path, ancestors)
    identities.set(key, identity)
  }
  return identity
}

/** What identifying an executable reads, and the per-plan answers it may reuse. */
interface ExecutableContext {
  readonly root: string
  readonly toolBytes: Map<string, Promise<string>>
  readonly environment: Readonly<Record<string, string | undefined>>
  /** One plan's executable identities, by path and search path. */
  readonly executableIdentities?: Map<string, Promise<unknown>> | undefined
  /** One plan's PATH lookups, by name and search path. */
  readonly pathLookups?: Map<string, string | undefined> | undefined
  /** Shared stat-keyed file digest index, avoiding re-hashing unchanged large tool binaries. */
  readonly digests?: SafeFs.DigestIndex | undefined
  /** The plan's host services; absent, the real host. */
  readonly services?: Pick<PlanningServices, "io" | "findOnPath"> | undefined
}

/** The variables a PATH lookup reads: `PATH` and `PATHEXT` in any case. */
const searchPathOf = (environment: Readonly<Record<string, string | undefined>>): ReadonlyArray<[string, string]> => {
  const entries: Array<[string, string]> = []
  for (const name of Object.keys(environment)) {
    if (!/^path(?:ext)?$/i.test(name)) continue
    const value = environment[name]
    if (value !== undefined) entries.push([name, value])
  }
  return entries.sort(([a], [b]) => a.localeCompare(b))
}

/**
 * `PackageTree.findOnPath`, answered once per plan for one name and search
 * path. Every target that spawns `node` asked the host again, statting each
 * `PATH` directory, about ten thousand times in one 4,500-target plan.
 */
const onPath = (
  context: Pick<ExecutableContext, "pathLookups" | "services">,
  name: string,
  environment: Readonly<Record<string, string | undefined>>
): string | undefined => {
  const find = context.services?.findOnPath ?? PackageTree.findOnPath
  const lookups = context.pathLookups
  if (lookups === undefined) return find(name, environment)
  const key = JSON.stringify([name, searchPathOf(environment)])
  if (lookups.has(key)) return lookups.get(key)
  const found = find(name, environment)
  lookups.set(key, found)
  return found
}

const identifyExecutable = async (
  context: ExecutableContext,
  path: string,
  ancestors: ReadonlySet<string>
): Promise<unknown> => {
  const io = context.services?.io ?? SafeFs.defaultIo
  const resolved = await io.realpath(path)
  if (ancestors.has(resolved)) throw new Error(`cyclic executable interpreter: ${path}`)
  let digest = context.toolBytes.get(resolved)
  if (digest === undefined) {
    digest = context.digests !== undefined && context.services?.io === undefined
      ? SafeFs.digestFile(resolved, { digests: context.digests, what: `executable ${resolved}` }).then((value) =>
        value ?? PackageTree.digestFileBytes(resolved)
      )
      : PackageTree.digestFileBytes(resolved)
    context.toolBytes.set(resolved, digest)
  }
  // Workspace installations stay relocatable; a host path selects a specific
  // installation, whose bytes can change without its version string changing.
  const portable = (file: string): string => {
    const relative = Path.containedRelative(context.root, file)
    return relative === undefined ? file : `${workspaceRootToken}/${posix(relative)}`
  }
  const interpreters: Array<unknown> = []
  // The kernel follows the shebang, and env then resolves its command on
  // PATH. Hashing only the script misses both executable dependencies.
  const handle = await io.open(resolved)
  let header: string
  try {
    const buffer = Buffer.alloc(4096)
    const bytesRead = await handle.read(buffer)
    header = buffer.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0]!
  } finally {
    await handle.close()
  }
  const shebang = /^#!\s*(\S+)(?:\s+(.*))?$/.exec(header)
  if (shebang !== null) {
    const interpreter = shebang[1]!
    const next = new Set([...ancestors, resolved])
    interpreters.push(await binaryIdentity(context, interpreter, next))
    if (NodePath.basename(interpreter) === "env") {
      const args = (shebang[2] ?? "").trim().replace(/^(?:-S\s+|--split-string=)/, "")
      const command = /^([A-Za-z0-9_./+-]+)(?:\s|$)/.exec(args)?.[1]
      if (command === undefined || command.startsWith("-") || command.includes("=")) {
        throw new Error(`cannot identify env shebang interpreter: ${path}`)
      }
      const selected = NodePath.isAbsolute(command) ? command : onPath(context, command, context.environment)
      if (selected === undefined) throw new Error(`shebang interpreter ${JSON.stringify(command)} is not on PATH`)
      interpreters.push(await binaryIdentity(context, selected, next))
    }
  }
  return {
    _tag: "Executable",
    source: portable(path),
    path: portable(resolved),
    digest: await digest,
    interpreters
  }
}

/** Both explicit Go references and Go rules identify the selected SDK, not just its launcher. */
const goIdentity = async (
  context: PlanContext,
  resolved: Extract<Awaited<ReturnType<typeof GoExec.resolveGo>>, { readonly ok: true }>
): Promise<unknown> => ({
  resolution: resolved.identity,
  executables: await Promise.all(resolved.executables.map((path) => binaryIdentity(context, path))),
  // `go build` compiles the standard library from `$GOROOT/src` and reads
  // `$GOROOT/go.env` and `$GOROOT/lib`, none of which sit beside the
  // executables above. The SDK is one installed tree, so name its root here
  // and let the confinement admit the whole of it. The launcher's own host
  // path already keys, so the root adds no new key variation.
  sdkRoot: { _tag: "ExecutableRoot", path: resolved.sdkRoot }
})

const moduleVersion = async (root: string, packageName: string): Promise<string | null> => {
  try {
    const manifest = NodePath.join(root, "node_modules", ...packageName.split("/"), "package.json")
    const parsed = JSON.parse(await Fs.readFile(manifest, "utf8")) as { readonly version?: unknown }
    return typeof parsed.version === "string" ? parsed.version : null
  } catch {
    return null
  }
}

/** Expands one `S.Cargo.AppSet` declaration to its member crates. */
const appSetCrates = async (
  context: PlanContext,
  target: Target.AnyTarget
): Promise<ReadonlyArray<CrateRow>> => {
  const label = labelOf(context, target)
  const known = context.crateSets.get(label)
  if (known !== undefined) return known
  const attrs = Target.metadata(target).attrs as Record<string, unknown>
  const packagePath = packagePathOf(context, target)
  const declared = attrs["manifests"]
  const globs = (Array.isArray(declared) ? declared : [declared]).filter(
    (entry): entry is Input.Glob =>
      typeof entry === "object" && entry !== null && (entry as { readonly _tag?: unknown })._tag === "Glob"
  )
  const paths = new Set<string>()
  for (const glob of globs) {
    for (
      const match of await Input.expandGlob(context.root, packagePath, glob, {
        cacheDirectory: context.cacheDirectory,
        signal: context.signal,
        io: context.services.io,
        walks: context.walks
      })
    ) paths.add(match)
  }
  const filter = Cargo.appSetFilter(attrs)
  const rows: Array<CrateRow> = []
  for (const manifest of [...paths].sort()) {
    let text: string
    try {
      text = await Effect.runPromise(
        context.services.readCrateManifest(NodePath.join(context.root, ...manifest.split("/")))
      )
    } catch {
      continue
    }
    const facts = Cargo.manifestFacts(text)
    if (filter !== undefined && !Cargo.metadataMatches(facts.metadata, filter)) continue
    rows.push({ manifest, name: facts.name, digest: Input.digestText(text) })
  }
  context.crateSets.set(label, rows)
  return rows
}

/** The target one file-algebra operand names. */
const operandTarget = (value: unknown): Target.AnyTarget | undefined => {
  if (Target.isTarget(value)) return value
  if (
    typeof value === "object" && value !== null &&
    (value as { readonly _tag?: unknown })._tag === "TargetFiles" &&
    Target.isTarget((value as { readonly target?: unknown }).target)
  ) return (value as { readonly target: Target.AnyTarget }).target
  return undefined
}

/**
 * Reduces one declared `crates` selector to its member crates, or names the
 * reason it cannot be reduced.
 *
 * `S.Files.difference` composes over crate sets the same way it composes over
 * file sets: the right set is subtracted from the left by manifest path.
 */
const crateSetOf = async (
  context: PlanContext,
  value: unknown
): Promise<ReadonlyArray<CrateRow> | string> => {
  const target = operandTarget(value)
  if (target !== undefined) {
    if (!Cargo.isAppSet(target)) {
      return `crates must name S.Cargo.AppSet targets; ${labelOf(context, target)} is ${Target.metadata(target).target}`
    }
    return appSetCrates(context, target)
  }
  if (
    typeof value === "object" && value !== null && (value as { readonly _tag?: unknown })._tag === "FilesDifference"
  ) {
    const difference = value as { readonly left: unknown; readonly right: unknown }
    const left = await crateSetOf(context, difference.left)
    if (typeof left === "string") return left
    const right = await crateSetOf(context, difference.right)
    if (typeof right === "string") return right
    const removed = new Set(right.map((row) => row.manifest))
    return left.filter((row) => !removed.has(row.manifest))
  }
  return "crates must be an S.Cargo.AppSet target, or an S.Files.difference of two of them"
}

/**
 * The `CARGO_HOME` one `S.Cargo.Fetch` declaration delivers, workspace
 * relative.
 *
 * The fetch resource's first declared output directory is where it puts what
 * it fetched, so pinning `CARGO_HOME` there is what makes `--offline` on every
 * dependent mean "read what the fetch delivered" rather than "read whatever
 * this host happens to have in ~/.cargo".
 */
const fetchCargoHome = (context: PlanContext, target: Target.AnyTarget): string | undefined => {
  const declared = attrMember(Target.metadata(target).attrs, "outDirs")
  if (!Array.isArray(declared)) return undefined
  const first = declared.find((entry): entry is string => typeof entry === "string")
  return first === undefined ? undefined : Input.resolvePath(packagePathOf(context, target), first)
}

/**
 * The placeholder a planned argv carries where the absolute workspace root
 * goes.
 *
 * A path built from the workspace root would otherwise be key material that
 * differs between two checkouts of the same tree, so the plan keeps the
 * workspace-relative form and the spawn substitutes the root.
 *
 * @category keys
 * @since 0.1.0
 */
export const workspaceRootToken = "{smthrs:root}"

const selectedEnvironment = new Set(["CI", "SDKROOT", "DEVELOPER_DIR", "SMITHERS_WORKSPACE_JJ_EXPORT_BINARY"])

/**
 * The executable one target used as a tool edge produces, workspace relative,
 * or the reason it produces none.
 *
 * A `Cargo.Build` with one `bins` entry, a `Shell.Build` with one `outFiles`
 * entry and no `outDirs`, or any target declaring a single `out` path produces
 * an addressable executable. Every other target refuses by name rather than
 * being guessed at.
 */
const targetExecutable = (
  context: PlanContext,
  target: Target.AnyTarget
): { readonly path: string } | { readonly problem: string } => {
  const metadata = Target.metadata(target)
  const label = labelOf(context, target)
  if (metadata.target === "Cargo.Build") {
    if (attrMember(metadata.attrs, "crates") !== undefined) {
      return {
        problem: `bin names ${label}, which uses a crate set; a tool edge requires a workspace or package selector`
      }
    }
    const paths = Cargo.binaries(metadata.attrs)
    if (paths.length !== 1) {
      return {
        problem: `bin names ${label}, which declares ${paths.length} binaries; a tool edge needs exactly one`
      }
    }
    // Cargo puts every member's binaries in the workspace target directory,
    // so the path is workspace relative, not package relative.
    return { path: paths[0]! }
  }
  if (metadata.target === "Shell.Build") {
    const outputs = RulePolicy.buildOutputs(metadata.attrs, packagePathOf(context, target))
    if (outputs.outFiles.length === 1 && outputs.outDirs.length === 0) {
      return { path: outputs.outFiles[0]! }
    }
    if (outputs.outFiles.length > 0 || outputs.outDirs.length > 0) {
      return {
        problem:
          `bin names ${label}, which declares ${outputs.outFiles.length} outFiles and ${outputs.outDirs.length} outDirs; a tool edge needs exactly one outFiles entry and no outDirs`
      }
    }
  }
  const out = attrMember(metadata.attrs, "out")
  if (typeof out === "string") return { path: Input.resolvePath(packagePathOf(context, target), out) }
  return { problem: `bin names ${label}, a ${metadata.target} target that declares no executable output` }
}

/** The declared files one `S.Cargo.Fetch` delivers, workspace relative. */
const fetchOutFiles = (context: PlanContext, target: Target.AnyTarget): ReadonlyArray<string> => {
  const declared = attrMember(Target.metadata(target).attrs, "outFiles")
  if (!Array.isArray(declared)) return []
  const packagePath = packagePathOf(context, target)
  return declared
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => Input.resolvePath(packagePath, entry))
}

const resolveTool = async (context: PlanContext, reference: Record<string, unknown>): Promise<ToolOutcome> => {
  const key = JSON.stringify(reference)
  const known = context.tools.get(key)
  if (known !== undefined) return known
  const tag = reference["_tag"]
  let outcome: ToolOutcome
  if (tag === "NodeModuleBin" && context.deferNodeModules === true) {
    // The install may change both the bin name and its bytes. Keep the
    // declaration inert until its dependency has a successful receipt.
    return {
      _tag: "resolved",
      tool: { path: Shell.toolToken(reference as never), identity: { ...reference, deferred: true } }
    }
  }
  if (tag === "NodeModuleBin") {
    const packageName = String(reference["package"])
    const resolvedBin = await binNameOf(
      context.root,
      packageName,
      typeof reference["bin"] === "string" ? reference["bin"] : undefined
    )
    if ("problem" in resolvedBin) {
      outcome = {
        _tag: "refused",
        tool: {
          refusal: resolvedBin.problem,
          identity: { tag: "NodeModuleBin", package: packageName, ambiguous: true }
        }
      }
      context.tools.set(key, outcome)
      return outcome
    }
    const bin = resolvedBin.name
    const path = NodePath.join(context.root, "node_modules", ".bin", bin)
    const version = await moduleVersion(context.root, packageName)
    const identity = { tag: "NodeModuleBin", package: packageName, bin, version }
    let executable = false
    try {
      await Fs.access(path, 1)
      executable = true
    } catch {
      executable = false
    }
    outcome = executable
      ? { _tag: "resolved", tool: { path, identity } }
      : {
        _tag: "refused",
        tool: {
          refusal: `node_modules binary not found: ${posix(NodePath.relative(context.root, path))} ` +
            `(from S.NodeModule.Bin(${JSON.stringify(packageName)}))`,
          identity: { ...identity, absent: true }
        }
      }
  } else if (tag === "HostBin") {
    const name = String(reference["name"])
    const variable = typeof reference["env"] === "string" ? reference["env"] : undefined
    const selected = variable === undefined ? undefined : context.environment[variable]
    let path: string | undefined
    let problem: string | undefined
    if (selected !== undefined && selected !== "") {
      // The variable selects the binary exactly as the tool's own callers do;
      // PATH is never a fallback for a path that does not execute.
      if (!NodePath.isAbsolute(selected)) problem = `${variable} must name an absolute path to ${JSON.stringify(name)}`
      else if (!Exec.isExecutableFile(selected)) {
        problem = `${variable} names ${JSON.stringify(selected)}, which is not an executable file`
      } else path = selected
    } else {
      path = onPath(context, name, context.environment)
      if (path === undefined) {
        problem = `host binary ${JSON.stringify(name)} is declared in S.Host({ bins }) but is not present on PATH` +
          (variable === undefined ? "" : ` and ${variable} is unset`)
      }
    }
    if (path === undefined) {
      outcome = {
        _tag: "refused",
        tool: {
          refusal: problem!,
          identity: { tag: "HostBin", name, absent: true }
        }
      }
    } else {
      let probe = await probeOnce(context, path)
      if (probe.exitCode !== 0) {
        // Tools such as `zig` and `go` report their version through a `version`
        // subcommand and exit non-zero on `--version` with a version-free usage
        // message that would otherwise collide across tool versions in the cache key.
        const subcommand = await probeOnce(context, path, ["version"])
        if (subcommand.exitCode === 0 && subcommand.output.trim() !== "") {
          probe = subcommand
        }
      }
      outcome = {
        _tag: "resolved",
        tool: {
          path,
          identity: { tag: "HostBin", name, path, probe: { exitCode: probe.exitCode, output: probe.output } }
        }
      }
    }
  } else if (tag === "PackageManagerBin") {
    const manager = context.workspaceToolchain.packageManager
    const name = manager?.executable ?? context.managerBinary
    if (name === undefined) {
      outcome = {
        _tag: "refused",
        tool: {
          refusal: "workspace declares no Node package manager; S.PackageManager.bin is unavailable",
          identity: { tag: "PackageManagerBin", absent: true }
        }
      }
      context.tools.set(key, outcome)
      return outcome
    }
    outcome = await declaredJavaScriptTool(context, "PackageManagerBin", {
      name: manager?.name ?? name,
      executable: name,
      version: manager?.version
    })
    if (manager !== undefined && outcome._tag === "resolved") {
      const runtime = await declaredJavaScriptTool(context, "RuntimeBin", manager.runtime)
      outcome = runtime._tag === "refused" ? runtime : {
        _tag: "resolved",
        tool: { path: outcome.tool.path, identity: { manager: outcome.tool.identity, runtime: runtime.tool.identity } }
      }
    }
  } else if (tag === "GoBin" || tag === "GoRun") {
    const resolved = await GoExec.resolveGo({
      root: context.root,
      packagePath: "",
      cacheDirectory: context.cacheDirectory,
      workspace: context.index.workspace,
      environment: context.environment
    })
    outcome = resolved.ok
      ? {
        _tag: "resolved",
        tool: {
          path: resolved.path,
          identity: {
            ...await goIdentity(context, resolved) as object,
            ...(tag === "GoRun" ? { spec: reference["spec"] } : {})
          }
        }
      }
      : { _tag: "refused", tool: { refusal: resolved.refusal, identity: resolved.identity } }
  } else if (tag === "NixBin") {
    const resolved = await GoExec.resolveNix(String(reference["name"]), {
      signal: context.signal,
      root: context.root,
      packagePath: "",
      workspace: context.index.workspace,
      environment: context.environment,
      nix: context.nixEnvironment
    })
    outcome = resolved.ok
      ? { _tag: "resolved", tool: { path: resolved.path, identity: resolved.identity } }
      : { _tag: "refused", tool: { refusal: resolved.refusal, identity: resolved.identity } }
  } else if (tag === "RuntimeBin") {
    const runtime = context.workspaceToolchain.runtime
    outcome = runtime === undefined
      ? {
        _tag: "refused",
        tool: {
          refusal: "workspace declares no JavaScript runtime; S.Runtime.bin is unavailable",
          identity: { tag: "RuntimeBin", absent: true }
        }
      }
      : await declaredJavaScriptTool(context, "RuntimeBin", runtime)
  } else if (tag === "CargoBin") {
    // Cargo comes from the workspace toolchain layer, never from a guess: a
    // workspace that declares no layer refuses every cargo target by name.
    const layer = WorkspaceDeclaration.rustToolchain(context.index.workspace)
    if (layer === undefined) {
      outcome = {
        _tag: "refused",
        tool: {
          refusal: "the workspace declares no Rust toolchain layer; " +
            "add toolchains: [S.Rust.Toolchain({ ... })] to WORKSPACE.ts",
          identity: { tag: "CargoBin", absent: true }
        }
      }
    } else {
      const name = layer.cargo
      const path = NodePath.isAbsolute(name) ? name : context.services.findOnPath(name, context.environment)
      if (path === undefined) {
        outcome = {
          _tag: "refused",
          tool: {
            refusal: `the workspace toolchain's cargo executable ${JSON.stringify(name)} is not present on PATH`,
            identity: { tag: "CargoBin", cargo: name, absent: true }
          }
        }
      } else {
        const probe = await probeOnce(context, path)
        const rustup = NodePath.isAbsolute(layer.rustup)
          ? layer.rustup
          : onPath(context, layer.rustup, context.environment)
        const components: Array<unknown> = []
        if (rustup !== undefined) {
          components.push(await binaryIdentity(context, rustup))
          // Cargo is commonly a hard link to the rustup proxy. The proxy's
          // bytes and version do not identify the selected compiler tools.
          const channel = context.environment["RUSTUP_TOOLCHAIN"] ?? layer.channel
          for (const name of ["cargo", "rustc", "cargo-clippy", "clippy-driver", "cargo-fmt", "rustfmt"]) {
            const selected = await PackageTree.probeVersion(rustup, {
              cwd: context.root,
              args: ["which", ...(channel === undefined ? [] : ["--toolchain", channel]), name],
              // `rustup which` can install a missing channel. Planning must
              // only inspect it: an install changes the identity between
              // probes and can leave the first cached result under a stale key.
              environment: { ...context.environment, RUSTUP_AUTO_INSTALL: "0" }
            })
            const selectedPath = selected.output.trim()
            if (selected.exitCode === 0 && NodePath.isAbsolute(selectedPath) && NodeFs.existsSync(selectedPath)) {
              components.push({ name, binary: await binaryIdentity(context, selectedPath) })
            } else {
              // Optional components may be uninstalled. Their absence is key
              // material; Cargo reports a missing required component on use.
              components.push({ name, absent: true })
            }
          }
        }
        // Without rustup this is a standalone Cargo installation. Its own
        // executable is hashed below; no rustup-selected SDK exists to key.
        outcome = {
          _tag: "resolved",
          tool: {
            path,
            identity: {
              tag: "CargoBin",
              toolchain: RustToolchain.toolchainIdentity(layer),
              components,
              path,
              probe: { exitCode: probe.exitCode, output: probe.output }
            }
          }
        }
      }
    }
  } else if (tag === "RuntimeNpx") {
    const runtime = await resolveTool(context, { _tag: "RuntimeBin" })
    const spec = String(reference["spec"])
    if (runtime._tag === "refused") {
      outcome = runtime
    } else if (context.workspaceToolchain.runtime?.name === "bun") {
      outcome = {
        _tag: "resolved",
        tool: {
          path: runtime.tool.path,
          args: ["x", "--bun", spec],
          identity: { tag: "RuntimeNpx", spec, runtime: runtime.tool.identity }
        }
      }
    } else {
      const path = onPath(context, "npx", context.environment)
      if (path === undefined) {
        outcome = {
          _tag: "refused",
          tool: {
            refusal: "npx is not present on PATH",
            identity: { tag: "RuntimeNpx", spec: reference["spec"], absent: true }
          }
        }
      } else {
        // Run npm's JavaScript launcher with the selected Node, instead of
        // allowing its shebang to silently select another interpreter.
        const script = await Fs.realpath(path)
        if (/\.(?:cmd|bat)$/i.test(script)) {
          outcome = {
            _tag: "refused",
            tool: {
              refusal: "Runtime.npx under Node requires the JavaScript npx launcher on PATH, not a batch shim",
              identity: { tag: "RuntimeNpx", spec, path: script }
            }
          }
        } else {
          const relative = Path.containedRelative(context.root, script)
          const portable = relative === undefined ? script : `${workspaceRootToken}/${posix(relative)}`
          // The launcher can remain byte-identical across npm releases while
          // its imported implementation changes. Keep its reported version in
          // identity, measured by the same Node that will execute the command.
          const probe = await probeOnce(context, runtime.tool.path, [script, "--version"])
          outcome = {
            _tag: "resolved",
            tool: {
              path: runtime.tool.path,
              args: [script, spec],
              identity: {
                tag: "RuntimeNpx",
                spec,
                runtime: runtime.tool.identity,
                probe,
                // The launcher is script input to the measured interpreter;
                // its original shebang is intentionally not executed.
                launcher: {
                  _tag: "Executable",
                  source: portable,
                  path: portable,
                  digest: await Input.digestFile(script, {
                    signal: context.signal,
                    io: context.services.io,
                    digests: context.digests
                  }),
                  interpreters: []
                }
              }
            }
          }
        }
      }
    }
  } else if (tag === "MiseBin") {
    const resolved = await FoundryExec.resolveMiseBin(
      context.root,
      context.index.workspace,
      String(reference["name"]),
      context.environment,
      context.hostProbes
    )
    outcome = resolved.ok
      ? { _tag: "resolved", tool: { path: resolved.path, identity: resolved.identity } }
      : { _tag: "refused", tool: { refusal: resolved.refusal, identity: resolved.identity } }
  } else {
    outcome = {
      _tag: "refused",
      tool: { refusal: `unknown tool reference: ${key}`, identity: { tag: "unknown", key } }
    }
  }
  if (outcome._tag === "resolved") {
    outcome = {
      _tag: "resolved",
      tool: {
        ...outcome.tool,
        identity: { resolution: outcome.tool.identity, binary: await binaryIdentity(context, outcome.tool.path) }
      }
    }
  }
  context.tools.set(key, outcome)
  return outcome
}

const resolveBun = async (context: PlanContext): Promise<ToolOutcome> => {
  const key = "{bun}"
  const known = context.tools.get(key)
  if (known !== undefined) return known
  const path = onPath(context, "bun", context.environment)
  let outcome: ToolOutcome
  if (path === undefined) {
    outcome = {
      _tag: "refused",
      tool: {
        refusal: "bun is required for bun: templates but is not present on PATH",
        identity: { tag: "Bun", absent: true }
      }
    }
  } else {
    const probe = await probeOnce(context, path)
    outcome = {
      _tag: "resolved",
      tool: { path, identity: { tag: "Bun", path, probe: { exitCode: probe.exitCode, output: probe.output } } }
    }
  }
  context.tools.set(key, outcome)
  return outcome
}

const packagePathOf = (context: Pick<PlanContext, "root" | "index">, target: Target.AnyTarget): string => {
  const source = Target.metadata(target).sourceFile
  if (source !== undefined) {
    const relative = Path.containedRelative(context.root, NodePath.dirname(source))
    if (relative === "") return ""
    if (relative !== undefined) return posix(relative)
  }
  return context.index.ownerOf(target) ?? ""
}

// Planning reaches a target only through a listed row's base or verb-view
// dependencies, and declarationLabels positions every one of those.
const labelOf = (context: PlanContext, target: Target.AnyTarget): string =>
  context.index.labelOf(target) ?? context.privateLabels.get(target)!

/** The tree inputs a plan reads once: everything declared but a git diff. */
type TreeInput = Exclude<Input.Declared, Input.GitDiff>

/** The file rows one declared tree input names, resolved against its package. */
const treeInputFiles = async (
  context: PlanContext,
  packagePath: string,
  declaration: TreeInput
): Promise<ReadonlyArray<Input.FileDigest>> => {
  if (declaration._tag === "File") {
    const path = Input.resolvePath(packagePath, declaration.path)
    const absolute = NodePath.join(context.root, path)
    const digest = await Input.digestFile(absolute, {
      workspaceRoot: context.root,
      signal: context.signal,
      io: context.services.io,
      digests: context.digests
    }).catch(async (cause: unknown) => {
      // A file() naming a link to a directory is a link the author meant to
      // declare: say which constructor declares it, not only what it is not.
      // Two guards, not `linked && await ...`: V8 gives the statement after
      // that expression the right operand's count, so coverage misread the guard.
      if (!await Fs.lstat(absolute).then((stats) => stats.isSymbolicLink(), () => false)) throw cause
      if (!await Fs.stat(absolute).then((stats) => stats.isDirectory(), () => false)) throw cause
      throw new PackageError(
        "link_input_refused",
        `S.file(${JSON.stringify(declaration.path)}): ${path} is a symbolic link to a directory; ` +
          `declare the link itself with S.link(${JSON.stringify(declaration.path)})`,
        { path, cause }
      )
    })
    return [{ path, digest }]
  }
  if (declaration._tag === "Link") {
    const path = Input.resolvePath(packagePath, declaration.path)
    return [
      await linkInput(() => Input.digestLink(context.root, path, { signal: context.signal, io: context.services.io }))
    ]
  }
  if (declaration._tag === "NodeModules") {
    // The install's identity is its manifest and every lockfile beside it.
    // The installed files are not hashed, and an install with no identity is
    // refused here: granting its tree would be an unkeyed read.
    const paths = Input.nodeModulesPaths(packagePath, declaration)
    const rows: Array<Input.FileDigest> = []
    for (const path of [paths.manifest, ...paths.lockfiles]) {
      const digest = await Input.digestFile(NodePath.join(context.root, path), {
        workspaceRoot: context.root,
        signal: context.signal,
        io: context.services.io,
        digests: context.digests
      })
      if (digest !== undefined) rows.push({ path, digest })
    }
    const where = paths.directory === "" ? "the workspace root" : paths.directory
    if (!rows.some((row) => row.path === paths.manifest)) {
      throw new PackageError(
        "install_identity_missing",
        `S.nodeModules(${JSON.stringify(declaration.path)}): ${where} has no package.json`,
        { path: paths.manifest }
      )
    }
    if (rows.length === 1) {
      throw new PackageError(
        "install_identity_missing",
        `S.nodeModules(${JSON.stringify(declaration.path)}): ${where} has no lockfile ` +
          `(${Input.nodeModulesLockfiles.join(", ")}), so its install has no identity to key`,
        { path: paths.directory === "" ? "." : paths.directory }
      )
    }
    return rows
  }
  const matches = declaration._tag === "Glob"
    ? await linkInput(() =>
      Input.expandGlob(context.root, packagePath, declaration, {
        cacheDirectory: context.cacheDirectory,
        repositoryBoundaries: Object.values(context.index.workspace.repos ?? {}).map((repo) => repo.path),
        links: true,
        signal: context.signal,
        io: context.services.io,
        walks: context.walks
      })
    )
    : await Input.expandPnpmWorkspace(context.root, packagePath, declaration, {
      cacheDirectory: context.cacheDirectory,
      signal: context.signal,
      io: context.services.io
    })
  return linkInput(() =>
    Input.digestFiles(context.root, matches, {
      signal: context.signal,
      io: context.services.io,
      digests: context.digests
    })
  )
}

/** Reports a refused link input as the planner's own error, naming the link. */
const linkInput = async <A>(measure: () => Promise<A>): Promise<A> => {
  try {
    return await measure()
  } catch (cause) {
    if (cause instanceof Input.LinkRefused) {
      throw new PackageError("link_input_refused", cause.message, { path: cause.path, cause })
    }
    throw cause
  }
}

/**
 * Expands and digests one target's declared inputs against its package.
 *
 * One plan reads each distinct tree input once, whichever targets declare it.
 * A walk's cost follows the glob's static prefix, not what it matches: 3,200
 * targets declaring `cases/*.mjs` walked all 3,200 case directories each, for
 * 56 minutes of a one-minute plan. Planning finishes before any target runs,
 * so every target of a plan also keys the same bytes for a shared input.
 */
/** Analyze a shared input set once per plan. Never retain source bytes or environment values. */
const heldNames = new WeakMap<PlanContext, Map<string, Promise<ReadonlySet<string>>>>()

/** A confined test can only use variables referenced by its command and declared inputs.
 * A dependency, symlink or unconfined command can expose other code. Keep every value then.
 */
const unusedGiven = async (
  context: PlanContext,
  given: ReturnType<typeof Shell.givenEnv>,
  command: string,
  confined: boolean,
  declared: ReadonlyArray<Workspace.ExpandedInput>
): Promise<ReadonlyArray<string>> => {
  if (!confined) return []
  const paths = new Set<string>()
  for (const input of declared) {
    for (const file of input.files) {
      if (file.link !== undefined) return []
      paths.add(file.path)
    }
  }
  const { env, names } = given
  const memo = heldNames.get(context) ?? new Map<string, Promise<ReadonlySet<string>>>()
  heldNames.set(context, memo)
  const key = JSON.stringify([names, ...paths])
  const inspect = async () => {
    const code = EnvironmentReads.collect(names)
    const found = new Set<string>()
    const held = ObservedReads.heldNames(names)
    for (const path of paths) {
      const data = await Fs.readFile(NodePath.join(context.root, ...path.split("/")))
      if (EnvironmentReads.isSource(path)) code.source(path, data)
      else for (const name of held(data.toString("latin1"))) found.add(name)
    }
    for (const name of code.finish()) found.add(name)
    return found
  }
  const pending = memo.get(key) ?? inspect()
  memo.set(key, pending)
  const found = await pending
  const named = EnvironmentReads.commandNames(command)
  const used = (name: string) => found.has(name) || named.has(name)
  // An additional alias (such as the event file) can expose every value.
  return names.slice(env.length).some(used) ? [] : env.filter((name) => !used(name))
}

const expandInputs = async (
  context: PlanContext,
  packagePath: string,
  declarations: ReadonlyArray<Input.Declared>,
  label: string
): Promise<ReadonlyArray<Workspace.ExpandedInput>> => {
  const expanded: Array<Workspace.ExpandedInput> = []
  for (const declaration of declarations) {
    if (declaration._tag === "GitDiff") {
      expanded.push(await expandGitDiff(context, declaration, label))
      continue
    }
    const key = JSON.stringify([packagePath, declaration])
    let rows = context.treeInputs.get(key)
    if (rows === undefined) {
      rows = treeInputFiles(context, packagePath, declaration).then((files) => ({
        files: frozenRows(files),
        digest: Input.digestText(JSON.stringify(files))
      }))
      context.treeInputs.set(key, rows)
    }
    expanded.push({ declaration, ...(await rows) })
  }
  return expanded
}

/**
 * Freezes one expansion's rows. Every target that declares the input shares
 * them, and `Planner.keyOf` reuses the encoding of frozen values, so the rows
 * must not change after the first key is taken.
 */
const frozenRows = (files: ReadonlyArray<Input.FileDigest>): ReadonlyArray<Input.FileDigest> => {
  for (const row of files) Object.freeze(row)
  return Object.freeze(files)
}

/** One `git diff --name-status -z` row. */
interface DiffEntry {
  readonly status: string
  readonly path: string
}

/** Decodes Git's NUL-delimited diff rows, ignoring incomplete records.
 * @category internal
 * @since 1.0.0
 */
export const parseNameStatusZ = (raw: string): Array<DiffEntry> => {
  const parts = raw.split("\0")
  const entries: Array<DiffEntry> = []
  for (let index = 0; index < parts.length; index += 1) {
    const status = parts[index]!
    if (status === "") continue
    // Rename/copy rows carry two paths; the post-image is the second one.
    if (status.startsWith("R") || status.startsWith("C")) {
      const post = parts[index + 2]
      if (post !== undefined && post !== "") entries.push({ status, path: post })
      index += 2
      continue
    }
    const path = parts[index + 1]
    if (path !== undefined && path !== "") entries.push({ status, path })
    index += 1
  }
  return entries
}

/**
 * Expands one declared git diff to key material: the filtered file digests
 * plus the filtered patch bytes. `paths` narrows by glob; `added` narrows to
 * added files matching its globs; `addedLines` contributes its source text
 * (the patch already carries the lines).
 */
const expandGitDiff = async (
  context: PlanContext,
  declaration: Extract<Input.Declared, { readonly _tag: "GitDiff" }>,
  label: string
): Promise<Workspace.ExpandedInput> => {
  const base = Input.validateGitBase(declaration.base)
  const raw = await PackageTree.runGit(context.root, [
    "diff",
    "--name-status",
    "-z",
    "--end-of-options",
    base,
    "--"
  ])
  const entries = parseNameStatusZ(raw)
  const matchesAny = (path: string, patterns: ReadonlyArray<string>): boolean =>
    patterns.some((pattern) => minimatch(path, pattern, { dot: true }))
  const selected = entries.filter((entry) => {
    if (declaration.paths !== undefined && !matchesAny(entry.path, declaration.paths)) return false
    if (declaration.added !== undefined) {
      if (!entry.status.startsWith("A")) return false
      if (!matchesAny(entry.path, declaration.added)) return false
    }
    return true
  })
  const paths = selected.map((entry) => entry.path).sort()
  const files = await Input.digestFiles(context.root, paths, {
    signal: context.signal,
    io: context.services.io,
    digests: context.digests
  })
  const patches: Array<string> = []
  let patchBytes = 0
  for (const batch of gitPathspecBatches(paths)) {
    const part = await PackageTree.runGit(context.root, ["diff", "--binary", "--end-of-options", base, "--", ...batch])
    patchBytes += Buffer.byteLength(part, "utf8")
    // Bound the aggregate patch independently of Git's streaming capture.
    if (patchBytes > 256 * 1024 * 1024) throw new Error(`gitDiff patch for ${label} exceeds 256 MiB; narrow paths`)
    patches.push(part)
  }
  const patch = patches.join("")
  return {
    declaration,
    files: frozenRows(files),
    digest: Input.digestText(JSON.stringify({ patch, files, addedLines: declaration.addedLines ?? null }))
  }
}

/**
 * The non-glob directory prefix of one write-set pattern.
 *
 * @category internal
 * @since 1.0.0
 */
export const staticPrefixOf = (pattern: string): string => {
  const segments = pattern.split("/")
  const kept: Array<string> = []
  for (const segment of segments) {
    if (/[*?{}[\]!]/.test(segment)) break
    kept.push(segment)
  }
  return kept.join("/")
}

/** Install producers in the execution closure of these dependencies.
 * @category internal
 * @since 1.0.0
 */
export const installationDependencies = (
  dependencies: ReadonlyArray<string>,
  nodes: ReadonlyMap<string, PackageNode>
): ReadonlyArray<string> => {
  const seen = new Set<string>()
  const installs: Array<string> = []
  const pending = [...dependencies]
  while (pending.length > 0) {
    const label = pending.pop()!
    if (seen.has(label)) continue
    seen.add(label)
    const node = nodes.get(label)
    if (node === undefined) continue
    if (node.rule === "Install") installs.push(label)
    pending.push(...node.dependencies)
  }
  return installs.sort()
}

interface VisitOptions {
  readonly mode: Mode
  readonly skipVitestUnits?: boolean | undefined
  readonly settledVitestUnits?: ReadonlyMap<string, PackageNode> | undefined
}

const visit = async (
  context: PlanContext,
  target: Target.AnyTarget,
  options: VisitOptions
): Promise<PackageNode> => {
  const label = labelOf(context, target)
  const known = context.nodes.get(label)
  if (known !== undefined) return known
  if (context.visiting.has(target)) throw new Error(`target dependency cycle reaches ${label}`)
  context.visiting.add(target)
  const metadata = Target.metadata(target)
  const rule = metadata.target
  const packagePath = packagePathOf(context, target)
  const kind = context.planningKinds.has(label) ? context.planningKinds.get(label) : context.kind
  if (kind !== undefined && metadata.verbGate !== undefined && !metadata.verbGate.includes(kind)) {
    const allowed = metadata.verbGate.length === 0 ? "no verbs" : metadata.verbGate.join(", ")
    throw new Error(`target ${label} is gated to ${allowed} and cannot be included in the ${kind} verb`)
  }
  const view: Target.KindView = kind === undefined
    ? {
      attrs: metadata.attrs,
      dependencies: metadata.dependencies,
      dependencySelectors: metadata.dependencySelectors,
      inputs: metadata.inputs,
      cacheable: metadata.cacheable,
      outputs: metadata.outputs
    }
    : metadata.forKind(kind)
  // The workspace declares its package manager and its runtime once; a rule
  // that names them in `workspaceAttrs` gets them here rather than from a
  // PACKAGE.ts restating them. Filled before the key material is built, so the
  // tool identity is still keyed, and before the body runs, so the rule's own
  // argv builder is unchanged.
  const plannedMode = context.rootModes.get(label) ?? options.mode
  const attrs = withDprintPlugins(
    context,
    rule,
    inputPackage(metadata, packagePath),
    await withTargetIndex(
      context,
      rule,
      withFactory(
        rule,
        withPlannedMode(
          rule,
          WorkspaceToolchain.fill(metadata.workspaceAttrs, view.attrs, context.workspaceToolchain),
          plannedMode
        ),
        context.index.factory
      )
    )
  )

  // Dependencies: always visited for key material; the execution edges are a
  // per-rule subset decided below.
  const depKeys = new Map<Target.AnyTarget, string>()
  const dependencyRows: Array<{ readonly label: string; readonly key: string }> = []
  const depLabels = new Map<Target.AnyTarget, string>()
  let graphResolveNode: PackageNode | undefined
  // Compiler rules (`Typecheck` without build/incremental mode, `DtsBuild(tsc)`,
  // and non-bundling `TsBuild(tsc)`) key pure `declarationDeps` on the
  // producer's closed declaration unit at execution time. When `declarationDeps`
  // is explicitly declared (including `[]` as opt-out), only those targets use
  // declaration cutoff; when omitted, eligible `deps` producers are narrowed
  // automatically after input expansion via `TsDeclarationEligibility`, failing
  // closed to full runtime keys on any unproven or unclosed boundary.
  const toolName = attrMember(attrMember(attrs, "tool"), "name")
  const acceptsDeclarationDeps =
    (rule === "Typecheck" && attrMember(attrs, "buildMode") === false && attrMember(attrs, "incremental") === false) ||
    ((rule === "DtsBuild" || rule === "TsBuild") && toolName === "tsc")
  const nonDeclarationDepTargets = new Set<Target.AnyTarget>()
  const nonDepAttrTargets = new Set<Target.AnyTarget>()
  if (typeof attrs === "object" && attrs !== null && !Array.isArray(attrs)) {
    for (const [attrKey, attrValue] of Object.entries(attrs as Record<string, unknown>)) {
      if (attrKey === "declarationDeps") continue
      for (const candidate of collectTargets(attrValue)) {
        nonDeclarationDepTargets.add(candidate)
        if (attrKey !== "deps") nonDepAttrTargets.add(candidate)
      }
    }
  }
  const directDependencies: Array<Target.AnyTarget> = [...view.dependencies]
  for (const selector of view.dependencySelectors) {
    const matches = context.index.resolve(selector.pattern).filter((row) => row.key === selector.target)
    if (matches.length === 0) {
      throw new Error(`target ${label} dependency selector ${selector.pattern}:${selector.target} matched no targets`)
    }
    for (const match of matches) {
      nonDeclarationDepTargets.add(match.target)
      nonDepAttrTargets.add(match.target)
      directDependencies.push(match.target)
    }
  }
  const rawDeclDeps = attrMember(attrs, "declarationDeps")
  const declarationDepTargets = new Set<Target.AnyTarget>()
  if (acceptsDeclarationDeps) {
    if (Array.isArray(rawDeclDeps)) {
      for (const candidate of rawDeclDeps) {
        if (Target.isTarget(candidate) && !nonDeclarationDepTargets.has(candidate)) {
          declarationDepTargets.add(candidate)
        }
      }
    }
  }
  const declarationDepNodes = new Map<string, PackageNode>()
  const plannedByTarget = new Map<Target.AnyTarget, PackageNode>()
  const dependencyRowIndex = new Map<string, number>()
  for (const dependency of [...new Set(directDependencies)]) {
    const depMetadata = Target.metadata(dependency)
    const depRule = depMetadata.target
    const depMode: Mode = (RulePolicy.of(depRule).check === true) ? "check" : "execute"
    const planned = await visit(context, dependency, {
      mode: depMode,
      ...(options.skipVitestUnits === true ? { skipVitestUnits: true } : {})
    })
    plannedByTarget.set(dependency, planned)
    // Regular dependencies ALWAYS inherit full transitive runtime keys so
    // downstream runtime consumers never lose dependency propagation across an
    // intermediate declaration-cutoff build.
    let depKey = planned.runtimeKeyPreview ?? planned.keyPreview
    const depToolName = attrMember(attrMember(depMetadata.attrs, "tool"), "name")
    if (
      declarationDepTargets.has(dependency) &&
      (depRule === "DtsBuild" || depRule === "TsBuild") &&
      depToolName === "tsc" &&
      planned.refusal === undefined
    ) {
      declarationDepNodes.set(planned.label, planned)
      depKey = declarationDepSentinel(planned.label)
    }
    // An ImportClosure dependency keys its consumer on the RESOLVED closure
    // (the sorted path+digest set), not on the closure declaration: editing a
    // file inside the closure re-keys the consumer, editing an unrelated file
    // does not. The closure itself carries no such key (it is not cacheable).
    if (depRule === "ImportClosure" && rule !== "Clean" && planned.refusal === undefined) {
      const result = await closureResultOf(
        context,
        planned.label,
        (planned.lane as Extract<NonNullable<PackageNode["lane"]>, { readonly kind: "closure" }>).entries
      )
      depKey = `import-closure:${closureResultDigest(result)}`
    }
    // A bundler build keys on its resolve target's key AND that target's
    // RESOLVED graph digest. The digest is known only once the resolve node
    // has settled, so the key material carries a sentinel in `bundlerGraph`;
    // execution substitutes the digest, and the plan-time preview substitutes
    // it when the cache already holds one (the resolve node's own key
    // otherwise).
    // A `Cargo.Fetch` dependency keys its consumers on the lockfile it
    // delivered, not on the fetch declaration: relocking re-keys every offline
    // dependent, and a fetch that produced the same lockfile does not. The
    // vendored registry is deliberately not digested — it is the opaque half of
    // the resource, and the lockfile is what fixes what it contains.
    // The cargo home is the other half of what a dependent consumes: an
    // `--offline` run reads the registry the fetch delivered, so a fetch that
    // delivers to a different directory must re-key every dependent. Without
    // it a fetch that declares no `outFiles` would contribute a constant.
    if (depRule === "Cargo.Fetch" && rule !== "Clean" && planned.refusal === undefined) {
      const delivered = await Input.digestFiles(context.root, [...fetchOutFiles(context, dependency)], {
        signal: context.signal,
        io: context.services.io,
        digests: context.digests
      })
      const home = fetchCargoHome(context, dependency) ?? null
      depKey = `cargo-fetch:${Input.digestText(JSON.stringify({ home, delivered }))}`
    }
    if (rule === "Bundler.Rspack.build" && depRule === "Bundler.Rspack.resolve" && planned.refusal === undefined) {
      graphResolveNode = planned
    }
    depKeys.set(dependency, depKey)
    depLabels.set(dependency, planned.label)
    dependencyRowIndex.set(planned.label, dependencyRows.length)
    dependencyRows.push({ label: planned.label, key: depKey })
  }

  const declaredInputs = await expandInputs(context, inputPackage(metadata, packagePath), view.inputs, label)
  const inputDigests = new Map<Input.Declared, string>()
  for (const expanded of declaredInputs) inputDigests.set(expanded.declaration, expanded.digest)
  if (acceptsDeclarationDeps && rawDeclDeps === undefined) {
    const candidateDeps: Array<TsDeclarationEligibility.AutoDeclarationCandidate<Target.AnyTarget>> = [
      ...new Set(attrTargets(attrs, "deps"))
    ]
      .filter((candidate) => !nonDepAttrTargets.has(candidate))
      .map((candidate) => ({ target: candidate, node: plannedByTarget.get(candidate)! }))
    if (candidateDeps.length > 0) {
      const candidateLabels = new Set(candidateDeps.map((entry) => entry.node.label))
      const baseRuntimeLabels = dependencyRows
        .map((row) => row.label)
        .filter((depLabel) => !candidateLabels.has(depLabel))
      const selected = TsDeclarationEligibility.selectAutoDeclarationDeps({
        workspaceRoot: context.root,
        environment: context.environment,
        consumerPackagePath: packagePath,
        consumerAttrs: attrs,
        consumerDeclaredInputs: declaredInputs,
        candidates: candidateDeps,
        runtimeDepLabels: baseRuntimeLabels,
        nodes: context.nodes
      })
      for (const chosen of selected.eligible) {
        const sentinel = declarationDepSentinel(chosen.node.label)
        declarationDepNodes.set(chosen.node.label, chosen.node)
        depKeys.set(chosen.target, sentinel)
        dependencyRows[dependencyRowIndex.get(chosen.node.label)!] = { label: chosen.node.label, key: sentinel }
      }
    }
  }

  // Tool resolution. Everything resolved here is key material; an invalid
  // declaration is recorded on the node and fails execution with its reason.
  // A target can select another SDK or shebang interpreter through env.
  // Keep those resolutions separate while sharing this plan's byte memo.
  const declaredToolEnvironment = attrMember(attrs, "env")
  const pendingInstallations = installationDependencies([...depLabels.values()], context.nodes)
    .filter((dependency) => !context.completedInstallations.has(dependency))
  const toolContext = {
    ...context,
    deferNodeModules: pendingInstallations.length > 0,
    environment: typeof declaredToolEnvironment === "object" && declaredToolEnvironment !== null
      ? { ...context.environment, ...declaredToolEnvironment as Record<string, string> }
      : context.environment,
    tools: new Map<string, ToolOutcome>()
  }
  const toolchain: Array<unknown> = []
  const targetExecutablePaths: Array<string> = []
  let refusal: string | undefined
  const noteRefusal = (message: string | undefined): void => {
    if (message !== undefined) refusal ??= message
  }
  // These catalog rules execute through TargetExecution, not a native argv.
  // Use its tool selection (including Vitest's Bun override) so a manager or
  // runtime replaced without a version change still moves the content key.
  // This is necessary identity, not permission to cache: installed tools and
  // each rule's complete read/write contract must also be accounted for.
  const catalogToolBody = [
    "TsBuild",
    "DtsBuild",
    "Typecheck",
    "Vitest",
    "VitestBench",
    "EsLint",
    "Dprint"
  ].includes(rule)
  if (catalogToolBody) {
    const declared = targetToolchain(rule, attrs)
    const tools = [declared.runtime, declared.packageManager, declared.packageManager?.runtime]
    const seen = new Set<string>()
    for (const tool of tools) {
      if (tool === undefined || seen.has(tool.executable)) continue
      seen.add(tool.executable)
      try {
        if (
          !NodePath.isAbsolute(tool.executable) &&
          (tool.executable.includes("/") || tool.executable.includes(NodePath.sep))
        ) {
          throw new Error("cwd-relative executable is unsupported for action-backed tools")
        }
        const searchPath = toolContext.environment["PATH"]
        if (
          searchPath !== undefined && searchPath.split(NodePath.delimiter).some((entry) => !NodePath.isAbsolute(entry))
        ) {
          throw new Error("cwd-relative PATH entry is unsupported for action-backed tools")
        }
        const path = NodePath.isAbsolute(tool.executable)
          ? tool.executable
          : onPath(toolContext, tool.executable, toolContext.environment)
        if (path === undefined) throw new Error("executable is not on PATH")
        await Fs.access(path, 1)
        toolchain.push(await binaryIdentity(toolContext, path))
      } catch (cause) {
        noteRefusal(`cannot identify declared ${tool.name} executable: ${Diagnostic.describe(cause)}`)
      }
    }
  }
  let repositoryResolution: RepoResolution.Resolution | undefined
  let repositoryState: RepoResolution.GitState | undefined
  if (rule === "Repo.Target") {
    // Keep child declarations out of this process: query through the same CLI
    // and reduce a refusing child to node data rather than a parent-load error.
    RepoTarget.attrsOf(target)
    repositoryResolution = await RepoResolution.resolve(
      context.repoResolutions,
      target,
      context.signal
    )
    if (repositoryResolution.refusal !== undefined) {
      noteRefusal(repositoryResolution.refusal)
    } else {
      try {
        repositoryState = await RepoResolution.gitState(context.repoResolutions, repositoryResolution, context.signal)
      } catch (cause) {
        noteRefusal(`child repository @${repositoryResolution.repoName}: ${Diagnostic.describe(cause)}`)
      }
      if (context.childPlan && refusal === undefined) {
        const childLabel = `@${repositoryResolution.repoName}${repositoryResolution.label}`
        const resolution = repositoryResolution
        try {
          await ApprovalBridge.withBridge(
            context.approvals,
            (environment) =>
              RepoResolution.execute(context.repoResolutions, resolution, {
                plan: true,
                write: context.write,
                signal: context.signal,
                output: (stream, text) => context.reporter.toolOutput(childLabel, stream, text),
                environment
              })
          )
        } catch (cause) {
          noteRefusal(`child repository @${repositoryResolution.repoName} plan refused: ${Diagnostic.describe(cause)}`)
        }
      }
    }
  }
  // The services edge: every declared service must be a Serve target; the
  // consumer acquires it (readiness-gated) before dispatch and releases it
  // when done. Serve targets stay in the dependency rows (service identity is
  // key material) and are recorded as service labels for acquisition. They
  // are never execution edges: a Serve target is acquire-only, so its own
  // execution dependencies (the data its process needs) are hoisted onto the
  // consumer instead, and a service's own services are acquired first.
  const services = attrTargets(attrs, "services")
  const declaredSandbox = attrMember(attrs, "sandbox") as PackageNode["sandbox"]
  if (
    services.length > 0 && declaredSandbox !== "none" &&
    (typeof declaredSandbox !== "object" ||
      (declaredSandbox.network !== "loopback" && declaredSandbox.network !== true))
  ) {
    noteRefusal(
      "services require an explicit sandbox network declaration: use { network: \"loopback\" } where supported or { network: true }"
    )
  }
  const serviceDeps: Array<string> = []
  const hoistedDeps: Array<string> = []
  for (const service of services) {
    if (!RulePolicy.of(Target.metadata(service).target).service) {
      noteRefusal(`services entries must be service targets; ${labelOf(context, service)} is not`)
      continue
    }
    const serviceLabel = labelOf(context, service)
    const serviceNode = context.nodes.get(serviceLabel)!
    if (serviceNode.refusal !== undefined) noteRefusal(`service ${serviceLabel}: ${serviceNode.refusal}`)
    for (const nested of serviceNode.serviceDeps) {
      if (!serviceDeps.includes(nested)) serviceDeps.push(nested)
    }
    hoistedDeps.push(...serviceNode.dependencies)
    if (!serviceDeps.includes(serviceLabel)) serviceDeps.push(serviceLabel)
  }

  const resolveToken = async (entry: string): Promise<string> => {
    if (entry.startsWith("{smthrs:tool:") && entry.endsWith("}")) {
      const reference = JSON.parse(entry.slice("{smthrs:tool:".length, -1)) as Record<string, unknown>
      const outcome = await resolveTool(toolContext, reference)
      toolchain.push(outcome.tool.identity)
      if (outcome._tag === "refused") {
        noteRefusal(outcome.tool.refusal)
        return entry
      }
      return outcome.tool.path
    }
    if (entry.startsWith("{smthrs:flag:") && entry.endsWith("}")) {
      const name = entry.slice("{smthrs:flag:".length, -1)
      const value = context.flags[name]
      if (value === undefined) {
        noteRefusal(`S.Flags.${name} names no declared workspace flag`)
        return entry
      }
      // The reference in attrs keys the name; the workspace-declared value
      // the argv actually receives is keyed here.
      toolchain.push({ tag: "Flag", name, value })
      return value
    }
    if (entry.startsWith("{smthrs:script:") && entry.endsWith("}")) {
      const declared = entry.slice("{smthrs:script:".length, -1)
      const resolved = Input.resolvePath(packagePath, declared)
      try {
        await Fs.access(NodePath.join(context.root, resolved))
      } catch {
        noteRefusal(`generator script not found: ${resolved}`)
      }
      return resolved
    }
    if (entry === Shell.bunToken) {
      const outcome = await resolveBun(toolContext)
      toolchain.push(outcome.tool.identity)
      if (outcome._tag === "refused") {
        noteRefusal(outcome.tool.refusal)
        return entry
      }
      return outcome.tool.path
    }
    return entry
  }

  /** Expands command prefixes and confines Runtime.npx to the executable slot. */
  const resolveCommand = async (
    entries: ReadonlyArray<string>,
    runtimeArguments = 0
  ): Promise<Array<string>> => {
    const resolved: Array<string> = []
    for (const [index, entry] of entries.entries()) {
      if (index === 0 && context.ambient.platform === "win32" && (entry === "/bin/sh" || entry === "/bin/bash")) {
        resolved.push(await resolveToken(Shell.toolToken({ _tag: "HostBin", name: entry.slice(5) } as never)))
        continue
      }
      if (entry.startsWith("{smthrs:tool:") && entry.endsWith("}")) {
        const reference = JSON.parse(entry.slice("{smthrs:tool:".length, -1)) as Record<string, unknown>
        if (reference["_tag"] === "GoRun" || reference["_tag"] === "RuntimeNpx") {
          const outcome = await resolveTool(toolContext, reference)
          toolchain.push(outcome.tool.identity)
          if (outcome._tag === "refused") {
            noteRefusal(outcome.tool.refusal)
            resolved.push(entry)
          } else if (reference["_tag"] === "GoRun") resolved.push(outcome.tool.path, "run", String(reference["spec"]))
          else if (index === 0) resolved.push(outcome.tool.path, ...outcome.tool.args!)
          else if (runtimeArguments > 0 && index === runtimeArguments + 1) resolved.push(...outcome.tool.args!)
          else {
            noteRefusal("Runtime.npx references must be used as bin, not as a path argument")
            resolved.push(entry)
          }
          continue
        }
      }
      resolved.push(await resolveToken(entry))
    }
    return resolved
  }

  // The mode a target is planned under. A root's requested mode wins over the
  // dependency mode an earlier visitor asked for, so a `--write` root that is
  // also reached as a check-mode gate or dependency is planned once, in write
  // mode, and applies. See `PlanContext.rootModes`. It is resolved before the
  // per-rule extraction because a rule with both a checking and an applying
  // form — `Cargo.Fmt` — renders a different argv for each.
  const mode = context.rootModes.get(label) ?? options.mode

  // Per-rule extraction.
  let argv: Array<string> | undefined
  const shards = rule === "Shell.Test" && typeof attrMember(attrs, "shards") === "number"
    ? attrMember(attrs, "shards") as number
    : 1
  // A shard runs because the selector reaches the test runner as an argument.
  // The `shell` form spawns `/bin/sh -c <text>`, whose next operand is `$0`,
  // not an argument to the runner: fanning it out would run the identical
  // command once per shard and report every one of them green.
  if (shards > 1 && typeof attrMember(attrs, "shell") === "string") {
    noteRefusal(
      `Shell.Test shards cannot fan out a shell-form declaration; ` +
        `the shard selector has no argv slot in "/bin/sh -c". Declare bin, bun, or script instead`
    )
  }
  const timeout = attrMember(attrs, "timeout")
  const timeoutMs = typeof timeout === "string" ? Shell.durationMs(timeout) : Shell.packageExecTimeoutMs
  let commands: ReadonlyArray<ReadonlyArray<string>> | undefined
  let cargoCrates: ReadonlyArray<CrateRow> | undefined
  let cargoSelections: ReadonlyArray<Cargo.CrateSelection> | undefined
  let cargoOutFiles: ReadonlyArray<string> = []
  const absoluteEnv: Array<string> = []
  const spawnedTools: Array<string> = []
  const pathTools: Array<{ readonly name: string; readonly path: string }> = []
  let env: Record<string, string> = {}
  // The variables of `env` whose values are no part of the key: see `unusedGiven`.
  let unkeyedEnvironment: ReadonlyArray<string> = []
  let bunTemplate: PackageNode["bunTemplate"]
  let emit: PackageNode["emit"]
  let stdoutPath: string | undefined
  const writeSet: Array<string> = []
  const readSet: Array<string> = []
  const externalReads: Array<string> = []
  /**
   * Records one resolved `tools` entry under the name a command calls it by.
   *
   * The tool keys by the bytes at `path`, so the spawn must find exactly
   * that file under its name: a later PATH entry answering instead (a system
   * Node behind a workspace-local one, the Go launcher behind the SDK it
   * selected) is an unkeyed executable. A workspace tool is a workspace file
   * the confinement would otherwise hide, so its own path joins the read set;
   * a host tool is admitted with the executable identities below.
   */
  const notePathTool = (reference: Record<string, unknown>, path: string): void => {
    const name = typeof reference["name"] === "string" && reference["_tag"] !== "NodeModuleBin"
      ? reference["name"]
      : NodePath.basename(path)
    if (name === "" || name === "." || name === ".." || /[/\\]/.test(name)) {
      noteRefusal(`tool name ${JSON.stringify(name)} is not a command name`)
      return
    }
    const relative = Path.containedRelative(context.root, path)
    const planned = relative === undefined ? path : `${workspaceRootToken}/${posix(relative)}`
    const existing = pathTools.find((entry) => entry.name === name)
    if (existing !== undefined) {
      if (existing.path !== planned) {
        noteRefusal(`two tools are named ${JSON.stringify(name)}: ${existing.path}, ${planned}`)
      }
      return
    }
    pathTools.push({ name, path: planned })
    if (relative !== undefined && !readSet.includes(posix(relative))) readSet.push(posix(relative))
  }
  // The programs a suite starts by name. Each keys by the bytes of the file
  // that runs: a link is followed to its file and a package-manager shim to
  // the program it starts, so one replaced in place moves the key. The run
  // finds each by its name in a directory that leads its `PATH`.
  if (rule === "Vitest" || rule === "VitestBench") {
    const searched = new Set(
      String(toolContext.environment["PATH"] ?? "").split(NodePath.delimiter)
        .filter((entry) => NodePath.isAbsolute(entry) && NodeFs.existsSync(entry))
        .map((entry) => NodeFs.realpathSync(entry))
    )
    // A program that sits in a `PATH` directory is shown alone: the rest of
    // that directory is other programs, which the suite did not declare. A
    // link that leads into an installation of its own shows that installation
    // (Zig's `lib` beside `zig`), and a shim the package it starts.
    const show = (file: string): void => {
      // A workspace file is keyed and shown as one of the suite's reads.
      if (!NodePath.isAbsolute(file)) return
      const installedPackage = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(file)?.[1]
      const directory = installedPackage ?? NodePath.dirname(file)
      const read = searched.has(directory) || Path.contains(directory, context.root) ? file : directory
      if (!externalReads.includes(read)) externalReads.push(read)
    }
    for (const reference of (attrs as { readonly tools?: ReadonlyArray<Record<string, unknown>> }).tools ?? []) {
      // A host program: its path is absolute, through PATH or its variable.
      const outcome = await resolveTool(toolContext, reference)
      if (outcome._tag === "refused") {
        toolchain.push({ slot: "tool", identity: JSON.stringify(outcome.tool.identity) })
        // A suite runs where a program it starts is not on `PATH`, as a test
        // that looks it up and skips does; the key holds the absence, so the
        // result is never answered on a host that has it. A variable that
        // names no program is a mistake in the run's environment.
        const variable = reference["env"]
        const chosen = typeof variable === "string" ? toolContext.environment[variable] : undefined
        if (chosen !== undefined && chosen !== "") noteRefusal(outcome.tool.refusal)
        continue
      }
      // The identity holds the bytes of the file the name resolves to and of
      // each interpreter it names; a shim adds the program it starts.
      const file = await Fs.realpath(outcome.tool.path)
      const started = ExecSandbox.host(toolContext.environment).shimTarget?.(file)
      const starts = started === undefined ? undefined : await binaryIdentity(toolContext, started)
      const executables: Array<Record<string, unknown>> = []
      collectTagged([outcome.tool.identity, starts], "Executable", executables, new Set())
      for (const executable of executables) show(String(executable["path"]))
      // Kept as text: in its tagged form the admission below would show each
      // executable's whole directory.
      toolchain.push({
        slot: "tool",
        identity: JSON.stringify(outcome.tool.identity),
        ...(starts === undefined ? {} : { starts: JSON.stringify(starts) })
      })
      notePathTool(reference, file)
    }
  }
  // A declared install opens its `node_modules` to the confined tool. The
  // manifest and lockfiles expanded above are the key; the tree is the grant.
  // A tree provisioned as a link to a shared install resolves outside the
  // workspace, which the confinement admits only as an explicit external read.
  for (const expanded of declaredInputs) {
    if (expanded.declaration._tag !== "NodeModules") continue
    const { tree } = Input.nodeModulesPaths(inputPackage(metadata, packagePath), expanded.declaration)
    readSet.push(tree)
    const absolute = NodePath.join(context.root, ...tree.split("/"))
    let real: string | undefined
    try {
      real = NodeFs.realpathSync(absolute)
    } catch {
      real = undefined
    }
    // Only an installed tree earns the grant: a link to any other host
    // directory stays closed, and the confinement then refuses the target.
    if (
      real !== undefined && !Path.contains(context.root, real) && NodePath.basename(real) === "node_modules" &&
      !externalReads.includes(real)
    ) externalReads.push(real)
  }
  // A tool these rules start can read every package installed above its
  // working directory, so the bytes there are key material beside the lockfile
  // that asked for them: a package patched in place, or a binary replaced
  // under one version, re-keys the target. The manifest of the directory the
  // tool starts in is what the package manager and the tool resolve the
  // package from; it is keyed and readable for the same reason.
  //
  // A declared file resolves its imports from the trees above it, so those are
  // read the same way: a test that loads a sibling package's source needs that
  // package's own `node_modules`. The lockfile alone cannot stand for them,
  // since it does not move when a package is patched in place, so each one is
  // measured into the key like the tool's own. A package the target declares
  // no file of stays hidden, and a file inside an installed tree adds nothing:
  // the tree holding it is what is measured.
  const installedTrees: Array<string> = []
  let installedProblem: string | undefined
  if (catalogToolBody || rule === "NodeTest" || rule === "NodeBench") {
    // A catalog rule declares the directory its tool starts in. A custom
    // target that borrows a catalog name may not, and starts in its package.
    const declaredCwd = attrMember(attrs, "cwd")
    const toolCwd = typeof declaredCwd === "string" ? Input.resolvePath("", declaredCwd) : packagePath
    const declared = declaredFileDirectories(context.nodes, declaredInputs, [...depLabels.values()])
    const declarationOutDirs: Array<string> = []
    if (declarationDepNodes.size > 0) {
      const seenDecl = new Set<string>()
      const declStack = [...declarationDepNodes.keys()]
      while (declStack.length > 0) {
        const declLabel = declStack.pop()!
        if (seenDecl.has(declLabel)) continue
        seenDecl.add(declLabel)
        const producer = context.nodes.get(declLabel)
        if (producer === undefined) continue
        if (producer.packagePath !== "") declarationOutDirs.push(producer.packagePath)
        for (const outDir of producer.outDirs) declarationOutDirs.push(outDir)
        for (const next of producer.declarationDepLabels ?? []) declStack.push(next)
        for (const next of producer.dependencies) declStack.push(next)
      }
    }
    for (const directory of nodeModulesDirectories([toolCwd, packagePath, ...declared, ...declarationOutDirs])) {
      let real = context.installationPaths.get(directory)
      if (real === undefined) {
        try {
          real = await context.services.io.realpath(NodePath.join(context.root, ...directory.split("/")))
        } catch (cause) {
          // A transient lookup failure is not evidence that the directory is missing.
          if ((cause as NodeJS.ErrnoException)?.code !== "ENOENT") {
            // An inventory cannot validate a directory it failed to resolve.
            if (inventories.get(context.index)?.installationPaths === context.installationPaths) throw cause
            continue
          }
          real = null
        }
        context.installationPaths.set(directory, real)
      }
      if (real === null) continue
      let identity = context.installedTrees.get(real)
      if (identity === undefined) {
        try {
          identity = await InstalledTree.identifyAsync(real, context.installedMemory)
        } catch (cause) {
          identity = Diagnostic.describe(cause)
        }
        context.installedTrees.set(real, identity)
      }
      if (typeof identity === "string") {
        installedProblem ??= `the installed tree ${directory} could not be identified: ${identity}`
        continue
      }
      toolchain.push({ _tag: "InstalledTree", path: directory, digest: identity.digest })
      installedTrees.push(directory)
    }
    // A format check loads the plugins its configuration pins from files the build fetched and verified (see
    // DprintPlugins): the run is shown each one read-only, and `withDprintPlugins` put the pins in the key.
    if (rule === "Dprint") {
      const plugins = (attrs as { readonly plugins?: ReadonlyArray<{ readonly sha256: string }> }).plugins
      if (plugins === undefined) {
        const config = attrMember(attrs, "config") as { readonly path?: unknown } | undefined
        const reason = typeof config?.path === "string"
          ? DprintPlugins.pins(
            NodePath.join(
              context.root,
              ...Input.resolvePath(inputPackage(metadata, packagePath), config.path).split("/")
            )
          )
          : undefined
        if (typeof reason === "string") installedProblem ??= reason
      }
      for (const plugin of plugins ?? []) {
        const kept = DprintPlugins.file(context.root, context.cacheDirectory, plugin.sha256)
        const relative = Path.containedRelative(context.root, kept)
        if (relative === undefined) {
          if (!externalReads.includes(kept)) externalReads.push(kept)
        } else if (!readSet.includes(posix(relative))) readSet.push(posix(relative))
      }
    }
    const manifest = Input.resolvePath(toolCwd, "package.json")
    if (NodeFs.existsSync(NodePath.join(context.root, ...manifest.split("/")))) {
      const [row] = await Input.digestFiles(context.root, [manifest], {
        signal: context.signal,
        io: context.services.io,
        digests: context.digests
      })
      toolchain.push({ _tag: "Manifest", path: manifest, digest: row!.digest })
      readSet.push(manifest)
    }
  }
  const outDirs: Array<string> = []
  const outFiles: Array<string> = []
  const emptyOutDirs: Array<string> = []
  const members: Array<string> = []
  let aliasOf: string | undefined
  let materializeOf: string | undefined
  const cleanOutDirs: Array<string> = []
  const cleanPaths: Array<string> = []
  const secrets: Array<Secret.HttpCredential> = []
  const secretRecords: Array<Record<string, unknown>> = []
  collectTagged(attrMember(attrs, "secrets"), "HttpCredential", secretRecords, new Set())
  for (const record of secretRecords) {
    if (Secret.isHttpCredential(record)) secrets.push(record)
  }
  const sandbox = RulePolicy.sandbox(rule, declaredSandbox)

  const overlayResolution = await OverlayExec.resolve({
    root: context.root,
    consumer: target,
    packagePathOf: (candidate) => packagePathOf(context, candidate),
    labelOf: (candidate) => labelOf(context, candidate)
  })
  const overlays = overlayResolution.replacements
  if (overlayResolution.refusal !== undefined) noteRefusal(overlayResolution.refusal)

  let selection: RuleContract.Selection | undefined

  if (rule === "TsBuild" || rule === "DtsBuild") {
    if (view.outputs !== undefined) {
      for (const path of view.outputs.paths) outDirs.push(Input.resolvePath(view.outputs.cwd, path))
    } else {
      const outDir = attrMember(attrs, "outDir")
      if (typeof outDir === "string") {
        const declaredCwd = attrMember(attrs, "cwd")
        const base = typeof declaredCwd === "string"
          ? Input.resolvePath("", declaredCwd)
          : packagePath
        outDirs.push(Input.resolvePath(base, outDir))
      }
    }
  }

  // A page's single `output` is its whole write-set.
  if (rule === "Docs.Page") {
    const output = attrMember(attrs, "output")
    if (typeof output === "string") writeSet.push(Input.resolvePath(packagePath, output))
  }

  const changes = attrMember(attrs, "changes")
  if (Array.isArray(changes)) {
    for (const pattern of changes) {
      if (typeof pattern === "string") writeSet.push(Input.resolvePath(packagePath, pattern))
    }
  }

  // The cargo home this node reads. A `Cargo.Fetch` owns the one it declares;
  // every target with a `data` edge on that fetch reads the same one, which is
  // what makes `--offline` mean the fetch resource's deliverables.
  let cargoHome: string | undefined
  if (rule === "Cargo.Fetch") cargoHome = fetchCargoHome(context, target)
  else {
    for (const dependency of directDependencies) {
      if (Target.metadata(dependency).target !== "Cargo.Fetch") continue
      cargoHome = fetchCargoHome(context, dependency)
      if (cargoHome !== undefined) break
    }
  }

  // Every tool spawns from the workspace root: the observed declarations are
  // written against it (root-relative config paths, `//`-anchored scripts,
  // shell text naming workspace paths), and tools that resolve their config
  // by walking upward behave identically. Package scoping happens through
  // declared inputs and write sets, not the process cwd.
  let cwd = "."
  const isShellExec = rule === "Shell.Build" || rule === "Shell.Test" || rule === "Shell.Run" ||
    rule === "Shell.Serve" || rule === "Shell.Diff"
  const observe = rule === "Shell.Test" ? attrMember(attrs, "observe") : undefined
  const observedVariables = Shell.observedEnv(observe)
  const given = Shell.givenEnv(rule === "Shell.Test" ? attrMember(attrs, "given") : undefined)
  if (isShellExec && refusal === undefined) {
    const shellAttrs = attrs as Shell.ExecAttrs
    const payload = Shell.execPayload(shellAttrs)
    // Inherited host values join the declared environment, so the key below
    // carries each value, and an unset name keys apart from every value.
    // The preview includes all observed variables. Reuse requires a verified
    // read record under the separate observed key. A confined test keys only
    // the given variables it could read.
    env = {
      ...(payload.env as Record<string, string>),
      ...Exec.inheritedValues([
        ...(shellAttrs.inheritEnv ?? []),
        ...observedVariables,
        ...given.env
      ], context.environment)
    }
    if (given.env.length > 0) {
      unkeyedEnvironment = await unusedGiven(
        context,
        given,
        payload.argv.join("\n"),
        sandbox !== "none" && depLabels.size === 0,
        declaredInputs
      )
    }
    const resolved = await resolveCommand(
      payload.argv as ReadonlyArray<string>,
      (shellAttrs.bin as { readonly _tag?: string } | undefined)?._tag === "RuntimeNpx"
        ? shellAttrs.runtimeArgs?.length ?? 0
        : 0
    )
    if (shellAttrs.bun !== undefined) {
      const bun = await resolveBun(toolContext)
      const consts: Record<string, string> = {}
      for (const [name, reference] of Object.entries(shellAttrs.using ?? {})) {
        const outcome = await resolveTool(toolContext, reference as Record<string, unknown>)
        toolchain.push({ slot: `using:${name}`, identity: outcome.tool.identity })
        if (outcome._tag === "refused") noteRefusal(outcome.tool.refusal)
        else if (outcome.tool.args !== undefined) {
          noteRefusal("Runtime.npx references must be used as bin, not in using")
        } else consts[name] = outcome.tool.path
      }
      if (bun._tag === "resolved" && refusal === undefined) {
        bunTemplate = { template: shellAttrs.bun, consts, bunPath: bun.tool.path }
      }
    }
    // Tools the process spawns by itself never reach argv, so their bytes are
    // fingerprinted with the executable below rather than left to the host,
    // and the spawn finds each by name on a PATH that leads with exactly it.
    for (const reference of shellAttrs.tools ?? []) {
      const outcome = await resolveTool(toolContext, reference as Record<string, unknown>)
      toolchain.push({ slot: "tool", identity: outcome.tool.identity })
      if (outcome._tag === "refused") noteRefusal(outcome.tool.refusal)
      else if (outcome.tool.args !== undefined) noteRefusal("Runtime.npx references must be used as bin, not in tools")
      else {
        spawnedTools.push(outcome.tool.path)
        notePathTool(reference as Record<string, unknown>, outcome.tool.path)
      }
    }
    // The bin form gives a Go tool the toolchain's declared settings; a Go
    // the command finds on PATH compiles the same module and gets the same.
    if ((shellAttrs.tools ?? []).some((tool) => tool._tag === "GoBin" || tool._tag === "GoRun")) {
      env = {
        ...GoExec.toolchainEnvironment({ root: context.root, packagePath, workspace: context.index.workspace }),
        ...env
      }
    }
    // A Diff tool that names no path in its declared args is pointed at its
    // write set: the resolved patterns' static prefixes become trailing
    // arguments. `prettier --write` alone formats nothing; with the write
    // set's directory it formats exactly what the declaration confines it
    // to.
    if (
      rule === "Shell.Diff" &&
      shellAttrs.bin !== undefined &&
      (shellAttrs.args ?? []).every((entry) => typeof entry !== "string" || entry.startsWith("-"))
    ) {
      const appended = new Set<string>()
      for (const pattern of writeSet) {
        const prefix = staticPrefixOf(pattern)
        appended.add(prefix === "" ? "." : prefix)
      }
      for (const path of [...appended].sort()) resolved.push(path)
    }
    // A build target as the tool edge: the token stands for the one executable
    // the referenced target declares it produces.
    if (resolved.includes(Shell.targetBinToken) && Target.isTarget(shellAttrs.bin)) {
      const executable = targetExecutable(context, shellAttrs.bin)
      if ("problem" in executable) noteRefusal(executable.problem)
      else {
        toolchain.push({ tag: "TargetBin", label: labelOf(context, shellAttrs.bin), path: executable.path })
        // The producer key alone cannot identify an uncacheable Cargo.Build
        // output. Hash the produced executable after that dependency settles.
        targetExecutablePaths.push(executable.path)
        for (const [index, entry] of resolved.entries()) {
          if (entry === Shell.targetBinToken) resolved[index] = `${workspaceRootToken}/${executable.path}`
        }
      }
    }
    argv = resolved
    if (rule === "Shell.Build" || rule === "Shell.Test") {
      const outputs = RulePolicy.buildOutputs(attrs, packagePath)
      outDirs.push(...outputs.outDirs)
      outFiles.push(...outputs.outFiles)
    }
  }

  // The two ownership projections are Generate-shaped: they plan no process
  // and emit bytes rendered from the package index, so the emit check/write
  // machinery below is theirs unchanged.
  if ((rule === "Owners.Codeowners" || rule === "Owners.Tree") && refusal === undefined) {
    const entries: Array<NonNullable<PackageNode["emit"]>[number]> = []
    if (rule === "Owners.Codeowners") {
      const declared = attrMember(attrs, "path")
      const path = Input.resolvePath(packagePath, typeof declared === "string" ? declared : "//.github/CODEOWNERS")
      const org = String(attrMember(attrs, "org"))
      entries.push({ path, value: { kind: "bytes", text: OwnersResolution.renderCodeowners(context.index, org) } })
    } else {
      const file = attrMember(attrs, "file")
      for (
        const rendered of OwnersResolution.renderOwnersTree(context.index, typeof file === "string" ? file : "OWNERS")
      ) {
        entries.push({ path: rendered.path, value: { kind: "bytes", text: rendered.content } })
      }
    }
    for (const entry of entries) writeSet.push(entry.path)
    emit = entries
  }
  if (rule === "Generate" && refusal === undefined) {
    const script = attrMember(attrs, "script")
    const emitAttr = attrMember(attrs, "emit")
    const bin = attrMember(attrs, "bin")
    const command = attrMember(attrs, "command")
    if (script !== undefined && typeof (script as { readonly path?: unknown }).path === "string") {
      const resolved: Array<string> = []
      for (
        const entry of [
          Shell.scriptInterpreterToken((script as { readonly path: string }).path),
          Shell.scriptToken((script as { readonly path: string }).path)
        ]
      ) {
        resolved.push(await resolveToken(entry))
      }
      argv = resolved
      const declaredEnv = attrMember(attrs, "env")
      if (typeof declaredEnv === "object" && declaredEnv !== null) env = { ...(declaredEnv as Record<string, string>) }
    } else if (typeof command === "string") {
      const payload = Shell.execPayload({
        shell: command,
        env: attrMember(attrs, "env") as Shell.ExecAttrs["env"],
        secrets: attrMember(attrs, "secrets") as Shell.ExecAttrs["secrets"]
      })
      argv = [...payload.argv] as Array<string>
      env = { ...(payload.env as Record<string, string>) }
    } else if (emitAttr !== undefined && typeof emitAttr === "object" && emitAttr !== null) {
      const entries: Array<NonNullable<PackageNode["emit"]>[number]> = []
      for (const [name, value] of Object.entries(emitAttr)) {
        const path = Input.resolvePath(packagePath, name)
        if (typeof value === "string") {
          entries.push({ path, value: { kind: "bytes", text: value } })
        } else if (
          typeof value === "object" && value !== null &&
          (value as { readonly _tag?: unknown })._tag === "Symlink"
        ) {
          entries.push({ path, value: { kind: "link", target: (value as { readonly path: string }).path } })
        }
        writeSet.push(path)
      }
      emit = entries
    } else if (bin !== undefined) {
      {
        // The bin form plans the exec payload the Shell flavors plan; the
        // check-mode scratch copy and the write-mode write-set bracket around
        // the spawn are form-agnostic, so nothing else differs from the
        // script form.
        const payload = Shell.execPayload({
          bin: bin as Shell.ExecAttrs["bin"],
          args: attrMember(attrs, "args") as Shell.ExecAttrs["args"],
          env: attrMember(attrs, "env") as Shell.ExecAttrs["env"],
          secrets: attrMember(attrs, "secrets") as Shell.ExecAttrs["secrets"]
        })
        env = { ...(payload.env as Record<string, string>) }
        if (
          typeof bin === "object" && bin !== null &&
          ((bin as { readonly _tag?: unknown })._tag === "GoBin" ||
            (bin as { readonly _tag?: unknown })._tag === "GoRun")
        ) {
          env = {
            ...GoExec.toolchainEnvironment({ root: context.root, packagePath, workspace: context.index.workspace }),
            ...env
          }
        }
        const resolved = await resolveCommand(payload.argv as ReadonlyArray<string>)
        if (resolved.includes(Shell.targetBinToken) && Target.isTarget(bin)) {
          const executable = targetExecutable(context, bin)
          if ("problem" in executable) noteRefusal(executable.problem)
          else {
            toolchain.push({ tag: "TargetBin", label: labelOf(context, bin), path: executable.path })
            targetExecutablePaths.push(executable.path)
            for (const [index, entry] of resolved.entries()) {
              if (entry === Shell.targetBinToken) resolved[index] = `${workspaceRootToken}/${executable.path}`
            }
          }
        }
        argv = resolved
      }
    }
    // Every generator form that spawns a process can declare `stdout`; the
    // emit form plans no process, so it has no stream to redirect.
    const stdout = attrMember(attrs, "stdout")
    if (argv !== undefined && typeof stdout === "string") {
      stdoutPath = Input.resolvePath(packagePath, stdout)
      writeSet.push(stdoutPath)
    }
  }

  if (rule.startsWith("Go.") && refusal === undefined) {
    const go = await GoExec.resolveGo({
      root: context.root,
      packagePath,
      cacheDirectory: context.cacheDirectory,
      workspace: context.index.workspace,
      environment: toolContext.environment
    })
    toolchain.push(go.ok ? await goIdentity(toolContext, go) : go.identity)
    if (!go.ok) noteRefusal(go.refusal)
    else {
      // `go generate` runs the directives' commands off PATH, so a declared
      // generator has to be resolved here or the attr is decorative: its
      // version would never key and an absent one would surface as a
      // directive failure rather than as the missing tool.
      const generatorTools = rule === "Go.Generate" ? attrMember(attrs, "tools") : undefined
      if (Array.isArray(generatorTools)) {
        for (const reference of generatorTools) {
          const outcome = await resolveTool(toolContext, reference as Record<string, unknown>)
          toolchain.push({ slot: "tool", identity: outcome.tool.identity })
          if (outcome._tag === "refused") noteRefusal(outcome.tool.refusal)
          else if (outcome.tool.args !== undefined) {
            noteRefusal("Runtime.npx references must be used as bin, not as PATH tools")
          } else notePathTool(reference as Record<string, unknown>, outcome.tool.path)
        }
      }
      try {
        // The confined downloader's namespace relay executes this runtime,
        // so its bytes earn the same identity as every declared executable.
        if (rule === "Go.ModDownload") {
          toolchain.push({ tag: "DestinationRelay", runtime: await binaryIdentity(toolContext, process.execPath) })
        }
        const plannedGo = await GoExec.planRule(rule, attrs as Record<string, unknown>, {
          lists: context.goLists,
          signal: context.signal,
          root: context.root,
          packagePath,
          cacheDirectory: context.cacheDirectory,
          workspace: context.index.workspace,
          environment: toolContext.environment
        }, go.path)
        if (plannedGo.refusal !== undefined) noteRefusal(plannedGo.refusal)
        argv = plannedGo.argv === undefined ? undefined : [...plannedGo.argv]
        // `go` finds its module by walking up from its working directory, so a
        // nested module's rules run in its directory, not the workspace root.
        cwd = plannedGo.cwd
        env = { ...plannedGo.env }
        // Go refuses a relative GOMODCACHE; the planned value stays
        // workspace-relative so two checkouts key alike, and is rooted at spawn.
        const moduleCache = env["GOMODCACHE"]
        if (moduleCache !== undefined && !NodePath.isAbsolute(moduleCache)) absoluteEnv.push("GOMODCACHE")
        outDirs.push(...plannedGo.outDirs)
        outFiles.push(...(plannedGo.outFiles ?? []))
        emptyOutDirs.push(...(plannedGo.emptyOutDirs ?? []))
        writeSet.push(...plannedGo.writeSet)
        // `go` resolves its own module and package graph from import paths, so
        // the confinement has to admit the files the closure named or the
        // toolchain cannot find its own `go.mod`.
        readSet.push(...plannedGo.readSet)
        if (plannedGo.closureIdentity !== undefined) {
          toolchain.push({ tag: "GoClosure", value: plannedGo.closureIdentity })
        }
      } catch (cause) {
        noteRefusal(`Go planning failed: ${Diagnostic.describe(cause)}`)
      }
    }
  }

  if (rule === "Foundry.Build" || rule === "Foundry.Test" || rule === "Foundry.Fmt") {
    const planned = await FoundryExec.plan({
      root: context.root,
      packagePath,
      workspace: context.index.workspace,
      rule,
      mode: plannedMode,
      environment: context.environment,
      probes: context.hostProbes,
      attrs: attrs as never
    })
    toolchain.push(planned.toolchain)
    cwd = planned.cwd
    env = { ...planned.env }
    outDirs.push(...planned.outDirs)
    writeSet.push(...planned.writeSet)
    argv = planned.argv === undefined ? undefined : [...planned.argv]
    if (planned.refusal !== undefined) noteRefusal(planned.refusal)
  }

  if (rule === "Docker.Build" || rule === "Docker.Bake" || rule === "Docker.Push") {
    const planned = await DockerExec.plan({
      rule,
      packagePath,
      attrs: attrs as never,
      environment: context.environment,
      probes: context.hostProbes
    })
    toolchain.push(planned.toolchain)
    outDirs.push(...planned.outDirs)
    argv = planned.argv === undefined ? undefined : [...planned.argv]
    if (rule === "Docker.Push" && planned.commands !== undefined) {
      selection = { family: "container", rule, lane: { kind: "docker-push", commands: planned.commands } }
    }
    if (planned.refusal !== undefined) noteRefusal(planned.refusal)
  }

  if (rule === "Anvil.Fork") {
    const resolved = await AnvilExec.resolveAnvil(context.hostProbes, context.environment)
    toolchain.push(
      resolved.ok
        ? { resolution: resolved.identity, binary: await binaryIdentity(toolContext, resolved.path) }
        : resolved.identity
    )
    if (!resolved.ok) noteRefusal(resolved.refusal)
  }

  if (rule === "Docker.Serve" || rule === "Docker.Service") {
    const resolved = await DockerExec.resolveDocker(context.environment, context.hostProbes)
    toolchain.push(resolved.identity)
    if (!resolved.ok) noteRefusal(resolved.refusal)
  }

  // Cargo rules: resolve the toolchain layer, expand the crate set, and render
  // one cargo command per selected crate. `Cargo.AppSet` is a value, not a
  // run: it plans no process at all.
  if (rule.startsWith("Cargo.") && rule !== "Cargo.AppSet" && refusal === undefined) {
    const cargoPath = await resolveToken(Shell.toolToken({ _tag: "CargoBin" }))
    if (rule === "Cargo.Build" && attrMember(attrs, "container") === "docker") {
      noteRefusal(
        "Cargo.Build container \"docker\" declares no image or container command; a reproducible build cannot be inferred"
      )
    }
    const cargoPlugin = rule === "Cargo.Nextest" ? "cargo-nextest" : rule === "Cargo.Deny" ? "cargo-deny" : undefined
    if (cargoPlugin !== undefined) {
      const pluginPath = onPath(toolContext, cargoPlugin, toolContext.environment)
      if (pluginPath === undefined) {
        noteRefusal(`host binary ${JSON.stringify(cargoPlugin)} is not present on PATH; ${rule} cannot run`)
      } else {
        const probe = await PackageTree.probeVersion(pluginPath, { environment: toolContext.environment })
        toolchain.push({
          tag: cargoPlugin,
          version: probe.output,
          exitCode: probe.exitCode,
          binary: await binaryIdentity(toolContext, pluginPath)
        })
      }
    }
    let selections: ReadonlyArray<Cargo.CrateSelection> | undefined
    const declared = Cargo.selectionOf(attrs)
    if (declared !== undefined) {
      selections = [
        declared._tag === "Manifest"
          ? { _tag: "Manifest", path: Input.resolvePath(packagePath, declared.path) }
          : declared
      ]
    } else if (rule === "Cargo.Fetch" && attrMember(attrs, "crates") === undefined) {
      // A fetch that names neither a manifest nor a crate set locks the
      // workspace it runs from: `cargo fetch` with no `--manifest-path`
      // resolves the manifest in its working directory, which is the
      // workspace root every target spawns from.
      selections = [{ _tag: "Workspace" }]
    } else if (rule === "Cargo.Deny") {
      selections = [{ _tag: "Workspace" }]
    } else if (rule === "Cargo.Fmt" && attrMember(attrs, "crates") === undefined) {
      selections = [{ _tag: "Workspace" }]
    } else {
      const crates = await crateSetOf(context, attrMember(attrs, "crates"))
      if (typeof crates === "string") noteRefusal(`${rule}: ${crates}`)
      else {
        cargoCrates = crates
        // The expanded set is key material: which crates ran, which manifests
        // said so, and what those manifests contained.
        toolchain.push({
          tag: "CrateSet",
          crates: crates.map((row) => ({ manifest: row.manifest, name: row.name ?? null, digest: row.digest }))
        })
        selections = crates.map((row) => ({ _tag: "Manifest", path: row.manifest }))
      }
    }
    cargoSelections = selections
    if (selections !== undefined && refusal === undefined) {
      const config = attrMember(attrs, "config")
      const commandAttrs = rule === "Cargo.Deny" && typeof config === "object" && config !== null &&
          typeof (config as { readonly path?: unknown }).path === "string"
        ? {
          ...attrs as Record<string, unknown>,
          config: {
            ...config as Record<string, unknown>,
            path: Input.resolvePath(packagePath, (config as { readonly path: string }).path)
          }
        }
        : attrs
      commands = selections.map((selection) => [cargoPath, ...Cargo.packageArgs(rule, commandAttrs, selection, mode)])
      if (commands.length === 1) argv = [...commands[0]!]
    }
    const declaredOut = attrMember(attrs, "outDirs")
    if (Array.isArray(declaredOut)) {
      for (const dir of declaredOut) {
        if (typeof dir === "string") outDirs.push(Input.resolvePath(packagePath, dir))
      }
    }
    if (rule === "Cargo.Fetch") cargoOutFiles = fetchOutFiles(context, target)
    const declaredEnv = attrMember(attrs, "env")
    env = typeof declaredEnv === "object" && declaredEnv !== null ? { ...declaredEnv as Record<string, string> } : {}
    // The declared channel is selected, not hoped for: `RUSTUP_TOOLCHAIN` is
    // how rustup's cargo proxy picks a toolchain, and a cargo that is not a
    // proxy ignores it. A host without the pinned channel fails at the start
    // of the run, naming the channel, instead of mid-compile on a rustc
    // version the crates refuse.
    const layer = WorkspaceDeclaration.rustToolchain(context.index.workspace)
    if (layer?.channel !== undefined && env["RUSTUP_TOOLCHAIN"] === undefined) {
      env["RUSTUP_TOOLCHAIN"] = layer.channel
    }
    // `offline: true` says "resolve only from what the fetch delivered". The
    // `--offline` flag says that to this cargo and to nothing else, and a
    // cargo test that spawns a nested cargo — trybuild's compile-fail suites
    // are the common case — would have that nested process reach for the
    // registry and fail against the sandbox. `CARGO_NET_OFFLINE` is the same
    // statement in the form a child process inherits.
    if (attrMember(attrs, "offline") === true && env["CARGO_NET_OFFLINE"] === undefined) {
      env["CARGO_NET_OFFLINE"] = "true"
    }
  }
  if (cargoHome !== undefined && env["CARGO_HOME"] === undefined) {
    env["CARGO_HOME"] = cargoHome
    absoluteEnv.push("CARGO_HOME")
  }

  if (rule === "Suite") {
    for (const member of attrTargets(attrs, "tests")) members.push(labelOf(context, member))
  }
  if (rule === "Alias") {
    const aliased = attrTargets(attrs, "target")[0]
    if (aliased !== undefined) aliasOf = labelOf(context, aliased)
  }
  if (rule === "Materialize") {
    const inner = attrTargets(attrs, "target")[0]
    if (inner !== undefined) materializeOf = labelOf(context, inner)
  }
  if (rule === "Clean") {
    for (const cleaned of attrTargets(attrs, "targets")) {
      const cleanedMetadata = Target.metadata(cleaned)
      const cleanedPath = packagePathOf(context, cleaned)
      const collectOut = (candidate: Target.AnyTarget, candidatePath: string): void => {
        const declaredOut = attrMember(Target.metadata(candidate).attrs, "outDirs")
        if (Array.isArray(declaredOut)) {
          for (const dir of declaredOut) {
            if (typeof dir === "string") cleanOutDirs.push(Input.resolvePath(candidatePath, dir))
          }
        }
      }
      collectOut(cleaned, cleanedPath)
      // A filegroup of build targets contributes its members' outDirs.
      for (const nested of cleanedMetadata.dependencies) collectOut(nested, packagePathOf(context, nested))
    }
    const paths = attrMember(attrs, "paths")
    if (Array.isArray(paths)) {
      for (const path of paths) {
        if (typeof path === "string") cleanPaths.push(path)
      }
    }
  }

  // Lane data: the per-rule execution payload of each W3 lane rule, reduced
  // from the validated attrs at plan time so execution never re-reads
  // declarations. A reduction that cannot settle is a typed refusal on the
  // node, never a partial payload.
  const implementationContext = contextOf(metadata)
  const labelFor = (member: Target.AnyTarget): string => labelOf(context, member)
  const testOperandPlan = (operand: Compose.FileSet): TestOperandPlan | string => {
    const operandTarget = Target.isTarget(operand) ? operand : operand.target
    if (Target.metadata(operandTarget).target === "Bundler.Rspack.resolve") {
      return { kind: "bundler-files", label: labelFor(operandTarget) }
    }
    const reduced = Compose.checkOperand(operand)
    if (typeof reduced === "string") return reduced
    return reduced._tag === "SourceSet"
      ? { kind: "sources", sources: reduced.sources }
      : { kind: "closure", entries: reduced.entries }
  }
  const gateLabelsOf = (gates: ReadonlyArray<Target.AnyTarget>): ReadonlyArray<readonly [string, string]> =>
    gates.map((gate) => [AgentTarget.targetIdentity(gate), labelFor(gate)] as const)
  const nativeRule = NativeRules.get(rule)
  if (nativeRule !== undefined && refusal === undefined) {
    const native = nativeRule.plan({
      rule,
      target,
      attrs,
      // The root package's canonical path is empty; Fetch output validation needs a cwd.
      packagePath: rule === "Fetch" && packagePath === "" ? "." : packagePath,
      labelFor,
      docsFiles: (check) => docsCheckFiles(context, check, declaredInputs, depLabels)
    })
    if (!native.ok) noteRefusal(native.refusal)
    else {
      selection = native.value
      outFiles.push(...native.value.outFiles ?? [])
      writeSet.push(...native.value.writeSet ?? [])
    }
  }

  if (nativeRule === undefined) {
    switch (rule) {
      case "Shell.Serve": {
        const serveAttrs = attrs as (typeof Shell.ServeAttrs)["Type"]
        const command = CoreRuleSelection.argvOf(argv)
        if (command !== undefined) {
          selection = {
            family: "service",
            rule,
            argv: command,
            lane: { kind: "serve", readiness: serveAttrs.readiness, health: serveAttrs.health, stop: serveAttrs.stop }
          }
        }
        break
      }
      case "Docker.Serve":
      case "Docker.Service":
        selection = {
          family: "service",
          rule,
          lane: { kind: "docker-service", attrs: attrs as (typeof Docker.ServeAttrs)["Type"] }
        }
        break
      case "Anvil.Fork":
        selection = {
          family: "service",
          rule,
          lane: { kind: "anvil-fork", attrs: attrs as (typeof Anvil.ForkAttrs)["Type"] }
        }
        break
      case "ImportClosure": {
        const closureAttrs = attrs as (typeof Compose.ImportClosureAttrs)["Type"]
        const entries = Compose.closureEntrySources(closureAttrs.entries, implementationContext)
        if (typeof entries === "string") noteRefusal(`ImportClosure: ${entries}`)
        else selection = { family: "files", rule, lane: { kind: "closure", entries } }
        break
      }
      case "Test": {
        const testAttrs = attrs as (typeof Compose.TestAttrs)["Type"]
        if (testAttrs.expect._tag === "FilesDigest") {
          if (testAttrs.toBe === "empty") noteRefusal("Files.digest must compare to a declared file")
          else {
            selection = {
              family: "files",
              rule,
              lane: {
                kind: "files-digest",
                targetLabel: labelFor(testAttrs.expect.target),
                expectedPath: Input.resolvePath(packagePath, testAttrs.toBe.path)
              }
            }
          }
          break
        }
        if (testAttrs.toBe !== "empty") {
          noteRefusal("Files.difference can only compare to \"empty\"")
          break
        }
        const left = testOperandPlan(testAttrs.expect.left)
        const right = testOperandPlan(testAttrs.expect.right)
        if (typeof left === "string") noteRefusal(`Test: ${left}`)
        else if (typeof right === "string") noteRefusal(`Test: ${right}`)
        else selection = { family: "files", rule, lane: { kind: "files-test", left, right } }
        break
      }
      case "Bundler.Rspack.resolve": {
        const resolveAttrs = attrs as (typeof BundlerTarget.ResolveAttrs)["Type"]
        selection = {
          family: "bundler",
          rule,
          lane: {
            kind: "bundler-resolve",
            payload: {
              configPath: Input.resolvePath(packagePath, resolveAttrs.config.path),
              entries: [...resolveAttrs.entries],
              mode: "development"
            }
          }
        }
        break
      }
      case "Bundler.Rspack.build": {
        const buildAttrs = attrs as (typeof BundlerTarget.BuildAttrs)["Type"]
        if (Target.metadata(buildAttrs.graph).target !== "Bundler.Rspack.resolve") {
          noteRefusal(
            `the graph of a bundler build must be a Bundler.Rspack.resolve target: ${labelFor(buildAttrs.graph)}`
          )
          break
        }
        const buildOutDirs = buildAttrs.outDirs.map((dir) => Input.resolvePath(packagePath, dir))
        outDirs.push(...buildOutDirs)
        selection = {
          family: "bundler",
          rule,
          lane: {
            kind: "bundler-build",
            graphLabel: labelFor(buildAttrs.graph),
            payload: {
              configPath: Input.resolvePath(packagePath, buildAttrs.config.path),
              environment: buildAttrs.environment,
              mode: buildAttrs.mode,
              env: buildAttrs.env === undefined ? {} : { ...buildAttrs.env },
              outDirs: buildOutDirs
            }
          }
        }
        break
      }
      case "Agent.Lint": {
        const lintAttrs = attrs as (typeof AgentTarget.LintAttrs)["Type"]
        selection = {
          family: "agent",
          rule,
          lane: {
            kind: "agent",
            flavor: "lint",
            payload: AgentTarget.lintPayload(lintAttrs, implementationContext),
            gateLabels: [],
            dataLabels: dataLabelsOf(lintAttrs.data, depLabels)
          }
        }
        break
      }
      case "Agent.Diff": {
        const diffAttrs = attrs as (typeof AgentTarget.DiffAttrs)["Type"]
        selection = {
          family: "agent",
          rule,
          lane: {
            kind: "agent",
            flavor: "diff",
            payload: AgentTarget.diffPayload(diffAttrs, implementationContext),
            gateLabels: gateLabelsOf(diffAttrs.gates),
            dataLabels: dataLabelsOf(diffAttrs.data, depLabels)
          }
        }
        break
      }
      case "Agent.Pr": {
        const prAttrs = attrs as (typeof AgentTarget.PrAttrs)["Type"]
        selection = {
          family: "agent",
          rule,
          lane: {
            kind: "agent",
            flavor: "pr",
            payload: AgentTarget.prPayload(prAttrs, implementationContext),
            gateLabels: gateLabelsOf(prAttrs.gates),
            dataLabels: dataLabelsOf(prAttrs.data, depLabels)
          }
        }
        break
      }
      case "Docs.Page": {
        // A page is the docs-verb spelling of an Agent.Diff: same payload
        // shape, same candidate/gate loop, so it rides the diff lane and no
        // second agent runtime exists.
        const pageAttrs = attrs as DocsPage.PageAttrs
        selection = {
          family: "agent",
          rule,
          lane: {
            kind: "agent",
            flavor: "diff",
            payload: DocsPage.pagePayload(pageAttrs, implementationContext),
            gateLabels: gateLabelsOf(pageAttrs.gates),
            dataLabels: dataLabelsOf(DocsPage.dataOf(pageAttrs), depLabels)
          }
        }
        break
      }
      case "Git.Commit":
        selection = { family: "outward", rule, lane: { kind: "git-commit" } }
        break
      case "Github.CiGen":
        selection = { family: "generated", rule, lane: { kind: "ci-gen" } }
        break
      case "Github.Setup":
      case "Github.Workflow":
        selection = { family: "value", rule, lane: { kind: "github-decl" } }
        break
      case "Npm.Pack": {
        if (context.managerBinary === undefined) {
          noteRefusal(
            `${rule} needs the workspace Node package manager; declare runtime, packageManager, and nodeModules on S.Workspace`
          )
          break
        }
        const packAttrs = attrs as (typeof NpmTarget.PackAttrs)["Type"]
        const manifestPath = Input.resolvePath(packagePath, packAttrs.manifest.path)
        let manifest: { readonly name?: unknown; readonly version?: unknown }
        try {
          manifest = JSON.parse(await Fs.readFile(NodePath.join(context.root, ...manifestPath.split("/")), "utf8"))
        } catch (cause) {
          noteRefusal(`could not read package manifest ${manifestPath}: ${Diagnostic.describe(cause)}`)
          break
        }
        if (
          typeof manifest.name !== "string" || manifest.name === "" || typeof manifest.version !== "string" ||
          manifest.version === ""
        ) {
          noteRefusal(`package manifest ${manifestPath} must declare non-empty name and version`)
          break
        }
        const tarball = `${manifest.name.replace(/^@/, "").replaceAll("/", "-")}-${manifest.version}.tgz`
        cwd = NodePath.posix.dirname(manifestPath)
        argv = [context.managerBinary, "pack"]
        outFiles.push(Input.resolvePath(cwd, tarball))
        selection = { family: "files", rule, lane: { kind: "npm-pack", manifestPath } }
        break
      }
      case "Git.Submodules":
      case "Git.Submodule": {
        const git = await resolveToken(Shell.toolToken({ _tag: "HostBin", name: "git" } as never))
        const submodulePlan = rule === "Git.Submodules"
          ? await GitSubmoduleExec.plan({
            root: context.root,
            packagePath,
            rule,
            attrs: attrs as (typeof GitTarget.SubmodulesAttrs)["Type"]
          })
          : await GitSubmoduleExec.plan({
            root: context.root,
            packagePath,
            rule,
            attrs: attrs as (typeof GitTarget.SubmoduleAttrs)["Type"]
          })
        noteRefusal(submodulePlan.refusal)
        argv = [
          git,
          "submodule",
          "update",
          "--init",
          "--recursive",
          "--",
          ...submodulePlan.paths
        ]
        outDirs.push(...submodulePlan.paths)
        // `git submodule update --init` registers each submodule in `.git/config`
        // and keeps its object store under `.git/modules`, and it reads the
        // superproject's index to learn the pinned gitlink, so the repository's
        // own directory is what the checkout writes besides the worktree paths.
        // The workspace's write-set guard still sees the worktree paths as the
        // declared outputs; `.git` is the tool's bookkeeping.
        writeSet.push(".git")
        externalReads.push(...submodulePlan.sources)
        selection = { family: "repository", rule, lane: { kind: "submodules", plan: submodulePlan } }
        break
      }
      case "Changesets.Version": {
        if (context.managerBinary === undefined) {
          noteRefusal(
            `${rule} needs the workspace Node package manager; declare runtime, packageManager, and nodeModules on S.Workspace`
          )
          break
        }
        argv = [context.managerBinary, "exec", "changeset", "version"]
        selection = { family: "value", rule, lane: { kind: "inert" } }
        break
      }
      case "Size.Budgets": {
        if (context.managerBinary === undefined) {
          noteRefusal(
            `${rule} needs the workspace Node package manager; declare runtime, packageManager, and nodeModules on S.Workspace`
          )
          break
        }
        argv = [context.managerBinary, "exec", "size-limit"]
        selection = { family: "value", rule, lane: { kind: "inert" } }
        break
      }
      case "Markdown.CodeBlocks": {
        if (context.managerBinary === undefined) {
          noteRefusal(
            `${rule} needs the workspace Node package manager; declare runtime, packageManager, and nodeModules on S.Workspace`
          )
          break
        }
        const codeAttrs = attrs as (typeof NodeArtifact.CodeBlocksAttrs)["Type"]
        selection = {
          family: "files",
          rule,
          lane: {
            kind: "markdown-code-blocks",
            file: Input.resolvePath(packagePath, codeAttrs.file.path),
            languages: [...codeAttrs.lang],
            context: (codeAttrs.context ?? []).map((page) => Input.resolvePath(packagePath, page.path))
          }
        }
        argv = [
          context.managerBinary,
          "exec",
          // vibelang, because a block that imports a workspace package
          // compiles that package's sources, and those may be VibeLang.
          "vibelang",
          // The blocks are explicit roots compiled from the workspace root;
          // TypeScript 7 refuses command-line files beside a tsconfig.json
          // (TS5112) unless told to ignore it.
          "--ignoreConfig",
          "--noEmit",
          "--strict",
          "--skipLibCheck",
          "--module",
          "Node16",
          "--moduleResolution",
          "Node16",
          // A workspace package whose `exports` point at `.ts` sources imports
          // its siblings with explicit `.ts` extensions; without this flag every
          // such file the block reaches fails TS5097 before the block is judged.
          "--allowImportingTsExtensions",
          // The options the workspace packages compile under, since a block that
          // imports a package also compiles the package: Node globals, the newest
          // lib the packages target, and the optional-property strictness Effect
          // Schema's types require. Without them the package's own sources fail
          // before the block is judged.
          "--target",
          "es2024",
          "--lib",
          "es2024,dom,dom.iterable",
          "--types",
          "node",
          "--exactOptionalPropertyTypes"
        ]
        break
      }
      case "Npm.Published": {
        if (context.managerBinary === undefined) {
          noteRefusal(
            `${rule} needs the workspace Node package manager; declare runtime, packageManager, and nodeModules on S.Workspace`
          )
          break
        }
        const publishedAttrs = attrs as (typeof NpmTarget.PublishedAttrs)["Type"]
        const manifestPath = Input.resolvePath(packagePath, publishedAttrs.manifest.path)
        const output = `.smthrs/npm-published/${sha256Hex(label).slice(0, 16)}`
        let manifest: { readonly name?: unknown }
        try {
          manifest = JSON.parse(await Fs.readFile(NodePath.join(context.root, ...manifestPath.split("/")), "utf8"))
        } catch (cause) {
          noteRefusal(`could not read package manifest ${manifestPath}: ${Diagnostic.describe(cause)}`)
          break
        }
        if (typeof manifest.name !== "string" || manifest.name === "") {
          noteRefusal(`package manifest ${manifestPath} must declare a non-empty name`)
          break
        }
        outDirs.push(output)
        argv = [context.managerBinary, "dlx", "pacote@21.0.0", "extract", manifest.name, output]
        selection = { family: "repository", rule, lane: { kind: "published", manifestPath } }
        break
      }
      case "Api.Compat": {
        const compatAttrs = attrs as (typeof NodeArtifact.ApiCompatAttrs)["Type"]
        selection = {
          family: "files",
          rule,
          lane: {
            kind: "api-compat",
            baselineLabel: labelFor(compatAttrs.baseline),
            surfaceLabel: labelFor(compatAttrs.surface),
            manifestPath: Input.resolvePath(packagePath, compatAttrs.manifest.path)
          }
        }
        break
      }
      case "Overlay":
        selection = { family: "files", rule, lane: { kind: "overlay" } }
        break
      case "Cron":
        selection = { family: "value", rule, lane: { kind: "inert" } }
        break
      case "Npm.Downstream":
        selection = { family: "value", rule, lane: { kind: "unimplemented" } }
        noteRefusal(notImplementedRunner(rule))
        break
      case "Npm.Publish":
      case "Changesets.Publish":
        selection = { family: "outward", rule, lane: { kind: "outward", required: ["NPM_TOKEN"] } }
        noteRefusal(notImplementedOutward(rule))
        break
      case "Github.Pr":
      case "Github.Release":
      case "Github.Pages":
      case "Git.Pr":
        selection = { family: "outward", rule, lane: { kind: "outward", required: ["GITHUB_TOKEN"] } }
        noteRefusal(notImplementedOutward(rule))
        break
      case "Memory.Retain":
        selection = { family: "outward", rule, lane: { kind: "memory-retain" } }
        break
      case "Cargo.Fetch":
      case "Cargo.Build":
      case "Cargo.Test":
      case "Cargo.Nextest":
      case "Cargo.Clippy":
      case "Cargo.Deny":
      case "Cargo.Fmt":
      case "Cargo.Doc":
        selection = {
          family: "language",
          rule,
          lane: {
            kind: "cargo",
            commands: commands ?? [],
            outFiles: cargoOutFiles,
            crates: cargoCrates,
            binaries: rule === "Cargo.Build" ? Cargo.binaries(attrs, cargoSelections) : []
          }
        }
        break
      case "Repo.Target":
        if (repositoryResolution !== undefined && repositoryState !== undefined) {
          selection = {
            family: "repository",
            rule,
            lane: { kind: "repo-target", resolution: repositoryResolution, git: repositoryState }
          }
        }
        break
      default:
        break
    }
  }

  const lane = selection?.lane

  // Invoker preconditions settle at plan time, before any session, probe, or
  // gate runs: a missing or undeclared payload input is a typed needs-input
  // refusal; `approval: "required"` refuses unless the host's durable approval
  // store holds an approval for this exact revision, since an autonomous
  // invocation is never consent; and a gate that is itself an outward or Run target refuses the
  // consumer, since scheduling such a gate would execute its side effect in
  // the name of a check. Each is visible in `--plan` and costs nothing.
  if (lane?.kind === "agent" && lane.flavor !== "lint") {
    const decoded = Effect.runSyncExit(
      AgentSession.decodePayloadValues(lane.payload.payloadSpec, context.inputs)
    )
    if (Exit.isFailure(decoded)) {
      const value = Cause.squash(decoded.cause) as AgentTarget.AgentNeedsInput
      noteRefusal(`needs input: ${value.message} (expected: ${value.expected}); pass --input ${value.field}=<value>`)
    }
  }
  if (lane?.kind === "outward") {
    for (const required of lane.required) {
      const declaration = secrets.find((credential) => credential.secret.env === required)
      if (declaration === undefined) {
        noteRefusal(
          `${rule}: missing secret: declaration requires ` +
            `S.HttpSecret(S.Secret(${JSON.stringify(required)}), [...])`
        )
      }
    }
  }
  // A rule that drives the workspace package manager reads the declaration
  // that names it — the manifest a corepack shim resolves the manager version
  // from, and the lockfile and workspace file pnpm resolves the tree from.
  // They are declared on the workspace, so they never reach this target's
  // declared inputs and the confinement would hide them.
  if (context.managerBinary !== undefined && argv !== undefined) {
    readSet.push(...managerFilesOf(context.index.workspace))
    if (packagePath !== "") readSet.push(`${packagePath}/package.json`)
    if (context.managerBinary === "pnpm") {
      // Reuse Install's store, including in nested pnpm commands. Otherwise
      // pnpm probes the read-only workspace to choose a store before exec.
      env["pnpm_config_store_dir"] = `${PackageManager.storeRoot}/pnpm`
      env["pnpm_config_verify_deps_before_run"] = "false"
      absoluteEnv.push("pnpm_config_store_dir")
    }
    // pnpm 11 verifies the dependency tree before `run` and `exec` and installs
    // when it disagrees. A keyed, confined check would then reach the registry
    // and rewrite `node_modules` as a side effect of running `tsc`. Installing
    // is the `Npm.NodeModules` resource's business; a consumer of it never
    // installs. Pin pnpm's own run/exec setting in argv as well as the inherited
    // environment. Direct node_modules binaries do not accept pnpm's flags.
    if (
      context.managerBinary === "pnpm" &&
      NodePath.basename(argv[0]!).replace(/\.(?:cmd|exe)$/i, "") === context.managerBinary &&
      (argv[1] === "exec" || argv[1] === "run")
    ) {
      argv = [argv[0]!, "--config.verifyDepsBeforeRun=false", ...argv.slice(1)]
      if (selection?.family === "service" && selection.rule === "Shell.Serve") {
        selection = { ...selection, argv: [argv[0]!, ...argv.slice(1)] }
      }
    }
  }
  // An approval names the values its target runs with, so stamps resolve
  // here, into the revision and the planned commands, instead of just before
  // spawn: moving HEAD after a grant is a new revision, and execution runs
  // exactly the approved values. buildTime differs on every run, so no
  // grant could ever match it.
  const approvalRequired = attrMember(attrs, "approval") === "required"
  let stamps: Record<string, string> | undefined
  if (approvalRequired) {
    const lane = selection?.lane
    const planned = [
      ...(argv ?? []),
      ...Object.values(env),
      ...(lane?.kind === "docker-push" ? lane.commands.flat() : [])
    ]
    const tokens = StampExec.tokensIn(planned)
    if (tokens.some((token) => StampExec.nameOf(token) === "buildTime")) {
      noteRefusal(
        `approval required: ${label} stamps buildTime, which changes on every run, so no approval can name it; ` +
          "use a stable stamp such as commit or version"
      )
    } else if (tokens.length > 0) {
      const resolved = await Effect.runPromise(
        Effect.exit(Effect.tryPromise(() => StampExec.resolveTokens(context.root, tokens)))
      )
      if (Exit.isFailure(resolved)) {
        noteRefusal(
          `approval required: ${label} stamps could not be resolved: ${
            Diagnostic.describe(Cause.squash(resolved.cause))
          }`
        )
      } else {
        const values = resolved.value
        const pin = (text: string) => StampExec.substitute(text, values)
        argv = argv?.map(pin)
        env = Object.fromEntries(Object.entries(env).map(([name, value]) => [name, pin(value)]))
        if (lane?.kind === "docker-push") {
          selection = {
            ...selection,
            lane: { kind: "docker-push", commands: lane.commands.map((command) => command.map(pin)) }
          } as typeof selection
        }
        stamps = Object.fromEntries(tokens.map((token) => [token, values.get(token)!]))
      }
    }
  }
  // The approval binds to this exact revision: the label, the rule, the
  // effective attrs with each dependency's content key substituted, the
  // declared inputs, the dependency keys, the resolved tools, the
  // invocation's `--input` values and the pinned stamp values. Any edit,
  // rebuilt image, moved input or moved HEAD is a new revision that needs its
  // own approval.
  const approval = approvalRequired
    ? Planner.keyOf({
      body: { approval: label, target: rule },
      inputs: {
        attrs: Planner.attrsValue(attrs, depKeys, inputDigests),
        declared: declaredInputs,
        dependencies: dependencyRows,
        toolchain,
        invocation: context.inputs,
        ...(stamps === undefined ? {} : { stamps })
      },
      layers: [],
      capabilities: []
    })
    : undefined
  if (approval !== undefined) {
    if (context.approvals === undefined) {
      noteRefusal(
        `approval required: ${label} declares approval: "required"; this host has no approval store, ` +
          "so the invocation refuses before any effect"
      )
    } else if (!(await context.approvals.granted({ root: context.root, label, digest: approval }))) {
      noteRefusal(
        `approval required: ${label} declares approval: "required" and revision ${approval.slice(0, 12)} ` +
          `is not approved; approve it with: smthrs approvals grant ${label}`
      )
    }
  }
  for (const gate of attrTargets(attrs, "gates")) {
    const gateRule = Target.metadata(gate).target
    if ((RulePolicy.of(gateRule).outward === true)) {
      noteRefusal(
        `gates must be check/test-capable targets; ${labelOf(context, gate)} is ${gateRule}, ` +
          "an outward/Run target, and cannot gate"
      )
    }
  }
  // A declared HTTPS audience the planned payload never names through
  // `S.SecretOrigin` would spawn and then fail at the proxy, which cannot
  // substitute inside a TLS tunnel. The exec boundary refuses it too; here
  // the fix is visible in `--plan` before anything spawns. It is noted last, so
  // an approval or gate refusal, which blocks the invocation outright, wins.
  if (argv !== undefined && secrets.length > 0) {
    for (const problem of Exec.unservableAudiences({ argv, env, secrets })) noteRefusal(`${rule}: ${problem}`)
  }

  // NodeModule is an installation dependency, not an executable reference.
  // ambient.lockfile below hashes the FULL lockfile (not a package slice),
  // including integrity and patch records. That fixes installed bytes under
  // the immutable-install contract; arbitrary local edits to module contents
  // need file/closure inputs. NodeModuleBin additionally hashes its entry file.
  const moduleRefs: Array<Record<string, unknown>> = []
  collectTagged(attrs, "NodeModule", moduleRefs, new Set())
  for (const reference of moduleRefs) {
    const packageName = String(reference["package"])
    toolchain.push({ tag: "NodeModule", package: packageName, version: await moduleVersion(context.root, packageName) })
  }

  // Process generators key their cached checks by the current write set.
  // Declarative emit always checks through the confined generated-file readers;
  // fingerprinting it here would read outputs before their parent admission.
  let writeSetState: unknown = null
  if (
    emit === undefined && (
      rule === "Generate" || rule === "Shell.Diff" || rule === "Changesets.Version" ||
      rule === "Owners.Codeowners" || rule === "Owners.Tree"
    )
  ) {
    const states: Array<unknown> = []
    for (const pattern of writeSet) {
      // A write set is not an input glob over the declaring package: its
      // paths are the generator's own wherever they live, so a nested
      // package's PACKAGE.ts must not bound the expansion to nothing.
      const matches = await Input.expandGlob(context.root, "", pattern, {
        cacheDirectory: context.cacheDirectory,
        packageScoped: false,
        repositoryBoundaries: Object.values(context.index.workspace.repos ?? {}).map((repo) => repo.path),
        signal: context.signal,
        io: context.services.io,
        walks: context.walks
      })
      const files = await Input.digestFiles(context.root, matches, {
        signal: context.signal,
        io: context.services.io,
        digests: context.digests
      })
      states.push({ pattern, digest: Input.digestText(JSON.stringify(files)) })
    }
    writeSetState = states
  }

  const declaredGates = attrTargets(attrs, "gates").map((gate) => labelOf(context, gate))
  // An Agent.Diff or Agent.Pr runs its gates inside the candidate/gate loop,
  // against each candidate, so they are not pre-act gates of the node: a gate
  // that is red on the pre-candidate tree (the test the fix must make pass)
  // is exactly what the loop exists to turn green. A Git.Commit judges its
  // gates against the tree it is about to record, which is not the live tree
  // when unstaged or untracked changes sit outside its scope. Their own
  // execution dependencies (the data a gate needs materialized) hoist onto
  // the consumer so the candidate run finds them settled.
  const loopGated = rule === "Agent.Diff" || rule === "Agent.Pr" || rule === "Docs.Page" || rule === "Git.Commit"
  const gateDeps = loopGated ? [] : declaredGates

  // Execution edges: what must settle green before this node runs.
  let executionDeps: Array<string>
  if ((RulePolicy.of(rule).keyOnly === true) || refusal !== undefined) {
    executionDeps = []
  } else if (rule === "Alias") {
    executionDeps = aliasOf === undefined ? [] : [aliasOf]
  } else if (rule === "Materialize") {
    executionDeps = materializeOf === undefined ? [] : [materializeOf]
  } else if (rule === "Suite") {
    executionDeps = [...members]
  } else {
    const serviceSet = new Set(serviceDeps)
    const loopGateSet = new Set(loopGated ? declaredGates : [])
    const loopGateNeeds: Array<string> = []
    const pendingGates = loopGated ? [...declaredGates] : []
    const visitedGates = new Set<string>()
    while (pendingGates.length > 0) {
      const gateLabel = pendingGates.pop()!
      if (visitedGates.has(gateLabel)) continue
      visitedGates.add(gateLabel)
      const gate = context.nodes.get(gateLabel)!
      // Alias and Suite edges name checks, not products. Judge those checks
      // inside the candidate tree; only leaf checks' real prerequisites hoist.
      if (gate.rule === "Alias" || gate.rule === "Suite") pendingGates.push(...gate.dependencies)
      else loopGateNeeds.push(...gate.dependencies)
    }
    executionDeps = [
      ...new Set([
        ...dependencyRows.map((row) => row.label).filter((depLabel) =>
          !serviceSet.has(depLabel) && !loopGateSet.has(depLabel)
        ),
        ...hoistedDeps,
        ...loopGateNeeds
      ])
    ]
  }

  const movingService = services.some((service) => {
    const serviceMetadata = Target.metadata(service)
    return serviceMetadata.target === "Anvil.Fork" &&
      attrMember(serviceMetadata.attrs, "forkBlockNumber") === "latest"
  })
  // `withPlannedMode` flips a declared `check` generator to `write` after the
  // rule evaluated its own `cache` predicate, so `view.cacheable` still carries
  // the declaration's answer: `TargetIndex` and `FactoryProjection` both say
  // "cacheable unless mode is write" and both were planned cacheable anyway.
  // A replayed verdict writes no file, so the second `--write` on a machine
  // that had written once was a silent no-op — `smthrs target
  // '//:targetIndex' --write` reported `hit` and left `.smithers/target-index.json`
  // stale, which is how run 11763 (main 2722d0e5) could fail `checks` on that
  // file alone. A planned write is therefore never cacheable.
  const plannedWrite = mode === "write" && plannedModeRules.has(rule)
  // `Npm.Published` extracts the registry's current `latest`, which its key
  // does not hold, so a consumer keyed on it (an `Api.Compat` baseline) would
  // replay a verdict against a version the registry has since replaced.
  const movingDependency = directDependencies.some((dependency) =>
    Target.metadata(dependency).target === "Npm.Published"
  )
  // A test runner, type checker or linter is reused only with evidence that
  // its run read nothing its key does not cover; see CacheEvidence. A
  // declaration that asserts `cache: true` keeps its own promise instead.
  const evidenceDecision = CacheEvidence.rules.has(rule) && !view.cacheable
    ? CacheEvidence.decide({
      rule,
      attrs,
      sandbox,
      mechanism: context.index.workspace.sandboxes?.sandboxes["default"],
      services: services.length,
      installed: installedProblem,
      cache: attrMember(attrs, "cache")
    })
    : undefined
  const evidence = evidenceDecision !== undefined && CacheEvidence.isEvidence(evidenceDecision)
    ? evidenceDecision
    : undefined
  // A tree that could not be measured is missing from the key, so nothing
  // that could read it is reused, whatever its declaration asserts.
  const cacheable = RulePolicy.of(rule).cache !== false && attrMember(attrs, "cache") !== false &&
    refusal === undefined && pendingInstallations.length === 0 && !movingService && !movingDependency &&
    !plannedWrite && installedProblem === undefined &&
    (view.cacheable || RulePolicy.cacheable(rule, mode, repositoryState?.dirty) || evidence !== undefined)

  // Why a green run of this node stores nothing, where the plan can say: the
  // reason an evidence rule's contract is incomplete, or a tool rule that
  // reuses no result as it is planned here.
  const uncachedBecause = evidenceDecision !== undefined && !CacheEvidence.isEvidence(evidenceDecision)
    ? evidenceDecision.reason
    : !cacheable && (catalogToolBody || rule === "NodeTest" || rule === "NodeBench")
    ? `${rule} results are not reused`
    : undefined

  const spawnEnvironment = Exec.toolEnvironment(
    env,
    context.remoteCache === undefined ? [] : Workspace.credentialEnvNames(context.remoteCache.credentials),
    {},
    context.nixEnvironment === undefined ? undefined : {
      path: context.nixEnvironment.path.join(NodePath.delimiter),
      variables: context.nixEnvironment.variables
    }
  )
  const declaredEnvironment = { ...context.nixEnvironment?.variables, ...env }
  const environmentDigest = sha256Hex(JSON.stringify(
    Object.keys(spawnEnvironment).sort()
      .filter((name) => name in declaredEnvironment || !["HOME", "TMPDIR", "TEMP", "TMP"].includes(name))
      .filter((name) => !unkeyedEnvironment.includes(name))
      .map((
        name
      ) => [name, name in declaredEnvironment || selectedEnvironment.has(name) ? spawnEnvironment[name] : true])
  ))
  const executable: Array<unknown> = []
  let identityProblem: string | undefined
  const executableCommands = argv === undefined ? [] : [argv[0]!, ...spawnedTools]
  if (argv !== undefined || catalogToolBody) {
    const helper = spawnEnvironment["SMITHERS_WORKSPACE_JJ_EXPORT_BINARY"]
    if (helper) executableCommands.push(helper)
    for (const name of ["SDKROOT", "DEVELOPER_DIR"]) {
      const path = spawnEnvironment[name]
      if (!path) continue
      const absolute = NodePath.resolve(context.root, cwd, path)
      let digest = context.sdkDigests.get(absolute)
      if (digest === undefined) {
        digest = SdkIdentity.identify(absolute, context.root)
        context.sdkDigests.set(absolute, digest)
      }
      if (digest === null) identityProblem ??= `cannot identify ${name}`
      else executable.push({ name, path, digest })
    }
  }
  const text = argv === undefined ? undefined : ShellWords.commandText(argv)
  let named: ReadonlyArray<string> = []
  if (text !== undefined) {
    const known = context.shellCommands.get(text)
    named = known ?? ShellWords.commands(text)
    if (known === undefined) context.shellCommands.set(text, named)
  }
  let executableContext: ExecutableContext | undefined
  for (const command of new Set([...executableCommands, ...named])) {
    // A producer's executable is hashed after its dependency settles.
    if (targetExecutablePaths.some((path) => command === `${workspaceRootToken}/${path}`)) continue
    const selected = pathTools.find((tool) => tool.name === command)?.path ?? command
    const expanded = selected.replaceAll(workspaceRootToken, context.root)
    const path = NodePath.isAbsolute(expanded) ?
      expanded :
      /[/\\]/.test(expanded) ?
      NodePath.resolve(context.root, cwd, expanded) :
      onPath(context, expanded, spawnEnvironment)
    // The text is read, not parsed: a bare word no directory on `PATH` holds
    // is a function, a builtin, a `case` pattern or a here-document line. Were
    // it a program after all, the run exits 127, and a failed run is not kept.
    if (path === undefined && !executableCommands.includes(command)) continue
    let identity: unknown
    if (path !== undefined && Exec.isExecutableFile(path)) {
      executableContext ??= { ...context, environment: spawnEnvironment }
      identity = await binaryIdentity(executableContext, path).catch(() => undefined)
    }
    if (identity === undefined) identityProblem ??= `cannot identify executable ${JSON.stringify(command)}`
    else executable.push(identity)
  }
  // A shell command finds its tools by name, so it is shown what `PATH`
  // gives the host, and keyed by each file that chooses a shim's version.
  // Docker takes its tools from the image.
  let hostTools: PackageNode["hostTools"]
  if (isShellExec && context.index.workspace.sandboxes?.sandboxes["default"]?._tag !== "SandboxDocker") {
    const searchPath = String(spawnEnvironment["PATH"])
    let found = context.hostTools.get(searchPath)
    if (found === undefined) {
      found = HostTools.resolve(context.root, spawnEnvironment)
      context.hostTools.set(searchPath, found)
    }
    const tools = await found
    if (tools.selections.length > 0) executable.push({ _tag: "ToolVersions", selections: tools.selections })
    externalReads.push(...tools.reads.filter((read) => !externalReads.includes(read)))
    hostTools = { links: tools.links, privateLinks: tools.privateLinks }
  }
  const cacheReason = identityProblem ?? uncachedBecause
  const suiteLinks: Array<{ readonly path: string; readonly target: string }> = []
  // Native tools can live under the host's /tmp, which bubblewrap hides.
  // Admit both the launcher and its real installation, including shebang
  // interpreters. Docker gets its toolchain from the image instead.
  if (context.index.workspace.sandboxes?.sandboxes["default"]?._tag !== "SandboxDocker") {
    const temporaryRoots = new Set(["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp", NodeOs.tmpdir()])
    for (const root of [...temporaryRoots]) {
      if (NodeFs.existsSync(root)) temporaryRoots.add(NodeFs.realpathSync(root))
    }
    const identities: Array<Record<string, unknown>> = []
    collectTagged([toolchain, executable], "Executable", identities, new Set())
    // A suite is shown no program it did not declare, so its runtime and
    // package manager are shown as themselves, not as the `PATH` directory
    // they sit in: `~/.local/bin` holds `pnpm` beside every other program.
    const suite = rule === "Vitest" || rule === "VitestBench"
    const searched = new Set(
      suite
        ? String(spawnEnvironment["PATH"] ?? "").split(NodePath.delimiter)
          .filter((entry) => NodePath.isAbsolute(entry) && NodeFs.existsSync(entry))
          .map((entry) => NodeFs.realpathSync(entry))
        : []
    )
    for (const identity of identities) {
      for (const field of ["source", "path"]) {
        const path = String(identity[field])
        if (!NodePath.isAbsolute(path)) continue
        // A name that is a link is placed as that link, and each link it
        // leads through, so the name resolves to the file the key holds.
        if (suite && field === "source" && path !== identity["path"]) {
          for (const link of linkChain(path)) {
            if (!suiteLinks.some((placed) => placed.path === link.path)) suiteLinks.push(link)
          }
          continue
        }
        // npm executables often live in package/bin and import package/dist.
        // Admit that one installed package, never its sibling packages or the
        // containing node_modules tree. Use the final segment for pnpm stores.
        const installedPackage = /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/.exec(path)?.[1]
        if (suite && installedPackage === undefined && searched.has(NodePath.dirname(path))) {
          if (!externalReads.includes(path)) externalReads.push(path)
          continue
        }
        const directory = installedPackage ?? NodePath.dirname(path)
        // Keep the private temp root and undeclared workspace inputs hidden.
        const read = temporaryRoots.has(directory) || Path.contains(directory, context.root) ? path : directory
        if (!externalReads.includes(read)) externalReads.push(read)
      }
    }
    // A toolchain SDK is an installed tree, not a bin directory. Admitting
    // only the directories its executables sit in left the rest of the tree
    // hidden, which is invisible on a host whose SDK happens to live under a
    // broad runtime grant (`/usr`, `/opt/homebrew`, `/nix/store`) and fatal on
    // one where it does not: a Go under a hosted tool cache reported
    // "cannot find package" for every package in the module under test,
    // because `$GOROOT/src` was unreadable.
    const roots: Array<Record<string, unknown>> = []
    collectTagged([toolchain, executable], "ExecutableRoot", roots, new Set())
    for (const root of roots) {
      const path = String(root["path"])
      // A root that swallows the workspace, or one inside it, would open
      // undeclared workspace inputs; the executables above stay admitted.
      if (!NodePath.isAbsolute(path)) continue
      if (Path.contains(path, context.root) || Path.contains(context.root, path)) continue
      if (!externalReads.includes(path)) externalReads.push(path)
    }
  }

  if (suiteLinks.length > 0) {
    hostTools = { links: [...(hostTools?.links ?? []), ...suiteLinks], privateLinks: hostTools?.privateLinks ?? [] }
  }

  const dependencyInstallations = new Set<string>()
  if (context.index.workspace.nodeModules !== undefined) {
    for (const directory of nodeModulesDirectories([cwd, packagePath])) {
      const absolute = NodePath.join(context.root, ...directory.split("/"))
      if (!NodeFs.existsSync(absolute)) continue
      // Only an installed tree earns a grant. A link to any other host
      // directory stays closed; the runner rechecks this path before each use.
      const installation = NodeFs.realpathSync(absolute)
      if (NodePath.basename(installation) === "node_modules") dependencyInstallations.add(installation)
    }
  }

  const keyMaterial: Planner.KeyMaterial = {
    body: {
      flow: target._tag,
      target: rule,
      // Separate packages often declare the same source group. Cache records
      // are label-bound, so one shared key would overwrite the other labels.
      ...(rule === "Filegroup" ? { label } : {}),
      // `metadata.implementationDigest` is deliberately absent: function
      // identity carries per-process entropy (closures cannot be inspected),
      // so it can never answer a cross-process hit. The ambient
      // implementation fingerprint in `inputs` covers every byte of the
      // executor and rule implementations instead.
      schemas: metadata.schemaIdentity,
      mode,
      cwd,
      outputs: outDirs.length === 0 && outFiles.length === 0 ? null : { dirs: [...outDirs], files: [...outFiles] },
      executionFormat: Planner.EXECUTION_FORMAT,
      packageFormat: PACKAGE_EXECUTION_FORMAT,
      // Both keys share this body. A missed read in an older record can
      // match even a newly recognized variable when it is unset today.
      ...(given.env.length > 0 || observedVariables.length > 0 ? { environmentReads: 2 } : {})
    },
    inputs: {
      ambient: context.ambient,
      attrs: Planner.attrsValue(attrs, depKeys, inputDigests),
      declared: declaredInputs,
      dependencies: dependencyRows,
      toolchain,
      execution: argv === undefined && !catalogToolBody ? null : { environmentDigest, executable },
      overlays: overlays.map(({ digest, path, source }) => ({ digest, path, source })),
      ...(graphResolveNode === undefined ? {} : { bundlerGraph: graphKeySentinel }),
      submodules: lane?.kind === "submodules"
        ? lane.plan.gitlinks.map((link) => ({ path: link.path, sha: link.sha }))
        : null,
      writeSetState,
      repository: repositoryResolution === undefined || repositoryState === undefined
        ? null
        : {
          name: repositoryResolution.repoName,
          path: repositoryResolution.repoPath,
          label: repositoryResolution.label,
          args: repositoryResolution.args,
          head: repositoryState.head,
          dirty: repositoryState.dirty,
          status: repositoryState.status
        }
    },
    layers: [],
    capabilities: RulePolicy.capabilities(rule, mode, sandbox, outDirs.length > 0 || outFiles.length > 0)
  }

  // A shell test that asks to be observed is found by its declaration alone.
  // The files it reads are in the records stored under this key, never in
  // the key: a dependency enters by label, a declared input not at all, and
  // the lockfile is one more file a run may read. Every variable the run
  // sees enters by value, the search path, the home directory and the
  // temporary directory included: they decide which files a run looks for,
  // and a record holds only the paths one run looked at. The workspace root
  // inside a value is written as a token, so a search path that names
  // `node_modules/.bin` keys alike in every checkout. The variables
  // `observe.env` names are the one exception: each is in a record when its
  // run could have used it, and in no key.
  const machine = rule === "Shell.Test" || rule === "Shell.Build"
    ? attrMember(attrs, "machine") as string | undefined
    : undefined
  const observed = observe === undefined || observe === false
    ? undefined
    : {
      key: Planner.keyOf({
        body: keyMaterial.body,
        inputs: {
          observed: ObservedReads.format,
          ...ObservedReads.recorderKey(),
          ambient: { ...context.ambient, lockfile: null },
          attrs: Planner.attrsValue(attrs, depLabels, new Map()),
          dependencies: dependencyRows.map((row) => row.label),
          toolchain,
          execution: {
            environment: Object.fromEntries(
              Object.entries(spawnEnvironment).flatMap(([name, value]) =>
                observedVariables.includes(name)
                  ? []
                  : [[name, String(value).replaceAll(context.root, workspaceRootToken)]]
              )
            ),
            executable
          }
        },
        layers: [],
        capabilities: keyMaterial.capabilities
      }),
      ignore: observe === true ? [] : (observe as { readonly ignore?: ReadonlyArray<string> }).ignore ?? [],
      quiet: observe === true ? [] : (observe as { readonly quiet?: ReadonlyArray<string> }).quiet ?? [],
      readAsData: observe === true ? [] : (observe as { readonly readAsData?: ReadonlyArray<string> }).readAsData ?? [],
      byValue: observe === true ? [] : (observe as { readonly byValue?: ReadonlyArray<string> }).byValue ?? [],
      variables: Object.fromEntries(
        observedVariables.map((name) => [name, spawnEnvironment[name]])
      )
    }

  // A bundler build's or declaration-cutoff target's template keeps its
  // dynamic sentinels for execution. Declaration-cutoff previews substitute
  // full upstream runtime keys (avoiding stale pre-build disk reads) and
  // preserve `runtimeKeyPreview` for downstream runtime dependency propagation.
  let keyTemplate: Planner.KeyMaterial | undefined
  let previewMaterial = keyMaterial
  const declarationDepLabels = [...declarationDepNodes.keys()].sort()
  if (graphResolveNode !== undefined || declarationDepLabels.length > 0) {
    keyTemplate = keyMaterial
  }
  if (graphResolveNode !== undefined) {
    const digest = await graphDigestOf(context, graphResolveNode)
    previewMaterial = keyMaterialWithGraph(
      previewMaterial,
      digest === undefined ? graphResolveNode.keyPreview : `bundler-graph:${digest}`
    )
  }
  let runtimeKeyPreview: string | undefined
  if (declarationDepLabels.length > 0) {
    const runtimeResolved: Record<string, string> = {}
    for (const declLabel of declarationDepLabels) {
      const producer = declarationDepNodes.get(declLabel)!
      runtimeResolved[declLabel] = producer.runtimeKeyPreview ?? producer.keyPreview
    }
    previewMaterial = keyMaterialWithDeclarationDeps(previewMaterial, runtimeResolved)
    runtimeKeyPreview = Planner.keyOf(previewMaterial)
  }

  // Key-material forensics: SMTHRS_DEBUG_KEYS=<file> appends every node's
  // injective encoding, so two runs' keys can be diffed byte for byte.
  if (process.env["SMTHRS_DEBUG_KEYS"] !== undefined) {
    NodeFs.appendFileSync(
      process.env["SMTHRS_DEBUG_KEYS"],
      `=== ${label}\n${Planner.encodeKeyMaterial(previewMaterial)}\n`
    )
  }
  // Only complete native payloads become ordinary planned nodes. Failed
  // reductions have an explicit non-executable variant and keep their refusal.
  if (selection === undefined && refusal === undefined) selection = CoreRuleSelection.select(rule, argv)
  const chosen: RuleContract.Selection | RuleContract.Refused = selection ?? {
    family: "refused",
    rule,
    lane: undefined,
    refusal: refusal!
  }
  const node: PlannedKindNode = {
    planningKind: kind,
    label,
    target: rule,
    kinds: await RepoResolution.effectiveKinds(
      context.repoResolutions,
      target,
      context.signal
    ),
    attrs,
    dependencies: executionDeps,
    declaredInputs,
    declaredOutputs: view.outputs,
    cacheable: cacheable && identityProblem === undefined,
    cacheLookup: "not-wired",
    wouldRun: true,
    keyMaterial: previewMaterial,
    keyPreview: Planner.keyOf(previewMaterial),
    ...(approval === undefined ? {} : { approval }),
    ...(targetExecutablePaths.length === 0 ? {} : { targetExecutablePaths }),
    ...(context.nixEnvironment === undefined ? {} : {
      nixEnvironment: {
        storePath: context.nixEnvironment.storePath,
        hash: context.nixEnvironment.hash,
        closure: context.nixEnvironment.closure,
        path: context.nixEnvironment.path,
        variables: context.nixEnvironment.variables
      }
    }),
    mode,
    packagePath,
    declaration: target,
    serviceDeps,
    keyTemplate,
    ...(declarationDepLabels.length === 0 ? {} : { declarationDepLabels }),
    ...(runtimeKeyPreview === undefined ? {} : { runtimeKeyPreview }),
    refusal,
    sandbox,
    secrets,
    argv,
    shards,
    timeoutMs,
    cwd,
    env,
    absoluteEnv,
    ...(pathTools.length === 0 ? {} : { pathTools }),
    bunTemplate,
    writeSet,
    readSet,
    externalReads,
    ...(hostTools === undefined ? {} : { hostTools }),
    ...(dependencyInstallations.size === 0 ? {} : { dependencyInstallations: [...dependencyInstallations] }),
    ...(installedTrees.length === 0 ? {} : { installedTrees }),
    ...(evidence === undefined ? {} : { evidence }),
    ...(observed === undefined ? {} : { observed }),
    ...(machine === undefined ? {} : { machine }),
    ...(cacheReason === undefined ? {} : { uncachedBecause: cacheReason }),
    outDirs,
    outFiles,
    ...(emptyOutDirs.length === 0 ? {} : { emptyOutDirs }),
    overlays,
    emit,
    stdoutPath,
    members,
    aliasOf,
    materializeOf,
    gateDeps,
    cleanOutDirs,
    cleanPaths,
    ...chosen
  }
  context.visiting.delete(target)
  const finalNode = rule === "Vitest" && options.skipVitestUnits !== true && pendingInstallations.length === 0
    ? await VitestUnits.expandVitestNode(
      {
        root: context.root,
        cacheDirectory: context.cacheDirectory,
        packageFormat: PACKAGE_EXECUTION_FORMAT,
        signal: context.signal,
        io: context.services.io,
        digests: context.digests,
        walks: context.walks,
        nodes: context.nodes,
        store: () => planStore(context, "rowStore"),
        settledUnits: options.settledVitestUnits
      },
      node
    )
    : node
  context.nodes.set(label, finalNode)
  return finalNode
}

/**
 * Resolves a `Docs.Check` `inputs` attr to the file rows the planner keyed:
 * a declared file or glob contributes its own expanded rows, and a Filegroup
 * contributes the declared inputs of its planned node and, through nested
 * groups, of theirs.
 *
 * The rows are the planner's, not a second reading of the tree. Confinement,
 * symlink policy, size limits, and ignore rules all live in
 * `Input.expandGlob`/`Input.digestFile`, so a fresh digest pass here could
 * disagree with the key the node was admitted under. Reusing the plan rows
 * makes the verdict and the cache key the same bytes by construction.
 *
 * Returns the refusal text when a member cannot be keyed by content.
 */
const docsCheckFiles = (
  context: PlanContext,
  attrs: DocsCheck.Attrs,
  declaredInputs: ReadonlyArray<Workspace.ExpandedInput>,
  depLabels: ReadonlyMap<Target.AnyTarget, string>
): ReadonlyArray<Input.FileDigest> | string => {
  const rows = new Map<string, Input.FileDigest>()
  const expanded = new Map<Input.Declared, Workspace.ExpandedInput>()
  for (const input of declaredInputs) expanded.set(input.declaration, input)
  const visited = new Set<string>()
  const walk = (label: string): void => {
    if (visited.has(label)) return
    visited.add(label)
    const dependency = context.nodes.get(label)!
    for (const input of dependency.declaredInputs) {
      if (input.declaration._tag === "GitDiff") continue
      for (const file of input.files) rows.set(file.path, file)
    }
    if (dependency.rule !== "Filegroup") return
    for (const inner of dependency.dependencies) walk(inner)
  }
  for (const member of attrs.inputs.flatMap((entry) => Array.isArray(entry) ? entry : [entry])) {
    if (Target.isTarget(member)) {
      const memberRule = Target.metadata(member).target
      const label = depLabels.get(member)!
      if (memberRule !== "Filegroup") {
        return `Docs.Check inputs must be files, globs, or Filegroup targets; ${label} is a ${memberRule}`
      }
      walk(label)
      continue
    }
    const input = expanded.get(member)!
    for (const file of input.files) rows.set(file.path, file)
  }
  return [...rows.values()].sort((left, right) => left.path < right.path ? -1 : 1)
}

/** The planned labels of a lane's `data` members that are targets; declared inputs live on the node itself. */
const dataLabelsOf = (
  data: ReadonlyArray<unknown>,
  depLabels: ReadonlyMap<Target.AnyTarget, string>
): ReadonlyArray<string> => {
  const labels: Array<string> = []
  for (const member of data) {
    for (const entry of Array.isArray(member) ? member : [member]) {
      if (!Target.isTarget(entry)) continue
      labels.push(depLabels.get(entry)!)
    }
  }
  return labels
}

/**
 * The flow-body generators whose output handling is a `mode` attr the
 * invocation may override: `--write` flips the declared `check` to `write`,
 * and a `check` invocation forces `check` on a declaration that asked to
 * write, so `ci` never mutates the file. Every other rule keeps the attrs its
 * declaration and verb view produced; `GithubCiGen` and `Tsconfig` stay out
 * because their `build` verb writes whatever the declaration says today, and
 * the executor suite pins that.
 */
const plannedModeRules: ReadonlySet<string> = new Set(["FactoryProjection", "TargetIndex"])

const withPlannedMode = (rule: string, attrs: unknown, mode: Mode): unknown =>
  plannedModeRules.has(rule) && mode !== "execute" && typeof attrs === "object" && attrs !== null
    ? { ...attrs, mode }
    : attrs

/**
 * The factory projection carries the declarations the loader read from
 * `FACTORY.ts`, never ones a `PACKAGE.ts` wrote: the planner fills `factory`
 * and `home` here, the way the workspace toolchain fills a rule's runtime.
 * They ride in the attrs so the declaration's content is key material and
 * an edit to the factory re-keys the check. A workspace without a factory
 * leaves both unset, and the executor names the missing file.
 */
const withFactory = (rule: string, attrs: unknown, factory: PackageIndexModule.PackageIndex["factory"]): unknown =>
  rule === "FactoryProjection" && typeof attrs === "object" && attrs !== null
    ? {
      ...attrs,
      ...(factory === undefined ? {} : { factory: factory.factory }),
      ...(factory?.home === undefined ? {} : { home: factory.home })
    }
    : attrs

/**
 * A format check's `plugins` are the pins its configuration declares, read
 * here the way the workspace toolchain fills a rule's runtime: in the attrs
 * they are key material, the same on every host, and the rule's argv loads
 * each from the file the build verified against its pin rather than letting
 * dprint fetch it. A declaration that names its own `plugins` keeps them; a
 * configuration whose pins cannot be read leaves them unset, and the plan
 * says why the result is not reused.
 */
const withDprintPlugins = (context: PlanContext, rule: string, packagePath: string, attrs: unknown): unknown => {
  if (rule !== "Dprint" || typeof attrs !== "object" || attrs === null || "plugins" in attrs) return attrs
  const config = attrMember(attrs, "config") as { readonly path?: unknown } | undefined
  if (typeof config?.path !== "string") return attrs
  const plugins = DprintPlugins.pins(
    NodePath.join(context.root, ...Input.resolvePath(packagePath, config.path).split("/"))
  )
  return typeof plugins === "string" ? attrs : { ...attrs, plugins }
}

/** The segment characters `Input.expandGlob` treats as pattern syntax when it finds a static prefix. */
const globSyntax = /[*?[\]{}!()|@+]/

/**
 * Whether one declared glob names something on disk. A glob that matches a
 * file is present. One that matches nothing is still present when, for some
 * brace alternative, the static prefix (the path up to the first segment with
 * pattern syntax) holds a file: the directory exists and the pattern merely
 * selects nothing in it today. An alternative without pattern syntax is a file
 * path and must be that file. Every expansion goes through `Input.expandGlob`
 * with the rules planning applies (cache directory, child repositories,
 * `.gitignore`, exclusions); the package boundary is lifted, because it
 * decides which package owns a file, not whether the file exists.
 */
const globPresent = async (
  context: PlanContext,
  packagePath: string,
  declaration: Input.Glob,
  expandGlob: GlobExpansions
): Promise<boolean> => {
  const expand = (pattern: string | Input.Glob) => expandGlob(packagePath, pattern, false)
  if ((await expand(declaration)).length > 0) return true
  for (const alternative of braceExpand(Input.resolvePath(packagePath, declaration.pattern))) {
    const segments = alternative.split("/")
    const first = segments.findIndex((segment) => globSyntax.test(segment))
    if (first === -1) {
      const digest = await Input.digestFile(NodePath.join(context.root, alternative), {
        workspaceRoot: context.root,
        signal: context.signal,
        io: context.services.io,
        digests: context.digests
      })
      if (digest !== undefined) return true
      continue
    }
    const prefix = segments.slice(0, first).join("/")
    if (prefix === "" || (await expand(`//${prefix}/**`)).length > 0) return true
  }
  return false
}

/**
 * Expands one declared glob with the rules planning applies (cache directory,
 * child repositories, `.gitignore`, exclusions), given the package boundary
 * choice.
 */
type GlobExpansions = (
  packagePath: string,
  pattern: string | Input.Glob,
  packageScoped: boolean
) => Promise<ReadonlyArray<string>>

/**
 * One target-index check expands each distinct glob once. The absence and
 * package-crossing checks walk the same declarations, and targets in one
 * package share globs, so without this a `//...` index walked the tree about
 * 2.5 times per distinct glob (3,545 expansions for 1,414 globs, 34s).
 */
const globExpansions = (context: PlanContext): GlobExpansions => {
  const repositoryBoundaries = Object.values(context.index.workspace.repos ?? {}).map((repo) => repo.path)
  const expansions = new Map<string, Promise<ReadonlyArray<string>>>()
  return (packagePath, pattern, packageScoped) => {
    const key = JSON.stringify([
      packagePath,
      typeof pattern === "string" ? pattern : pattern.pattern,
      typeof pattern === "string" ? [] : pattern.exclude,
      packageScoped
    ])
    let expansion = expansions.get(key)
    if (expansion === undefined) {
      expansion = Input.expandGlob(context.root, packagePath, pattern, {
        cacheDirectory: context.cacheDirectory,
        repositoryBoundaries,
        packageScoped,
        signal: context.signal,
        io: context.services.io,
        walks: context.walks
      })
      expansions.set(key, expansion)
    }
    return expansion
  }
}

/**
 * The declared inputs of every target a pattern selects that do not exist on
 * disk. A `File` is absent when `Input.digestFile` finds no file; a `Glob` is
 * absent when {@link globPresent} says so, which is a missing static prefix,
 * not a pattern that merely matches nothing today. A file some selected
 * target writes is skipped: a missing generated file is its generator's drift
 * failure, not a stale declaration. `PnpmWorkspace` and `GitDiff` inputs name
 * no file to check.
 */
const absentInputsOf = async (
  context: PlanContext,
  pattern: string,
  listing: TargetIndex.Listing,
  expandGlob: GlobExpansions
): Promise<ReadonlyArray<MissingInput>> => {
  const generated = new Set(listing.targets.flatMap((row) => row.outputs))
  const missing: Array<MissingInput> = []
  for (const row of context.index.resolve(pattern)) {
    const metadata = Target.metadata(row.target)
    const packagePath = inputPackage(metadata, row.packagePath)
    const sourceFile = metadata.sourceFile === undefined
      ? undefined
      : Path.containedRelative(context.root, metadata.sourceFile)
    const absent = (path: string) =>
      missing.push({ path, label: row.label, sourceFile: sourceFile === undefined ? undefined : posix(sourceFile) })
    for (const declaration of metadata.inputs) {
      if (declaration._tag === "File") {
        const path = Input.resolvePath(packagePath, declaration.path)
        if (generated.has(path)) continue
        const digest = await Input.digestFile(NodePath.join(context.root, path), {
          workspaceRoot: context.root,
          signal: context.signal,
          io: context.services.io,
          digests: context.digests
        })
        if (digest === undefined) absent(path)
      } else if (declaration._tag === "Glob") {
        if (!(await globPresent(context, packagePath, declaration, expandGlob))) {
          absent(Input.resolvePath(packagePath, declaration.pattern))
        }
      }
    }
  }
  return missing
}

/** Compare the same declarations with and without the cache-key package boundary. */
const crossingInputsOf = async (
  context: PlanContext,
  pattern: string,
  expandGlob: GlobExpansions
): Promise<ReadonlyArray<CrossingInput>> => {
  const crossing = new Map<string, CrossingInput>()
  const packages = [...context.index.packages()].sort((a, b) => b.length - a.length)
  for (const row of context.index.resolve(pattern)) {
    const metadata = Target.metadata(row.target)
    const packagePath = inputPackage(metadata, row.packagePath)
    for (const declaration of metadata.inputs) {
      if (declaration._tag !== "Glob") continue
      if ((await expandGlob(packagePath, declaration, true)).length > 0) continue
      const files = await expandGlob(packagePath, declaration, false)
      if (files.length === 0) continue
      const path = Input.resolvePath(packagePath, declaration.pattern)
      const sourceFile = metadata.sourceFile === undefined
        ? undefined
        : Path.containedRelative(context.root, metadata.sourceFile)
      crossing.set(JSON.stringify([row.label, path]), {
        path,
        label: row.label,
        sourceFile: sourceFile === undefined ? undefined : posix(sourceFile),
        packages: [...new Set(files.map((file) => packages.find((dir) => dir === "" || file.startsWith(`${dir}/`))!))]
          .sort()
      })
    }
  }
  return [...crossing.values()].sort((a, b) => a.label.localeCompare(b.label) || a.path.localeCompare(b.path))
}

const reviewedCrossPackageGlobs = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ label: Schema.String, path: Schema.String }))
)

/** Exact reviewed membership: new crossings fail, and repaired entries must be removed. */
const checkCrossPackageGlobs = async (
  context: PlanContext,
  pattern: string,
  expandGlob: GlobExpansions
): Promise<void> => {
  const crossing = await crossingInputsOf(context, pattern, expandGlob)
  const reviewFile = NodePath.join(context.root, ".smithers/cross-package-globs.json")
  let reviewed: ReadonlyArray<{ readonly label: string; readonly path: string }> = []
  try {
    const text = await Fs.readFile(reviewFile, "utf8")
    reviewed = Schema.decodeUnknownSync(reviewedCrossPackageGlobs)(text)
  } catch (cause) {
    if (!(typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT")) {
      throw new CrossPackageGlobReviewInvalid({
        reason: "unreadable",
        entries: [],
        cause,
        message: "cross_package_glob_review_invalid: cannot read .smithers/cross-package-globs.json"
      })
    }
  }
  const key = (entry: { readonly label: string; readonly path: string }) => JSON.stringify([entry.label, entry.path])
  const actual = new Set(crossing.map(key))
  const selected = new Set(context.index.resolve(pattern).map((row) => row.label))
  const stale = reviewed.filter((entry) =>
    (pattern === "//..." || selected.has(entry.label)) && !actual.has(key(entry))
  )
  if (stale.length > 0) {
    throw new CrossPackageGlobReviewInvalid({
      reason: "stale",
      entries: stale,
      message: [
        "cross_package_glob_review_stale: remove repaired entries",
        ...stale.map((entry) => `  ${entry.path} declared by ${entry.label}`)
      ].join("\n")
    })
  }
  const allowed = new Set(reviewed.map(key))
  const unreviewed = crossing.filter((entry) => !allowed.has(key(entry)))
  if (unreviewed.length > 0) throw new DeclaredInputCrossesPackage(unreviewed)
}

/**
 * The target index carries the rows the planner built from the loaded
 * declarations, never ones a `PACKAGE.ts` wrote: they ride in the attrs so
 * every declaration the pattern covers is key material, and an edit to any
 * of them re-keys the check. Nothing here plans a target: the rows are
 * metadata and labeled edges, plus the child query a `Repo.Target` row needs.
 *
 * Before the rows ride, every declared input they name must exist: the
 * index refuses with {@link DeclaredInputMissing}, naming each absent path,
 * its target label and the declaring `PACKAGE.ts`, rather than commit a row
 * that points at nothing.
 */

const withTargetIndex = async (
  context: PlanContext,
  rule: string,
  attrs: unknown
): Promise<unknown> => {
  if (rule !== "TargetIndex" || typeof attrs !== "object" || attrs === null) return attrs
  const declared = (attrs as { readonly pattern?: unknown }).pattern
  const pattern = typeof declared === "string" ? declared : "//..."
  const resolver = context.repoResolutions
  const listing = await TargetIndex.build(resolver.index, pattern, resolver.environment, context.signal)
  const expandGlob = globExpansions(context)
  const missing = await absentInputsOf(context, pattern, listing, expandGlob)
  if (missing.length > 0) throw new DeclaredInputMissing(missing)
  await checkCrossPackageGlobs(context, pattern, expandGlob)
  return { ...attrs, targets: listing.targets }
}

/** The mode one root executes under, given the invocation. */
const rootMode = (rule: string, options: RunOptions): Mode => {
  if (!(RulePolicy.of(rule).check === true)) return "execute"
  if (options.write === true || options.fix === true) return "write"
  if (options.verb === "run") return "write"
  return "check"
}

/**
 * The workspace-relative files the package manager itself opens before it runs
 * anything: the manifest that names it, the lockfile it validates against, and
 * the workspace file that bounds the tree.
 *
 * The declaration lives on the workspace, not on the target, so it never
 * reaches a consumer's declared inputs. Without it a confined `pnpm exec tsc`
 * dies reading `package.json` — the manifest is what a corepack shim resolves
 * the manager version from, and what pnpm resolves the workspace root from.
 *
 * @category internal
 * @since 1.0.0
 */
export const managerFilesOf = (workspace: PackageIndexModule.PackageIndex["workspace"]): ReadonlyArray<string> => {
  const manager = workspace.packageManager as
    | { readonly manifest?: unknown; readonly lockfile?: unknown; readonly workspaces?: unknown }
    | undefined
  const nodeModules = workspace.nodeModules as
    | { readonly packageJson?: unknown; readonly workspaces?: unknown }
    | undefined
  if (manager === undefined && nodeModules === undefined) return []
  const paths: Array<string> = ["package.json"]
  for (
    const candidate of [
      manager?.manifest,
      manager?.lockfile,
      manager?.workspaces,
      nodeModules?.packageJson,
      nodeModules?.workspaces
    ]
  ) {
    const path = (candidate as { readonly path?: unknown } | undefined)?.path
    if (typeof path === "string" && path !== "") paths.push(Input.resolvePath("", path))
  }
  return paths
}

/**
 * The directories holding the files a run of a target is shown as declared:
 * its own inputs and those of every file group it reaches, the same walk the
 * confinement grants them by. A file inside an installed tree is left out,
 * because the tree holding it is what gets measured.
 */
const declaredFileDirectories = (
  nodes: ReadonlyMap<string, PackageNode>,
  declaredInputs: ReadonlyArray<Workspace.ExpandedInput>,
  dependencies: ReadonlyArray<string>
): ReadonlyArray<string> => {
  const directories = new Set<string>()
  const add = (inputs: ReadonlyArray<Workspace.ExpandedInput>): void => {
    for (const input of inputs) {
      for (const file of input.files) {
        const directory = NodePath.posix.dirname(file.path)
        if (!directory.split("/").includes("node_modules")) directories.add(directory)
      }
    }
  }
  add(declaredInputs)
  const seen = new Set<string>()
  const stack = [...dependencies]
  while (stack.length > 0) {
    const label = stack.pop()!
    if (seen.has(label)) continue
    seen.add(label)
    const dependency = nodes.get(label)!
    if (dependency.rule === "Filegroup") {
      add(dependency.declaredInputs.filter((input) => input.declaration._tag !== "GitDiff"))
    }
    stack.push(...dependency.dependencies)
  }
  return [...directories].sort()
}

/**
 * Installed dependency directories above a node's working and package directories.
 * @category internal
 * @since 1.0.0
 */
export const nodeModulesDirectories = (directories: ReadonlyArray<string>): ReadonlyArray<string> => {
  const paths = new Set(["node_modules"])
  for (const directory of directories) {
    const segments = directory.split("/").filter((segment) => segment !== "" && segment !== ".")
    for (let index = 1; index <= segments.length; index += 1) {
      paths.add([...segments.slice(0, index), "node_modules"].join("/"))
    }
  }
  return [...paths]
}

const managerBinaryOf = (workspace: PackageIndexModule.PackageIndex["workspace"]): string | undefined => {
  if (workspace.packageManager === undefined) return undefined
  const manager = workspace.packageManager as { readonly _tag?: unknown; readonly name?: unknown }
  if (manager._tag === "YarnPackageManager") return "yarn"
  if (manager._tag === "PnpmPackageManager") return "pnpm"
  return (manager as { readonly name: string }).name
}

/**
 * Whether a bare wildcard (`//...`, `//pkg/...`) leaves a target out: an
 * exclusive target under `test` or an unattended plan unless exclusive runs
 * were asked for, a target declared for other hosts, a manual target, and in
 * an unattended plan a rule that spawns an agent. A pattern that names the
 * target keeps it, except that an unattended plan drops attended rules always.
 *
 * @category planning
 * @since 1.0.0
 */
export const wildcardOmits = (
  target: Target.AnyTarget,
  options: {
    readonly verb: string
    readonly unattended?: boolean | undefined
    readonly includeExclusive?: boolean | undefined
    readonly platform?: string | undefined
    readonly artifactRun?: "ci" | "never" | undefined
  }
): boolean => {
  const metadata = Target.metadata(target)
  const omitExclusive = (options.verb === "test" || options.unattended === true) && options.includeExclusive !== true
  return (metadata.lifecycle === "artifact" && options.artifactRun === "never") ||
    (omitExclusive && Target.isExclusive(metadata.attrs)) ||
    !(metadata.hosts?.includes(options.platform ?? process.platform) ?? true) || metadata.manual === true ||
    (options.unattended === true && RulePolicy.of(metadata.target).attended === true)
}

/**
 * Whether a target is a rule that spawns an agent, which an unattended plan
 * drops however it was selected.
 *
 * @category planning
 * @since 1.0.0
 */
export const attended = (target: Target.AnyTarget): boolean =>
  RulePolicy.of(Target.metadata(target).target).attended === true

class InventoryRefused extends Data.TaggedError("smithers-build/InventoryRefused")<{
  readonly code: "active" | "closed" | "unverifiable" | "dependencies_changed" | "path_changed"
  readonly message: string
}> {}

// A serial inventory is owned by its exact declaration snapshot. Never
// share observations by workspace path or with a plan used for execution.
type Inventory = Pick<PlanContext, "installationPaths" | "installedTrees">
const inventories = new WeakMap<PackageIndexModule.PackageIndex, Inventory>()

/**
 * Starts a read-only batch and returns its single-use closing check.
 *
 * @category planning
 * @since 1.0.0
 */
export const beginInventory = (index: PackageIndexModule.PackageIndex): () => Promise<void> => {
  if (inventories.has(index)) {
    throw new InventoryRefused({ code: "active", message: "An inventory is already active on this index" })
  }
  const batch: Inventory = { installationPaths: new Map(), installedTrees: new Map() }
  inventories.set(index, batch)
  return async () => {
    if (inventories.get(index) !== batch) {
      throw new InventoryRefused({ code: "closed", message: "This inventory is closed" })
    }
    inventories.delete(index)
    // Re-measure without the persisted fingerprint cache. Compare status
    // times too, so restoring a unit's bytes does not hide a newer write.
    for (const [directory, before] of batch.installedTrees) {
      if (typeof before === "string") {
        throw new InventoryRefused({
          code: "unverifiable",
          message: `Cannot verify ${directory} during CI inventory: ${before}`
        })
      }
      const after = await InstalledTree.identifyAsync(directory)
      if (
        before.digest !== after.digest ||
        [...before.byUnit].some(([name, unit]) => after.byUnit.get(name)?.latest !== unit.latest)
      ) {
        throw new InventoryRefused({
          code: "dependencies_changed",
          message: `Installed dependencies changed during CI inventory at ${directory}. Run the inventory again.`
        })
      }
    }
    // Content alone misses a previously absent directory or a symlink
    // redirected to a different tree while its old destination still exists.
    for (const [path, before] of batch.installationPaths) {
      const after = await Fs.realpath(NodePath.join(index.root, ...path.split("/"))).catch((cause: unknown) => {
        if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") return null
        throw cause
      })
      if (before !== after) {
        throw new InventoryRefused({
          code: "path_changed",
          message: `Installed path changed during CI inventory at ${path}. Run the inventory again.`
        })
      }
    }
  }
}

/** Resolves the child repositories of a plan's workspace under the variables the plan runs with. */
const repoResolverOf = (options: RunOptions): RepoResolution.Resolver =>
  RepoResolution.resolver(options.index, options.environment ?? process.env)

/**
 * What one plan knows before it walks a target: the host, the declared
 * toolchain, the ambient key material, and its empty memos.
 */
const planContext = async (
  options: RunOptions,
  services: PlanningServices,
  plan: {
    readonly completedInstallations: ReadonlySet<string>
    readonly rootModes: ReadonlyMap<string, Mode>
    readonly planningKinds: ReadonlyMap<string, Target.Kind | undefined>
    readonly repoResolutions: RepoResolution.Resolver
    /** Installed trees already measured, by real path: none of them is measured again. */
    readonly installedTrees?: ReadonlyMap<string, InstalledTree.Identity> | undefined
  }
): Promise<PlanContext> => {
  const index = options.index
  const inventory = options.plan === true ? inventories.get(index) : undefined
  const reporter = Reporter.of(options)
  const log = reporter.note
  const verb = options.verb
  const platform = options.platform ?? process.platform
  const workspace = index.workspace
  const lockfilePath = (workspace.packageManager as
    | { readonly lockfile?: { readonly path?: unknown } }
    | undefined)?.lockfile?.path
  const lockfileDigest = typeof lockfilePath === "string"
    ? await Input.digestFile(NodePath.join(index.root, Input.resolvePath("", lockfilePath)), {
      workspaceRoot: index.root,
      signal: options.signal
    })
    : undefined
  // A declared environment resolves once per plan and fails closed: the
  // host's PATH is never consulted for a tool the workspace said comes from
  // the closure.
  const hostEnvironment = Workspace.withheldEnvironment(
    options.environment ?? process.env,
    options.remoteCache?.credentials
  )
  const nixDeclaration = WorkspaceDeclaration.nixEnvironment(workspace)
  const nixEnvironment = nixDeclaration === undefined
    ? undefined
    : await Effect.runPromise(services.resolveNixEnvironment({
      root: index.root,
      declaration: nixDeclaration,
      cacheDirectory: options.cacheDirectory,
      environment: hostEnvironment,
      signal: options.signal,
      log
    }))
  const workspaceToolchain = await WorkspaceToolchain.resolve(workspace, {
    root: index.root,
    signal: options.signal,
    ...(nixEnvironment === undefined ? {} : {
      verifyTool: (tool) =>
        NixExec.assertToolVersion(nixEnvironment, tool, { root: index.root, signal: options.signal })
    })
  })
  // An invocation that plans several verbs passes one index to all of them
  // and saves it itself; a lone plan loads and saves its own.
  const digests = options.digests ?? await DigestIndexFile.load(index.root, options.cacheDirectory, log)
  return {
    root: index.root,
    cacheDirectory: options.cacheDirectory,
    index,
    signal: options.signal,
    log,
    services,
    flags: workspace.flags === undefined ? {} : workspace.flags.flags,
    managerBinary: managerBinaryOf(workspace),
    workspaceToolchain,
    completedInstallations: plan.completedInstallations,
    planningKinds: plan.planningKinds,
    tools: new Map(),
    toolBytes: new Map(),
    sdkDigests: new Map(),
    executableIdentities: new Map(),
    pathLookups: new Map(),
    shellCommands: new Map(),
    hostTools: new Map(),
    probes: new Map(),
    hostProbes: HostProbes.make(),
    nodes: new Map(),
    privateLabels: declarationLabels(index, (target) => packagePathOf({ root: index.root, index }, target)),
    visiting: new Set(),
    rootModes: plan.rootModes,
    inputs: options.inputs ?? {},
    environment: nixEnvironment === undefined
      ? hostEnvironment
      : NixExec.hostEnvironmentWith(nixEnvironment, hostEnvironment),
    nixEnvironment,
    ambient: {
      node: process.version,
      platform,
      arch: process.arch,
      lockfile: lockfileDigest ?? null,
      ...(workspaceToolchain.manifestDigests.length === 0
        ? {}
        : { toolchainManifests: workspaceToolchain.manifestDigests }),
      implementation: await Planner.implementationFingerprint(options.signal)
    },
    rowStore: undefined,
    store: undefined,
    storeWarned: false,
    remoteCache: options.remoteCache,
    digests,
    installationPaths: inventory?.installationPaths ?? new Map(),
    installedTrees: inventory?.installedTrees ?? options.installedTrees ?? new Map(plan.installedTrees),
    installedMemory: options.installedMemory ??
      await InstalledTree.load(InstalledTree.path(index.root, options.cacheDirectory)),
    treeInputs: options.treeInputs ?? new Map(),
    walks: options.walks ?? Input.makeWalkCache(),
    crateSets: new Map(),
    goLists: new Map(),
    closureDigests: new Map(),
    closureResults: new Map(),
    graphDigests: new Map(),
    repoResolutions: plan.repoResolutions,
    childPlan: options.plan === true,
    reporter,
    write: options.write === true,
    kind: verb === "auto" ? undefined : verb,
    approvals: options.approvals
  }
}

type PlanOptions = RunOptions & {
  /** CI tries each verb once. A named selector another verb may handle can be left out of this pass. */
  readonly onUnsupported?: (pattern: string) => void
}

/**
 * Plans one PACKAGE.ts invocation: resolves roots, walks the graph,
 * resolves tools, and keys every node.
 *
 * @category planning
 * @since 0.1.0
 */
const planWithServices = async (
  options: PlanOptions,
  services: PlanningServices,
  completedInstallations: ReadonlySet<string> = new Set(),
  refresh?: {
    readonly node: PackageNode
    readonly nodes: ReadonlyMap<string, PackageNode>
    readonly installedTrees?: ReadonlyMap<string, InstalledTree.Identity> | undefined
  }
): Promise<PackagePlan> => {
  const index = options.index
  const reporter = Reporter.of(options)
  const log = reporter.note
  const verb = options.verb
  const repoResolutions = repoResolverOf(options)
  if (options.patterns.length === 0) throw new Error("no target pattern given")
  // Each pattern selects on its own terms; the plan roots are their union,
  // first selection first, so a target two patterns name is planned once.
  const selectedByLabel = new Map<string, PackageIndexModule.IndexedTarget>()
  // Roots a wildcard selected under the exclusive-tier omission. Only their
  // closure must stay clear of exclusive targets; a root a pattern named keeps
  // its exclusive dependencies.
  const wildcardRoots = new Set<string>()
  const rootLabels = options.rootLabels === undefined ? undefined : new Set(options.rootLabels)
  const platform = (options.plan === true ? options.planHost : undefined) ?? options.platform ?? process.platform
  for (const pattern of refresh === undefined ? options.patterns : []) {
    const parsedPattern = Label.parse(pattern, index.currentPackage ?? "")
    const wildcard = Label.isWildcard(parsedPattern)
    const omitExclusive = (verb === "test" || options.unattended === true) && wildcard &&
      options.includeExclusive !== true
    // A wildcard omits exclusive, other-host and manual targets; a pattern that
    // names one keeps it, and the closure check below refuses an other-host one.
    const rows = index.resolve(pattern).filter((row) => {
      if (wildcard) {
        return !wildcardOmits(row.target, {
          verb,
          unattended: options.unattended,
          includeExclusive: options.includeExclusive,
          artifactRun: index.factory?.factory.lifecycle?.tests.artifact.run,
          platform
        })
      }
      if (options.skipOtherHosts === true) {
        const hosts = Target.metadata(row.target).hosts
        if (hosts !== undefined && !hosts.includes(platform)) return false
      }
      return true
    })
    const lifecycleRows = rows.filter((row) =>
      options.lifecycle === undefined || options.lifecycle === "all" ||
      (Target.metadata(row.target).lifecycle ?? "evergreen") === options.lifecycle
    )
    const eligible = verb === "auto"
      ? lifecycleRows
      : (await Promise.all(lifecycleRows.map(async (row) => ({
        row,
        kinds: await RepoResolution.effectiveKinds(repoResolutions, row.target, options.signal)
      })))).filter((entry) => entry.kinds.includes(verb)).map((entry) => entry.row)
    // `ci` plans each kind it aggregates with the bare verb, so a rule that
    // spawns an agent under `docs` would be selected by the aggregate's `docs`
    // pass exactly as by `smithers-build docs`. CI never spawns an agent: the
    // unattended plan drops those roots before anything is walked or keyed.
    const selected = options.unattended === true
      ? eligible.filter((row) => !RulePolicy.of(Target.metadata(row.target).target).attended)
      : eligible
    // A named pattern — `//pkg:name` or `//pkg/...:name` — resolved to at least
    // one row, so an empty selection means those rows do not participate in the
    // verb. A bare wildcard may legitimately select nothing.
    const namedPattern = !wildcard
    if (verb !== "auto" && namedPattern && selected.length === 0 && lifecycleRows.length > 0) {
      if (options.unattended !== true || options.onUnsupported === undefined) {
        throw new Planner.UnsupportedVerbError(pattern, verb)
      }
      options.onUnsupported(pattern)
      continue
    }
    if (verb === "auto" && selected.length === 0) {
      throw new Error(`no targets selected by ${pattern} for the ${verb} verb`)
    }
    for (const row of selected) {
      if (rootLabels !== undefined && !rootLabels.has(row.label)) continue
      if (!selectedByLabel.has(row.label)) selectedByLabel.set(row.label, row)
      if (omitExclusive) wildcardRoots.add(row.label)
    }
  }
  const selected = refresh === undefined
    ? [...selectedByLabel.values()]
    : [{ label: refresh.node.label, target: refresh.node.declaration }]
  if (selected.length === 0) {
    return {
      roots: [],
      workList: [],
      nodes: new Map(),
      closures: new Map(),
      installedTrees: new Map()
    }
  }
  // The mode each selected root is planned under. Computed before the walk so a
  // target reached first as a dependency still adopts its root mode. A label
  // appears at most once in `selected`, so this maps each root to one mode.
  const rootModes = new Map<string, Mode>(
    refresh === undefined ? [] : [...refresh.nodes.values()].map((node) => [node.label, node.mode])
  )
  for (const row of selected) {
    if (!rootModes.has(row.label)) rootModes.set(row.label, rootMode(Target.metadata(row.target).target, options))
  }
  const context = await planContext(options, services, {
    completedInstallations,
    rootModes,
    planningKinds: new Map(
      refresh === undefined ? [] : [...refresh.nodes.values()].map((node) => [
        node.label,
        (node as PlannedKindNode).planningKind
      ])
    ),
    repoResolutions,
    installedTrees: refresh?.installedTrees
  })
  const digests = context.digests
  const roots: Array<string> = []
  try {
    for (const row of selected) {
      const rule = Target.metadata(row.target).target
      const node = await visit(context, row.target, {
        mode: rootMode(rule, options),
        ...(refresh === undefined ? {} : { skipVitestUnits: true })
      })
      roots.push(node.label)
    }
  } finally {
    // The plan-time store is scoped to planning; execution opens its own.
    await Promise.all([context.rowStore?.close(), context.store?.close()])
    if (options.digests === undefined) await DigestIndexFile.save(index.root, options.cacheDirectory, digests, log)
    // Like the file digests, a cache: a save that fails costs the next plan a re-read.
    if (options.installedMemory === undefined) {
      await InstalledTree.save(InstalledTree.path(index.root, options.cacheDirectory), context.installedMemory)
        .catch((cause: unknown) => log(`smthrs: could not remember installed trees: ${Diagnostic.describe(cause)}`))
    }
  }
  // The work list is the closure of the roots over execution edges only;
  // key-only dependencies (a Clean's targets, a refused rule's attrs) stay
  // planned but unscheduled.
  const closureOf = (starts: Iterable<string>): Set<string> => {
    const labels = new Set<string>()
    const queue = [...starts]
    while (queue.length > 0) {
      const label = queue.pop()!
      if (labels.has(label)) continue
      labels.add(label)
      const node = context.nodes.get(label)!
      for (const dependency of node.dependencies) queue.push(dependency)
      // A refused consumer never acts, so its gates are not scheduled: running
      // them would be work in the name of a check nothing will consume.
      if (node.refusal === undefined) { for (const gate of node.gateDeps) queue.push(gate) }
    }
    return labels
  }
  const workLabels = closureOf(roots)
  for (const label of workLabels) {
    const hosts = Target.metadata(context.nodes.get(label)!.declaration).hosts
    if (hosts !== undefined && !hosts.includes(platform)) {
      throw new Error(`${label} runs only on ${hosts.join(", ")}; this host is ${platform}`)
    }
  }
  for (const label of closureOf(wildcardRoots)) {
    if (!selectedByLabel.has(label) && Target.isExclusive(context.nodes.get(label)!.attrs)) {
      throw new Error(`wildcard selection reaches exclusive dependency ${label}; use --include-exclusive to run it`)
    }
  }
  const workList = [...workLabels].map((label) => context.nodes.get(label)!)
  // A tree that could not be measured is in no key, so nothing names it later.
  const installedTrees = new Map(
    [...context.installedTrees].filter((entry): entry is [string, InstalledTree.Identity] =>
      typeof entry[1] !== "string"
    )
  )
  return { roots, workList, nodes: context.nodes, closures: context.closureResults, installedTrees }
}

/** Plans with invocation-local Effect host services.
 * @category planning
 * @since 1.0.0
 */
export const planEffect = (options: PlanOptions): Effect.Effect<PackagePlan, unknown> =>
  Effect.flatMap(PlanningServices, (services) =>
    Effect.tryPromise({
      try: () => planWithServices(options, services),
      catch: (cause) => cause
    }))

/** Plans at the Promise-based CLI boundary using the real host.
 * @category planning
 * @since 1.0.0
 */
export const plan = (options: RunOptions): Promise<PackagePlan> => planWithServices(options, planningServicesLive)

/** Resolves installed tools only after the runner has checked install receipts.
 * @category internal
 * @since 1.0.0
 */
export const planAfterInstall = (
  options: RunOptions,
  completedInstallations: ReadonlySet<string>,
  node: PackageNode,
  nodes: ReadonlyMap<string, PackageNode>,
  installedTrees?: ReadonlyMap<string, InstalledTree.Identity>
): Promise<PackagePlan> =>
  planWithServices(options, planningServicesLive, completedInstallations, { node, nodes, installedTrees })

/**
 * Digest rows a run keeps while targets write to the tree.
 *
 * A row read from a file that had not settled is good only until the next
 * target finishes: a write in the same clock tick as the read can leave the
 * file's status equal and its bytes different.
 */
class RunRows extends Map<string, SafeFs.DigestRow> {
  private readonly unsettled = new Set<string>()
  override set(file: string, row: SafeFs.DigestRow): this {
    if (row.settled) this.unsettled.delete(file)
    else this.unsettled.add(file)
    return super.set(file, row)
  }
  /** Forgets every digest read from a file that had not settled. */
  forget(): void {
    for (const file of this.unsettled) super.delete(file)
    this.unsettled.clear()
  }
}

/**
 * Plans single targets again while their run is under way.
 *
 * @category models
 * @since 1.0.0
 */
export interface Replanner {
  /**
   * Plans `node` again from the tree as it is now and answers the node a plan
   * made at this moment would hold: its inputs expanded and measured again,
   * and everything a rule derives from them.
   *
   * `settled` holds the targets `node` waits for that ran or were answered in
   * this run, as they ran: the new plan keys `node` on the keys they ran
   * under. A dependency missing from it, such as a group of files, is planned
   * again too.
   *
   * `when` says how much of what earlier calls measured still stands.
   * `"shared"`: all of it. `"after"`: no file or directory listing, but each
   * installed tree as it was last measured. `"afresh"`: nothing.
   *
   * `place` is the tree the target runs in: the workspace, or its machine's
   * copy of it. Every file is measured there.
   */
  readonly plan: (
    node: PackageNode,
    settled: Iterable<PackageNode>,
    when: "afresh" | "shared" | "after",
    place: string
  ) => Promise<PackageNode>
  /** Releases what the plans opened. */
  readonly close: () => Promise<void>
}

class VitestUnitMissing extends Data.TaggedError("smithers-build/VitestUnitMissing")<{ readonly message: string }> {}

/**
 * Makes the replanner of one run over the nodes its plan made and the
 * installed trees that plan measured.
 *
 * A target's key is planned before anything runs. A target that starts after
 * another has written to the tree is keyed on bytes that may be gone, so the
 * runner asks for its plan again at that moment. Calls are answered one at a
 * time. The calls that share a measurement read a file many targets declare
 * once, as the targets of one plan do. Walking an installed tree costs more
 * than everything else a plan measures, so a tree is walked again only for a
 * target about to start after another wrote. Tool identities are resolved
 * once for the run: a tool replaced while the run is under way fails the
 * target that names it, as it does after a first plan.
 *
 * @category planning
 * @since 1.0.0
 */
export const replanner = (
  options: RunOptions,
  nodes: ReadonlyMap<string, PackageNode>,
  installedTrees: ReadonlyMap<string, InstalledTree.Identity>
): Replanner => {
  const index = options.index
  const rows = new RunRows()
  const trees = new Map<string, InstalledTree.Identity | string>(installedTrees)
  let base: Promise<PlanContext> | undefined
  /** The measurement calls share, for each tree targets run in. */
  const contexts = new Map<string, PlanContext>()
  // A unit replan already measures all its siblings. Share those nodes only
  // within this exact tree measurement and with identical settled inputs.
  const unitPlans = new WeakMap<PlanContext, {
    readonly parent: string
    readonly dependencies: string
    readonly siblings: ReadonlyMap<string, PackageNode>
  }>()
  let queue: Promise<unknown> = Promise.resolve()
  const started = async (): Promise<PlanContext> => {
    // The first plan's settled rows: a file whose status is unchanged since is not read again.
    const remembered = options.digests ?? await DigestIndexFile.load(index.root, options.cacheDirectory)
    for (const [file, row] of remembered.rows) {
      if (row.settled) rows.set(file, row)
    }
    return planContext({ ...options, digests: SafeFs.makeDigestIndex() }, planningServicesLive, {
      completedInstallations: new Set(),
      rootModes: new Map([...nodes.values()].map((node) => [node.label, node.mode])),
      planningKinds: new Map([...nodes.values()].map((node) => [node.label, (node as PlannedKindNode).planningKind])),
      repoResolutions: repoResolverOf(options)
    })
  }
  const retire = async (place: string): Promise<void> => {
    const context = contexts.get(place)
    contexts.delete(place)
    await Promise.all([context?.rowStore?.close(), context?.store?.close()])
  }
  return {
    plan: (node, settled, when, place) => {
      const planned = queue.then(async () => {
        const host = await (base ??= started())
        let context = contexts.get(place)
        if (context === undefined || when !== "shared") {
          await retire(place)
          rows.forget()
          if (when === "afresh") trees.clear()
          context = {
            ...host,
            root: place,
            rowStore: undefined,
            store: undefined,
            nodes: new Map(),
            visiting: new Set(),
            digests: { ...SafeFs.makeDigestIndex(), rows },
            installationPaths: new Map(),
            installedTrees: trees,
            treeInputs: new Map(),
            walks: Input.makeWalkCache(),
            crateSets: new Map(),
            goLists: new Map(),
            closureDigests: new Map(),
            closureResults: new Map(),
            graphDigests: new Map()
          }
          contexts.set(place, context)
        }
        const completed = [...settled]
        for (const ran of completed) context.nodes.set(ran.label, ran)
        context.nodes.delete(node.label)
        // A plan that failed part way left the targets it was walking marked.
        context.visiting.clear()
        const vitestMeta = VitestUnits.syntheticMeta(node.declaration)
        if (vitestMeta !== undefined) {
          const dependencies = JSON.stringify(completed.map((ran) => [ran.label, ran.keyPreview]))
          const previous = unitPlans.get(context)
          if (
            vitestMeta.kind === "unit" && previous?.parent === vitestMeta.parentLabel &&
            previous.dependencies === dependencies
          ) {
            const sibling = previous.siblings.get(node.label)
            if (sibling !== undefined) {
              context.nodes.set(node.label, sibling)
              return sibling
            }
          }
          context.nodes.delete(vitestMeta.parentLabel)
          const settledUnits = vitestMeta.kind === "unit"
            ? undefined
            : new Map(
              completed
                .filter((ran) => ran.label.startsWith(`${vitestMeta.parentLabel}#`))
                .map((ran) => [ran.label, ran])
            )
          const rootNode = await visit(context, vitestMeta.parentTarget, {
            mode: node.mode,
            settledVitestUnits: settledUnits
          })
          if (vitestMeta.kind === "unit") {
            const refreshedUnit = context.nodes.get(vitestMeta.unitLabel)
            if (refreshedUnit === undefined) {
              throw new VitestUnitMissing({
                message: `Vitest unit ${vitestMeta.unitLabel} is no longer discovered under ${vitestMeta.parentLabel}`
              })
            }
            unitPlans.set(context, {
              parent: vitestMeta.parentLabel,
              dependencies,
              siblings: new Map([...context.nodes].filter(([label]) => label.startsWith(`${vitestMeta.parentLabel}#`)))
            })
            return refreshedUnit
          }
          return rootNode
        }
        return visit(context, node.declaration, { mode: node.mode })
      })
      queue = planned.catch(() => undefined)
      return planned
    },
    close: () =>
      queue.then(async () => {
        for (const place of [...contexts.keys()]) await retire(place)
      })
  }
}
