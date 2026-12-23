/**
 * Public contracts for package planning and execution.
 *
 * @since 1.0.0
 */

import type * as Compose from "@smthrs/targets/Compose"
import type * as Input from "@smthrs/targets/Input"
import type * as SafeFs from "@smthrs/targets/SafeFs"
import type * as Target from "@smthrs/targets/Target"
import type * as Executor from "../Executor.ts"
import type * as PackageIndexModule from "../PackageIndex.ts"
import type * as Reporter from "../Reporter.ts"
import type * as Workspace from "../Workspace.ts"
import type * as InstalledTree from "./InstalledTree.ts"
import type * as RuleContract from "./RuleContract.ts"

/**
 * The mode one node executes under: `execute` for plain tool runs and
 * builds, `check` for the non-mutating drift verdict of Diff and Generate,
 * `write` for their applying form. Modes are distinct key material.
 *
 * @category models
 * @since 0.1.0
 */
export type Mode = RuleContract.Mode

/**
 * The invocation surface: a CLI verb, or `auto` for the bare-label form
 * whose verb is implied by the target flavor.
 *
 * @category models
 * @since 0.1.0
 */
export type PackageVerb = Target.Kind | "auto"

/**
 * One planned PACKAGE.ts node, with a rule-specific execution contract.
 * @category models
 * @since 0.1.0
 */
export type PackageNode = RuleContract.PlannedRule

/**
 * Reduced file-algebra operand shared with the rule contracts.
 * @category models
 * @since 0.1.0
 */
export type TestOperandPlan = RuleContract.TestOperandPlan

/**
 * Native execution payloads owned by the internal rule contract.
 * @category models
 * @since 0.1.0
 */
export type LaneData = RuleContract.LaneData

/**
 * The inert plan report `--plan` prints for PACKAGE.ts workspaces.
 *
 * @category models
 * @since 0.1.0
 */
export interface PlanReport {
  readonly verb: string
  readonly pattern: string
  readonly roots: ReadonlyArray<string>
  readonly targets: ReadonlyArray<{
    readonly label: string
    readonly rule: string
    readonly mode: Mode
    readonly key: string
    readonly cacheable: boolean
    readonly dependencies: ReadonlyArray<string>
    readonly argv?: ReadonlyArray<string> | undefined
    readonly shards?: number | undefined
    /** Commands run in order for a Cargo crate set or Docker push. */
    readonly commands?: ReadonlyArray<ReadonlyArray<string>> | undefined
    readonly sandbox?: PackageNode["sandbox"]
    /**
     * Whether this host can enforce the declared sandbox.
     *
     * Confinement is bubblewrap on Linux, seatbelt (`sandbox-exec`) on macOS,
     * and Docker wherever the workspace declares it. A host missing its
     * mechanism refuses the target with `sandbox_unenforceable` rather than
     * running it unconfined, and the plan reports that answer here, because a
     * declaration alone never said whether the posture was actually kept.
     */
    readonly sandboxEnforced?: boolean | undefined
    /** The approval digest of a target that declares `approval: "required"`. */
    readonly approval?: string | undefined
    readonly refusal?: string | undefined
  }>
}

/**
 * Options accepted by {@link run}.
 *
 * @category models
 * @since 0.1.0
 */
export interface RunOptions {
  readonly index: PackageIndexModule.PackageIndex
  readonly cacheDirectory: string
  /**
   * The remote cache this invocation reads and publishes through.
   *
   * `WORKSPACE.ts` may declare `S.Cache({ remote })` and the host may set
   * `SMITHERS_CACHE_URL`; both were schema-validated and then dropped, so a
   * workspace that declared a shared cache ran local-only with no warning and
   * no line in the plan. The CLI resolves it once and hands it here, exactly
   * as it does for every target execution.
   */
  readonly remoteCache?: Workspace.RemoteCacheAccess | undefined
  readonly verb: PackageVerb
  /** The target patterns whose union this invocation selects; at least one. */
  readonly patterns: ReadonlyArray<string>
  /** Restricts roots while preserving the selection policy of their original patterns. */
  readonly rootLabels?: ReadonlyArray<string> | undefined
  /** Filters selected roots; dependencies retain their declared behavior. */
  readonly lifecycle?: "evergreen" | "artifact" | "all" | undefined
  /** Opts wildcard test and CI selections into the exclusive tier. */
  readonly includeExclusive?: boolean | undefined
  /** Omits explicitly named targets whose declared `hosts` exclude `platform`. */
  readonly skipOtherHosts?: boolean | undefined
  /**
   * The host platform a target's declared `hosts` is checked against.
   * Defaults to `process.platform`; tests inject one.
   */
  readonly platform?: NodeJS.Platform | undefined
  /** Host eligibility for read-only inventory plans. Action keys still measure the local checkout. */
  readonly planHost?: NodeJS.Platform | undefined
  /**
   * The plan runs with nobody attending it: the aggregate `ci` verb. Roots
   * whose rule spawns an agent under a verb `ci` aggregates (`Docs.Page`
   * under `docs`) are not selected. The same pattern under the verb itself
   * selects them.
   */
  readonly unattended?: boolean | undefined
  readonly write?: boolean | undefined
  readonly fix?: boolean | undefined
  readonly plan?: boolean | undefined
  readonly jobs?: number | undefined
  readonly readCache?: boolean | undefined
  readonly signal?: AbortSignal | undefined
  /**
   * Fail-fast execution: the first settled target this returns true for stops
   * the run. Nothing new starts, running targets are interrupted, and both are
   * reported `cancelled`. Omitted, the run keeps going past every failure.
   */
  readonly failFast?: ((report: Executor.TargetReport) => boolean) | undefined
  readonly log?: ((line: string) => void) | undefined
  /** Receives every execution event; without one, `log` receives the plain status lines. */
  readonly reporter?: Reporter.Reporter | undefined
  /** The repository-child live output terminals; process streams when omitted. */
  readonly stdout?: Reporter.Terminal | undefined
  readonly stderr?: Reporter.Terminal | undefined
  /** `-m` override for `Git.Commit`; wins over the declared message. */
  readonly message?: string | undefined
  /**
   * `--sweep`: lets a `Git.Commit` target with no declared path scope commit
   * the whole working tree.
   *
   * A `Git.Commit` without a `changes` scope owns nothing. The rule used to stage
   * everything the tree carried — a concurrent agent's edits included — with a
   * reporter warning as the only notice. A notice is not a guard. Without this
   * flag the commit refuses, naming the changes it would have absorbed; the
   * operator who wants them commits with the flag and says so.
   */
  readonly sweep?: boolean | undefined
  /** `--input name=value` payload values for agent targets. */
  readonly inputs?: Readonly<Record<string, string>> | undefined
  /**
   * The environment agent-fake selection (`SMTHRS_AGENT_FAKE`), the memory
   * backend's PATH lookup, and outward preconditions (the `Github.Pr` token)
   * read. Defaults to `process.env`; tests inject a hermetic record.
   */
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined
  /** Package name supplied to scaffold targets. */
  readonly packageName?: string | undefined
  /** Durable approvals for `approval: "required"` targets; without them those targets refuse. */
  readonly approvals?: TargetApprovals | undefined
  /**
   * `--shard`: run only the planned targets whose label hashes to `index`
   * among `count` shards, counted from zero, and their dependencies.
   */
  readonly shard?: { readonly index: number; readonly count: number } | undefined
  /**
   * File digests shared by every plan of one invocation. The caller that
   * passes one loads and saves it; without one, a plan loads the workspace's
   * saved index and saves it when planning ends.
   */
  readonly digests?: SafeFs.DigestIndex | undefined
  /**
   * Declared tree inputs already expanded, shared by every plan of one
   * invocation, so the verbs `ci` plans walk each glob once. Without one, a
   * plan expands each declaration once for its own targets.
   */
  readonly treeInputs?: TreeInputReads | undefined
  /**
   * Directory reads shared by every glob expansion of one invocation's plans
   * ({@link Input.WalkCache}). Without one, a plan shares them among its own
   * expansions.
   */
  readonly walks?: Input.WalkCache | undefined
  /**
   * Measured installed trees shared by every plan of one invocation so
   * aggregate verbs (`ci`) measure each `node_modules` tree at most once.
   */
  readonly installedTrees?: Map<string, InstalledTree.Identity | string> | undefined
  /**
   * Remembered installed-tree fingerprints shared by every plan of one
   * invocation. The caller that passes one loads and saves it; without one, a
   * plan loads and saves its own.
   */
  readonly installedMemory?: InstalledTree.Remembered | undefined
}

/**
 * Package and declared tree input (everything but a git diff) → its digested
 * rows, as one invocation's plans read them.
 *
 * @category models
 * @since 1.0.0
 */
export type TreeInputReads = Map<string, Promise<Pick<Workspace.ExpandedInput, "files" | "digest">>>

/**
 * One revision of a target that declares `approval: "required"`.
 *
 * @category models
 * @since 1.0.0
 */
export interface TargetApprovalRequest {
  /** The workspace root whose approval store holds the decision. */
  readonly root: string
  readonly label: string
  /** The planner's approval digest for this exact revision. */
  readonly digest: string
}

/**
 * A durable approval store the planner asks before a `required` target runs.
 * `granted` must fail closed: an unreadable store rejects rather than answering.
 *
 * @category models
 * @since 1.0.0
 */
export interface TargetApprovals {
  readonly granted: (request: TargetApprovalRequest) => Promise<boolean>
}

/**
 * Options accepted by an already-merged execution, including the aggregate CI verb.
 *
 * @category models
 * @since 0.1.0
 */
export interface ExecuteOptions extends Omit<RunOptions, "verb"> {
  /** Measured runtime in milliseconds by label, for ordering ready work only. */
  readonly durations?: ReadonlyMap<string, number> | undefined
  readonly verb: PackageVerb | "ci"
}

/**
 * One resolved crate and its manifest digest, owned by the rule contract.
 * @category models
 * @since 0.1.0
 */
export type CrateRow = RuleContract.CrateRow

/**
 * One planned PACKAGE.ts execution: the keyed nodes plus the scheduled
 * work list.
 *
 * @category models
 * @since 0.1.0
 */
export interface PackagePlan {
  readonly roots: ReadonlyArray<string>
  readonly workList: ReadonlyArray<PackageNode>
  readonly nodes: ReadonlyMap<string, PackageNode>
  /**
   * ImportClosure label → the closure computed at plan time to key its
   * consumers. Execution reports the same result rather than resolving twice.
   */
  readonly closures: ReadonlyMap<string, Compose.ClosureResult>
  /**
   * Canonical `node_modules` directory → what the plan measured there, unit
   * by unit. A tree that changes before a result is stored is named from it.
   */
  readonly installedTrees: ReadonlyMap<string, InstalledTree.Identity>
}
