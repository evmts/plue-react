/**
 * Single-package pnpm builds. Use the normal Install and Shell rules so the
 * workspace still owns tool resolution and the local executor sees every edge.
 *
 * @since 1.0.0
 */

import type * as Attr from "./Attr.ts"
import * as Input from "./Input.ts"
import * as InstallRule from "./Install.ts"
import * as PackageManager from "./PackageManager.ts"
import * as Shell from "./Shell.ts"

/**
 * Install the root package from its checked-in lockfile.
 *
 * @category targets
 * @since 1.0.0
 */
export const Install = () => InstallRule.Install({ lockfilePath: "pnpm-lock.yaml" })

type Data = typeof Attr.Data.Type

/**
 * Run a package script against the installed tree. Include Install in data.
 *
 * @category targets
 * @since 1.0.0
 */
export const Build = (options: {
  readonly script: string
  readonly data: Data
  readonly outDirs: ReadonlyArray<string>
}) =>
  Shell.Build({
    bin: PackageManager.bin,
    args: ["run", options.script],
    data: [...options.data, Input.nodeModules("."), Input.file("package.json"), Input.glob("pnpm-workspace.yaml")],
    outDirs: options.outDirs
  })

/**
 * Produce the npm archive under pack/ without publishing it.
 *
 * @category targets
 * @since 1.0.0
 */
export const Pack = (options: { readonly data: Data }) =>
  Shell.Build({
    bin: PackageManager.bin,
    args: ["pack", "--pack-destination", "pack"],
    data: [
      ...options.data,
      Input.file("package.json"),
      Input.glob("pnpm-workspace.yaml"),
      Input.file(".gitignore"),
      Input.file(".npmignore")
    ],
    outDirs: ["pack"]
  })
