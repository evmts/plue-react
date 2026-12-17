/**
 * Smithers CI: the contracts every part builds against.
 *
 * @since 0.1.0
 */

/**
 * Contract 9: the dependency closure, one strategy per language.
 *
 * @category contracts
 * @since 0.1.0
 */
export * as Closure from "./contract/Closure.vibe"

/**
 * Contract 7: the commands, flags and exit codes of `smithers-ci`.
 *
 * @category contracts
 * @since 0.1.0
 */
export * as Command from "./contract/Command.vibe"

/**
 * Contract 4: what a repository's CI does today.
 *
 * @category contracts
 * @since 0.1.0
 */
export * as Inventory from "./contract/Inventory.vibe"

/**
 * Contract 10: how the parts are called.
 *
 * @category contracts
 * @since 0.1.0
 */
export * as Parts from "./contract/Parts.vibe"

/**
 * Contract 2: the targets a change selects.
 *
 * @category contracts
 * @since 0.1.0
 */
export * as Plan from "./contract/Plan.vibe"

/**
 * Contract 5: the replay report.
 *
 * @category contracts
 * @since 0.1.0
 */
export * as ReplayReport from "./contract/ReplayReport.vibe"

/**
 * Contract 1: the record of one run.
 *
 * @category contracts
 * @since 0.1.0
 */
export * as RunRecord from "./contract/RunRecord.vibe"

/**
 * Contract 6: fast mode's data, scorer and metrics.
 *
 * @category contracts
 * @since 0.1.0
 */
export * as Selection from "./contract/Selection.vibe"

/**
 * Contract 8: dividing one run across machines.
 *
 * @category contracts
 * @since 0.1.0
 */
export * as Shard from "./contract/Shard.vibe"

/**
 * Contract 11: which target each CI step became.
 *
 * @category contracts
 * @since 0.1.0
 */
export * as TargetMap from "./contract/TargetMap.vibe"

/**
 * Local, copy-on-write views of a trusted Git repository.
 *
 * @category constructors
 * @since 1.0.0
 */
export * as Worktree from "./worktree/Workspace.ts"

/**
 * Verify the current workspace and publish an optional GitHub summary.
 * @category commands
 * @since 1.0.0
 */
export { check, reproduce } from "./live/Check.vibe"
export { comparisonWorkflow } from "./live/Compare.vibe"

/**
 * Local, private, calibrated Predictive CI engine, stage policies, drift
 * monitoring, chronological evaluation and CLI.
 *
 * @category predictive
 * @since 1.0.0
 */
export * as Predictive from "./predictive/index.ts"

export { hostedFiles, hostedJobs, hostedWorkflow } from "./live/Hosted.ts"
