/**
 * The Bun host bundle with its native parts carried in the application.
 *
 * It has the shape `NativeRuntime.make` asks a platform for, and reuses the
 * published bundle for every slot it does not change: HTTP, path, crypto, jj,
 * the reaper and the guarded filesystem protocol.
 */
import * as BunJj from "@smthrs/jj/bun/BunJj"
import * as ContainedSpawner from "@smthrs/kernel/ContainedSpawner"
import type * as ProcessLedger from "@smthrs/kernel/ProcessLedger"
import { BunHost } from "@smthrs/platform-bun"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import { isAbsolute } from "node:path"
import * as Assets from "./Assets.ts"
import * as Confinement from "./Confinement.ts"
import * as KeeperLifecycle from "./KeeperLifecycle.ts"

const { AtomicFileSystem, BunChildProcessSpawner, BunCrypto, ProcessReaper, layerHttpClient } = BunHost

const absoluteRoot = (root: string): string => {
  if (!isAbsolute(root) || root.includes("\0")) {
    throw new Error("OneFileHost requires an absolute repository root without NUL")
  }
  return root
}

const platform = (assets: Assets.Staged) =>
  Layer.mergeAll(AtomicFileSystem.layerWith({ executable: assets.helper }), Path.layer, BunCrypto.layer)

/** Contained spawning over the native keeper; the ledger and pipeline rules are the kernel's. */
export const layerSpawner = (assets: Assets.Staged, options?: { readonly graceMs?: number | undefined }) =>
  Layer.provide(
    ContainedSpawner.layer(
      { graceMs: options?.graceMs, platform: process.platform },
      KeeperLifecycle.make(assets.keeper)
    ),
    Layer.provide(BunChildProcessSpawner.layer, platform(assets))
  )

export const layerAt = (root: string) => {
  const repositoryRoot = absoluteRoot(root)
  const assets = Assets.stage(repositoryRoot)
  return Layer.mergeAll(
    Confinement.layer(assets),
    platform(assets),
    Layer.provide(BunChildProcessSpawner.layer, platform(assets)),
    BunJj.layerAt(repositoryRoot),
    layerHttpClient
  )
}

type Contained = Layer.Layer<
  Layer.Success<ReturnType<typeof BunHost.layerContainedAt>>,
  never,
  ProcessLedger.ProcessLedger
>

const contained = (root: string | undefined, options?: BunHost.ContainedOptions): Contained => {
  const assets = Assets.stage(root)
  const jj = root === undefined ? BunJj.layerSpawner : BunJj.layerSpawnerAt(root)
  return Layer.mergeAll(
    Confinement.layer(assets),
    platform(assets),
    layerHttpClient,
    Layer.provideMerge(jj, layerSpawner(assets, options))
  ).pipe(
    Layer.provideMerge(ProcessReaper.layer({ ownerPid: options?.ownerPid, system: options?.system }))
  )
}

export const layerContainedAt = (root: string, options?: BunHost.ContainedOptions): Contained =>
  contained(absoluteRoot(root), options)

/** The contained host without a repository root, as `BunHost.layerContained`. */
export const layerContained = (options?: BunHost.ContainedOptions): Contained => contained(undefined, options)
