/**
 * SFS Copy-on-Write sandbox provider for subagents and isolated workspaces.
 *
 * Platform-neutral (`@smthrs/sandbox` carries zero `node:*` imports): acquires
 * private CoW workspace leases via an injected {@link SfsWorkspace.SfsWorkspaceService},
 * forks child sessions in O(dirty) via `forkLease`, removes credential files
 * across forks, and releases leases only after stopping owned processes.
 *
 * @since 1.0.0
 */

import * as ChildProcessEnvironment from "@smthrs/kernel/ChildProcessEnvironment"
import { ambientEnvironment } from "@smthrs/kernel/ChildProcessSpawner"
import * as ContainedSpawner from "@smthrs/kernel/ContainedSpawner"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as ChildProcess from "effect/process/ChildProcess"
import type { ChildProcessHandle, ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import type { Scope } from "effect/Scope"
import * as Stream from "effect/Stream"
import { credentialFiles } from "../internal/credentialFiles.ts"
import { checkEnvironmentNames } from "../internal/environmentNames.ts"
import { commandFailure, providerFailure, remoteProcessOf } from "../internal/localProcess.ts"
import { rootedAt } from "../internal/rootedPath.ts"
import type { RemoteProcess } from "../RemoteChildProcessSpawner/Provider.ts"
import { ProviderError } from "../RemoteChildProcessSpawner/ProviderError.ts"
import { type NetworkPolicy, refuseNetworkPolicy } from "../Sandbox/NetworkPolicy.ts"
import type { Provider } from "../Sandbox/Provider.ts"
import { refuseResourceLimits, type ResourceLimits } from "../Sandbox/ResourceLimits.ts"
import type { Session } from "../Sandbox/Session.ts"
import type * as SfsWorkspace from "../SfsWorkspace/index.ts"

/**
 * Host dependencies for {@link make}.
 *
 * @category models
 * @since 1.0.0
 */
export interface SfsWorkspaceSandboxOptions {
  readonly network?: NetworkPolicy | undefined
  readonly limits?: ResourceLimits | undefined
  /** Injected SFS workspace lifecycle service (e.g. `NodeSfsWorkspace`). */
  readonly workspace: SfsWorkspace.SfsWorkspaceService
  /** Host filesystem used to serve session file reads/writes inside the mounted lease root. */
  readonly fs: FileSystem.FileSystem
  /** Contained host spawner with a platform lifecycle; raw spawners are refused. */
  readonly spawner: ChildProcessSpawner["Service"]
  /** Immutable local source directory or pre-pinned snapshot ID backing new sessions. */
  readonly sourceDir?: string | undefined
  readonly snapshotId?: string | undefined
  readonly exclude?: ReadonlyArray<string> | undefined
  readonly mode?: SfsWorkspace.Mode | undefined
  readonly observed?: boolean | undefined
  readonly hostEnvironment?: Readonly<Record<string, string | undefined>> | undefined
}

const mapWorkspaceError = (operation: string) => (error: SfsWorkspace.WorkspaceError): ProviderError =>
  new ProviderError({
    code: error.code === "unavailable" || error.code === "mount_failed" ? "unavailable" : "spawn_error",
    message: `${operation}: ${error.message}`,
    cause: error
  })

/**
 * Builds a `Sandbox.Provider` backed by private SFS Copy-on-Write workspace leases.
 *
 * - `acquire(sessionKey)` creates an isolated CoW lease pinned to `snapshotId` or `sourceDir`.
 * - `fork(parent, childKey)` forks from the parent's frozen live state via `workspace.forkLease`
 *   (O(dirty) CoW on SFS, honest clone-fallback on unsupported hosts in `auto` mode), removing
 *   credential files from the forked workspace.
 * - Closing a session's scope stops every started child process BEFORE releasing the SFS lease.
 *
 * @category constructors
 * @since 1.0.0
 */
export const make = (options: SfsWorkspaceSandboxOptions): Provider & {
  readonly fork: (parent: Session, childSessionKey: string) => Effect.Effect<Session, ProviderError, Scope>
} => {
  refuseNetworkPolicy("sfs-workspace-sandbox", options.network)
  refuseResourceLimits(
    "sfs-workspace-sandbox",
    options.limits,
    ["cpus", "memoryMib", "timeoutSecs"],
    "commands run as host processes under no provider-owned ceiling"
  )

  const leasesByRemoteId = new Map<string, SfsWorkspace.Lease>()

  const buildSession = (
    sessionKey: string,
    lease: SfsWorkspace.Lease
  ): Effect.Effect<Session, ProviderError, Scope> =>
    Effect.gen(function*() {
      const workdir = lease.root
      const resolve = rootedAt(workdir)
      const started = new WeakMap<RemoteProcess, ChildProcessHandle>()
      const deliver = (handle: ChildProcessHandle, signal: ChildProcess.Signal): Effect.Effect<void, ProviderError> =>
        handle.kill({ killSignal: signal }).pipe(
          Effect.mapError(providerFailure("unknown", `the signal ${signal} could not be delivered`))
        )

      leasesByRemoteId.set(lease.leaseId, lease)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          leasesByRemoteId.delete(lease.leaseId)
        })
      )

      const session: Session = {
        id: sessionKey,
        remoteId: lease.leaseId,
        workdir,
        spawn: Effect.fnUntraced(function*(command, spawnOptions) {
          yield* checkEnvironmentNames(spawnOptions.env)
          const settings: ChildProcess.CommandOptions = {
            shell: "sh",
            cwd: resolve(spawnOptions.cwd ?? ""),
            env: ChildProcessEnvironment.make(options.hostEnvironment ?? ambientEnvironment(), spawnOptions.env),
            extendEnv: false,
            ...spawnOptions.stdin === undefined ? {} : { stdin: Stream.make(spawnOptions.stdin) }
          }
          const handle = yield* options.spawner.spawn(ChildProcess.make(command, settings)).pipe(
            Effect.mapError(commandFailure("spawn_error", "command could not start"))
          )
          const process = remoteProcessOf(handle)
          // Finalizer is LIFO: registered AFTER lease acquireRelease, so child processes
          // are terminated BEFORE the SFS lease unmounts/discards its view.
          yield* Effect.addFinalizer(() => deliver(handle, "SIGTERM").pipe(Effect.orDie))
          started.set(process, handle)
          return process
        }),
        readFile: (path) =>
          options.fs.readFile(path).pipe(
            Effect.mapError((error) =>
              error.reason._tag === "NotFound"
                ? new ProviderError({ code: "not_found", message: `the sandbox holds nothing at ${path}` })
                : providerFailure("unknown", `the sandbox could not read ${path}`)(error)
            )
          ),
        writeFile: (path, content) =>
          Effect.gen(function*() {
            const separator = path.lastIndexOf("/")
            if (separator > 0) {
              yield* options.fs.makeDirectory(path.slice(0, separator), { recursive: true })
            }
            yield* options.fs.writeFile(path, content)
          }).pipe(Effect.mapError(providerFailure("unknown", `the sandbox could not write ${path}`))),
        kill: (process, signal) =>
          Effect.suspend(() => {
            const handle = started.get(process)
            if (handle === undefined) {
              return Effect.fail(new ProviderError({ code: "unknown", message: "unrecognized process" }))
            }
            return deliver(handle, signal)
          }),
        ping: Effect.void,
        files: {
          writeFile: options.fs.writeFile,
          writeFileString: options.fs.writeFileString,
          chmod: options.fs.chmod,
          remove: options.fs.remove
        }
      }
      return session
    })

  return {
    acquire: (sessionKey) =>
      Effect.gen(function*() {
        if (!ContainedSpawner.isContained(options.spawner)) {
          return yield* Effect.fail(
            new ProviderError({
              code: "unavailable",
              message: "SfsWorkspaceSandbox requires a contained ChildProcessSpawner with a platform lifecycle"
            })
          )
        }
        const lease = yield* options.workspace.acquireLease({
          idempotencyKey: sessionKey,
          snapshotId: options.snapshotId,
          sourceDir: options.sourceDir,
          exclude: options.exclude,
          writable: true,
          ephemeral: true,
          observed: options.observed ?? false,
          mode: options.mode ?? "auto"
        }).pipe(Effect.mapError(mapWorkspaceError("sfs workspace acquire failed")))
        return yield* buildSession(sessionKey, lease)
      }),
    fork: (parent, childSessionKey) =>
      Effect.gen(function*() {
        if (!ContainedSpawner.isContained(options.spawner)) {
          return yield* Effect.fail(
            new ProviderError({
              code: "unavailable",
              message: "SfsWorkspaceSandbox requires a contained ChildProcessSpawner with a platform lifecycle"
            })
          )
        }
        const parentLease = leasesByRemoteId.get(parent.remoteId)
        if (parentLease === undefined) {
          return yield* Effect.fail(
            new ProviderError({
              code: "not_found",
              message: `parent SFS workspace lease ${parent.remoteId} is not active`
            })
          )
        }
        const childLease = yield* options.workspace.forkLease(parentLease, {
          idempotencyKey: childSessionKey,
          includeDirty: true,
          includeScratch: true,
          writable: true,
          ephemeral: true,
          observed: options.observed ?? false
        }).pipe(Effect.mapError(mapWorkspaceError("sfs workspace fork failed")))
        // Strip credential-only files from the forked CoW view, matching DirectorySandbox/JjWorkspaceSandbox.
        yield* Effect.forEach(
          credentialFiles,
          (login) => Effect.ignore(options.fs.remove(`${childLease.root}/${login}`, { recursive: true, force: true })),
          { discard: true }
        )
        return yield* buildSession(childSessionKey, childLease)
      }),
    destroy: (session) =>
      Effect.gen(function*() {
        const lease = leasesByRemoteId.get(session.remoteId)
        if (lease === undefined) return
        leasesByRemoteId.delete(session.remoteId)
        yield* options.workspace.releaseLease(lease).pipe(
          Effect.mapError(mapWorkspaceError("sfs workspace release failed"))
        )
      })
  }
}
