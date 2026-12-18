/**
 * Native Node host implementation of `@smthrs/sandbox`'s {@link SfsWorkspace.SfsWorkspace}.
 *
 * Supports:
 * - Real Linux FUSE mounts via `sfsd --local --mode fuse --mount <dir>` (verified against `/proc/self/mountinfo`).
 * - Existing running `sfsd` daemons (e.g. inside Cloud Forks / Hosted CI containers at `--ctl-url` + `--mount-root`).
 * - Real macOS loopback NFSv3 mounts when `sfs doctor --json` reports `nfsUsable: true` (`vfs.generic.usermount=1` or root).
 * - Honest APFS/reflink clone fallback (`COPYFILE_FICLONE` with native copy fallback) on hosts where mounting is denied (such as stock macOS `EACCES`),
 *   always reported with `backend: "clone-fallback"` and `observed: false` (never labeled SFS).
 * - Cautious teardown: verifies mount identity, never recursively deletes a live mount, and quarantines leases whose unmount fails.
 *
 * @since 1.0.0
 */

import { SfsWorkspace } from "@smthrs/sandbox"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"
import { defaultHost, makeWithHost } from "./internal/SfsWorkspace.ts"

/**
 * Configuration for {@link make} / {@link layer}.
 *
 * @category models
 * @since 1.0.0
 */
export interface NodeSfsWorkspaceOptions {
  /** Path to the `sfs` / `sfsd` executable; defaults to `SMTHRS_SFS_BIN` or `sfs` on `PATH`. */
  readonly executable?: string | undefined
  /** Existing control-plane URL (e.g. `http://127.0.0.1:7781`) when attaching to an externally managed `sfsd`. */
  readonly ctlUrl?: string | undefined
  /** Bearer token for the existing daemon's `--ctl-token`. */
  readonly ctlToken?: string | undefined
  /** Existing mountpoint (e.g. `/s`) when attaching to an externally managed `sfsd`. */
  readonly mountRoot?: string | undefined
  /** Base directory for session-scoped daemon caches, overlays, mountpoints, and clone-fallback leases. */
  readonly stateDir?: string | undefined
  /** Maximum blob cache size in bytes for a spawned local daemon (default 2 GiB). */
  readonly cacheMaxBytes?: number | undefined
  /** Default selection mode (`"off" | "auto" | "required" | "shadow"`). */
  readonly defaultMode?: SfsWorkspace.Mode | undefined
  /** Environment used for binary lookup and defaults. */
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined
}

/**
 * Constructs a native Node {@link SfsWorkspace.SfsWorkspaceService} with scoped
 * daemon management, real mount identity checks, honest clone fallback, and
 * quarantine-safe teardown.
 *
 * @category constructors
 * @since 1.0.0
 */
export const make = (
  options: NodeSfsWorkspaceOptions = {}
): Effect.Effect<SfsWorkspace.SfsWorkspaceService, never, Scope.Scope> => makeWithHost(defaultHost, options)

/**
 * Scoped Effect layer supplying {@link SfsWorkspace.SfsWorkspace} on Node hosts.
 *
 * @category layers
 * @since 1.0.0
 */
export const layer = (
  options: NodeSfsWorkspaceOptions = {}
): Layer.Layer<SfsWorkspace.SfsWorkspace> => Layer.effect(SfsWorkspace.SfsWorkspace, make(options))
