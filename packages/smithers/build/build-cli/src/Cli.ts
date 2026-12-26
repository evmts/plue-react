/**
 * Incur command surface for smithers build.
 *
 * Every command returns structured data for incur's envelope. Progress and
 * the human-facing rendering of that data go through {@link Reporter}: a
 * person at a terminal sees a live or coloured account on standard error and
 * a tree or table on standard output. Agents and CI get quiet structured
 * results with follow-up commands; an explicit format changes data encoding,
 * independently of a human's progress display.
 *
 * @since 0.1.0
 */

import metadata from "@smthrs/build-cli/package.json" with { type: "json" }
import type { Receipt } from "@smthrs/targets/Execution"
import * as Input from "@smthrs/targets/Input"
import * as Target from "@smthrs/targets/Target"
import type * as WorkspaceDeclaration from "@smthrs/targets/WorkspaceDeclaration"
import { Context, Data, Effect, Layer } from "effect"
import { identity } from "effect/Function"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import { Cli, z } from "incur"
import { randomUUID } from "node:crypto"
import type { FileHandle } from "node:fs/promises"
import * as NodeFs from "node:fs/promises"
import * as NodePath from "node:path"
import * as Affected from "./Affected.ts"
import * as Ansi from "./Ansi.ts"
import * as Audience from "./Audience.ts"
import * as BenchReport from "./BenchReport.ts"
import { publishNamespaceFromEnvironment } from "./Cache.ts"
import * as Diagnostic from "./Diagnostic.ts"
import { layerNonInteractiveNodeServices } from "./engine.ts"
import type { CacheHost } from "./Environment.ts"
import * as Executor from "./Executor.ts"
import type * as GitHooks from "./GitHooks.ts"
import * as GraphOutput from "./GraphOutput.ts"
import * as ApprovalBridge from "./internal/ApprovalBridge.ts"
import { CacheCredentials } from "./internal/CacheCredentials.ts"
import * as CacheLocation from "./internal/CacheLocation.ts"
import * as DigestIndexFile from "./internal/DigestIndexFile.ts"
import * as FailedTestFiles from "./internal/FailedTestFiles.ts"
import * as GoCache from "./internal/GoCache.ts"
import * as InstalledTree from "./internal/InstalledTree.ts"
import type { TreeInputReads } from "./internal/PackageOptions.ts"
import * as PackagePlanner from "./internal/PackagePlanner.ts"
import * as Parts from "./internal/Parts.ts"
import * as PeerCache from "./internal/PeerCache.ts"
import * as RemoteCi from "./internal/RemoteCi.ts"
import { withRunView } from "./internal/RunView.ts"
import * as SavedReport from "./internal/SavedReport.ts"
import * as Shards from "./internal/Shards.ts"
import { requireRecorded } from "./internal/UnrecordedGates.ts"
import * as KnownRed from "./KnownRed.ts"
import * as Label from "./Label.ts"
import * as Mount from "./Mount.ts"
import * as Owners from "./Owners.ts"
import * as PackageDiscovery from "./PackageDiscovery.ts"
import * as PackageExec from "./PackageExec.ts"
import * as PackageIndex from "./PackageIndex.ts"
import * as PackageLoader from "./PackageLoader.ts"
import * as Planner from "./Planner.ts"
import * as Positionals from "./Positionals.ts"
import * as Query from "./Query.ts"
import * as RepoResolution from "./RepoResolution.ts"
import * as Reporter from "./Reporter.ts"
import { type RemoteCacheAccess, remoteCacheOf } from "./Workspace.ts"

/** A request this CLI refuses before it acts; the message says what to change. */
class CommandRefused extends Data.TaggedError("smithers-build/CommandRefused")<{ readonly message: string }> {}

/**
 * Selects the workspace install declaration without evaluating its action.
 * @category selection
 * @since 1.0.0
 */
export const selectInstallTarget = (
  targets: ReadonlyArray<PackageIndex.IndexedTarget>
): PackageIndex.IndexedTarget => {
  const all = targets.filter((row) => Target.metadata(row.target).target === "Install")
  const roots = all.filter((row) => row.packagePath === "")
  const installs = roots.length === 0 ? all : roots
  if (installs.length !== 1) {
    throw new CommandRefused({
      message: installs.length === 0
        ? "the workspace declares no Install target"
        : `${roots.length > 0 ? "the root PACKAGE.ts" : "the workspace"} declares more than one Install target: ${
          installs.map(({ label }) => label).sort().join(", ")
        }; run one explicitly with smthrs run <label>`
    })
  }
  return installs[0]!
}

const workspaceOption = z.object({
  workspace: z.string().default(process.cwd()).describe("Directory inside a workspace containing WORKSPACE.ts"),
  cacheDir: z.string().optional().describe(
    "Cache directory; overrides the WORKSPACE.ts declaration. An absolute path or one starting with .. lies outside the workspace"
  ),
  workspaceFile: z.string().optional().describe(
    "Read the workspace declaration, a plain workspace file, from this path, which may lie outside the workspace; " +
      "the workspace's own WORKSPACE.ts and .smithers/ declarations are not read"
  )
})

const executionOptions = workspaceOption.extend({
  verbose: z.boolean().default(false).describe("Show plain progress for agent and pipe consumers"),
  plan: z.boolean().default(false).describe("Print the inert plan instead of executing"),
  jobs: z.number().int().min(1).optional().describe(
    "Maximum concurrent targets; defaults to host parallelism. Exclusive targets run alone after ready ordinary work"
  ),
  includeExclusive: z.boolean().default(false).describe(
    "Include exclusive targets in wildcard ci/test selections; explicit labels already include them"
  ),
  skipOtherHosts: z.boolean().default(false).describe(
    "Omit explicitly named targets whose declared hosts exclude this platform"
  ),
  cache: z.boolean().default(true).describe("Consult the result cache before running; --no-cache bypasses reads"),
  knownRed: z.string().optional().describe(
    "JSON list of targets already red, with owner and expiry; their failures are reported but fail only when newly red"
  ),
  failFast: z.boolean().default(false).describe(
    "Stop at the first failure that fails the run: start nothing new, cancel running targets, report, exit 1"
  ),
  resultsFile: z.string().optional().describe(
    "Also write the run's summary, one status per label, as JSON to this new file; human output is unchanged"
  )
})

/** `--shard`, on every verb that plans a selection and executes it. */
const shardOptions = {
  shard: z.string().optional().describe(
    "Run one shard, as <index>/<count> counted from 0: the planned targets whose label hashes to index, " +
      "and their dependencies"
  )
}

const shardedOptions = executionOptions.extend(shardOptions)

const lifecycleOptions = shardedOptions.extend({
  lifecycle: z.enum(["evergreen", "artifact", "all"]).optional().describe(
    "Select targets by lifecycle; omitted selects all"
  )
})

const benchCompareOptions = {
  compare: z.string().optional().describe(
    "Compare measured benchmarks against a baseline --results-file JSON and display per-benchmark deltas"
  ),
  failOnRegression: z.number().positive().max(100).optional().describe(
    "With --compare, fail the run when any benchmark drops more than this percentage below baseline (e.g. 15)"
  )
}

const ciOptions = lifecycleOptions.extend({
  timings: z.array(z.string()).optional().describe(
    "A --results-file or { durationMs } timings JSON whose durations weigh --shard, --remote, or dynamic queues; repeatable, later files win"
  ),
  remote: z.string().optional().describe(
    "Run the selection across the machines this S.Remotes entry declares, one part each (or dynamically with --workers), and merge their results"
  ),
  workers: z.number().int().min(1).max(RemoteCi.maximumWorkers).optional().describe(
    "Opt into dynamic work sharing across up to this many machines of --remote, pulling longest-estimated batches as workers finish"
  )
})

/** The flags outward and agent targets take: the commit message override, the sweep, and payload inputs. */
const invocationOptions = {
  message: z.string().optional().describe("Commit message for a Git.Commit target; wins over the declared message"),
  sweep: z.boolean().default(false).describe(
    "Let a Git.Commit target with no declared path scope commit the whole working tree"
  ),
  input: z.array(z.string()).optional().describe("Payload input for agent targets as name=value; repeatable")
}

const runOptions = executionOptions.extend({
  name: z.string().optional().describe("Package name supplied to scaffold targets"),
  ...invocationOptions
})

const executionAlias = { workspace: "w", jobs: "j" }

const invocationAlias = { message: "m", input: "i" }

const patternArgument = z.object({
  pattern: z.string().describe("Bazel label or recursive pattern")
})

const patternsArgument = z.object({
  patterns: z.array(z.string()).min(1).describe("Bazel labels or recursive patterns; the verb runs their union")
})

/** The flags every command shares.
 * @category models
 * @since 0.1.0
 */
export interface WorkspaceFlags {
  readonly workspace: string
  readonly cacheDir?: string | undefined
  /** The plain workspace file to read instead of the workspace's own declaration; it may lie outside the workspace. */
  readonly workspaceFile?: string | undefined
}

/** The flags shared by commands that execute targets.
 * @category models
 * @since 0.1.0
 */
export interface ExecutionFlags extends WorkspaceFlags {
  readonly plan: boolean
  readonly jobs?: number | undefined
  readonly lifecycle?: "evergreen" | "artifact" | "all" | undefined
  readonly includeExclusive?: boolean | undefined
  readonly skipOtherHosts?: boolean | undefined
  readonly cache: boolean
  readonly failFast?: boolean | undefined
  readonly knownRed?: string | undefined
  /** `--shard <index>/<count>`: run only this machine's share of the plan. */
  readonly shard?: string | undefined
}

/**
 * The flags `ci` adds: how its selection is split or dynamically shared across machines.
 *
 * @category models
 * @since 1.0.0
 */
export interface CiFlags extends ExecutionFlags {
  readonly timings?: ReadonlyArray<string> | undefined
  readonly remote?: string | undefined
  readonly workers?: number | undefined
}

/**
 * Process-scoped configuration captured before declaration evaluation.
 *
 * `stdout` and `stderr` default to the process streams; tests inject
 * in-memory terminals. `exit` records the exit code of a failure a
 * human renderer has already explained, so the envelope's error block is not
 * printed twice; without it the structured error is returned instead. The
 * process entry point supplies it, because deciding the exit code is a
 * choice only a process owner may make.
 *
 * @category models
 * @since 0.1.0
 * @slop
 */
export interface RuntimeConfig {
  /** Host eligibility for read-only inventory plans. Action keys still measure the local checkout. */
  readonly planHost?: NodeJS.Platform | undefined
  /** Immutable declarations for a batch of root-level plans. Execution always opens the checkout. */
  readonly planIndex?: PackageIndex.PackageIndex | undefined
  /** Scoped discovery, CI plan-time and receipt I/O; omitted, the CLI uses its real host. */
  readonly services?: Layer.Layer<never> | undefined
  readonly cliName?: string | undefined
  readonly cliVersion?: string | undefined
  readonly cliDescription?: string | undefined
  /** Packaged authoring skills included by the public skills installer. */
  readonly sync?: { cwd?: string | undefined; include?: Array<string> | undefined } | undefined
  readonly cacheHost?: CacheHost | undefined
  readonly cacheUrl?: string | undefined
  readonly cacheToken?: string | undefined
  /** Optional durable step-cache commands supplied by the unified CLI. */
  readonly cacheSteps?: ReturnType<typeof Cli.create> | undefined
  readonly signal?: AbortSignal | undefined
  /**
   * The environment PACKAGE.ts execution reads for agent-fake selection
   * (`SMTHRS_AGENT_FAKE`), backend PATH lookups, and outward preconditions.
   * Defaults to `process.env`; tests inject a hermetic record.
   */
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined
  readonly stdout?: Reporter.Terminal | undefined
  readonly stderr?: Reporter.Terminal | undefined
  readonly presentation?: Audience.Policy | undefined
  readonly exit?: ((code: number) => void) | undefined
  /** The durable approval store `approval: "required"` targets are checked against; absent, they refuse. */
  readonly approvals?: PackageExec.TargetApprovals | undefined
}

/** Promise-only host I/O settles before its Effect releases ownership. */
const hostIo = <A>(run: () => Promise<A>): Effect.Effect<A, unknown> =>
  Effect.uninterruptible(Effect.tryPromise({ try: run, catch: identity }))

/**
 * Host operations used by discovery and execution receipts.
 * @category models
 * @since 1.0.0
 */
export interface CliServices {
  readonly findWorkspaceRoot: (directory: string) => Effect.Effect<string | undefined, unknown>
  readonly workspaceFileOf: (root: string) => Effect.Effect<string | undefined, unknown>
  readonly writeFile: (file: FileHandle, source: string) => Effect.Effect<void, unknown>
}

/**
 * Real discovery and native descriptor writes; fault layers retain these defaults.
 * @category services
 * @since 1.0.0
 */
export const cliServicesLive: CliServices = {
  findWorkspaceRoot: (directory) => hostIo(() => PackageDiscovery.findWorkspaceRoot(directory)),
  workspaceFileOf: (root) => hostIo(() => PackageDiscovery.workspaceFileOf(root)),
  writeFile: (file, source) => hostIo(() => file.writeFile(source))
}

/**
 * Supplying a layer affects one invocation without changing module state.
 * @category services
 * @since 1.0.0
 */
export const CliServices = Context.Reference<CliServices>("@smthrs/build-cli/CliServices", {
  defaultValue: () => cliServicesLive
})

/** The slice of an incur command context the presentation helpers read. */
interface Presentation {
  readonly agent: boolean
  readonly formatExplicit: boolean
  readonly options?: { readonly workspace?: string | undefined; readonly verbose?: boolean | undefined } | undefined
  readonly globals: {
    readonly ui: Reporter.UiMode
    readonly audience?: "auto" | "human" | "agent" | undefined
    readonly silent?: boolean | undefined
  }
}

/** incur's error result constructor, as the command context exposes it. */
interface NextCommand {
  readonly command: string
  readonly description: string
  readonly options?: Record<string, string> | undefined
}

type ErrorResult = (options: {
  readonly code: string
  readonly exitCode?: number | undefined
  readonly message: string
  readonly retryable?: boolean | undefined
  readonly cta?: { readonly commands: Array<NextCommand>; readonly description?: string | undefined } | undefined
}) => never

type SuccessResult = (data: unknown, meta?: { cta: { commands: Array<NextCommand> } }) => never

/** The operator-facing sentence for a failed command; raw detail only under `--verbose`. */
const failureText = (context: { readonly options?: unknown }, cause: unknown): string =>
  Diagnostic.report(cause, {
    verbose: (context.options as { readonly verbose?: unknown } | undefined)?.verbose === true
  })

const environmentOf = (config: RuntimeConfig): Ansi.Environment => config.environment ?? process.env

/**
 * The trust domain this process publishes cache results into.
 *
 * Which domain a job belongs to is a property of the job, not of the workspace
 * it builds, so it comes from the environment rather than target declarations. An
 * unset value means the trusted domain, which is what a post-merge build has.
 */
const publishNamespaceOf = (config: RuntimeConfig): string | undefined =>
  publishNamespaceFromEnvironment(environmentOf(config)["SMITHERS_CACHE_NAMESPACE"])

const terminalsOf = (
  config: RuntimeConfig
): { readonly stdout: Reporter.Terminal; readonly stderr: Reporter.Terminal } => ({
  stdout: config.stdout ?? Reporter.terminalOf(process.stdout),
  stderr: config.stderr ?? Reporter.terminalOf(process.stderr)
})

const policyFor = (context: Presentation, config: RuntimeConfig): Audience.Policy => {
  const base = config.presentation
  const { stdout, stderr } = terminalsOf(config)
  const protocol = context.agent && context.formatExplicit && Object.keys(context.globals).length === 0
  const override = context.globals.audience === "human" || context.globals.audience === "agent" ||
      (context.globals.audience === "auto" && Positionals.hasGlobalFlag("audience"))
    ? context.globals.audience
    : undefined
  const policy = Audience.resolve({
    env: environmentOf(config),
    stdout: stdout.isTTY,
    stderr: stderr.isTTY,
    audience: override ?? base?.audience,
    mcp: protocol || base?.source === "mcp",
    silent: context.globals.silent === true || (override === undefined && base?.progress === "silent"),
    verbose: context.options?.verbose === true || (base?.audience === "agent" && base.progress !== "silent"),
    formatExplicit: context.formatExplicit || base?.structured === true
  })
  return base !== undefined && override === undefined && !protocol
    ? { ...policy, source: base.source, harnesses: base.harnesses }
    : policy
}

/**
 * The renderer one command draws with. Execution progress goes to standard
 * error, so both streams are consulted; a tree or table goes to standard
 * output, so only that stream matters.
 */
const rendererFor = (context: Presentation, config: RuntimeConfig, bound: "stdout" | "stderr"): Reporter.Renderer => {
  const policy = policyFor(context, config)
  if (policy.audience === "agent" || policy.progress === "silent" || policy.progress === "plain") return "plain"
  const { stderr, stdout } = terminalsOf(config)
  const streams = bound === "stderr"
    ? { stdout: stdout.isTTY, stderr: stderr.isTTY }
    : { stdout: stdout.isTTY, stderr: stdout.isTTY }
  return Reporter.resolveRenderer(context.globals.ui, environmentOf(config), streams)
}

/** Human result ownership is audience policy, never Incur's TTY-only agent heuristic. */
const forPeople = (context: Presentation, config: RuntimeConfig): boolean => !policyFor(context, config).structured

const reporterFor = (context: Presentation, config: RuntimeConfig): Reporter.Reporter =>
  Reporter.make({
    renderer: rendererFor(context, config, "stderr"),
    terminal: terminalsOf(config).stderr,
    env: environmentOf(config),
    presentation: policyFor(context, config)
  })

/**
 * Hands data to a person as rendered text on standard output, or to incur as
 * the envelope's data.
 */
const present = <A>(
  context: Presentation,
  config: RuntimeConfig,
  data: A,
  render: (style: Ansi.Palette) => string
): A | undefined => {
  if (!forPeople(context, config)) return data
  const { stdout } = terminalsOf(config)
  const env = environmentOf(config)
  const palette = rendererFor(context, config, "stdout") === "plain" ? Ansi.none : Ansi.palette(env, stdout.isTTY)
  stdout.write(`${render(palette)}\n`)
  return undefined
}

/**
 * Binds a resolved remote cache to the readers that fetch its credentials.
 *
 * Availability is checked once, before planning opens either remote tier.
 * With no non-blank credential, the access is disabled: neither tier sends a
 * request, and the CLI prints one off notice. A disabled access keeps its
 * declared names, which the child-process boundary still withholds.
 *
 * Credential values are not held here. The cache transport receives a reader
 * and invokes it only while constructing an outbound request. Removing the
 * name from `process.env` here would mutate state the caller owns: `makeCli`
 * is a library entry point, and two concurrent commands with different
 * declared token names would delete each other's credentials. The
 * child-process boundary is where the credential is withheld, and `ExecLive`
 * already strips both `SMITHERS_CACHE_URL` and every name in `sensitiveEnv`
 * from a spawned tool's environment. The process entry point in `main.ts`
 * captures and clears the default names for its own short-lived process,
 * which is a choice only a process owner may make.
 */
const remoteCacheAccess = async (
  index: PackageIndex.PackageIndex,
  runtime: RuntimeConfig,
  allowPeers = true
): Promise<RemoteCacheAccess | undefined> => {
  const declaration = index.workspace.cache.remote
  const { host, url } = PeerCache.hostBinding(declaration !== undefined, runtime.cacheHost, runtime.cacheUrl)
  // An stdin handoff is only valid for peers. A repository cannot repurpose
  // a withheld writer as a reader or opt the invocation into trunk writes.
  if (host?.peer || declaration === undefined) {
    const peer = allowPeers
      ? PeerCache.connection(host, url, index.workspace.repository, environmentOf(runtime))
      : undefined
    if (peer !== undefined) {
      const channel = host?.loginRepo ? "smithers.sh private" : "configured"
      const mode = peer.writeToken()?.trim() ? "read and publish" : "read only"
      terminalsOf(runtime).stderr.write(`smthrs: peer cache active (${channel}, ${mode})\n`)
    }
    if (peer !== undefined || host?.peer) return peer
  }
  const remoteCache = remoteCacheOf(declaration, url)
  if (remoteCache === undefined) return undefined
  // The process entry point captures and clears the default name, so its
  // value arrives as `cacheToken`; every other declared name is read from
  // the environment at the instant a request is built.
  const service = await Effect.runPromise(CacheCredentials.pipe(
    Effect.provide(runtime.services ?? Layer.empty)
  ))
  const tokenAt = (name: string) => (): string | undefined => {
    const captured = name === "SMITHERS_CACHE_TOKEN" ?
      runtime.cacheToken :
      name === "SMITHERS_CACHE_READ_TOKEN" ?
      host?.read() :
      name === "SMITHERS_CACHE_WRITE_TOKEN"
      ? host?.write()
      : undefined
    return service.read(captured === undefined ? environmentOf(runtime) : { [name]: captured }, name)
  }
  const available = (readToken: () => string | undefined, writeToken: () => string | undefined): boolean => {
    const enabled = [readToken(), writeToken()].some((token) => token !== undefined && token.trim() !== "")
    if (!enabled) terminalsOf(runtime).stderr.write("smthrs: remote cache off: no credentials\n")
    return enabled
  }
  const credentials = remoteCache.credentials
  const publishNamespace = publishNamespaceOf(runtime)
  switch (credentials._tag) {
    case "shared": {
      // One declared credential authenticates both directions, which is the
      // posture every deployment had before the split existed.
      const readToken = tokenAt(credentials.tokenEnv)
      return {
        ...remoteCache,
        readToken,
        writeToken: readToken,
        publishNamespace,
        enabled: available(readToken, readToken)
      }
    }
    case "split": {
      const readToken = tokenAt(credentials.readTokenEnv)
      const writeToken = tokenAt(credentials.writeTokenEnv)
      return { ...remoteCache, readToken, writeToken, publishNamespace, enabled: available(readToken, writeToken) }
    }
    case "public":
      // The committed literal reads; the environment publishes. The literal
      // never reaches a child process: it is not an environment variable.
      return {
        ...remoteCache,
        readToken: () => credentials.publicReadToken,
        writeToken: tokenAt(credentials.writeTokenEnv),
        publishNamespace
      }
  }
}

/**
 * Opens the target index rooted by the nearest WORKSPACE.ts declaration.
 * From an overlay repository, the root is the materialized mount's checkout
 * (see `Mount.resolveWorkspace`).
 * @category querying
 * @since 0.1.0
 */
export const openPackageIndex = async (
  flags: WorkspaceFlags,
  runtime: RuntimeConfig = {}
): Promise<PackageIndex.PackageIndex> => (await openWorkspace(flags, runtime)).index

/**
 * Shares installed dependencies across serial root plans using this exact
 * `planIndex`. Await the returned check after the last plan and discard the
 * whole batch on failure. Ordinary inputs are still read for each plan.
 *
 * @category querying
 * @since 1.0.0
 */
export const beginInventory: (index: PackageIndex.PackageIndex) => () => Promise<void> = PackagePlanner.beginInventory

/**
 * The package index of the checkout, with the discovery it was loaded from
 * and the boundaries any declaration of this workspace draws under the same
 * flags and host.
 */
interface OpenedWorkspace {
  readonly index: PackageIndex.PackageIndex
  readonly discovery: PackageDiscovery.Discovery
  readonly boundaries: (workspace: WorkspaceDeclaration.WorkspaceDeclaration) => PackageDiscovery.Boundaries
}

/** Opens the checkout's package index. */
const openWorkspace = async (
  flags: WorkspaceFlags,
  runtime: RuntimeConfig
): Promise<OpenedWorkspace> => {
  runtime.signal?.throwIfAborted()
  // An overlay repository plans against its materialized mount, never itself.
  const stderr = runtime.stderr ?? Reporter.terminalOf(process.stderr)
  const opening = Effect.gen(function*() {
    const services = yield* CliServices
    // `--workspace-file` names the declaration, so the workspace root is the
    // invocation directory itself and neither WORKSPACE.ts nor `.smithers/config.ts` is read.
    const requested = flags.workspaceFile
    const given = requested === undefined
      ? undefined
      : yield* hostIo(() => PackageDiscovery.workspaceFileAt(requested))
    const { workspace: invocation } = given !== undefined
      ? { workspace: NodePath.resolve(flags.workspace) }
      : yield* hostIo(() =>
        Mount.resolveWorkspace(flags.workspace, {
          environment: runtime.environment ?? process.env,
          report: (line) => stderr.write(`${line}\n`),
          signal: runtime.signal
        })
      )
    const root = given === undefined ? yield* services.findWorkspaceRoot(invocation) : invocation
    if (root === undefined) {
      return yield* Effect.fail(new Error("not a workspace; create .smithers/WORKSPACE.ts"))
    }
    // Evaluate the one root declaration before walking: its cache, its opaque
    // child repositories, and its `discovery.prune` paths are discovery
    // boundaries. The full graph load
    // imports the same module instance together with the admitted Packages.
    const workspaceFile = given ?? (yield* services.workspaceFileOf(root))
    if (workspaceFile === undefined) {
      return yield* Effect.fail(new Error("not a workspace; create .smithers/WORKSPACE.ts"))
    }
    const workspace = yield* hostIo(() => PackageLoader.loadWorkspaceDeclaration(root, workspaceFile))
    const boundaries: OpenedWorkspace["boundaries"] = (declared) => ({
      cacheDirectory: CacheLocation.resolve(
        root,
        flags.cacheDir,
        declared.cache,
        declared.name,
        CacheLocation.ambientHost(environmentOf(runtime))
      ),
      repositories: declared.repos,
      prune: declared.discovery?.prune
    })
    const discovery = yield* hostIo(() =>
      PackageDiscovery.discover(root, { ...boundaries(workspace), signal: runtime.signal, workspaceFile: given })
    )
    const loaded = yield* hostIo(() => PackageLoader.load(discovery))
    return { index: PackageIndex.PackageIndex.make(loaded, invocation), discovery, boundaries }
  }).pipe(Effect.provide(runtime.services ?? Layer.empty))
  try {
    return await Effect.runPromise(opening, { signal: runtime.signal })
  } catch (cause) {
    runtime.signal?.throwIfAborted()
    throw cause
  }
}

/** The files a declaration module may be: what a base revision is asked the text of. */
const moduleFile = /\.(?:[cm]?[jt]sx?|json|smithers|vibe)$/

/**
 * The paths changed since a base revision, and the package index that
 * revision held: the ownership a change is judged under, which the change
 * itself cannot rewrite.
 *
 * The base's packages are found in the base's own file list, within the
 * boundaries its own workspace declared, never in the checkout's walk: a
 * `CACHEDIR.TAG`, a nested checkout or a `discovery.prune` path the change
 * adds cannot take a package out of the answer. The checkout's index is
 * returned only when the change touches no declaration module and the base
 * holds exactly the packages the checkout found.
 */
const openBase = async (
  opened: OpenedWorkspace,
  base: string,
  runtime: RuntimeConfig
): Promise<{ readonly index: PackageIndex.PackageIndex; readonly paths: ReadonlyArray<string> }> => {
  const { boundaries, discovery, index } = opened
  const bounds = { base, signal: runtime.signal, environment: environmentOf(runtime) }
  const paths = await Affected.changedPaths(index.root, bounds)
  const files = await Affected.baseFiles(index.root, bounds)
  const modules = new Set(index.modules)
  const declared = (path: string): boolean => {
    const name = NodePath.posix.basename(path)
    return modules.has(path) || Input.isDeclarationFileName(name) || PackageDiscovery.isWorkspaceFileName(name)
  }
  if (!paths.some(declared)) {
    // No declaration module changed, so the checkout's workspace declares the base's boundaries.
    const held = PackageDiscovery.discoverAt(discovery, files, boundaries(index.workspace)).packageFiles
    if (held.join("\0") === discovery.packageFiles.join("\0")) return { index, paths }
  }
  const texts = await Affected.baseTexts(index.root, {
    ...bounds,
    paths: paths.filter((path) => moduleFile.test(path))
  })
  const graph = await PackageLoader.loadAt(discovery, { changed: new Set(paths), texts, files }, boundaries)
  return { index: PackageIndex.PackageIndex.make(graph, index.root), paths }
}

/** Evaluates a query against the target index. */
const packageQuery = async (
  index: PackageIndex.PackageIndex,
  expression: string,
  environment: Readonly<Record<string, string | undefined>>
): Promise<Query.Listing | Query.Dependencies | Query.Dependents | Query.PackageOwners> => {
  const dependentsMatch = expression.match(/^rdeps\((.+)\)$/)
  if (dependentsMatch?.[1] !== undefined) {
    const label = dependentsMatch[1].trim()
    const rows = index.resolve(label)
    if (rows.length !== 1) throw new Error("rdeps() requires one exact or default target")
    return { query: expression, root: rows[0]!.label, dependents: Owners.rdeps(index, label) }
  }
  const ownersMatch = expression.match(/^owners\((.+)\)$/)
  if (ownersMatch?.[1] !== undefined) {
    const rows = index.resolve(ownersMatch[1].trim())
    if (rows.length !== 1) throw new Error("owners() requires one exact or default target")
    const packagePath = rows[0]!.packagePath
    const directory = packagePath === "" ? "PACKAGE.ts" : `${packagePath}/PACKAGE.ts`
    return {
      query: expression,
      package: packagePath === "" ? "//" : `//${packagePath}`,
      owners: Owners.packageOwners(index, packagePath).map((entry) => ({
        owner: entry.owner,
        role: entry.role,
        reasons: entry.reasons.map(Owners.reasonText)
      })),
      agentPolicy: Owners.agentPolicyOf(index, directory),
      upstream: Owners.upstreamPackages(index, packagePath).map((path) => path === "" ? "//" : `//${path}`)
    }
  }
  const dependencyMatch = expression.match(/^deps\((.+)\)$/)
  if (dependencyMatch?.[1] !== undefined) {
    const rows = index.resolve(dependencyMatch[1].trim())
    if (rows.length !== 1) throw new Error("deps() requires one exact or default target")
    const root = rows[0]!
    const closure = new Set<string>()
    const stack = [root.target]
    const seen = new Set<Target.AnyTarget>()
    while (stack.length > 0) {
      const current = stack.pop()!
      if (seen.has(current)) continue
      seen.add(current)
      const label = index.labelOf(current)
      if (label !== undefined && label !== root.label) closure.add(label)
      for (const dependency of Target.metadata(current).dependencies) stack.push(dependency)
    }
    return {
      query: expression,
      root: root.label,
      dependencies: [...closure].sort(),
      edges: index.edges(rows)
    }
  }
  const resolver = RepoResolution.resolver(index, environment)
  const rows = index.resolve(expression)
  return {
    query: expression,
    targets: await Promise.all(rows.map(async (row) => {
      const metadata = Target.metadata(row.target)
      const resolution = metadata.target === "Repo.Target"
        ? await RepoResolution.resolve(resolver, row.target)
        : undefined
      return {
        label: row.label,
        target: metadata.target,
        kinds: await RepoResolution.effectiveKinds(resolver, row.target),
        ...presentationOf(metadata),
        ...(resolution?.refusal === undefined ? {} : { refusal: resolution.refusal })
      }
    }))
  }
}

/** The listing's presentation columns: only the facts a declaration stated, so an unannotated row stays `{ label, target, kinds }`. */
const presentationOf = (metadata: Target.Metadata): { readonly summary?: string; readonly featured?: true } => ({
  ...(metadata.summary === undefined ? {} : { summary: metadata.summary }),
  ...(metadata.featured ? { featured: true as const } : {})
})

/** PACKAGE.ts `graph`: labeled nodes plus classified local and repository edges. */
const packageGraph = async (
  index: PackageIndex.PackageIndex,
  pattern: string,
  mermaid: boolean,
  environment: Readonly<Record<string, string | undefined>>
): Promise<{
  readonly rows: ReadonlyArray<GraphOutput.PackageRow>
  readonly edges: ReadonlyArray<GraphOutput.PackageEdge>
  readonly data: unknown
}> => {
  const rows = index.resolve(pattern)
  const localEdges = index.edges(rows)
  const resolver = RepoResolution.resolver(index, environment)
  const resolutions = await Promise.all(rows.map(async (row) =>
    Target.metadata(row.target).target === "Repo.Target"
      ? { row, resolution: await RepoResolution.resolve(resolver, row.target) }
      : undefined
  ))
  const repositoryEdges = resolutions
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    .map(({ resolution, row }) => ({ from: row.label, to: resolution.externalLabel, kind: "repo" as const }))
  const edges = [...localEdges, ...repositoryEdges]
  const renderRows = rows.map((row) => {
    const refusal = resolutions.find((entry) => entry?.row === row)?.resolution?.refusal
    return {
      label: row.label,
      target: Target.metadata(row.target).target,
      ...(refusal === undefined ? {} : { refusal })
    }
  })
  const targets = await Promise.all(rows.map(async (row) => {
    const resolution = resolutions.find((entry) => entry?.row === row)?.resolution
    const metadata = Target.metadata(row.target)
    return {
      label: row.label,
      target: metadata.target,
      kinds: await RepoResolution.effectiveKinds(resolver, row.target),
      ...presentationOf(metadata),
      ...(resolution?.refusal === undefined ? {} : { refusal: resolution.refusal })
    }
  }))
  return {
    rows: renderRows,
    edges,
    data: {
      pattern,
      format: mermaid ? "mermaid" : "text",
      graph: mermaid ? GraphOutput.packageMermaid(renderRows, edges) : GraphOutput.packageText(renderRows, edges),
      roots: rows.map((row) => row.label),
      targets,
      edges,
      warnings: []
    }
  }
}

/**
 * The plan printed by `ci --plan`: all CI verb plans merged over one pattern.
 *
 * @category models
 * @since 1.0.0
 */
export interface CiPlan extends Executor.MergedPlan {
  readonly verb: "ci"
  readonly pattern: string
  /** Under `--remote`, how the declared machines would run the plan. */
  readonly remote?:
    | { readonly name: string; readonly machines: ReadonlyArray<RemoteCi.Part> }
    | {
      readonly name: string
      readonly mode: "dynamic"
      readonly workers: number
      readonly maxWorkers: number
      readonly queue: ReadonlyArray<string>
      readonly exclusive: ReadonlyArray<string>
    }
    | undefined
}

/** Removes executor-private fields from the stable plan envelope. */
const plannedTarget = (target: Planner.PlannedTarget): Planner.PlannedTarget => ({
  label: target.label,
  target: target.target,
  kinds: target.kinds,
  attrs: target.attrs,
  dependencies: target.dependencies,
  declaredInputs: target.declaredInputs,
  declaredOutputs: target.declaredOutputs,
  cacheable: target.cacheable,
  cacheLookup: target.cacheLookup,
  wouldRun: target.wouldRun,
  keyMaterial: target.keyMaterial,
  keyPreview: target.keyPreview,
  ...(target.nixEnvironment === undefined ? {} : { nixEnvironment: target.nixEnvironment })
})

/** The mode and invocation flags the PACKAGE.ts execution surface accepts.
 * @category models
 * @since 0.1.0
 */
export interface ModeFlags {
  readonly name?: string | undefined
  readonly write?: boolean | undefined
  readonly fix?: boolean | undefined
  readonly message?: string | undefined
  readonly sweep?: boolean | undefined
  readonly input?: ReadonlyArray<string> | undefined
}

/** Parses repeated `--input name=value` flags into the agent payload record. */
const parseInputs = (entries: ReadonlyArray<string> | undefined): Readonly<Record<string, string>> | undefined => {
  if (entries === undefined || entries.length === 0) return undefined
  const values: Record<string, string> = {}
  for (const entry of entries) {
    const separator = entry.indexOf("=")
    if (separator <= 0) throw new Error(`--input expects name=value, received ${JSON.stringify(entry)}`)
    const name = entry.slice(0, separator)
    if (name in values) throw new Error(`--input names ${JSON.stringify(name)} twice`)
    values[name] = entry.slice(separator + 1)
  }
  return values
}

/** Every artifact-lifecycle target in the workspace. */
const artifactLabels = (index: PackageIndex.PackageIndex): ReadonlySet<string> =>
  new Set(
    index.resolve("//...").filter((row) => Target.metadata(row.target).lifecycle === "artifact").map((row) => row.label)
  )

/** Targets whose failures never block: artifact tests under a non-blocking lifecycle policy. */
const advisoryLabels = (index: PackageIndex.PackageIndex): ReadonlySet<string> =>
  index.factory?.factory.lifecycle?.tests.artifact.blocking === false ? artifactLabels(index) : new Set()

/** The known-red list one execution is judged against. */
interface KnownRedList {
  readonly source: string
  readonly entries: ReadonlyArray<KnownRed.Entry>
}

/**
 * Reads and checks `--known-red` before any target runs, so a missing,
 * malformed, or misdirected list refuses the run instead of discarding it.
 * A plan runs nothing and reads no list.
 */
const knownRedOf = async (index: PackageIndex.PackageIndex, flags: ExecutionFlags): Promise<KnownRedList> => {
  if (flags.knownRed === undefined || flags.plan) return { source: "", entries: [] }
  const list = await KnownRed.read(flags.workspace, flags.knownRed)
  const artifacts = artifactLabels(index)
  for (const entry of list.entries) {
    if (artifacts.has(entry.label)) {
      throw new KnownRed.KnownRedError(
        "invalid",
        `${entry.label}: artifact tests never block, so they need no known-red entry; remove it from ${list.source}`
      )
    }
  }
  return list
}

/**
 * With `--fail-fast`, the rule that stops the run: the first report that
 * would turn the verdict red. A failure the known-red list or an advisory
 * lifecycle excuses keeps the run going, exactly as the verdict ignores it.
 */
const failFastOf = (
  index: PackageIndex.PackageIndex,
  flags: ExecutionFlags,
  list: KnownRedList
): ((report: Executor.TargetReport) => boolean) | undefined =>
  flags.failFast !== true ?
    undefined :
    KnownRed.blocks(list, { platform: process.platform, today: KnownRed.today(), advisory: advisoryLabels(index) })

// An embedded inventory may plan many commands against the same declaration graph.
// Reuse neither action keys nor selected targets. An alternate root, cache boundary
// or workspace file changes discovery, and a real execution always starts fresh.
const executionIndex = (flags: ExecutionFlags, config: RuntimeConfig) => {
  config.signal?.throwIfAborted()
  const index = config.planIndex
  return flags.plan && index !== undefined && !index.currentPackage && flags.workspace === index.root &&
      flags.workspaceFile === undefined && flags.cacheDir === undefined
    ? index
    : openPackageIndex(flags, config)
}

/**
 * Runs one execution verb through the build executor.
 * @category execution
 * @since 0.1.0
 */
export const runPackageVerb = async (
  verb: PackageExec.PackageVerb,
  patterns: ReadonlyArray<string>,
  flags: ExecutionFlags & ModeFlags,
  config: RuntimeConfig,
  reporter: Reporter.Reporter
): Promise<Executor.Summary | PackageExec.PlanReport> => {
  // A mistyped shard must not cost a plan.
  const shard = shardOf(flags)
  const index = await executionIndex(flags, config)
  const cacheDirectory = cacheDirectoryOf(index, flags, config)
  // The WORKSPACE.ts declaration and SMITHERS_CACHE_URL both reach execution
  // here, under the workspace declaration's precedence.
  const remoteCache = await remoteCacheAccess(index, config, flags.cache)
  const knownRed = await knownRedOf(index, flags)
  return rememberExecution(
    index,
    knownRed,
    PackageExec.run({
      index,
      cacheDirectory,
      ...(remoteCache === undefined ? {} : { remoteCache }),
      verb,
      patterns,
      write: flags.write,
      fix: flags.fix,
      plan: flags.plan,
      includeExclusive: flags.includeExclusive,
      skipOtherHosts: flags.skipOtherHosts,
      planHost: flags.plan ? config.planHost : undefined,
      lifecycle: flags.lifecycle,
      jobs: flags.jobs,
      readCache: flags.cache,
      signal: config.signal,
      failFast: failFastOf(index, flags, knownRed),
      reporter,
      ...terminalsOf(config),
      message: flags.message,
      sweep: flags.sweep,
      inputs: parseInputs(flags.input),
      environment: config.environment,
      packageName: flags.name,
      approvals: config.approvals,
      shard
    }).then((outcome) => recordShard(outcome, shard))
  )
}

/** `--shard`, parsed before any declaration loads; absent runs the whole plan. */
const shardOf = (flags: ExecutionFlags): Shards.Shard | undefined =>
  flags.shard === undefined ? undefined : Shards.parse(flags.shard)

/** A summary as a sharded run records it: with the shard it ran. */
interface ShardedSummary extends Executor.Summary {
  readonly shard?: Shards.Shard | undefined
}

/** Adds the shard to a sharded run's summary, so its record says which share it ran. */
const recordShard = <A extends Executor.Summary | PackageExec.PlanReport>(
  outcome: A,
  shard: Shards.Shard | undefined
): A => shard === undefined || !("ok" in outcome) ? outcome : { ...outcome, shard }

/**
 * Plans one target inertly and returns the revision an approval must name.
 * Refuses a label that selects no single target declaring `approval: "required"`.
 * @category execution
 * @since 1.0.0
 */
export const approvalRevision = async (
  label: string,
  flags: WorkspaceFlags & { readonly input?: ReadonlyArray<string> | undefined },
  config: RuntimeConfig
): Promise<PackageExec.TargetApprovalRequest> => {
  const index = await openPackageIndex(flags, config)
  const planned = await PackageExec.plan({
    index,
    cacheDirectory: cacheDirectoryOf(index, flags, config),
    verb: "auto",
    patterns: [label],
    plan: true,
    readCache: false,
    signal: config.signal,
    environment: config.environment,
    inputs: parseInputs(flags.input)
  })
  if (planned.roots.length !== 1) throw new Error(`${label} selects ${planned.roots.length} targets; name one`)
  const node = planned.nodes.get(planned.roots[0]!)!
  if (node.approval === undefined) throw new Error(`${node.label} does not declare approval: "required"`)
  return { root: index.root, label: node.label, digest: node.approval }
}

/**
 * The `git-hooks` command: renders the WORKSPACE.ts hook bindings to
 * `.git/hooks` scripts, byte-checks them by default, installs them under
 * `--write`. Drift is a red exit, like every other generated file.
 */
const runGitHooks = async (
  flags: WorkspaceFlags & { readonly write: boolean },
  config: RuntimeConfig
): Promise<
  | { readonly mode: "check"; readonly clean: boolean; readonly entries: ReadonlyArray<GitHooks.CheckEntry> }
  | { readonly mode: "install"; readonly installed: ReadonlyArray<string> }
> => {
  const GitHooks = await import("./GitHooks.ts")
  const index = await openPackageIndex(flags, config)
  const bindings = GitHooks.resolveHookLabels(index.workspace, index)
  const rendered = GitHooks.render(bindings)
  if (flags.write) {
    const { wrote } = await GitHooks.install(index.root, rendered)
    return { mode: "install", installed: wrote }
  }
  const report = await GitHooks.check(index.root, rendered)
  return { mode: "check", clean: report.clean, entries: report.entries }
}

/** Plans one verb and executes it unless `--plan` asked for the inert print.
 * @category execution
 * @since 0.1.0
 */
export const runVerb = async (
  verb: "build" | "test" | "bench" | "lint" | "run" | "docs" | "review",
  patterns: ReadonlyArray<string>,
  flags: ExecutionFlags & ModeFlags,
  config: RuntimeConfig,
  reporter: Reporter.Reporter
): Promise<Planner.Plan | Executor.Summary | PackageExec.PlanReport> => {
  return runPackageVerb(verb, patterns, flags, config, reporter)
}

/**
 * The verbs `ci` merges, in planning order.
 *
 * Views with the same label and `keyPreview` are deduplicated by `mergePlans`.
 * When keys differ, the lint view takes priority regardless of plan order;
 * conflicting non-lint views are rejected. A generator selected by both
 * `build` and `lint` therefore uses its non-mutating lint form.
 *
 * `review` is absent for the same reason `run` is. A review target expands a
 * git diff against a base revision at plan time and then spawns a model CLI,
 * so planning one on a shallow pull-request checkout kills the aggregate plan
 * before any target runs, and executing one needs a binary and a credential no
 * hosted runner has. The reviews are their own verb, asked for by name.
 */
const ciKinds = ["lint", "build", "test", "docs"] as const

/**
 * Plans every CI-safe verb over the patterns' union and executes the merged graph.
 *
 * @category execution
 * @since 1.0.0
 */
export const runCi = async (
  patterns: ReadonlyArray<string>,
  flags: CiFlags,
  config: RuntimeConfig,
  reporter: Reporter.Reporter
): Promise<CiPlan | Executor.Summary> => {
  // The split is refused before any declaration loads: a mistyped part must not cost a plan.
  if (flags.remote !== undefined && flags.shard !== undefined) {
    throw new CommandRefused({
      message: "--remote and --shard are exclusive: --remote splits the run across its machines itself"
    })
  }
  if (flags.remote !== undefined && flags.knownRed !== undefined) {
    throw new CommandRefused({
      message:
        "--remote does not take --known-red yet: a machine's results file carries no failure diagnostics to fingerprint"
    })
  }
  if (flags.remote !== undefined && flags.workspaceFile !== undefined) {
    throw new CommandRefused({
      message: "--remote does not take --workspace-file: a machine runs on the workspace tree it receives, " +
        "which does not hold that file"
    })
  }
  if (flags.remote === undefined && flags.shard === undefined && flags.timings !== undefined) {
    throw new CommandRefused({ message: "--timings needs --remote or --shard" })
  }
  if (flags.remote === undefined && flags.workers !== undefined) {
    throw new CommandRefused({ message: "--workers needs --remote" })
  }
  if (
    flags.workers !== undefined &&
    (!Number.isInteger(flags.workers) || flags.workers < 1 || flags.workers > RemoteCi.maximumWorkers)
  ) {
    throw new CommandRefused({
      message: `--workers must be a whole number from 1 to ${RemoteCi.maximumWorkers}, received ${
        String(flags.workers)
      }`
    })
  }
  const shard = shardOf(flags)
  const measured = new Map<string, number>()
  for (const path of flags.timings ?? []) {
    let content: string
    try {
      content = await NodeFs.readFile(NodePath.resolve(flags.workspace, path), "utf8")
    } catch (cause) {
      throw new CommandRefused({ message: `${path}: cannot read the timings (${Diagnostic.describe(cause)})` })
    }
    Shards.measure(path, content, measured)
  }
  const index = await executionIndex(flags, config)
  const pattern = patterns.join(" ")
  const remote = flags.remote === undefined ? undefined : remoteOf(index, flags.remote)
  if (remote !== undefined && flags.workers !== undefined) {
    const available = RemoteCi.machineCount(remote.declaration)
    if (flags.workers > available) {
      throw new CommandRefused({
        message: `--workers ${flags.workers} exceeds --remote ${remote.name}'s ${available} declared machine${
          available === 1 ? "" : "s"
        }`
      })
    }
  }
  const knownRed = await knownRedOf(index, flags)
  {
    const cacheDirectory = cacheDirectoryOf(index, flags, config)
    const remoteCache = await remoteCacheAccess(index, config, flags.cache)
    const packagePlans: Array<{ readonly kind: (typeof ciKinds)[number]; readonly plan: PackageExec.PackagePlan }> = []
    const selectors = [...new Set(patterns)]
    const accepted = new Set<string>()
    // The four verb plans read the same tree: each glob is walked, each file
    // digested, and each installed dependency tree measured once for all of
    // them. Nothing runs between them.
    const digests = await DigestIndexFile.load(index.root, cacheDirectory, reporter.note)
    const installedMemory = await InstalledTree.load(InstalledTree.path(index.root, cacheDirectory))
    const sharedInstalledTrees = new Map<string, InstalledTree.Identity | string>()
    const treeInputs: TreeInputReads = new Map()
    const walks = Input.makeWalkCache()
    try {
      for (const kind of ciKinds) {
        if (selectors.length === 0) break
        // A selector may participate in only one verb. Keep the other roots in
        // this pass instead of re-planning the prefix after each refusal.
        const compatible = new Set(selectors)
        const plan = await Effect.runPromise(
          PackagePlanner.planEffect({
            index,
            cacheDirectory,
            ...(remoteCache === undefined ? {} : { remoteCache }),
            verb: kind,
            patterns: selectors,
            onUnsupported: (pattern) => {
              compatible.delete(pattern)
            },
            plan: flags.plan,
            includeExclusive: flags.includeExclusive,
            skipOtherHosts: flags.skipOtherHosts,
            planHost: flags.plan ? config.planHost : undefined,
            lifecycle: flags.lifecycle,
            jobs: flags.jobs,
            readCache: flags.cache,
            signal: config.signal,
            reporter,
            ...terminalsOf(config),
            environment: config.environment,
            approvals: config.approvals,
            // CI never spawns an agent: the docs-verb page writers stay out.
            unattended: true,
            digests,
            treeInputs,
            walks,
            installedTrees: sharedInstalledTrees,
            installedMemory
          }).pipe(Effect.provide(config.services ?? Layer.empty))
        )
        if (compatible.size === 0) continue
        packagePlans.push({ kind, plan })
        for (const pattern of compatible) accepted.add(pattern)
      }
    } finally {
      await DigestIndexFile.save(index.root, cacheDirectory, digests, reporter.note)
      await InstalledTree.save(InstalledTree.path(index.root, cacheDirectory), installedMemory)
        .catch((cause: unknown) =>
          reporter.note(`smthrs: could not remember installed trees: ${Diagnostic.describe(cause)}`)
        )
    }
    const unsupported = patterns.find((pattern) => !accepted.has(pattern))
    if (unsupported !== undefined) {
      // Every verb refused this pattern. Report the first refusal in the original order.
      throw new Planner.UnsupportedVerbError(unsupported, ciKinds[0])
    }
    const whole = Executor.mergePlans(packagePlans.map(({ kind, plan }) => ({
      verb: kind,
      pattern,
      roots: plan.roots,
      targets: plan.workList,
      edges: plan.workList.flatMap((node) => node.dependencies.map((from) => ({ from, to: node.label }))),
      warnings: []
    })))
    if (remote !== undefined) {
      return runRemote(index, knownRed, remote, whole, measured, pattern, flags, config, reporter)
    }
    const merged = shard === undefined
      ? whole
      : Shards.select(whole, shard, flags.timings === undefined ? undefined : measured)
    if (flags.plan) return { verb: "ci", pattern, ...merged, targets: merged.targets.map(plannedTarget) }
    // Services and key-only dependencies are planned but never scheduled.
    // Keep them available to consumers when merging the runnable CI graph.
    const nodes = new Map(packagePlans.flatMap(({ plan }) => [...plan.nodes]))
    for (const target of merged.targets) nodes.set(target.label, target as PackageExec.PackageNode)
    const closures = new Map(packagePlans.flatMap(({ plan }) => [...plan.closures]))
    const installedTrees = new Map(packagePlans.flatMap(({ plan }) => [...plan.installedTrees]))
    return rememberExecution<Executor.Summary>(
      index,
      knownRed,
      PackageExec.execute(
        {
          roots: merged.roots,
          workList: merged.targets as ReadonlyArray<PackageExec.PackageNode>,
          nodes,
          closures,
          installedTrees
        },
        {
          index,
          cacheDirectory,
          ...(remoteCache === undefined ? {} : { remoteCache }),
          verb: "ci",
          patterns,
          jobs: flags.jobs,
          readCache: flags.cache,
          signal: config.signal,
          durations: measured,
          failFast: failFastOf(index, flags, knownRed),
          reporter,
          ...terminalsOf(config),
          environment: config.environment
        }
      ).then((summary) => recordShard(summary, shard)),
      environmentOf(config)["SMITHERS_CI_RECEIPT"] === "plan"
        ? { targets: merged.targets, roots: merged.roots, pattern }
        : undefined
    )
  }
}

/** The declared remote `--remote` names, or a refusal that lists the declared names. */
const remoteOf = (
  index: PackageIndex.PackageIndex,
  name: string
): { readonly name: string; readonly declaration: WorkspaceDeclaration.RemoteDeclaration } => {
  const declared = index.workspace.remotes?.remotes ?? {}
  const declaration = Object.hasOwn(declared, name) ? declared[name] : undefined
  if (declaration === undefined) {
    const names = Object.keys(declared)
    throw new CommandRefused({
      message: `--remote ${name} is not declared; ${
        names.length === 0 ? "the workspace declares no remotes" : `the workspace declares ${names.join(", ")}`
      } (S.Workspace remotes)`
    })
  }
  return { name, declaration }
}

/**
 * `ci --remote`: without `--workers`, statically splits the merged plan's roots
 * across the declared machines; with `--workers N`, opens up to `N` persistent
 * worker sessions and dynamically distributes longest-estimated batches as
 * workers finish. In both modes, merges every results file into one summary in
 * the local plan's order.
 */
const runRemote = async (
  index: PackageIndex.PackageIndex,
  knownRed: KnownRedList,
  remote: { readonly name: string; readonly declaration: WorkspaceDeclaration.RemoteDeclaration },
  whole: Executor.MergedPlan,
  measured: ReadonlyMap<string, number>,
  pattern: string,
  flags: CiFlags,
  config: RuntimeConfig,
  reporter: Reporter.Reporter
): Promise<CiPlan | Executor.Summary> => {
  const workers = flags.workers
  const metadata = workers === undefined ? undefined : RemoteCi.rootMetadata(whole)
  const dynamicPlan = workers === undefined
    ? undefined
    : RemoteCi.planDynamic({
      remote: remote.declaration,
      roots: whole.roots,
      workers,
      jobs: flags.jobs,
      measured,
      estimates: metadata!.estimates,
      exclusiveRoots: metadata!.exclusiveRoots
    })
  const parts = workers === undefined
    ? Shards.split(whole.roots, measured, RemoteCi.machineCount(remote.declaration))
      .map((roots, position) => ({ machine: position + 1, roots }))
    : undefined
  if (flags.plan) {
    return {
      verb: "ci",
      pattern,
      ...whole,
      targets: whole.targets.map(plannedTarget),
      remote: dynamicPlan === undefined
        ? { name: remote.name, machines: parts! }
        : { name: remote.name, mode: "dynamic", ...dynamicPlan }
    }
  }
  // An unset token is refused here, before the tree is packed or any machine contacted.
  const provider = RemoteCi.providers(remote.declaration, environmentOf(config))
  const started = Date.now()
  const cacheDirectory = cacheDirectoryOf(index, flags, config)
  // The listing every declared glob agrees with: .gitignore applied, host state and the cache never shipped.
  const paths = await Input.discoverFiles(index.root, { cacheDirectory, signal: config.signal })
  const files = await Promise.all(paths.map(async (path) => {
    const absolute = NodePath.join(index.root, path)
    const [stats, content] = await Promise.all([NodeFs.stat(absolute), NodeFs.readFile(absolute)])
    return { path, mode: stats.mode, mtimeMs: stats.mtimeMs, content }
  }))
  const jobs = Executor.resolveJobs(flags.jobs)
  reporter.begin({ verb: "ci", pattern, jobs, targets: whole.targets })
  // A machine reports to a person: plain status lines, whatever its own environment detects.
  const remoteFlags = [
    "--audience",
    "human",
    "--ui",
    "plain",
    ...(flags.cache ? [] : ["--no-cache"]),
    ...(flags.cacheDir === undefined ? [] : ["--cache-dir", flags.cacheDir]),
    ...(flags.jobs === undefined ? [] : ["--jobs", String(flags.jobs)]),
    ...(flags.failFast === true ? ["--fail-fast"] : [])
  ]
  const services = Layer.mergeAll(layerNonInteractiveNodeServices, FetchHttpClient.layer)
  const rows = workers === undefined
    ? await Effect.runPromise(
      RemoteCi.run({
        remote: remote.declaration,
        runId: randomUUID(),
        tree: RemoteCi.pack(files),
        parts: parts!,
        flags: remoteFlags,
        output: reporter.note,
        provider
      }).pipe(Effect.provide(services)),
      { signal: config.signal }
    )
    : (await Effect.runPromise(
      RemoteCi.runDynamic({
        remote: remote.declaration,
        runId: randomUUID(),
        tree: RemoteCi.pack(files),
        roots: whole.roots,
        workers,
        jobs: flags.jobs,
        measured,
        estimates: metadata!.estimates,
        exclusiveRoots: metadata!.exclusiveRoots,
        failFast: flags.failFast === true,
        flags: remoteFlags,
        output: reporter.note,
        provider
      }).pipe(Effect.provide(services)),
      { signal: config.signal }
    )).rows
  const summary = RemoteCi.merge(whole.targets, rows, { pattern, jobs, durationMs: Date.now() - started })
  for (const report of summary.results) reporter.targetFinished(report)
  reporter.summary(summary)
  return rememberExecution(index, knownRed, Promise.resolve(summary))
}

/** Every outcome an execution command can return before settling. */
type Outcome = Planner.Plan | CiPlan | Executor.Summary | PackageExec.PlanReport

/** What judges one execution: its exact declaration snapshot and the known-red list read before it ran. */
interface ExecutionContext {
  readonly index: PackageIndex.PackageIndex
  readonly knownRed: KnownRedList
  readonly selected?: ReadonlyArray<string>
  readonly plan?: Pick<Executor.MergedPlan, "targets" | "roots"> & { readonly pattern: string }
}

/** Retain each execution's context, without serializing it. */
const executions = new WeakMap<Executor.Summary, ExecutionContext>()

const rememberExecution = async <A extends Executor.Summary | PackageExec.PlanReport>(
  index: PackageIndex.PackageIndex,
  knownRed: KnownRedList,
  pending: Promise<A>,
  plan?: ExecutionContext["plan"]
): Promise<A> => {
  const outcome = await pending
  if (isSummary(outcome)) executions.set(outcome, { index, knownRed, ...(plan === undefined ? {} : { plan }) })
  return outcome
}

/** Whether an outcome is an execution summary rather than an inert plan. */
const isSummary = (outcome: Outcome): outcome is Executor.Summary => "ok" in outcome

/** Whether an outcome is an execution summary that went red. */
const failedSummary = (outcome: Outcome): outcome is Executor.Summary => isSummary(outcome) && !outcome.ok

const failureMessage = (summary: Executor.Summary): string =>
  `${summary.counts.failed} of ${summary.results.length} targets failed` +
  (summary.counts.skipped === 0 ? "" : ` (${summary.counts.skipped} skipped)`) +
  ("knownRed" in summary && (summary as KnownRed.JudgedSummary).knownRed.source !== ""
    ? `; ${(summary as KnownRed.JudgedSummary).knownRed.newlyRed.length} not on the known-red list` +
      `, ${(summary as KnownRed.JudgedSummary).knownRed.unrun.length} not run`
    : "")

/**
 * Turns an execution outcome into the command's return.
 *
 * A red summary is the structured `targets_failed` error, unless a human
 * renderer already told a person what failed, in which case only the exit
 * code remains to record. A green summary is the envelope's data, unless the
 * same renderer already drew it, in which case standard output stays empty.
 * An inert plan is data unless apply asks only for its status.
 */
const settle = <A extends Outcome>(
  context: Presentation & { readonly options: ReceiptOptions; readonly error: ErrorResult; readonly ok: SuccessResult },
  config: RuntimeConfig,
  outcome: A
): A | undefined => {
  const policy = policyFor(context, config)
  const people = forPeople(context, config) && policy.progress !== "silent"
  const failed = isSummary(outcome) ? outcome.results.filter((row) => row.status === "failed") : []
  const firstLabel = failed[0]?.label ?? (isSummary(outcome) ? outcome.results[0]?.label : undefined)
  const workspace = context.options.workspace
  const commandOptions: Record<string, string> = { workspace: `'${workspace.replaceAll("'", "'\\''")}'` }
  const commands: Array<NextCommand> = [
    ...(firstLabel === undefined
      ? []
      : [{
        command: `explain '${firstLabel.replaceAll("'", "'\\''")}'`,
        description: "Inspect the target and its dependencies",
        options: commandOptions
      }]),
    { command: "targets", description: "Discover available targets", options: commandOptions },
    { command: "cache status", description: "Inspect local cache usage", options: commandOptions }
  ]
  if (failedSummary(outcome)) {
    if (people && config.exit !== undefined) {
      config.exit(1)
      return undefined
    }
    return context.error({
      code: "targets_failed",
      exitCode: 1,
      message: failureMessage(outcome),
      retryable: false,
      cta: { commands }
    })
  }
  if (people && isSummary(outcome)) return undefined
  return context.ok(outcome, { cta: { commands } })
}

/**
 * The machine-readable record of a run, written beside the human output so CI
 * keeps its readable log. A check receipt reads label statuses from it, never
 * from the log. Only status rows with optional advisory metadata, `ok` and `counts` are written:
 * a result's error carries raw child output, and CI publishes this file as an
 * artifact. The file is opened `wx` before any target runs.
 */
const writeReceipt = (file: FileHandle, source: string, config: RuntimeConfig): Promise<void> =>
  Effect.runPromise(
    Effect.flatMap(CliServices, (services) => services.writeFile(file, source)).pipe(
      Effect.provide(config.services ?? Layer.empty)
    )
  )

/** Native install planning needs the declaration kind to distinguish explicit lockfiles from glob matches. */
const replayInputs = (plan: CiPlan) => ({
  targets: plan.targets.map(({ declaredInputs }) => ({
    declaredInputs: declaredInputs.map(({ declaration, files }) => ({
      declaration: { _tag: declaration._tag },
      files: files.map(({ path }) => ({ path }))
    }))
  }))
})

/** Compare each verb's actions with the merged plan, retaining the key supplied by that planner. */
const replayActions = (plan: Planner.Plan | CiPlan | PackageExec.PlanReport) => ({
  roots: plan.roots,
  targets: plan.targets.map((item) =>
    "key" in item ? { label: item.label, key: item.key } : { label: item.label, keyPreview: item.keyPreview }
  )
})

/** Replay compares these fields, whether the plan came with a run or a separate planning request. */
const replayPlan = (plan: Pick<CiPlan, "pattern" | "roots" | "targets">) => ({
  verb: "ci",
  pattern: plan.pattern,
  roots: plan.roots,
  targets: plan.targets.map(({ label, target, keyPreview, cacheable, dependencies }) => ({
    label,
    target,
    keyPreview,
    cacheable,
    dependencies
  }))
})

/** Project results without raw child output or executable target attributes.
 * @category execution
 * @since 1.0.0
 */
export const receiptOf = (
  summary: Executor.Summary,
  execution: Pick<ExecutionContext, "plan" | "selected"> = {},
  includeSelection = false
): Receipt & { readonly plan?: unknown; readonly notStored?: Executor.Summary["notStored"] } => {
  // Opt-in metadata belongs to this execution only. A replay uses it to
  // explain the run, never to execute a later checkout. Exclude the target
  // attrs, environment and key material that a full --plan would expose.
  const { plan, selected } = execution
  const timing = ({ ms, cpuMs }: Executor.Parts) => cpuMs === undefined ? { ms } : { ms, cpuMs }
  const { parts, recorder, peerCache } = summary
  const { cancelled, ...counts } = summary.counts
  const { shard } = summary as ShardedSummary
  const results = summary.results.map((
    {
      durationMs,
      key,
      label,
      status,
      blocking,
      failureDigest,
      notStored,
      failedTestKey,
      discardedTestKey,
      discardedCase,
      slowestTest,
      notReused,
      parts,
      rights,
      benchmarks
    }
  ) => ({
    label,
    status,
    key,
    durationMs,
    ...(blocking === undefined ? {} : { blocking }),
    ...(failureDigest === undefined ? {} : { failureDigest }),
    // Absent from the record when the result was stored, or reused: JSON drops an undefined member.
    ...(notStored === undefined ? {} : { notStored }),
    ...(status === "failed" && failedTestKey !== undefined ? { failedTestKey } : {}),
    ...(discardedTestKey === undefined ? {} : { discardedTestKey }),
    ...(discardedTestKey !== undefined && discardedCase !== undefined && status === "ran"
      ? { discardedCase: FailedTestFiles.portableCase(discardedCase) }
      : {}),
    ...(slowestTest === undefined ? {} : { slowestTest: { key: slowestTest.key, ms: slowestTest.ms } }),
    ...(notReused === undefined ? {} : { notReused }),
    ...(parts === undefined ? {} : { parts: timing(parts) }),
    ...(rights === undefined ? {} : { rights }),
    ...(benchmarks === undefined ? {} : { benchmarks })
  }))
  return {
    ok: summary.ok,
    counts: cancelled === undefined ? counts : { ...counts, cancelled },
    notStored: summary.notStored,
    ...(parts === undefined ? {} : { parts: timing(parts) }),
    ...(recorder === undefined
      ? {}
      : {
        recorder: recorder.why === undefined ? { name: recorder.name } : { name: recorder.name, why: recorder.why }
      }),
    ...(peerCache === undefined ? {} : { peerCache }),
    ...(includeSelection && selected !== undefined ? { selected } : {}),
    plan: plan === undefined ? undefined : replayPlan(plan),
    results,
    version: 1,
    ...(shard === undefined ? {} : { shard })
  }
}

const writeResults = async (
  file: FileHandle,
  summary: Executor.Summary,
  config: RuntimeConfig,
  execution: ExecutionContext
): Promise<string | undefined> => {
  try {
    const receipt = receiptOf(summary, execution, environmentOf(config)["SMITHERS_CI_RECEIPT"] === "selection")
    await writeReceipt(file, JSON.stringify(receipt) + "\n", config)
    return undefined
  } catch (cause) {
    return `results file: ${Diagnostic.describe(cause)}`
  }
}

/** The results path, resolved like `--known-red` against the workspace. */
interface ReceiptOptions {
  readonly workspace: string
  readonly plan?: boolean | undefined
  readonly knownRed?: string | undefined
  readonly resultsFile?: string | undefined
  readonly compare?: string | undefined
  readonly failOnRegression?: number | undefined
}

const resultsPath = (options: ReceiptOptions): string | undefined =>
  options.resultsFile === undefined ? undefined : NodePath.resolve(options.workspace, options.resultsFile)

/** Completes a readable empty receipt when possible and always closes its descriptor. */
const closeReceipt = async (file: FileHandle | undefined, config: RuntimeConfig): Promise<string | undefined> => {
  if (file === undefined) return undefined
  try {
    if ((await file.stat()).size === 0) {
      await writeReceipt(file, `${JSON.stringify({ results: [], version: 1 })}\n`, config)
    }
    return undefined
  } catch (cause) {
    return Diagnostic.describe(cause)
  } finally {
    await file.close()
  }
}

/**
 * Runs one execution command under a reporter that is closed however the
 * run ends, so a live renderer always hands the terminal back.
 */
const executeCommand = async <A extends Outcome>(
  context: Presentation & { readonly options: ReceiptOptions; readonly error: ErrorResult; readonly ok: SuccessResult },
  config: RuntimeConfig,
  code: string,
  body: (reporter: Reporter.Reporter) => Promise<A>
): Promise<A | undefined> => {
  const options = context.options
  if (options.failOnRegression !== undefined && options.compare === undefined) {
    return context.error({
      code,
      exitCode: 1,
      message: "--fail-on-regression requires --compare <baseline-file>"
    })
  }
  let baseline: ReadonlyArray<BenchReport.TargetBenchmarks> | undefined
  if (options.compare !== undefined && options.plan !== true) {
    const compareFile = NodePath.resolve(options.workspace, options.compare)
    try {
      const content = await NodeFs.readFile(compareFile, "utf8")
      baseline = BenchReport.loadBaseline(JSON.parse(content))
    } catch (cause) {
      return context.error({
        code,
        exitCode: 1,
        message: `compare baseline ${compareFile}: ${Diagnostic.describe(cause)}`
      })
    }
  }
  Parts.commandBegan()
  const resultsFile = resultsPath(options)
  // Open (create) the results file before any target runs, so an existing one refuses up front.
  let results: FileHandle | undefined
  if (resultsFile !== undefined) {
    try {
      await NodeFs.mkdir(NodePath.dirname(resultsFile), { recursive: true })
      results = await NodeFs.open(resultsFile, "wx")
    } catch (cause) {
      return context.error({
        code,
        exitCode: 1,
        message: `results file ${resultsFile}: ${Diagnostic.describe(cause)}`
      })
    }
  }
  let value: A | undefined
  let receiptFailure: string | undefined
  try {
    value = await executeWithResults(context, config, code, body, options, results, baseline)
  } finally {
    receiptFailure = await closeReceipt(results, config)
  }
  if (receiptFailure !== undefined) {
    return context.error({ code, exitCode: 1, message: `results file ${resultsFile}: ${receiptFailure}` })
  }
  return value
}

/** Apply the same advisory and known-red policy to CLI and programmatic runs.
 * @category execution
 * @since 1.0.0
 */
export const judgeExecution = (outcome: Executor.Summary, knownRedFile?: string): Executor.Summary => {
  // Every summary is registered by rememberExecution with its declaration snapshot and known-red list.
  const { index, knownRed } = executions.get(outcome)!
  const advisory = advisoryLabels(index)
  return knownRedFile !== undefined || advisory.size > 0 ?
    KnownRed.judge(outcome, knownRed, { platform: process.platform, today: KnownRed.today(), advisory }) :
    outcome
}

const executeWithResults = async <A extends Outcome>(
  context: Presentation & { readonly options: ReceiptOptions; readonly error: ErrorResult; readonly ok: SuccessResult },
  config: RuntimeConfig,
  code: string,
  body: (reporter: Reporter.Reporter) => Promise<A>,
  options: ReceiptOptions,
  results: FileHandle | undefined,
  baseline: ReadonlyArray<BenchReport.TargetBenchmarks> | undefined
): Promise<A | undefined> => {
  const reporter = withRunView(reporterFor(context, config), environmentOf(config)["SMITHERS_CI_RUN_FILE"])
  let outcome: A
  try {
    outcome = await body(reporter)
  } catch (cause) {
    return context.error({ code, exitCode: 1, message: failureText(context, cause) })
  } finally {
    reporter.close()
  }
  if (!isSummary(outcome)) {
    if (options.plan) {
      const environment = environmentOf(config)
      const receipt = environment["SMITHERS_CI_RECEIPT"]
      if ("edges" in outcome && outcome.verb === "ci") {
        // Apply needs only the exit status. Failures still take the error path above.
        if (environment["SMITHERS_CI_PLAN_CHECK"] === "1") return undefined
        if (receipt === "replay-plan") return context.ok(replayPlan(outcome))
        if (receipt === "replay-inputs") return context.ok(replayInputs(outcome))
      }
      if (receipt === "replay-actions") return context.ok(replayActions(outcome))
    }
    return settle(context, config, outcome)
  }
  const judged = judgeExecution(outcome, options.knownRed)
  const lines = "knownRed" in judged ? KnownRed.describe((judged as KnownRed.JudgedSummary).knownRed) : []
  if (lines.length > 0) terminalsOf(config).stderr.write(`${lines.join("\n")}\n`)
  const policy = policyFor(context, config)
  if (policy.progress !== "silent") {
    const { stderr } = terminalsOf(config)
    const palette = rendererFor(context, config, "stderr") === "plain"
      ? Ansi.none
      : Ansi.palette(environmentOf(config), stderr.isTTY)
    const benchTable = BenchReport.format(judged.results, palette, baseline)
    if (benchTable !== undefined) stderr.write(`\n${benchTable}\n`)
  }
  const execution = executions.get(outcome)!
  if (results !== undefined) {
    const failed = await writeResults(results, judged, config, execution)
    if (failed !== undefined) return context.error({ code, exitCode: 1, message: failed })
  }
  await SavedReport.saveExecutionSummary({
    signal: config.signal,
    workspaceRoot: execution.index.root,
    workspaceName: execution.index.workspace.name,
    summary: judged,
    environment: environmentOf(config)
  })
  if (baseline !== undefined && options.failOnRegression !== undefined && judged.ok) {
    const regressed = BenchReport.regressions(
      BenchReport.compare(judged.results, baseline),
      options.failOnRegression
    )
    if (regressed.length > 0) {
      const detail = regressed
        .map((delta) => `${delta.target} (${delta.benchmark}: -${delta.regressionPercent!.toFixed(1)}%)`)
        .join(", ")
      const message = `${regressed.length} benchmark${
        regressed.length === 1 ? "" : "s"
      } regressed by more than ${options.failOnRegression}%: ${detail}`
      const people = forPeople(context, config) && policy.progress !== "silent"
      if (people) {
        terminalsOf(config).stderr.write(`\n${message}\n`)
        if (config.exit !== undefined) {
          config.exit(1)
          return undefined
        }
      }
      return context.error({
        code: "bench_regression",
        exitCode: 1,
        message,
        retryable: false
      })
    }
  }
  return settle(context, config, judged as unknown as A)
}

const optionalPattern = z.object({ pattern: z.string().default("//...").describe("Target label or recursive pattern") })
const optionalPatterns = z.object({
  patterns: z.array(z.string()).default(["//..."]).describe("Target labels or recursive patterns; their union")
})
const targetKinds = ["build", "test", "bench", "lint", "docs", "review", "run", "ci"] as const
const selectionArgs = z.object({
  verb: z.enum(targetKinds).describe("Target verb to execute"),
  ...optionalPatterns.shape
})

/** The cache directory a command uses: `--cache-dir`, else the declaration, in the resolved form. */
const cacheDirectoryOf = (index: PackageIndex.PackageIndex, flags: WorkspaceFlags, config: RuntimeConfig): string =>
  CacheLocation.resolve(
    index.root,
    flags.cacheDir,
    index.workspace.cache,
    index.workspace.name,
    CacheLocation.ambientHost(environmentOf(config))
  )

const workspaceInfo = async (flags: WorkspaceFlags, config: RuntimeConfig) => {
  const index = await openPackageIndex(flags, config)
  const cacheDirectory = cacheDirectoryOf(index, flags, config)
  const remote = remoteCacheOf(index.workspace.cache.remote, config.cacheUrl)
  return {
    name: index.workspace.name,
    root: index.root,
    declaration: flags.workspaceFile === undefined
      ? await PackageDiscovery.workspaceFileOf(index.root)
      : await PackageDiscovery.workspaceFileAt(flags.workspaceFile),
    currentPackage: index.currentPackage,
    repository: index.workspace.repository,
    packages: new Set(index.targets().map((row) => row.packagePath)).size,
    targets: index.targets().length,
    runtime: index.workspace.runtime,
    packageManager: index.workspace.packageManager,
    toolchains: index.workspace.toolchains,
    sandboxProviders: Object.keys(index.workspace.sandboxes?.sandboxes ?? {}),
    cache: { directory: NodePath.join(index.root, cacheDirectory, "cache"), remote: remote?.endpoint ?? null },
    host: { node: process.version, platform: process.platform, arch: process.arch },
    cli: { name: config.cliName ?? "smithers-build", version: config.cliVersion ?? metadata.version }
  }
}

/** Plans the union once, preserving CI's lint-first deduplication and dependency scheduling. */
const runSelected = async (
  index: PackageIndex.PackageIndex,
  labels: ReadonlyArray<string>,
  verb: (typeof targetKinds)[number] | "auto",
  patterns: ReadonlyArray<string>,
  flags: ExecutionFlags,
  config: RuntimeConfig,
  reporter: Reporter.Reporter
): Promise<Executor.Summary | PackageExec.PlanReport> => {
  const shard = shardOf(flags)
  const knownRed = await knownRedOf(index, flags)
  const options = {
    index,
    cacheDirectory: cacheDirectoryOf(index, flags, config),
    remoteCache: await remoteCacheAccess(index, config, flags.cache),
    jobs: flags.jobs,
    readCache: flags.cache,
    signal: config.signal,
    failFast: failFastOf(index, flags, knownRed),
    reporter,
    ...terminalsOf(config),
    environment: config.environment,
    plan: flags.plan,
    includeExclusive: flags.includeExclusive,
    skipOtherHosts: flags.skipOtherHosts,
    planHost: flags.plan ? config.planHost : undefined,
    lifecycle: flags.lifecycle,
    approvals: config.approvals
  }
  const plans: Array<PackageExec.PackagePlan> = []
  const selectedLabels = new Set(labels)
  const resolver = RepoResolution.resolver(index, environmentOf(config))
  const selections = await Promise.all(patterns.map(async (pattern) => ({
    pattern,
    rows: await Promise.all(
      index.resolve(pattern).map(async (row) => ({
        row,
        kinds: await RepoResolution.effectiveKinds(resolver, row.target, config.signal)
      }))
    )
  })))
  const bare = (pattern: string) => {
    const parsed = Label.parse(pattern, index.currentPackage ?? "")
    return Label.isWildcard(parsed)
  }
  for (const kind of verb === "ci" ? ciKinds : [verb]) {
    const selectedPatterns: Array<string> = []
    for (const { pattern, rows } of selections) {
      const eligible = rows.filter((entry) =>
        (kind === "auto" || entry.kinds.includes(kind)) &&
        !(verb === "ci" && PackageExec.attended(entry.row.target)) &&
        !(kind !== "auto" && bare(pattern) && PackageExec.wildcardOmits(entry.row.target, {
          verb: kind,
          unattended: verb === "ci",
          includeExclusive: flags.includeExclusive,
          artifactRun: index.factory?.factory.lifecycle?.tests.artifact.run
        }))
      )
      if (eligible.some((entry) => selectedLabels.has(entry.row.label))) selectedPatterns.push(pattern)
    }
    if (selectedPatterns.length > 0) {
      plans.push(
        await PackageExec.plan({
          ...options,
          verb: kind,
          patterns: selectedPatterns,
          rootLabels: labels,
          unattended: verb === "ci"
        })
      )
    }
  }
  const nodes = new Map(plans.flatMap((plan) => [...plan.nodes]))
  const work = new Map<string, PackageExec.PackageNode>()
  for (const plan of plans) for (const node of plan.workList) if (!work.has(node.label)) work.set(node.label, node)
  for (const [label, node] of work) nodes.set(label, node)
  const whole: PackageExec.PackagePlan = {
    roots: [...new Set(plans.flatMap((plan) => plan.roots))],
    workList: [...work.values()],
    nodes,
    closures: new Map(plans.flatMap((plan) => [...plan.closures])),
    installedTrees: new Map(plans.flatMap((plan) => [...plan.installedTrees]))
  }
  const combined = shard === undefined ? whole : Shards.selectPackage(whole, shard)
  if (flags.plan) {
    return {
      verb,
      pattern: patterns.join(" "),
      roots: combined.roots,
      targets: combined.workList.map((node) => ({
        label: node.label,
        rule: node.rule,
        mode: node.mode,
        key: node.keyPreview,
        cacheable: node.cacheable,
        dependencies: node.dependencies,
        ...(node.refusal === undefined ? {} : { refusal: node.refusal })
      }))
    }
  }
  const summary = await rememberExecution(
    index,
    knownRed,
    PackageExec.execute(combined, { ...options, verb, patterns }).then((outcome) => recordShard(outcome, shard))
  )
  // A planned target the executor holds no record of never ran; that is red.
  requireRecorded(combined.workList.map((node) => node.label), summary, "Planned targets have no execution record")
  return summary
}

const showTarget = async (
  label: string,
  flags: WorkspaceFlags & { readonly verb?: Target.Kind | undefined },
  config: RuntimeConfig
) => {
  const index = await openPackageIndex(flags, config)
  const rows = index.resolve(label)
  if (rows.length !== 1) throw new Error("show target requires one exact or default target")
  const row = rows[0]!
  const metadata = Target.metadata(row.target)
  const planned = await PackageExec.plan({
    index,
    patterns: [row.label],
    verb: flags.verb ?? "auto",
    cacheDirectory: cacheDirectoryOf(index, flags, config),
    plan: true,
    signal: config.signal,
    environment: config.environment
  })
  const node = planned.nodes.get(planned.roots[0]!)!
  const CacheAdmin = await import("./CacheAdmin.ts")
  const cached = await CacheAdmin.inspect(index.root, cacheDirectoryOf(index, flags, config), node.keyPreview)
  const candidate = cached?.exitOk && cached.label === node.label && cached.target === node.target
  return {
    label: row.label,
    rule: metadata.target,
    kinds: metadata.kinds,
    summary: metadata.summary,
    package: row.packagePath,
    mode: node.mode,
    owners: Owners.packageOwners(index, row.packagePath).map((owner) => ({ owner: owner.owner, role: owner.role })),
    dependencies: node.dependencies,
    inputs: node.declaredInputs,
    outputs: node.declaredOutputs,
    cache: {
      key: node.keyPreview,
      cacheable: node.cacheable,
      local: candidate ? "candidate" : "miss",
      storedAt: candidate ? cached.storedAt : undefined,
      reason: !node.cacheable ? "Target is not cacheable" : candidate
        ? "Local result exists; execution still validates outputs and dependency results"
        : "No successful local result matches this target and key",
      executionKey: node.keyTemplate === undefined ? "planned" : "depends-on-runtime-graph",
      remote: "not-probed"
    },
    keyInputs: { layers: node.keyMaterial.layers, capabilities: node.keyMaterial.capabilities },
    refusal: node.refusal
  }
}

const cacheCli = (config: RuntimeConfig) => {
  const cache = Cli.create("cache", { description: "Inspect and maintain local action-result caches" })
    .command("status", {
      description: "Report cache size and configured remote without exposing credentials",
      mcp: { annotations: { readOnlyHint: true } },
      options: workspaceOption,
      async run(context) {
        try {
          const CacheAdmin = await import("./CacheAdmin.ts")
          const index = await openPackageIndex(context.options, config)
          const cacheDirectory = cacheDirectoryOf(index, context.options, config)
          const entries = await CacheAdmin.entries(index.root, cacheDirectory)
          const remote = remoteCacheOf(index.workspace.cache.remote, config.cacheUrl)
          return {
            scope: "local-action-results",
            directory: NodePath.join(index.root, cacheDirectory, "cache"),
            exists: await CacheAdmin.directory(index.root, cacheDirectory) !== undefined,
            entries: entries.length,
            bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
            goBuild: await GoCache.status(index.root, cacheDirectory, environmentOf(config)),
            remote: remote === undefined ? null : { endpoint: remote.endpoint, health: "not-probed" }
          }
        } catch (cause) {
          return context.error({ code: "cache_status_failed", message: failureText(context, cause) })
        }
      }
    })
    .command("prune", {
      description: "Remove local action results older than the retention window, and cap the cache size",
      mcp: { annotations: { readOnlyHint: false } },
      options: workspaceOption.extend({
        olderThanDays: z.number().min(0).default(30),
        maxSize: z.string().optional().describe(
          "Cap action results plus the Go compile cache, such as 40GiB; least recently used entries go first"
        ),
        keepUsedMinutes: z.number().min(60).default(60).describe(
          "With --max-size, keep Go compile cache entries used within this many minutes even when no running target holds them"
        ),
        dryRun: z.boolean().default(false),
        yes: z.boolean().default(false)
      }),
      async run(context) {
        try {
          const CacheAdmin = await import("./CacheAdmin.ts")
          const index = await openPackageIndex(context.options, config)
          return await CacheAdmin.remove({
            root: index.root,
            cacheDirectory: cacheDirectoryOf(index, context.options, config),
            olderThanDays: context.options.olderThanDays,
            keepUsedWithinMs: context.options.keepUsedMinutes * 60_000,
            maxSizeBytes: context.options.maxSize === undefined
              ? undefined
              : CacheAdmin.parseSize(context.options.maxSize),
            environment: environmentOf(config),
            dryRun: context.options.dryRun,
            yes: context.options.yes
          })
        } catch (cause) {
          return context.error({ code: "cache_prune_failed", message: failureText(context, cause) })
        }
      }
    })
    .command("clear", {
      description: "Remove all local action results; durable runs and artifacts are preserved",
      mcp: { annotations: { readOnlyHint: false } },
      options: workspaceOption.extend({ dryRun: z.boolean().default(false), yes: z.boolean().default(false) }),
      async run(context) {
        try {
          const CacheAdmin = await import("./CacheAdmin.ts")
          const index = await openPackageIndex(context.options, config)
          return await CacheAdmin.remove({
            root: index.root,
            cacheDirectory: cacheDirectoryOf(index, context.options, config),
            dryRun: context.options.dryRun,
            yes: context.options.yes
          })
        } catch (cause) {
          return context.error({ code: "cache_clear_failed", message: failureText(context, cause) })
        }
      }
    })
  return config.cacheSteps === undefined ? cache : cache.command(config.cacheSteps)
}

const makeCommands = (config: RuntimeConfig) =>
  Cli.create(config.cliName ?? "smithers-build", {
    description: config.cliDescription ?? "Execute declared targets and install the workspace with flows",
    version: config.cliVersion ?? metadata.version,
    globals: Positionals.globalOptions,
    sync: config.sync
  })
    .command(cacheCli(config))
    .command(
      Cli.create("nix", { description: "Expose native Nix derivations" })
        .command("export", {
          description: "Write .smithers/nix.json or check that it is current",
          options: workspaceOption.extend({ check: z.boolean().default(false) }),
          alias: { workspace: "w" },
          async run(context) {
            try {
              const NixExport = await import("./NixExport.ts")
              return await NixExport.exportGraph(await openPackageIndex(context.options, config), context.options.check)
            } catch (cause) {
              return context.error({ code: "nix_export_failed", exitCode: 1, message: failureText(context, cause) })
            }
          }
        })
    )
    .command(
      Cli.create("show", { description: "Inspect targets and workspace configuration" })
        .command("target", {
          description: "Show a target's inputs, outputs, dependencies, owners and cache identity",
          mcp: { annotations: { readOnlyHint: true } },
          args: z.object({ label: z.string() }),
          options: workspaceOption.extend({
            verb: z.enum(["build", "test", "bench", "lint", "docs", "review", "run"]).optional()
          }),
          async run(context) {
            try {
              return await showTarget(context.args.label, context.options, config)
            } catch (cause) {
              return context.error({ code: "show_target_failed", message: failureText(context, cause) })
            }
          }
        })
        .command("workspace", {
          description: "Show the resolved workspace, toolchain, cache and sandbox configuration",
          mcp: { annotations: { readOnlyHint: true } },
          options: workspaceOption,
          async run(context) {
            try {
              return await workspaceInfo(context.options, config)
            } catch (cause) {
              return context.error({ code: "show_workspace_failed", message: failureText(context, cause) })
            }
          }
        })
    )
    .command("targets", {
      description: "List available targets with their kinds and summaries",
      mcp: { annotations: { readOnlyHint: true } },
      args: optionalPattern,
      options: workspaceOption,
      async run(context) {
        try {
          const result = await packageQuery(
            await openPackageIndex(context.options, config),
            context.args.pattern,
            environmentOf(config)
          )
          return present(context, config, result, (style) => Query.text(result, style))
        } catch (cause) {
          return context.error({ code: "targets_failed", message: failureText(context, cause) })
        }
      }
    })
    .command("info", {
      description: "Report workspace and host configuration for diagnosis",
      mcp: { annotations: { readOnlyHint: true } },
      options: workspaceOption,
      async run(context) {
        try {
          return await workspaceInfo(context.options, config)
        } catch (cause) {
          return context.error({ code: "info_failed", message: failureText(context, cause) })
        }
      }
    })
    .command("explain", {
      description: "Explain a target's actual planned cache key and local cache state",
      mcp: { annotations: { readOnlyHint: true } },
      args: z.object({ label: z.string() }),
      options: workspaceOption.extend({
        verb: z.enum(["build", "test", "bench", "lint", "docs", "review", "run"]).optional()
      }),
      async run(context) {
        try {
          return await showTarget(context.args.label, context.options, config)
        } catch (cause) {
          return context.error({ code: "explain_failed", message: failureText(context, cause) })
        }
      }
    })
    .command("affected", {
      description: "Execute targets affected by changed files, conservatively including ambient inputs",
      mcp: { annotations: { readOnlyHint: false } },
      args: selectionArgs,
      options: lifecycleOptions.extend({
        base: z.string().default("HEAD").describe("Git base revision"),
        head: z.string().optional().describe(
          "Git head revision; defaults to the working tree including untracked files"
        ),
        files: z.array(z.string()).optional().describe("Explicit changed paths instead of Git discovery"),
        list: z.boolean().default(false).describe("List selected roots and reasons without executing"),
        ...benchCompareOptions
      }),
      async run(context) {
        try {
          const shard = shardOf(context.options)
          const index = await openPackageIndex(context.options, config)
          const files = await Affected.changedPaths(index.root, {
            ...context.options,
            signal: config.signal,
            environment: environmentOf(config)
          })
          const changed = Affected.select(index, context.args.patterns, files, {
            explain: context.options.list,
            cacheDirectory: cacheDirectoryOf(index, context.options, config)
          })
          const kinds = context.args.verb === "ci" ? ciKinds : [context.args.verb]
          const resolver = RepoResolution.resolver(index, environmentOf(config))
          // A target only bare wildcards select is left out where the wildcard
          // itself would leave it (manual, exclusive, other-host, attended under
          // ci), and said so; a pattern that names it keeps it.
          const bare = (pattern: string) => {
            const parsed = Label.parse(pattern, index.currentPackage ?? "")
            return Label.isWildcard(parsed)
          }
          // A child repository that could not be read has no kinds; one that would
          // run is refused, not passed over, through any alias that wraps it.
          const refusalOf = async (target: Target.AnyTarget): Promise<string | undefined> => {
            const metadata = Target.metadata(target)
            if (metadata.target === "Repo.Target") {
              return (await RepoResolution.resolve(resolver, target, config.signal)).refusal
            }
            return metadata.target === "Alias" && metadata.dependencies[0] !== undefined
              ? refusalOf(metadata.dependencies[0])
              : undefined
          }
          const eligibility = await Promise.all(changed.targets.map(async (target) => {
            const row = index.resolve(target.label)[0]!
            return { target, kinds: await RepoResolution.effectiveKinds(resolver, row.target, config.signal) }
          }))
          const eligible = eligibility.filter((entry) => kinds.some((kind) => entry.kinds.includes(kind)))
            .map((entry) => entry.target)
          const omits = (label: string) => {
            const selecting = context.args.patterns.filter((pattern) =>
              index.resolve(pattern).some((row) => row.label === label)
            )
            const target = index.resolve(label)[0]!.target
            if (
              context.options.lifecycle !== undefined && context.options.lifecycle !== "all" &&
              (Target.metadata(target).lifecycle ?? "evergreen") !== context.options.lifecycle
            ) return true
            // An unattended plan drops a rule that spawns an agent however it was named.
            if (context.args.verb === "ci" && PackageExec.attended(target)) return true
            return selecting.length > 0 && selecting.every(bare) && kinds.some((kind) =>
              PackageExec.wildcardOmits(target, {
                verb: kind,
                unattended: context.args.verb === "ci",
                includeExclusive: context.options.includeExclusive,
                artifactRun: index.factory?.factory.lifecycle?.tests.artifact.run
              })
            )
          }
          const kept = changed.targets.filter((target) => !omits(target.label))
          for (const target of kept) {
            const refusal = await refusalOf(index.resolve(target.label)[0]!.target)
            if (refusal !== undefined) throw new Error(refusal)
          }
          const selection = { ...changed, targets: eligible.filter((target) => !omits(target.label)) }
          const omitted = eligible.filter((target) => omits(target.label)).map((target) => target.label)
          if (context.options.list) return { ...selection, omitted }
          const resolved = context.args.patterns.map((pattern) => index.resolve(pattern).length)
          if (!context.options.plan && Affected.silent(files, resolved)) {
            return context.error({
              code: "affected_failed",
              message: `${files.length} changed files met patterns that name no target, so no gate ran`
            })
          }
          const labels = selection.targets.map((target) => target.label)
          const notRun = new Set(omitted)
          try {
            return await executeCommand(context, config, "affected_failed", async (reporter) => {
              const outcome = await runSelected(
                index,
                labels,
                context.args.verb,
                context.args.patterns,
                context.options,
                config,
                reporter
              )
              if (!isSummary(outcome)) return outcome
              for (const result of outcome.results) {
                if (result.status !== "skipped") notRun.delete(result.label)
              }
              // Every selected gate the planner was left to plan must have run or been recorded.
              const owned = shard === undefined
                ? labels
                : labels.filter((label) => Shards.shardOf(label, shard.count) === shard.index)
              requireRecorded(owned, outcome)
              const judged = Affected.unskipped(owned, outcome)
              executions.set(judged, { ...executions.get(outcome)!, selected: owned })
              return judged
            })
          } finally {
            if (notRun.size > 0) {
              terminalsOf(config).stderr.write(`Affected but not run here: ${[...notRun].join(", ")}\n`)
            }
          }
        } catch (cause) {
          return context.error({ code: "affected_failed", message: failureText(context, cause) })
        }
      }
    })
    .command("units", {
      description: "Run the test files of one target that a change reaches, each as its own unit",
      mcp: { annotations: { readOnlyHint: false } },
      args: z.object({ label: z.string().describe("A Vitest target that declares units: \"file\"") }),
      options: workspaceOption.extend({
        base: z.string().default("HEAD").describe("Git base revision"),
        head: z.string().optional().describe(
          "Git head revision; defaults to the working tree including untracked files"
        ),
        files: z.array(z.string()).optional().describe("Explicit changed paths instead of Git discovery"),
        all: z.boolean().default(false).describe("Run every unit, whatever changed"),
        list: z.boolean().default(false).describe("List every unit and why it is selected, without running"),
        compiler: z.boolean().default(false).describe("Include TypeScript symbol and ambient declaration dependencies"),
        closures: z.boolean().default(false).describe("With --list, include the dependency closure of each unit"),
        jobs: z.number().int().min(1).optional().describe("Maximum concurrent units; defaults to 4"),
        resultsFile: z.string().optional().describe("Write the run record to this file as JSON")
      }),
      alias: { workspace: "w", jobs: "j" },
      async run(context) {
        try {
          const TestUnits = await import("./TestUnits.ts")
          const index = await openPackageIndex(context.options, config)
          const outcome = await TestUnits.command({
            ...context.options,
            index,
            label: context.args.label,
            cacheDirectory: cacheDirectoryOf(index, context.options, config),
            signal: config.signal,
            environment: environmentOf(config),
            log: (line) => terminalsOf(config).stderr.write(`${line}\n`)
          })
          if ("ok" in outcome && !outcome.ok) {
            const failed = outcome.results.filter((row) => row.status === "failed").map((row) => row.label)
            return context.error({ code: "units_failed", exitCode: 1, message: `failed: ${failed.join(", ")}` })
          }
          return outcome
        } catch (cause) {
          return context.error({ code: "units_failed", exitCode: 1, message: failureText(context, cause) })
        }
      }
    })
    .command("clean", {
      description: "Execute only declared Clean targets selected by the patterns",
      mcp: { annotations: { readOnlyHint: false } },
      args: optionalPatterns,
      options: executionOptions,
      run: (context) =>
        executeCommand(context, config, "clean_failed", async (reporter) => {
          const index = await openPackageIndex(context.options, config)
          const { patterns } = context.args
          const labels = [
            ...new Set(
              patterns.flatMap((pattern) => index.resolve(pattern)).filter((row) =>
                Target.metadata(row.target).target === "Clean"
              ).map((row) => row.label)
            )
          ]
          if (labels.length === 0) throw new Error(`no declared Clean targets selected by ${patterns.join(" ")}`)
          return runSelected(index, labels, "auto", patterns, context.options, config, reporter)
        })
    })
    .command("watch", {
      mcp: false,
      description: "Replan and rerun a target graph when workspace files change",
      args: selectionArgs,
      options: executionOptions.extend({
        debounceMs: z.number().int().min(20).default(200),
        once: z.boolean().default(false).describe("Run one cycle and exit")
      }),
      async run(context) {
        const reporter = reporterFor(context, config)
        try {
          if (context.options.resultsFile !== undefined && !context.options.once) {
            throw new CommandRefused({
              message: "--results-file requires --once in watch; choose a new file for each run"
            })
          }
          const index = await openPackageIndex(context.options, config)
          const ignored = [cacheDirectoryOf(index, context.options, config)]
          for (const row of index.targets()) {
            const outputs = Target.metadata(row.target).outputs
            if (outputs !== undefined) {
              for (const path of outputs.paths) {
                ignored.push(Input.resolvePath(outputs.cwd, path))
              }
            }
          }
          const args = [
            context.args.verb,
            ...context.args.patterns.map((pattern) =>
              pattern.startsWith(":") ? index.resolve(pattern)[0]!.label : pattern
            ),
            "--audience",
            policyFor(context, config).audience,
            ...(policyFor(context, config).progress === "silent" ? ["--silent"] : []),
            ...(context.options.verbose ? ["--verbose"] : []),
            ...(context.options.plan ? ["--plan"] : []),
            ...(context.options.includeExclusive ? ["--include-exclusive"] : []),
            ...(context.options.jobs === undefined ? [] : ["--jobs", String(context.options.jobs)]),
            ...(context.options.cache ? [] : ["--no-cache"]),
            ...(context.options.cacheDir === undefined ? [] : ["--cache-dir", context.options.cacheDir]),
            ...(context.options.workspaceFile === undefined
              ? []
              : ["--workspace-file", NodePath.resolve(context.options.workspaceFile)]),
            ...(context.options.knownRed === undefined
              ? []
              : ["--known-red", NodePath.resolve(context.options.workspace, context.options.knownRed)]),
            ...(context.options.failFast ? ["--fail-fast"] : []),
            ...(context.options.resultsFile === undefined
              ? []
              : ["--results-file", NodePath.resolve(context.options.workspace, context.options.resultsFile)])
          ]
          const Watch = await import("./Watch.ts")
          const streams = terminalsOf(config)
          // Every cycle is a fresh build CLI; it asks this process's approval store.
          const result = await ApprovalBridge.withBridge(config.approvals, (approvals) =>
            Watch.run({
              root: index.root,
              args,
              ignored,
              signal: config.signal,
              environment: {
                ...environmentOf(config),
                ...(config.cacheUrl === undefined ? {} : { SMITHERS_CACHE_URL: config.cacheUrl }),
                ...(config.cacheToken === undefined ? {} : { SMITHERS_CACHE_TOKEN: config.cacheToken }),
                ...approvals
              },
              debounceMs: context.options.debounceMs,
              once: context.options.once,
              stdout: (text) => {
                if (context.options.plan && policyFor(context, config).audience === "human") reporter.note(text)
              },
              stderr: (text) => streams.stderr.write(text),
              cycleCompleted: (cycle) => {
                const failed = `Watch cycle ${cycle.number} failed (exit ${cycle.exitCode})\n${cycle.output.trim()}`
                if (cycle.exitCode === 0) reporter.note(`Watch cycle ${cycle.number} complete`)
                else reporter.warn(failed)
              }
            }))
          if (context.options.once && result.exitCode !== 0) {
            return context.error({
              code: "watch_cycle_failed",
              message: "Watch execution failed",
              exitCode: result.exitCode
            })
          }
          return result
        } catch (cause) {
          return context.error({ code: "watch_failed", message: failureText(context, cause) })
        } finally {
          reporter.close()
        }
      }
    })
    .command("install", {
      description: "Plan and execute the install Flow under the toolchain the workspace declares",
      mcp: { annotations: { readOnlyHint: false } },
      options: workspaceOption,
      alias: { workspace: "w" },
      async run(context) {
        const reporter = reporterFor(context, config)
        try {
          const index = await openPackageIndex(context.options, config)
          const install = selectInstallTarget(index.targets())
          const cacheDirectory = cacheDirectoryOf(index, context.options, config)
          const remoteCache = await remoteCacheAccess(index, config, false)
          const summary = await PackageExec.run({
            index,
            cacheDirectory,
            ...(remoteCache === undefined ? {} : { remoteCache }),
            verb: "run",
            patterns: [install.label],
            environment: config.environment,
            signal: config.signal,
            reporter,
            ...terminalsOf(config)
          })
          return settle(context, config, summary)
        } catch (cause) {
          return context.error({
            code: "install_failed",
            exitCode: 1,
            message: failureText(context, cause),
            retryable: false
          })
        } finally {
          reporter.close()
        }
      }
    })
    .command("build", {
      description: "Execute the build targets selected by a pattern",
      mcp: { annotations: { readOnlyHint: false } },
      args: patternsArgument,
      options: shardedOptions,
      alias: executionAlias,
      run: (context) =>
        executeCommand(
          context,
          config,
          "build_failed",
          (reporter) => runVerb("build", context.args.patterns, context.options, config, reporter)
        )
    })
    .command("test", {
      description: "Execute test targets; wildcards omit exclusive tiers unless --include-exclusive is set",
      mcp: { annotations: { readOnlyHint: false } },
      args: patternsArgument,
      options: lifecycleOptions,
      alias: executionAlias,
      run: (context) =>
        executeCommand(
          context,
          config,
          "test_failed",
          (reporter) => runVerb("test", context.args.patterns, context.options, config, reporter)
        )
    })
    .command("bench", {
      description: "Execute benchmark targets and report measured throughput and latency",
      mcp: { annotations: { readOnlyHint: false } },
      args: patternsArgument,
      options: lifecycleOptions.extend(benchCompareOptions),
      alias: executionAlias,
      run: (context) =>
        executeCommand(
          context,
          config,
          "bench_failed",
          (reporter) => runVerb("bench", context.args.patterns, context.options, config, reporter)
        )
    })
    .command("lint", {
      description: "Execute the lint targets selected by a pattern",
      mcp: { annotations: { readOnlyHint: false } },
      args: patternsArgument,
      options: shardedOptions.extend({
        fix: z.boolean().default(false).describe("Apply agent lint fixes inside the declared fixes write-set")
      }),
      alias: executionAlias,
      run: (context) =>
        executeCommand(
          context,
          config,
          "lint_failed",
          (reporter) => runVerb("lint", context.args.patterns, context.options, config, reporter)
        )
    })
    .command("docs", {
      description:
        "Execute the documentation targets selected by a pattern: parity checks, freshness stamps, and Docs.Page writers",
      mcp: { annotations: { readOnlyHint: false } },
      args: patternsArgument,
      options: lifecycleOptions.extend({
        write: z.boolean().default(false).describe(
          "Refresh the Docs.Check stamps of the selected pages instead of checking them"
        )
      }),
      alias: executionAlias,
      run: (context) =>
        executeCommand(
          context,
          config,
          "docs_failed",
          (reporter) => runVerb("docs", context.args.patterns, context.options, config, reporter)
        )
    })
    .command("review", {
      description: "Review committed source using policy from an approved commit",
      mcp: { annotations: { readOnlyHint: true } },
      args: patternsArgument,
      // Review reads its policy from a commit, never from a declaration file.
      options: workspaceOption.omit({ workspaceFile: true }).extend({
        policyRevision: z.string().optional().describe("Full approved commit SHA containing the trusted review index"),
        revision: z.string().default("HEAD").describe("Committed source revision: HEAD or a full commit SHA"),
        plan: z.boolean().default(false).describe("Show pinned policy and source selection without inference"),
        required: z.boolean().default(false).describe(
          "Fail every selected review that selects no files or cannot run instead of passing it"
        ),
        findingsStore: z.string().optional().describe(
          "Absolute private directory for review runs and findings (default: the Git directory)"
        ),
        credentialReceiver: z.string().optional().describe(
          "Absolute executable that receives credential names and locations as JSON on stdin; a nonzero exit fails the review"
        )
      }),
      alias: { workspace: "w" },
      async run(context) {
        const TrustedReview = await import("./TrustedReview.ts")
        let result: Awaited<ReturnType<typeof TrustedReview.run>>
        try {
          result = await TrustedReview.run({
            workspace: context.options.workspace,
            policyRevision: context.options.policyRevision,
            revision: context.options.revision,
            patterns: context.args.patterns,
            plan: context.options.plan,
            required: context.options.required,
            findingsStore: context.options.findingsStore,
            credentialReceiver: context.options.credentialReceiver,
            environment: environmentOf(config)
          })
        } catch (cause) {
          return context.error({
            code: cause instanceof TrustedReview.ReviewPolicyRequired ? cause.code : "review_failed",
            exitCode: 1,
            message: Diagnostic.describe(cause)
          })
        }
        if (!result.ok) return context.error({ code: "review_failed", exitCode: 1, message: JSON.stringify(result) })
        return result
      }
    })
    .command("run", {
      description: "Execute run targets selected by a pattern",
      mcp: { annotations: { readOnlyHint: false } },
      args: patternsArgument,
      options: runOptions,
      alias: { ...executionAlias, ...invocationAlias, name: "n" },
      run: (context) =>
        executeCommand(
          context,
          config,
          "run_failed",
          (reporter) => runVerb("run", context.args.patterns, context.options, config, reporter)
        )
    })
    .command("target", {
      description: "Execute PACKAGE.ts labels with their flavor-implied verbs (the bare-label form)",
      mcp: { annotations: { readOnlyHint: false } },
      args: patternsArgument,
      options: executionOptions.extend({
        write: z.boolean().default(false).describe("Apply Diff/Generate/CiGen targets instead of checking drift"),
        fix: z.boolean().default(false).describe("Apply agent lint fixes inside the declared fixes write-set"),
        ...invocationOptions
      }),
      alias: { ...executionAlias, ...invocationAlias },
      run: (context) =>
        executeCommand(context, config, "target_failed", async (reporter) => {
          const outcome = await runPackageVerb("auto", context.args.patterns, context.options, config, reporter)
          return outcome
        })
    })
    .command("git-hooks", {
      aliases: ["gitHooks"],
      description: "Check the WORKSPACE.ts gitHooks scripts against .git/hooks, or install them with --write",
      mcp: { annotations: { readOnlyHint: false } },
      options: workspaceOption.extend({
        write: z.boolean().default(false).describe("Install the rendered hook scripts into .git/hooks")
      }),
      alias: { workspace: "w" },
      async run(context) {
        let outcome: Awaited<ReturnType<typeof runGitHooks>>
        try {
          outcome = await runGitHooks(context.options, config)
        } catch (cause) {
          return context.error({ code: "git_hooks_failed", exitCode: 1, message: failureText(context, cause) })
        }
        if (outcome.mode === "check" && !outcome.clean) {
          return context.error({
            code: "git_hooks_drift",
            exitCode: 1,
            message: `git hooks drift (run with --write to install): ${
              outcome.entries.filter((entry) => entry.status !== "clean").map((entry) =>
                `${entry.file}=${entry.status}`
              )
                .join(", ")
            }`,
            retryable: false
          })
        }
        return outcome
      }
    })
    .command("ci", {
      description:
        "Execute build, test, lint, and documentation targets; wildcards omit exclusive tiers unless --include-exclusive is set",
      mcp: { annotations: { readOnlyHint: false } },
      args: patternsArgument,
      options: ciOptions,
      alias: executionAlias,
      run: (context) =>
        executeCommand(
          context,
          config,
          "ci_failed",
          (reporter) => runCi(context.args.patterns, context.options, config, reporter)
        )
    })
    .command("query", {
      description: "List labels or evaluate deps(label), rdeps(label), or owners(label)",
      mcp: { annotations: { readOnlyHint: true } },
      args: z.object({ expr: z.string().describe("Label, pattern, deps(label), rdeps(label), or owners(label)") }),
      options: workspaceOption,
      alias: { workspace: "w" },
      async run(context) {
        try {
          const index = await openPackageIndex(context.options, config)
          const result = await packageQuery(index, context.args.expr, environmentOf(config))
          return present(context, config, result, (style) => Query.text(result, style))
        } catch (cause) {
          return context.error({ code: "query_failed", exitCode: 1, message: failureText(context, cause) })
        }
      }
    })
    .command("index", {
      description:
        "List every target a pattern selects as its declaration states it: rule, kinds, inputs, outputs, dependencies, and the declaring file",
      mcp: { annotations: { readOnlyHint: true } },
      args: patternArgument,
      options: workspaceOption,
      alias: { workspace: "w" },
      async run(context) {
        try {
          const TargetIndex = await import("./TargetIndex.ts")
          const index = await openPackageIndex(context.options, config)
          const listing = await TargetIndex.build(index, context.args.pattern, environmentOf(config), config.signal)
          return present(context, config, listing, (style) => TargetIndex.text(listing, style))
        } catch (cause) {
          return context.error({ code: "index_failed", exitCode: 1, message: failureText(context, cause) })
        }
      }
    })
    .command("owners", {
      description: "Resolve owners, reasons, and the agent policy for paths, or for the paths a diff touches",
      mcp: { annotations: { readOnlyHint: true } },
      args: z.object({
        paths: z.array(z.string()).optional().describe("Workspace-relative paths; omit them and pass --diff instead")
      }),
      options: workspaceOption.extend({
        diff: z.string().optional().describe(
          "Resolve every path changed since this base revision, both names of a rename and untracked files included, against the ownership that revision declared"
        )
      }),
      alias: { workspace: "w", diff: "d" },
      async run(context) {
        try {
          const opened = await openWorkspace(context.options, config)
          // A diff is judged under the base revision's declarations, so a change cannot name its own owners.
          const { index, paths: changed } = context.options.diff === undefined
            ? { index: opened.index, paths: [] }
            : await openBase(opened, context.options.diff, config)
          const paths = [...(context.args.paths ?? []), ...changed]
          if (paths.length === 0) throw new Error("owners needs at least one path, or --diff <base>")
          const resolution = Owners.resolve(index, paths)
          return present(context, config, Owners.toJson(resolution), (style) => Owners.text(resolution, style))
        } catch (cause) {
          return context.error({ code: "owners_failed", exitCode: 1, message: failureText(context, cause) })
        }
      }
    })
    .command("graph", {
      description: "Print the target graph without executing it",
      mcp: { annotations: { readOnlyHint: true } },
      args: patternArgument,
      options: workspaceOption.extend({
        mermaid: z.boolean().default(false).describe("Render Mermaid instead of a text tree")
      }),
      alias: { workspace: "w", mermaid: "m" },
      async run(context) {
        try {
          const index = await openPackageIndex(context.options, config)
          const { data, edges, rows } = await packageGraph(
            index,
            context.args.pattern,
            context.options.mermaid,
            environmentOf(config)
          )
          // Mermaid is meant for a file or a renderer, never a terminal.
          if (context.options.mermaid) return data
          return present(context, config, data, (style) => GraphOutput.packageText(rows, edges, style))
        } catch (cause) {
          return context.error({ code: "graph_failed", exitCode: 1, message: failureText(context, cause) })
        }
      }
    })

/**
 * Creates the configured smithers-build CLI; every command refuses surplus positionals.
 *
 * @category constructors
 * @since 0.1.0
 * @slop
 */
export const makeCli = (config: RuntimeConfig = {}) =>
  Positionals.guard(makeCommands(config), Positionals.globalOptions)

/**
 * Rewrites a bare-label argv into the `target` command.
 *
 * `smithers-build '//src:lint'` — a first argument that is a label rather than a
 * command — executes the label under its flavor-implied verb. Every other
 * argv passes through unchanged.
 *
 * @category parsing
 * @since 0.1.0
 * @slop
 */
export const normalizeArgv = (argv: ReadonlyArray<string>): ReadonlyArray<string> => {
  const first = argv[0]
  if (first !== undefined && (first.startsWith("//") || first.startsWith(":"))) {
    return ["target", ...argv]
  }
  return argv
}

/**
 * Programmatic CLI without process-scoped remote cache or interruption state.
 *
 * @category constructors
 * @since 0.1.0
 * @slop
 */
export const cli = makeCli()
