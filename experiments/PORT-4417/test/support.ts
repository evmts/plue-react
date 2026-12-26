/** The three hosts under comparison, each behind the unmodified published kernel. */
import * as GrantStore from "@smthrs/kernel/GrantStore"
import * as KernelFileSystem from "@smthrs/kernel/FileSystem"
import * as Workspace from "@smthrs/kernel/Workspace"
import { NodeHost } from "@smthrs/platform-node"
import { Effect, Exit, FileSystem, Layer, ManagedRuntime, Path, type PlatformError, Scope } from "effect"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as InProcess from "../src/InProcessFileSystem.ts"

export type Host = Layer.Layer<FileSystem.FileSystem, PlatformError.PlatformError>

export const original: Host = NodeHost.AtomicFileSystem.layer
export const candidate = (root: string): Host => InProcess.layerAt(root)

/** The kernel's guarded filesystem over `host`, rooted at `root`. */
export const guarded = (
  root: string,
  host: Host,
  grants: Layer.Layer<GrantStore.GrantStore> = GrantStore.layerNoop
) =>
  KernelFileSystem.layer.pipe(
    Layer.provide(host),
    Layer.provide(Path.layer),
    Layer.provide(Workspace.layer(root)),
    Layer.provide(grants)
  )

export interface Session {
  readonly fs: FileSystem.FileSystem
  readonly run: <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Promise<A>
  /** The value, or the tag a caller would match on. */
  readonly outcome: <A>(effect: Effect.Effect<A, PlatformError.PlatformError, Scope.Scope>) => Promise<A | string>
  readonly close: () => Promise<void>
}

export const session = (root: string, host: Host, grants?: Layer.Layer<GrantStore.GrantStore>): Promise<Session> =>
  sessionOf(guarded(root, host, grants))

export const sessionOf = async <E>(layer: Layer.Layer<FileSystem.FileSystem, E>): Promise<Session> => {
  const runtime = ManagedRuntime.make(layer)
  const fs = await runtime.runPromise(FileSystem.FileSystem)
  const run: Session["run"] = (effect) => runtime.runPromise(Effect.scoped(effect))
  return {
    fs,
    run,
    outcome: (effect) =>
      run(Effect.match(effect, { onFailure: (error) => `!${error.reason._tag}`, onSuccess: (value) => value })),
    close: () => runtime.dispose()
  }
}

/** A fresh directory. Nothing in this experiment deletes one. */
export const directory = (name: string): string => mkdtempSync(join(tmpdir(), `port-4417-${name}-`))

export { Effect, Exit, FileSystem, Scope }
