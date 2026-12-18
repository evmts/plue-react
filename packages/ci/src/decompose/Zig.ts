/**
 * What a CI step that runs `zig build` becomes.
 *
 * A Zig step names no inputs. Its tests write where they start
 * (`std.testing.tmpDir` makes `.zig-cache/tmp` there and stops the test when
 * it cannot), so the step cannot be held to a list of files. It runs in the
 * open and is observed: it runs again only when a file its last run read has
 * changed, which for a build is the files the compiler read.
 *
 * Two things follow from what Zig is.
 *
 * A build step that only groups named steps, as `test` groups `test-core`
 * and `test-cli`, runs exactly what `zig build` of each of them runs. A CI
 * step that is nothing but `zig build test` therefore becomes one step per
 * named step: a change reruns only the steps whose own run read it. Zig ran
 * those named steps at the same time in one tree, so the steps are marked
 * `atOnce` and still run at the same time. A flag that only changes how the
 * run is reported or how much runs at once, as in `zig build test --summary
 * all`, is given to each of them; any other flag keeps the step whole.
 *
 * Zig writes a cache beside `build.zig` and another in the home directory.
 * A step is told nothing about either: both are where Zig puts them, in the
 * job's own checkout and home, empty when the job starts and gone when it
 * ends, as on a runner. Zig reruns a test binary only when the binary
 * changed, and does not see what a test reads when it runs: from a cache
 * that outlived the job it would pass a test whose file had changed. What a
 * step's own run made in the two caches is its own product and no input of
 * the step, so a fresh checkout without them is no reason to run it again.
 *
 * @since 0.1.0
 */

import type { Step } from "../contract/Inventory.vibe"
import { innerScript } from "./Plan.vibe"
import { type Command, commands, quote } from "./Shell.vibe"

const plain = (command: Command): boolean =>
  (command.joint === "first" || command.joint === ";") && !command.piped && !command.background && !command.conditional

/**
 * One `zig build`: the build step it runs, `install` when it names none, and
 * the flags it was given, in order.
 *
 * @category models
 * @since 0.1.0
 */
export interface Build {
  readonly step: string
  readonly flags: ReadonlyArray<string>
}

// Flags of `zig build` (0.17) that change neither which steps a build step groups nor what a step does: how the
// run is reported, and how much runs at once. Every other flag can: `-D` options and `--release` change the build
// itself, `--maxrss` skips steps by what runs beside them, and what follows `--` goes to a program.
const alone = /^(?:--verbose|-j[0-9]+|-freference-trace(?:=[0-9]+)?|-fno-reference-trace)$/
const valued: ReadonlySet<string> = new Set([
  "--summary",
  "--color",
  "--error-style",
  "--multiline-errors",
  "--test-timeout",
  "--seed"
])

const buildOf = (words: ReadonlyArray<string>): Build | undefined => {
  if (words[0] !== "zig" || words[1] !== "build") return undefined
  const flags: Array<string> = []
  let step: string | undefined = undefined
  for (let index = 2; index < words.length; index++) {
    const word = words[index] as string
    const value = words[index + 1]
    if (valued.has(word) && value !== undefined) {
      flags.push(word, value)
      index += 1
    } else if (alone.test(word)) flags.push(word)
    // A flag not listed above, a flag with its value missing, or a second build step.
    else if (word.startsWith("-") || step !== undefined) return undefined
    else step = word
  }
  return { step: step ?? "install", flags }
}

const only = (list: ReadonlyArray<Command> | undefined): Build | undefined => {
  // Whatever joins two commands, or decides whether one runs, can change the step's verdict.
  if (list === undefined || !list.every(plain)) return undefined
  const rest = list.filter((command) =>
    command.assignments.length > 0 || command.words[0]?.text !== "set" ||
    !/^set -(?:(?:[eu]+)|[eu]*o pipefail)$/.test(command.words.map((word) => word.text).join(" "))
  )
  const [command, ...more] = rest
  if (command === undefined || more.length > 0 || command.assignments.length > 0) return undefined
  const script = innerScript(command)
  if (script !== undefined) return sole(script)
  return command.words.every((word) => word.literal) ? buildOf(command.words.map((word) => word.text)) : undefined
}

/**
 * The one build a command is, when the command is nothing but
 * `zig build <step>`: alone, or after `set` lines, or as the whole script of
 * a `bash -c`, with no flag but those that only change how the run is
 * reported or how much runs at once (`--summary all`, `--color off`,
 * `--verbose`, `-j4`). Any other command beside it could change the verdict,
 * and any other flag what is built, so the answer is then `undefined`.
 *
 * @throws {never}
 * @category reading
 * @since 0.1.0
 */
export const sole = (command: string): Build | undefined => command.includes(">") ? undefined : only(commands(command))

/**
 * The build step of {@link sole}.
 *
 * @throws {never}
 * @category reading
 * @since 0.1.0
 */
export const soleBuild = (command: string): string | undefined => sole(command)?.step

/**
 * Normalizes a step's working directory relative to the repository root, or
 * returns `undefined` when it leaves the repository or depends on a runtime
 * variable (`/`, `~`, `..`, `$`).
 *
 * @throws {never}
 * @category reading
 * @since 1.0.0
 */
export const subdirOf = (cwd: string): string | undefined => {
  if (/^[/~]|\$/.test(cwd)) return undefined
  const parts = cwd.split("/").filter((part) => part !== "" && part !== ".")
  return parts.includes("..") ? undefined : parts.join("/")
}

/**
 * True when the step starts in the repository root and can use the groups
 * discovered there. A runner can compute variables or load earlier writes
 * to GITHUB_ENV and GITHUB_PATH. The probe cannot know that environment,
 * which can change the Zig executable or the build graph.
 *
 * @throws {never}
 * @category reading
 * @since 0.1.0
 */
export const atRoot = (step: Step): boolean =>
  subdirOf(step.cwd) === "" && Object.keys(step.env).length === 0 && step.runner === undefined

/**
 * True when the step starts in the repository root or a valid static
 * subdirectory under the root (such as `langs/zig`), with no custom
 * environment or runner wrapper that could alter the Zig build graph.
 *
 * @throws {never}
 * @category reading
 * @since 1.0.0
 */
export const validSubdir = (step: Step): boolean =>
  subdirOf(step.cwd) !== undefined && Object.keys(step.env).length === 0 && step.runner === undefined

/**
 * Where Zig keeps its two caches for a build in the repository's root, as
 * `Step.shares` names a directory: the one beside `build.zig`, and the one
 * in the home directory. The named steps of one `zig build` write both at
 * the same time.
 *
 * @category constants
 * @since 0.1.0
 */
export const caches: ReadonlyArray<string> = [".zig-cache", "~/.cache/zig"]

/**
 * Where Zig keeps its two caches for a build started in `cwd`: `.zig-cache`
 * beside `build.zig` (scoped to `cwd` when non-root) and `~/.cache/zig`.
 *
 * @throws {never}
 * @category reading
 * @since 1.0.0
 */
export const cachesFor = (cwd: string): ReadonlyArray<string> => {
  const subdir = subdirOf(cwd)
  return subdir === undefined || subdir === "" ? caches : [`${subdir}/.zig-cache`, "~/.cache/zig"]
}

/**
 * The steps a CI step becomes when it is nothing but `zig build <step>` in
 * the repository's root or a valid static subdirectory and that build step
 * only groups named steps: one `zig build <name>` per named step, with the
 * flags the step gave, each marked `atOnce`, as one build runs them, and each
 * naming Zig's caches beside `build.zig` as what they share. `undefined` when
 * the command is more than that, the working directory is invalid, sets
 * environment variables, runs through a runner, or the build step groups fewer
 * than two.
 *
 * @param step - The CI step.
 * @param groups - The named steps each build step of that directory's build groups.
 * @throws {never}
 * @category planning
 * @since 0.1.0
 */
export const split = (
  step: Step,
  groups: ReadonlyMap<string, ReadonlyArray<string>>
): ReadonlyArray<Step> | undefined => {
  const build = validSubdir(step) ? sole(step.command) : undefined
  const names = build === undefined ? [] : groups.get(build.step) ?? []
  if (build === undefined || names.length < 2) return undefined
  const flags = build.flags.map((flag) => ` ${quote(flag)}`).join("")
  const shares = cachesFor(step.cwd)
  return names.map((name) => ({
    ...step,
    id: `${step.id}:${name}`,
    command: `zig build ${quote(name)}${flags}`,
    ...(step.name === undefined ? {} : { name: `${step.name} (${name})` }),
    from: step.id,
    atOnce: true,
    shares
  }))
}
