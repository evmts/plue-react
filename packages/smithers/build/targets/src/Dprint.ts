/**
 * dprint formatting checks.
 *
 * @since 0.1.0
 */

import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Exec from "./Exec.ts"
import * as Input from "./Input.ts"
import * as PackageManager from "./PackageManager.ts"
import * as Target from "./Target.ts"

/**
 * One remote plugin a dprint configuration pins: `<url>@<sha256>`, where the
 * digest is the sha256 of the `.wasm` file the URL serves.
 *
 * @category schemas
 * @since 1.0.0
 */
export const Plugin = Schema.Struct({
  url: Schema.NonEmptyString.check(Schema.isPattern(/^https:\/\/[^@\s]+\.wasm$/)),
  sha256: Schema.NonEmptyString.check(Schema.isPattern(/^[0-9a-f]{64}$/))
})

/**
 * One remote plugin a dprint configuration pins.
 *
 * @category models
 * @since 1.0.0
 */
export type Plugin = typeof Plugin.Type

/**
 * The directory under the build's cache directory that holds each verified
 * plugin as `<sha256>.wasm`.
 *
 * @category constants
 * @since 1.0.0
 */
export const pluginDirectory = "dprint-plugins"

/**
 * Where a run finds a verified plugin: its file under the build's cache
 * directory, written with the cache-directory token the boundary replaces
 * before spawn, so the host path stays out of the key.
 *
 * @category rendering
 * @since 1.0.0
 */
export const pluginPath = (plugin: Plugin): string =>
  `${Exec.cacheDirectoryToken}/${pluginDirectory}/${plugin.sha256}.wasm`

/**
 * Attributes for {@link Dprint}.
 *
 * `cwd` is the workspace-relative directory the tool runs in and defaults to
 * the workspace root. `config` is the dprint configuration file; the tool
 * discovers the files it checks from that configuration, so `sources` exists
 * purely as declared key material for the files a formatting verdict depends
 * on. Config paths resolve from `cwd` unless prefixed with `//`, which anchors
 * them at the workspace root.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Attrs = Schema.Struct({
  packageManager: Schema.optional(PackageManager.PackageManager),
  sources: Schema.Array(Input.Declared),
  deps: Target.DirectDependencies,
  config: Input.File,
  fix: Schema.Boolean,
  /**
   * The plugins the configuration pins, which the run loads from files the
   * build fetched and verified instead of from the network. The planner
   * fills it from `config`; a declaration leaves it out.
   */
  plugins: Schema.optional(Schema.Array(Plugin)),
  cwd: Schema.NonEmptyString.pipe(Schema.withConstructorDefault(Effect.succeed(".")))
})

/**
 * Attributes for {@link Dprint}.
 *
 * @category models
 * @since 0.1.0
 */
export type Attrs = typeof Attrs.Type

/**
 * Checks formatting with `dprint check`, or rewrites it with `dprint fmt`.
 *
 * The plan records one {@link Exec.Exec} run of `dprint` from `cwd` with the
 * declared configuration passed as `--config`, mirroring the repository's
 * package lint scripts (`... && dprint check`). When `plugins` is set, each
 * pinned plugin is passed as its verified file with `--plugins`, so dprint
 * never fetches one itself and runs with no network. Key material contains
 * the source and configuration digests, dependency keys, the fix mode and the
 * pinned plugins. Like {@link EsLint}, the declaration asserts no
 * cacheability of its own: the executor reuses a check-mode result after a
 * confined run proves its reads. Executing the plan requires
 * {@link Exec.ExecLive}.
 *
 * @category targets
 * @since 0.1.0
 */
export const Dprint = Target.make("Dprint", {
  attrs: Attrs,
  workspaceAttrs: ["packageManager"],
  kinds: ["lint"],
  success: Exec.Result,
  error: Exec.ExecError,
  cache: false,
  implementation: (attrs) =>
    Exec.runTool({
      cwd: attrs.cwd,
      // Each confined tool has a fresh home. Keep compiled plugins under
      // the existing writable tool cache, separate from the read-only pins.
      ...(!attrs.fix && attrs.plugins !== undefined && attrs.plugins.length > 0
        ? { env: { DPRINT_CACHE_DIR: `${Exec.cacheDirectoryToken}/tmp/tools/dprint` } }
        : {}),
      argv: PackageManager.exec(attrs.packageManager, [
        "dprint",
        attrs.fix ? "fmt" : "check",
        "--config",
        Input.rootRelative(attrs.cwd, attrs.config.path),
        ...(attrs.plugins === undefined || attrs.plugins.length === 0
          ? []
          : ["--plugins", ...attrs.plugins.map(pluginPath)])
      ])
    })
})
