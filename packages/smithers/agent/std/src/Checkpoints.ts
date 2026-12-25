/**
 * Pinned trees, and the scratch checkouts a call runs against.
 *
 * A checkpoint is a **value**: minting one changes nothing about the workspace,
 * and running a call against one leaves the live tree exactly as it stands.
 * That is the whole of what it buys. Before it existed, the only way a run
 * could answer "did this command fail before my change" was to undo the change
 * — and the journals price that exactly. On `sympy__sympy-13878` the r95repl
 * lane applied one byte-identical 4,789-character patch **five times**, four of
 * those applications preceded by `git checkout -- sympy/stats/crv_types.py`,
 * because a clean fails-before proof required reverting the very work it was
 * meant to prove.
 *
 * This module is the host half of `@smthrs/harness`'s `ctx.checkpoint()` and
 * `ctx.call(flow, input, { at })`. The harness owns the surface, the identity,
 * the bound and the refusals; nothing in it knows what a tree is. This owns the
 * two host operations that need one:
 *
 * - {@link Checkpoints.capture} records the working tree under an id, and
 * - {@link Checkpoints.materialize} gives that tree back as a directory for the
 *   length of one call.
 *
 * ## The git binding, and the container constraint it is shaped by
 *
 * {@link layerGit} records a checkpoint with `git stash create`, then names the
 * commit it prints in this repository's own git config rather than with a ref —
 * see {@link configSection} for why a ref would hand the agent its own edit back
 * as history. `stash create` is the one git command
 * that records the working tree and changes nothing else: it does not move the
 * worktree and does not touch the stash ref. It runs against a shadow
 * `GIT_DIR` over a copy of the workspace index (see `internal/GitWorktree.ts`),
 * so it never writes the repository's index and never runs a program the
 * workspace's `.git` names. That matters more than it sounds. The agent runs `git` in this same
 * workspace and its own `git diff` is the run's evidence, so a capture that
 * staged into the real index would be the harness editing the evidence while
 * recording it. A tree with nothing to record prints nothing, and the
 * checkpoint is then `HEAD` — which is exactly what the tree is.
 *
 * Untracked files are not in the recorded tree, which matches how the rig
 * captures a patch: `capture-patch.sh` drops paths that did not exist when the
 * agent started, so a checkpoint holds what a patch would hold.
 *
 * The materialization is a detached checkout at `<root>/.flows-checkpoints/<id>-<lease>`
 * — **inside** the workspace, which looks wrong and is the only thing that
 * works. A benchmark check runs through `docker exec` inside `/testbed`, and
 * `/testbed` is a bind mount of the live workspace. A scratch checkout anywhere
 * else on the host is simply not visible to the container, so the call would run
 * against a path that does not exist. Placed under the workspace it is visible
 * at the same subpath under the mount, needs no second mount, and needs no
 * change to how the rig starts its container. `TestRun`'s `against: "base"`
 * reached the same conclusion first and this reuses its shape;
 * `packages/smithers/agent/harness/benchmarks/swebench/run-instance.sh` excludes the directory from patch capture for
 * the same reason it excludes `.flows-test-base`.
 *
 * The checkout is added and removed around **one call**, which is stricter than
 * the frame lifetime the design asks for and much simpler: there is no cache to
 * invalidate, no id to leak, and a checkpoint used by three calls pays three
 * checkouts rather than risking one stale directory. A run that reuses a
 * checkpoint across frames simply re-materializes it, because the ref is what
 * persists.
 *
 * ## What can be pointed at a checkpoint, and what cannot
 *
 * {@link relocate} is the closed answer, and `Relocate.ts` owns it. That half
 * knows the input shapes of `bash`, `read`, `ls`, `grep` and `glob`; this half
 * knows git. They change for different reasons, so they are different modules,
 * and {@link relocate} is re-exported here because the harness reaches the whole
 * feature through this one.
 *
 * @since 1.0.0
 */

import { ChildProcessSpawner } from "@smthrs/kernel/ChildProcessSpawner"
import { Context, Effect, type Exit, Layer, Schema } from "effect"
import * as Container from "./Container.ts"
import { commandDeadline } from "./internal/CommandDeadline.ts"
import * as Exec from "./internal/Exec.ts"
import { GitWorktree, type Repository } from "./internal/GitWorktree.ts"
import { withoutTrailingSlash } from "./internal/Paths.ts"
import * as Prune from "./internal/Prune.ts"
import * as StdError from "./StdError.ts"
import * as TestRunner from "./TestRunner.ts"

/**
 * The id naming the tree a run opened on.
 *
 * It is not minted: the host either recorded one before the agent started or it
 * did not. {@link layerGit} resolves it to {@link TestRunner.captureBase} and
 * then to `HEAD`, which is the same precedence `TestRun` uses for the same
 * question — so a workspace that has one answer for a baseline has one answer
 * for both.
 *
 * @category constants
 * @since 1.0.0
 */
export const baseId = "base"

/**
 * The directory checkpoints are materialized into, relative to the repository
 * root and therefore also relative to a container's view of it.
 *
 * @category constants
 * @since 1.0.0
 */
export const scratchDirectory = Prune.checkpointScratch

/**
 * The git-config section {@link layerGit} records minted checkpoints under.
 *
 * Config and **not a ref**, and that is the whole of the decision. A ref is
 * history: `git log --all` lists it, `git show` prints it, and `git log --all
 * -S` searches it — so a checkpoint named by a ref would hand an agent a commit
 * containing its own edit and let it read that back as if it were upstream
 * work. That exact class cost the measured program real money before the rig
 * moved jj's store out of the workspace (`packages/smithers/agent/harness/benchmarks/swebench/run-instance.sh`:
 * django-13346 applied two of its own snapshots as a fake fix), and a ref here
 * would reintroduce it one wave later.
 *
 * The commit object itself is unreferenced. It stays alive for the life of the
 * run — nothing in a run prunes — and a checkout by id works perfectly well,
 * which is measured in `CheckpointsFixture.test.ts`. So the tree is reachable
 * by id and no command that walks refs can reach it:
 * `git log`, `git log --all`, `git log -S` and `git show <ref>` all answer
 * exactly as they did before the capture.
 *
 * One command still sees it, measured rather than argued in
 * `CheckpointsFixture.test.ts`: `git fsck` reports it as a dangling commit,
 * because that is what an unreferenced commit is. A checkout is a standalone
 * repository, not a worktree of this one, so `git log --all` does not list it
 * even while a call runs in it. It is not reachable by a name that looks like project history, and the cell
 * contract's environment section says outright that a dangling commit is this
 * harness holding the agent's own tree — which is the half of the django-13346
 * lesson that a store cannot enforce.
 *
 * @category constants
 * @since 1.0.0
 */
export const configSection = "flows-checkpoint"

/**
 * One tree this run has pinned.
 *
 * `ref` is the store's own name for it. Nothing above this module interprets
 * it; it travels so the journal says which tree a checkpointed call read.
 *
 * @category models
 * @since 1.0.0
 */
export class Snapshot extends Schema.Class<Snapshot>("@smthrs/std/Checkpoints/Snapshot")({
  id: Schema.String,
  ref: Schema.String
}) {}

/**
 * A tree handed back as a directory, for the length of one call.
 *
 * `host` is where the process running on this machine finds it. `guest` is
 * where a container finds the same directory, which is the same path when no
 * container is in play. They differ exactly as `TestRunner.Runner`'s `cwd` and
 * `root` differ, and for the same reason: one directory, two names.
 *
 * `root` and `guestRoot` are the workspace itself under those same two names.
 * They travel because a call that named a directory *inside* the workspace has
 * to keep it: a check that runs in `tests/` and is pointed at a checkpoint must
 * run in the checkpoint's `tests/`, not at its top. Silently dropping that
 * subpath is how a baseline comes back failing for a reason nobody chose, which
 * is the one failure a checkpoint exists to make impossible.
 *
 * @category models
 * @since 1.0.0
 */
export interface Materialized {
  readonly id: string
  readonly host: string
  readonly guest: string
  /** The workspace this checkpoint is a tree of, as this machine names it. */
  readonly root: string
  /** The workspace as a container names it; the same as {@link Materialized.root} when none does. */
  readonly guestRoot: string
}

/**
 * The two host operations a checkpoint needs.
 *
 * @category services
 * @since 1.0.0
 */
export interface Checkpoints {
  /** Records the working tree as it stands, under `id`. */
  readonly capture: (id: string) => Effect.Effect<Snapshot, StdError.StdError>
  /**
   * Hands `id` back as a directory for the length of the effect it wraps.
   *
   * Scoped rather than returned, because the directory has to be removed
   * however the call ends — a benchmark run killed at its wall-clock budget
   * would otherwise leave a second checkout of the whole repository in a tree
   * whose diff is the run's answer.
   */
  readonly materialize: <A, E, R>(
    id: string,
    use: (materialized: Materialized) => Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | StdError.StdError, R>
}

/**
 * The {@link Checkpoints} service tag.
 *
 * @category services
 * @since 1.0.0
 */
export const Checkpoints: Context.Service<Checkpoints, Checkpoints> = Context.Service("@smthrs/std/Checkpoints")

/**
 * Builds a store from its two operations.
 *
 * @category constructors
 * @since 1.0.0
 */
export const make = (service: Checkpoints): Checkpoints => Checkpoints.of(service)

/**
 * The refusal a host with nowhere to pin a tree answers with.
 *
 * @category errors
 * @since 1.0.0
 */
export const unavailable = (id: string): StdError.StdError =>
  new StdError.StdError({
    code: "provider_unavailable",
    message: `This host pins no trees, so it holds no checkpoint "${id}". Take the reading on the live tree instead.`
  })

/**
 * Builds a store for a host that pins nothing.
 *
 * @category constructors
 * @since 1.0.0
 */
export const makeNoop = (): Checkpoints =>
  make({
    capture: (id) => Effect.fail(unavailable(id)),
    materialize: (id) => Effect.fail(unavailable(id))
  })

/**
 * Provides {@link makeNoop}.
 *
 * @category layers
 * @since 1.0.0
 */
export const layerNoop: Layer.Layer<Checkpoints> = Layer.succeed(Checkpoints, makeNoop())

/**
 * What {@link layerGit} needs to know about the repository it pins.
 *
 * @category models
 * @since 1.0.0
 */
export interface GitOptions {
  /**
   * The host path of the git repository whose trees are pinned.
   *
   * It is opened when the store is built. A root that was not a repository
   * then pins nothing, and one whose `.git` later names another repository is
   * refused with `permission_denied`.
   */
  readonly root: string
  /**
   * Where a container sees {@link GitOptions.root}, when one does.
   *
   * Absent means there is no container, and the guest path of a materialized
   * checkpoint is then its host path.
   */
  readonly cwd?: string | undefined
  /**
   * The ref naming the tree the run opened on, for {@link baseId}.
   *
   * Absent takes `TestRunner.captureBase` and then `HEAD`, which is the
   * precedence `TestRun` already uses.
   */
  readonly baseRef?: string | undefined
}

const failed = (message: string, code: StdError.Code = "command_failed"): StdError.StdError =>
  new StdError.StdError({ code, message })

/**
 * A checkpoint id, restricted to what can safely become a git-config key and a
 * directory name. No dots: a dot would split the config key into another
 * subsection.
 */
const namable = /^[A-Za-z0-9][A-Za-z0-9-]*$/

/**
 * Builds the git-backed store.
 *
 * Every git command that records or checks out a tree runs against a shadow
 * `GIT_DIR` the harness owns, never the workspace's `.git`, which the agent
 * can write; see `internal/GitWorktree.ts`. The capture reads a copy of the
 * workspace index, so the agent's own index is untouched: its `git diff` is the
 * run's evidence and must not move because the harness recorded something.
 *
 * @category constructors
 * @since 1.0.0
 */
export const makeGit = (
  options: GitOptions
): Effect.Effect<Checkpoints, never, ChildProcessSpawner> =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    // The host opens the repository before any agent runs. Its `.git` is the
    // agent's to write, so what it names later can never choose another store.
    const opened = yield* Effect.exit(
      GitWorktree.open(withoutTrailingSlash(options.root)).pipe(Effect.provideService(ChildProcessSpawner, spawner))
    )
    return gitStore(options, spawner, opened)
  })

/**
 * The store itself, with the spawner it runs git through already resolved.
 *
 * Resolving it here rather than threading it through {@link Checkpoints} keeps
 * the service's own requirement empty, which is what lets a browser host bind
 * {@link layerNoop} against the identical interface — the same shape
 * `TestRunner` and `Container` take.
 */
const gitStore = (
  options: GitOptions,
  spawner: ChildProcessSpawner["Service"],
  opened: Exit.Exit<Repository, StdError.StdError>
): Checkpoints => {
  const spawn = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner>): Effect.Effect<A, E> =>
    Effect.provideService(effect, ChildProcessSpawner, spawner)
  const root = withoutTrailingSlash(options.root)

  /** The repository the host opened, refused once the workspace names another. */
  const repositoryOf = Effect.gen(function*() {
    const bound = yield* opened
    const current = yield* GitWorktree.open(root)
    if (
      current.toplevel !== bound.toplevel || current.common !== bound.common || current.index !== bound.index ||
      current.objectFormat !== bound.objectFormat
    ) {
      return yield* Effect.fail(
        failed(`${root} now names another git repository than the one this run opened.`, "permission_denied")
      )
    }
    return current
  })
  const guestRoot = options.cwd === undefined ? root : withoutTrailingSlash(options.cwd)
  const keyOf = (id: string) => `${configSection}.${id}`
  const baseRefs = options.baseRef === undefined ? [TestRunner.captureBase, "HEAD"] : [options.baseRef]

  /**
   * The commit one id names.
   *
   * `base` is the one id nobody mints, so it is resolved from refs — the same
   * precedence `TestRun` uses. Every other id was recorded by {@link capture}
   * into this repository's config file, which is where a checkpoint is named
   * *without* becoming history. See {@link configSection}.
   */
  const commitOf = (repository: Repository, id: string) =>
    Effect.gen(function*() {
      if (id === baseId) return (yield* GitWorktree.resolveCommit(root, baseRefs)).commit
      const found = yield* GitWorktree.config(repository, ["--get", keyOf(id)])
      const commit = found.stdout.trim()
      if (found.exitCode !== 0 || commit === "") {
        return yield* Effect.fail(
          failed(
            `No checkpoint is stored under ${id} in ${root}. Take the reading on the live tree instead.`,
            "not_found"
          )
        )
      }
      // The config file is the agent's to write. What it holds becomes an
      // argument to host git, so it is an object name or it is refused.
      if (!objectName.test(commit)) {
        return yield* Effect.fail(
          failed(
            `The checkpoint stored under ${id} in ${root} is not a commit id. Take the reading on the live tree instead.`,
            "invalid_input"
          )
        )
      }
      return commit
    })

  const capture = (id: string) =>
    spawn(Effect.gen(function*() {
      if (!namable.test(id)) {
        return yield* Effect.fail(
          failed(`A checkpoint id must match ${namable.source}; ${id} does not.`, "invalid_input")
        )
      }
      const repository = yield* repositoryOf
      const commit = yield* GitWorktree.withShadow(repository, (shadow) =>
        Effect.gen(function*() {
          const head = (yield* GitWorktree.resolveCommit(root, ["HEAD"])).commit
          yield* shadow.adoptIndex
          const pinned = yield* shadow.git(["update-ref", "--no-deref", "HEAD", head])
          if (pinned.exitCode !== 0) {
            return yield* Effect.fail(failed(`Could not record the working tree: ${pinned.stderr.trim()}`))
          }
          const recorded = yield* shadow.git(["stash", "create", `flows checkpoint ${id}`], root)
          if (recorded.exitCode !== 0) {
            return yield* Effect.fail(failed(`Could not record the working tree: ${recorded.stderr.trim()}`))
          }
          // Nothing to record means the working tree IS the commit it is on, so
          // that commit is the checkpoint. `stash create` says so by printing
          // nothing, which is not an error and must not be read as one.
          return recorded.stdout.trim() === "" ? head : recorded.stdout.trim()
        }))
      const named = yield* GitWorktree.writeConfig(repository, [keyOf(id), commit])
      if (named.exitCode !== 0) {
        return yield* Effect.fail(failed(`Could not name the checkpoint: ${named.stderr.trim()}`))
      }
      return new Snapshot({ id, ref: commit })
    }))

  const materialize = <A, E, R>(
    id: string,
    use: (materialized: Materialized) => Effect.Effect<A, E, R>
  ): Effect.Effect<A, E | StdError.StdError, R> =>
    Effect.gen(function*() {
      if (!namable.test(id)) {
        return yield* Effect.fail(
          failed(`A checkpoint id must match ${namable.source}; ${id} does not.`, "invalid_input")
        )
      }
      const repository = yield* spawn(repositoryOf)
      const commit = yield* spawn(commitOf(repository, id))
      const context = yield* Effect.context<R>()
      return yield* GitWorktree.withDetachedWorktree(
        repository,
        `${scratchDirectory}/${id}`,
        commit,
        (host) =>
          use({ id, host, guest: `${guestRoot}${host.slice(root.length)}`, root, guestRoot }).pipe(
            Effect.provideContext(context)
          )
      ).pipe(Effect.provideService(ChildProcessSpawner, spawner))
    })

  return make({ capture, materialize })
}

/**
 * Provides {@link makeGit}.
 *
 * @category layers
 * @since 1.0.0
 */
export const layerGit = (options: GitOptions): Layer.Layer<Checkpoints, never, ChildProcessSpawner> =>
  Layer.effect(Checkpoints)(makeGit(options))

/**
 * What {@link makeContainer} needs to know about the container it pins in.
 *
 * @category models
 * @since 1.0.0-rc.8
 */
export interface ContainerOptions {
  /** The container `bash` runs in. */
  readonly container: string
  /** A directory of the repository inside it; absent is the container's own working directory. */
  readonly cwd?: string | undefined
  /**
   * How long one git script may run inside the container, in milliseconds,
   * rounded up to a whole second. The default is ten minutes.
   */
  readonly gitTimeoutMs?: number | undefined
}

/** A full object name, SHA-1 or SHA-256: the only thing a stored checkpoint may hold. */
const objectName = /^[0-9a-f]{40,64}$/

/**
 * `$1` is the id. Records the working tree with `stash create` over a copy of
 * the index, names the commit in config as {@link makeGit} does, and prints it.
 */
const pinScript = [
  "set -e",
  "cd \"$(git rev-parse --show-toplevel)\"",
  "copy=$(mktemp -d)",
  "trap 'rm -rf -- \"$copy\"' EXIT",
  "index=$(git rev-parse --git-path index)",
  "if [ -e \"$index\" ]; then cp -p -- \"$index\" \"$copy/index\"; fi",
  "commit=$(GIT_INDEX_FILE=\"$copy/index\" git -c user.name=flows -c user.email=flows@localhost stash create \"flows checkpoint $1\")",
  "[ -n \"$commit\" ] || commit=$(git rev-parse --verify 'HEAD^{commit}')",
  `git config "${configSection}.$1" "$commit"`,
  "printf '%s\\n' \"$commit\""
].join("\n")

/**
 * `$1` is the id, `$2` the lease. Checks the tree out at
 * `<top>/.flows-checkpoints/<id>-<lease>` in a repository of its own whose
 * objects are the workspace's, and prints the top and the checkout.
 */
const checkoutScript = [
  "set -e",
  "top=$(git rev-parse --show-toplevel)",
  "cd \"$top\"",
  "common=$(git rev-parse --path-format=absolute --git-common-dir)",
  `if [ "$1" = ${baseId} ]; then`,
  `  commit=$(git rev-parse --verify --quiet '${TestRunner.captureBase}^{commit}' || git rev-parse --verify --quiet 'HEAD^{commit}') || { echo "No commit resolves from ${TestRunner.captureBase} or HEAD in $top." >&2; exit 1; }`,
  "else",
  `  commit=$(git config --get "${configSection}.$1") || { echo "No checkpoint is stored under $1 in $top. Take the reading on the live tree instead." >&2; exit 1; }`,
  "fi",
  `dir="$top/${scratchDirectory}/$1-$2"`,
  "trap 'rm -rf -- \"$dir\"' EXIT",
  `mkdir -p -- "$top/${scratchDirectory}"`,
  "git init --quiet \"$dir\"",
  "printf '%s/objects\\n' \"$common\" > \"$dir/.git/objects/info/alternates\"",
  "git -C \"$dir\" checkout --quiet --detach \"$commit\"",
  "trap - EXIT",
  "printf '%s\\n%s\\n' \"$top\" \"$dir\""
].join("\n")

/**
 * `$1` is the id, `$2` the lease. Removes the checkout {@link checkoutScript}
 * makes for them, whether or not it finished: an interrupted checkout leaves a
 * partial tree that no one else will clear. A directory that is no repository
 * holds no checkout, so there is nothing to remove.
 */
const removeScript = [
  "top=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0",
  `rm -rf -- "$top/${scratchDirectory}/$1-$2"`
].join("\n")

/**
 * How long one git script in the container may run. A checkout can run what
 * the repository configures, such as a smudge filter or a hook, and the
 * transport can stall, so without a bound a frame's own timeout would wait on
 * it forever. Ten minutes is the `bash` flow's own default.
 */
const containerGitTimeoutMs = 600_000

/**
 * Runs the script `$2` with the arguments after it under a deadline of `$1`
 * seconds, enforced where the script runs. Killing the host's transport
 * process stops nothing inside the container, so a git that hung there would
 * run on beside every later call. With no compatible timeout, use the same
 * shell watchdog as container test runs. Refuse to run without either timer.
 */
const deadlineScript = [
  "__smithers_d=$1; s=$2; shift 2",
  `set -- sh -c "$s" sh "$@"`,
  `if timeout -k 1 1 true >/dev/null 2>&1; then exec timeout -k 5 "$__smithers_d" "$@"; fi`,
  "command -v sleep >/dev/null 2>&1 || { echo 'git deadline requires timeout or sleep' >&2; exit 125; }",
  ...commandDeadline(5),
  `if [ "$__smithers_e" = deadline ]; then exit 124; fi`,
  `exit "$__smithers_c"`
].join("\n")

/** The status `timeout` exits with when it stopped its command. */
const deadlineStatus = 124

/** Seconds past the container's own deadline the host waits: the kill grace, and one transport round trip. */
const containerGitOverrunMs = 20_000

/** Bytes kept per stream of one git script: two paths, or a commit and git's complaint. */
const containerGitCaptureBytes = 64 * 1024

/**
 * Builds the store for a host whose `bash` runs in one container.
 *
 * The repository is the container's, so every git command runs there, through
 * the same {@link Container.Container} transport `bash` takes. The host store
 * looked in the CLI's own directory instead and refused every `at` in 112 of
 * 123 trials of the 2026-10-14 SWE-bench Pro run. This keeps that store's
 * shape: a checkpoint is a `stash create` commit named in config, and a tree
 * is checked out under the repository for one call, so a relocated `bash`
 * call keeps its subdirectory and still finds what the workspace installs
 * beside it. That git may run what the repository configures, but only inside
 * the container the agent already commands.
 *
 * @category constructors
 * @since 1.0.0-rc.8
 */
export const makeContainer = (
  options: ContainerOptions
): Effect.Effect<Checkpoints, never, ChildProcessSpawner | Container.Container> =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    const transport = yield* Container.Container
    const limitMillis = options.gitTimeoutMs ?? containerGitTimeoutMs
    const sh = (script: string, args: ReadonlyArray<string>) =>
      transport.exec({
        container: options.container,
        file: "sh",
        args: ["-c", deadlineScript, "sh", String(Math.max(1, Math.ceil(limitMillis / 1000))), script, ...args],
        cwd: options.cwd,
        stdin: false
      }).pipe(
        Effect.flatMap((plan) =>
          Exec.exec(plan.file, {
            args: plan.args,
            env: plan.env,
            timeoutMs: limitMillis + containerGitOverrunMs,
            maxCaptureBytes: containerGitCaptureBytes
          }).pipe(
            Effect.mapError((error) => Exec.toStdError(plan.file, error))
          )
        ),
        Effect.flatMap((result) =>
          result.exitCode === 0
            ? Effect.succeed(result.stdout.trim().split("\n"))
            : Effect.fail(
              result.exitCode === deadlineStatus
                ? new StdError.StdError({
                  code: "timeout",
                  message: `git in container ${options.container} timed out`,
                  limitMillis
                })
                : failed(`git in container ${options.container} failed: ${result.stderr.trim()}`)
            )
        ),
        Effect.provideService(ChildProcessSpawner, spawner)
      )
    const named = (id: string) =>
      namable.test(id)
        ? Effect.void
        : Effect.fail(failed(`A checkpoint id must match ${namable.source}; ${id} does not.`, "invalid_input"))
    return make({
      capture: (id) =>
        named(id).pipe(
          Effect.andThen(sh(pinScript, [id])),
          Effect.map(([commit]) => new Snapshot({ id, ref: commit! }))
        ),
      // Only the lease is acquired. The checkout runs in `use`, where an
      // interrupt reaches it, and the release removes whatever it left.
      materialize: (id, use) =>
        named(id).pipe(Effect.andThen(Effect.acquireUseRelease(
          Effect.sync(() => globalThis.crypto.randomUUID()),
          (lease) =>
            sh(checkoutScript, [id, lease]).pipe(
              Effect.flatMap(([root, checkout]) =>
                use({ id, host: checkout!, guest: checkout!, root: root!, guestRoot: root! })
              )
            ),
          (lease) =>
            sh(removeScript, [id, lease]).pipe(
              Effect.catch((error) =>
                Effect.logWarning("could not remove a scratch checkout").pipe(
                  Effect.annotateLogs({ id, lease, reason: error.message })
                )
              )
            )
        )))
    })
  })

/**
 * Provides {@link makeContainer}.
 *
 * @category layers
 * @since 1.0.0-rc.8
 */
export const layerContainer = (
  options: ContainerOptions
): Layer.Layer<Checkpoints, never, ChildProcessSpawner | Container.Container> =>
  Layer.effect(Checkpoints)(makeContainer(options))

/**
 * Rewrites one call's input so the call runs against a materialized checkpoint.
 *
 * Re-exported from {@link Relocate}, which owns the table of flows and fields
 * this rewrite is driven by. It is exported here because the harness reaches the
 * whole checkpoint feature through this module.
 *
 * @category conversions
 * @since 1.0.0
 */
export { precheck, relocate, type Relocation } from "./Relocate.ts"
