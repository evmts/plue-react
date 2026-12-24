/**
 * The decompose part: splits a coarse CI step into steps that name what
 * they read (contract 10, `Decompose`), splits safe post-install workspace
 * commands for observed execution, splits Vitest suites into observed
 * `--shard` steps, and recognizes safe typed `tsc` and `Vitest` commands with
 * actionable diagnostics.
 *
 * @since 0.1.0
 */

import { groups } from "../closure/zig/index.ts"
import { splitWith } from "./Split.vibe"

export { type NxCommand, type NxConfig, type NxTargetDefault, parseNx, readNxConfig, renderNx } from "./Nx.vibe"
export {
  checkPostInstall,
  hasMatchingLockfile,
  inspectInstallStep,
  type InstallCheck,
  type InstallFailureReason,
  isBenignPrefixStep,
  isCacheSaveStep,
  isLockfileVerifiedInstall,
  isReadOnlyTask,
  isSafeAutoPostInstallPrior,
  type PostInstallCheck,
  type PostInstallCode,
  priorStepsOf
} from "./PostInstall.ts"
export { analyzeTyped, type Options, splitWith } from "./Split.vibe"
export {
  extractTscInvocation,
  inspectTscStep,
  inspectTscWords,
  type RecognizedTsc,
  type TscCompiler,
  type TscContext,
  type TscDiagnostic,
  type TscDiagnosticCode,
  type TscInspection,
  type TscMode
} from "./Tsc.ts"
export {
  checkDeclarationBoundary,
  type DeclarationBoundaryStatus,
  extendsTargetsOf,
  loadTsconfigChain,
  type ReadRepoFile,
  resolveProjectPath,
  resolveRepoPath,
  type TsconfigDiagnostic,
  type TsconfigDiagnosticCode,
  type TsconfigLayer,
  type TsconfigLoad
} from "./Tsconfig.ts"
export {
  type AnalyzeContext,
  analyzeInventory,
  inspectStep,
  type ScriptWrapper,
  splitOptInVitestStep,
  type StepContext,
  type StepDiagnostic,
  type TypedDiagnostic,
  type TypedReport,
  type TypedStepAnalysis,
  type TypedTarget
} from "./Typed.ts"
export {
  extractVitestInvocation,
  inspectVitestStep,
  inspectVitestWords,
  type RecognizedVitest,
  shardTestFiles,
  splitVitestStep,
  type VitestContext,
  type VitestCoverage,
  type VitestDiagnostic,
  type VitestDiagnosticCode,
  type VitestInspection,
  type VitestShard
} from "./Vitest.ts"
export {
  discoverTestFiles,
  inspectVitestConfig,
  type ParsedVitestConfig,
  type VitestConfigDiagnostic,
  type VitestConfigDiagnosticCode
} from "./VitestConfig.ts"

/**
 * Splits the steps of a repository's CI, with the contract 10 type
 * `Decompose`. A step that is nothing but `zig build <step>` becomes one
 * step per named step when its build step only groups named steps.
 *
 * @category parts
 * @since 0.1.0
 */
export const split = splitWith({ zigGroups: groups })

/**
 * Splits steps using only static repository data.
 *
 * @category parts
 * @since 0.1.0
 */
export const splitStatic = splitWith()
