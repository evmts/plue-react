/**
 * Synthetic Vitest unit and merge target definitions used when the planner
 * expands a `Vitest({ units: "file" })` target into per-file cached units.
 *
 * @since 1.0.0
 */

import * as Attr from "@smthrs/targets/Attr"
import * as Exec from "@smthrs/targets/Exec"
import * as Input from "@smthrs/targets/Input"
import * as PackageManager from "@smthrs/targets/PackageManager"
import * as Runtime from "@smthrs/targets/Runtime"
import * as Target from "@smthrs/targets/Target"
import * as ToolBuild from "@smthrs/targets/ToolBuild"
import * as Vitest from "@smthrs/targets/Vitest"
import * as Schema from "effect/Schema"
import * as NodeFs from "node:fs"
import * as NodePath from "node:path"
import { posix, sha256Hex } from "./Text.ts"

const unitPayloadMarker = "__SMTHRS_VITEST_UNIT_PAYLOAD__"
const mergePayloadMarker = "__SMTHRS_VITEST_MERGE_PAYLOAD__"
const reportsPlaceholder = "__SMTHRS_REPORTS__"

/**
 * Static runner for one coverage-enabled Vitest file unit.
 *
 * Removes any stale blob before execution, creates the blob's parent directory
 * (needed on unconfined hosts where the sandbox does not pre-create write
 * parents), allocates an isolated temporary coverage reports directory cleaned
 * up in every exit path, and spawns the resolved package-manager Vitest command
 * with `shell: false`.
 */
const unitRunnerScript = [
  "\"use strict\";",
  "const { spawn } = require(\"node:child_process\");",
  "const fs = require(\"node:fs\");",
  "const os = require(\"node:os\");",
  "const path = require(\"node:path\");",
  `const marker = ${JSON.stringify(unitPayloadMarker)};`,
  "const idx = process.argv.indexOf(marker);",
  "if (idx === -1 || idx + 1 >= process.argv.length) {",
  "  process.stderr.write(\"smthrs: vitest unit runner missing payload\\n\");",
  "  process.exit(1);",
  "}",
  "const cfg = JSON.parse(process.argv[idx + 1]);",
  "const reports = fs.mkdtempSync(path.join(os.tmpdir(), \"smthrs-vitest-reports-\"));",
  "const cleanup = () => {",
  "  try { fs.rmSync(reports, { recursive: true, force: true }); } catch {}",
  "};",
  "try {",
  "  fs.rmSync(cfg.blob, { force: true });",
  "  fs.mkdirSync(path.dirname(cfg.blob), { recursive: true });",
  "} catch (error) {",
  "  cleanup();",
  "  process.stderr.write(\"smthrs: vitest unit blob preparation failed: \" + String(error) + \"\\n\");",
  "  process.exit(1);",
  "}",
  `const placeholder = "--coverage.reportsDirectory=" + ${JSON.stringify(reportsPlaceholder)};`,
  "const argv = cfg.command.map((arg) => arg === placeholder ? \"--coverage.reportsDirectory=\" + reports : arg);",
  "const child = spawn(argv[0], argv.slice(1), { stdio: \"inherit\", shell: false });",
  "const forward = (signal) => {",
  "  if (!child.killed) { try { child.kill(signal); } catch {} }",
  "};",
  "process.on(\"SIGTERM\", () => forward(\"SIGTERM\"));",
  "process.on(\"SIGINT\", () => forward(\"SIGINT\"));",
  "child.on(\"error\", (error) => {",
  "  cleanup();",
  "  process.stderr.write(\"smthrs: vitest unit spawn failed: \" + String(error) + \"\\n\");",
  "  process.exit(1);",
  "});",
  "child.on(\"close\", (code, signal) => {",
  "  cleanup();",
  "  if (signal) process.exit(128 + (os.constants.signals[signal] || 1));",
  "  process.exit(code === null ? 1 : code);",
  "});"
].join("\n")

/**
 * Static runner for merging the exact current units' Vitest blobs.
 *
 * Verifies every expected blob exists and is a regular file (rejecting missing
 * files and symlinks), copies only those blobs into a fresh temporary staging
 * directory so stale blobs from deleted or renamed tests can never contaminate
 * the merge, spawns `vitest run --merge-reports=<stage>` with `shell: false`,
 * and removes the staging directory on exit.
 */
const mergeRunnerScript = [
  "\"use strict\";",
  "const { spawn } = require(\"node:child_process\");",
  "const fs = require(\"node:fs\");",
  "const os = require(\"node:os\");",
  "const path = require(\"node:path\");",
  `const marker = ${JSON.stringify(mergePayloadMarker)};`,
  "const idx = process.argv.indexOf(marker);",
  "if (idx === -1 || idx + 1 >= process.argv.length) {",
  "  process.stderr.write(\"smthrs: vitest merge runner missing payload\\n\");",
  "  process.exit(1);",
  "}",
  "const cfg = JSON.parse(process.argv[idx + 1]);",
  "const stage = fs.mkdtempSync(path.join(os.tmpdir(), \"smthrs-vitest-merge-\"));",
  "const cleanup = () => {",
  "  try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}",
  "};",
  "const stagingFailed = (message) => {",
  "  cleanup();",
  "  process.stderr.write(\"smthrs: vitest merge staging failed: \" + message + \"\\n\");",
  "  process.exit(1);",
  "};",
  "try {",
  "  for (let i = 0; i < cfg.blobs.length; i += 1) {",
  "    const source = cfg.blobs[i];",
  "    const stats = fs.lstatSync(source);",
  "    if (!stats.isFile()) stagingFailed(\"Error: expected regular blob file: \" + source);",
  "    const dest = path.join(stage, String(i).padStart(6, \"0\") + \".blob\");",
  "    fs.copyFileSync(source, dest);",
  "  }",
  "} catch (error) {",
  "  stagingFailed(String(error));",
  "}",
  "const argv = [...cfg.command, \"--merge-reports=\" + stage];",
  "const child = spawn(argv[0], argv.slice(1), { stdio: \"inherit\", shell: false });",
  "const forward = (signal) => {",
  "  if (!child.killed) { try { child.kill(signal); } catch {} }",
  "};",
  "process.on(\"SIGTERM\", () => forward(\"SIGTERM\"));",
  "process.on(\"SIGINT\", () => forward(\"SIGINT\"));",
  "child.on(\"error\", (error) => {",
  "  cleanup();",
  "  process.stderr.write(\"smthrs: vitest merge spawn failed: \" + String(error) + \"\\n\");",
  "  process.exit(1);",
  "});",
  "child.on(\"close\", (code, signal) => {",
  "  cleanup();",
  "  if (signal) process.exit(128 + (os.constants.signals[signal] || 1));",
  "  process.exit(code === null ? 1 : code);",
  "});"
].join("\n")

/** Chooses the already-keyed JS runtime executable that hosts the static wrapper script. */
const runnerExecutable = (attrs: {
  readonly packageManager?: PackageManager.PackageManager | undefined
  readonly runtime?: Runtime.Runtime | undefined
}): string => {
  const manager = PackageManager.under(attrs.packageManager, attrs.runtime)
  return attrs.runtime?.executable ?? manager!.runtime.executable
}

const sharedFields = {
  packageManager: Schema.optional(PackageManager.PackageManager),
  runtime: Schema.optional(Runtime.Runtime),
  config: Schema.NullOr(Input.File),
  environment: Schema.NonEmptyString,
  passWithNoTests: Schema.Boolean,
  coverage: Schema.Boolean,
  bail: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  cwd: Schema.NonEmptyString,
  env: Schema.optional(Attr.Env),
  hosts: Schema.optional(Attr.HostPlatforms),
  timeoutMs: Exec.TimeoutMs
}

/**
 * Attributes for a coverage-enabled Vitest unit target.
 *
 * @category schemas
 * @since 1.0.0
 */
export const UnitCoverageAttrs = Schema.Struct({
  ...sharedFields,
  /** Workspace-relative path of the test file executed by this unit. */
  unitFile: Schema.NonEmptyString,
  /** Other files with exactly the same conservative invalidation boundary. */
  additionalFiles: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  /** Workspace-relative output path for this unit's Vitest report blob. */
  blobPath: Schema.NonEmptyString
})

/**
 * Attributes for a coverage-disabled single-file Vitest unit target.
 *
 * @category schemas
 * @since 1.0.0
 */
export const UnitPlainAttrs = Schema.Struct({
  ...sharedFields,
  /** Workspace-relative path of the test file executed by this unit. */
  unitFile: Schema.NonEmptyString
})

/**
 * Attributes for the Vitest merge target that combines every unit's blob and
 * judges coverage thresholds across the whole suite.
 *
 * @category schemas
 * @since 1.0.0
 */
export const MergeAttrs = Schema.Struct({
  ...sharedFields,
  /** Ordered workspace-relative paths of every active unit's blob. */
  blobPaths: Schema.Array(Schema.NonEmptyString)
})

/**
 * Attributes for the synthetic Suite root used when `coverage: false`.
 *
 * @category schemas
 * @since 1.0.0
 */
export const UnitSuiteAttrs = Schema.Struct({
  hosts: Schema.optional(Attr.HostPlatforms)
})

/**
 * Runs one Vitest test file with coverage enabled and captures its report blob
 * as a declared output so CAS caching and remote restore materialize it on hits.
 *
 * @category targets
 * @since 1.0.0
 */
export const VitestUnitCoverage = Target.make("Vitest", {
  attrs: UnitCoverageAttrs,
  hosts: (attrs) => attrs.hosts,
  workspaceAttrs: ["packageManager", "runtime"],
  kinds: ["test"],
  success: ToolBuild.Outputs,
  error: ToolBuild.BuildError,
  outputs: (attrs) => ({ cwd: ".", paths: [attrs.blobPath] }),
  implementation: (attrs) => {
    const fileFromCwd = Input.rootRelative(attrs.cwd, `//${attrs.unitFile}`)
    const blobFromCwd = Input.rootRelative(attrs.cwd, `//${attrs.blobPath}`)
    const command = PackageManager.exec(PackageManager.under(attrs.packageManager, attrs.runtime), [
      "vitest",
      ...Vitest.unitArguments(attrs, {
        file: fileFromCwd,
        blob: blobFromCwd,
        reports: reportsPlaceholder
      }),
      ...(attrs.additionalFiles ?? []).map((file) => Input.rootRelative(attrs.cwd, `//${file}`))
    ])
    return ToolBuild.captureOutputs(
      Exec.runTool({
        cwd: attrs.cwd,
        timeoutMs: attrs.timeoutMs,
        env: Runtime.environment(attrs.runtime, attrs.env),
        argv: [
          runnerExecutable(attrs),
          "-e",
          unitRunnerScript,
          "--",
          unitPayloadMarker,
          JSON.stringify({ blob: blobFromCwd, command })
        ]
      }),
      ".",
      [attrs.blobPath]
    )
  }
})

/**
 * Runs one Vitest test file directly when coverage is disabled (no blob output).
 *
 * @category targets
 * @since 1.0.0
 */
export const VitestUnitPlain = Target.make("Vitest", {
  attrs: UnitPlainAttrs,
  hosts: (attrs) => attrs.hosts,
  workspaceAttrs: ["packageManager", "runtime"],
  kinds: ["test"],
  success: Exec.Result,
  error: Exec.ExecError,
  implementation: (attrs) =>
    Exec.runTool({
      cwd: attrs.cwd,
      timeoutMs: attrs.timeoutMs,
      env: Runtime.environment(attrs.runtime, attrs.env),
      argv: PackageManager.exec(PackageManager.under(attrs.packageManager, attrs.runtime), [
        "vitest",
        ...Vitest.runArguments(attrs),
        Input.rootRelative(attrs.cwd, `//${attrs.unitFile}`)
      ])
    })
})

/**
 * Merges every current unit's Vitest report blob in a clean temporary staging
 * directory and judges the target's coverage thresholds over the full suite.
 *
 * @category targets
 * @since 1.0.0
 */
export const VitestMerge = Target.make("Vitest", {
  attrs: MergeAttrs,
  hosts: (attrs) => attrs.hosts,
  workspaceAttrs: ["packageManager", "runtime"],
  kinds: ["test"],
  success: Exec.Result,
  error: Exec.ExecError,
  implementation: (attrs) => {
    const command = PackageManager.exec(PackageManager.under(attrs.packageManager, attrs.runtime), [
      "vitest",
      // `--bail` stops test execution on first failure; merging runs no tests
      // and must judge every unit's blob and coverage threshold.
      ...Vitest.runArguments({ ...attrs, bail: undefined })
    ])
    const blobs = attrs.blobPaths.map((path) => Input.rootRelative(attrs.cwd, `//${path}`))
    return Exec.runTool({
      cwd: attrs.cwd,
      timeoutMs: attrs.timeoutMs,
      env: Runtime.environment(attrs.runtime, attrs.env),
      argv: [
        runnerExecutable(attrs),
        "-e",
        mergeRunnerScript,
        "--",
        mergePayloadMarker,
        JSON.stringify({ blobs, command })
      ]
    })
  }
})

/**
 * Synthetic Suite declaration for `Vitest({ units: "file", coverage: false })`.
 *
 * @category targets
 * @since 1.0.0
 */
export const VitestUnitSuite = Target.make("Suite", {
  attrs: UnitSuiteAttrs,
  hosts: (attrs) => attrs.hosts,
  kinds: ["test"],
  success: Schema.Void,
  implementation: () => Target.notImplemented("Suite")
})

const pathsOverlap = (left: string, right: string): boolean => {
  const a = posix(NodePath.posix.normalize(left)).replace(/\/+$/, "")
  const b = posix(NodePath.posix.normalize(right)).replace(/\/+$/, "")
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

/**
 * Selects a workspace-relative base directory for per-unit Vitest report blobs
 * that never overlaps the build cache directory, never triggers `InstalledTree`
 * creation on workspaces without `node_modules`, and is ignored by glob walks
 * when `node_modules` is present.
 *
 * @category paths
 * @since 1.0.0
 */
export const blobBaseDirectory = (root: string, cacheDirectory: string): string => {
  let hasNodeModules = false
  try {
    const stats = NodeFs.lstatSync(NodePath.join(root, "node_modules"))
    hasNodeModules = !stats.isSymbolicLink() && stats.isDirectory()
  } catch {
    hasNodeModules = false
  }
  if (hasNodeModules && !pathsOverlap("node_modules/.cache/smthrs-vitest-units", cacheDirectory)) {
    return "node_modules/.cache/smthrs-vitest-units"
  }
  return pathsOverlap(".cache/smthrs-vitest-units", cacheDirectory)
    ? ".smthrs-vitest-units"
    : ".cache/smthrs-vitest-units"
}

/**
 * Stable workspace-relative blob path for one `(targetLabel, unitFile)` pair.
 *
 * Depends only on the target label and test file path (never on unit keys or
 * sibling test lists) so edits to unrelated tests never move a unit's output
 * path or cache key. Each unit gets its own leaf directory so concurrent units
 * never share a writable parent directory.
 *
 * @category paths
 * @since 1.0.0
 */
export const unitBlobPath = (baseDirectory: string, targetLabel: string, unitFile: string): string => {
  const targetHash = sha256Hex(targetLabel).slice(0, 16)
  const fileHash = sha256Hex(unitFile).slice(0, 24)
  return `${baseDirectory}/${targetHash}/${fileHash}/report.blob`
}

/**
 * Metadata attached to synthetic Vitest unit, merge, and suite declarations so
 * the planner's `replanner` can re-plan them against live trees and settled
 * dependencies.
 *
 * @category models
 * @since 1.0.0
 */
export type SyntheticVitestMeta =
  | {
    readonly kind: "unit"
    readonly parentTarget: Target.AnyTarget
    readonly parentLabel: string
    readonly unitLabel: string
    readonly unitFile: string
  }
  | {
    readonly kind: "merge" | "suite"
    readonly parentTarget: Target.AnyTarget
    readonly parentLabel: string
  }

const syntheticRegistry = new WeakMap<Target.AnyTarget, SyntheticVitestMeta>()

/**
 * Associates a synthetic Vitest declaration with its parent target metadata.
 *
 * @category internal
 * @since 1.0.0
 */
export const registerSynthetic = <T extends Target.AnyTarget>(target: T, meta: SyntheticVitestMeta): T => {
  syntheticRegistry.set(target, meta)
  return target
}

/**
 * Returns the parent-target metadata for a synthetic Vitest declaration, or
 * `undefined` for ordinary declarations.
 *
 * @category internal
 * @since 1.0.0
 */
export const syntheticMetaOf = (target: Target.AnyTarget): SyntheticVitestMeta | undefined =>
  syntheticRegistry.get(target)
