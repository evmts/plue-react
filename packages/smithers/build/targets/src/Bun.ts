/**
 * Bun workspace install, script build, test, and archive targets. Use the
 * normal Install and Shell rules so the workspace still owns tool resolution
 * and the local executor sees every edge, including when declared in
 * `.smithers/PACKAGE.ts`.
 *
 * @since 1.0.0
 */

import type * as Attr from "./Attr.ts"
import * as Input from "./Input.ts"
import * as InstallRule from "./Install.ts"
import * as PackageManager from "./PackageManager.ts"
import * as Shell from "./Shell.ts"

type Data = typeof Attr.Data.Type
type Env = typeof Attr.Env.Type
type InheritEnv = typeof Attr.InheritEnv.Type
type Sandbox = typeof Attr.Sandbox.Type

const normalizeCwd = (cwd: string | undefined): string | undefined => {
  if (cwd === undefined) return undefined
  if (cwd.trim() === "") throw new RangeError("Bun target cwd must not be empty")
  const resolved = Input.resolvePath("", cwd).replace(/\/+$/, "")
  return resolved === "" || resolved === "." ? undefined : resolved
}

const manifestsFor = (cwd: string | undefined): ReadonlyArray<Input.Declared> =>
  cwd === undefined
    ? [Input.file("//package.json")]
    : [Input.file("//package.json"), Input.file(`//${cwd}/package.json`)]

/**
 * Install the workspace from its checked-in root `bun.lock`.
 *
 * @category targets
 * @since 1.0.0
 */
export const Install = () => InstallRule.Install({ lockfilePath: "//bun.lock" })

/**
 * Run a Bun package script against the installed tree. Include {@link Install}
 * in `data` or via `.provide(install)`.
 *
 * @category targets
 * @since 1.0.0
 */
export const Build = (options: {
  readonly script: string
  readonly cwd?: string | undefined
  readonly data: Data
  readonly outDirs: ReadonlyArray<string>
  readonly env?: Env | undefined
  readonly inheritEnv?: InheritEnv | undefined
  readonly sandbox?: Sandbox | undefined
}) => {
  const cwd = normalizeCwd(options.cwd)
  return Shell.Build({
    bin: PackageManager.bin,
    args: cwd === undefined ? ["run", options.script] : ["run", "--cwd", cwd, options.script],
    data: [...options.data, Input.nodeModules("//."), ...manifestsFor(cwd), Input.glob("//bunfig.toml")],
    outDirs: options.outDirs,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.inheritEnv === undefined ? {} : { inheritEnv: options.inheritEnv }),
    ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox })
  })
}

/**
 * Run `bun test` against the installed tree. Include {@link Install} in `data`
 * or via `.provide(install)`.
 *
 * @category targets
 * @since 1.0.0
 */
export const Test = (options: {
  readonly cwd?: string | undefined
  readonly files?: ReadonlyArray<string> | undefined
  readonly args?: ReadonlyArray<string> | undefined
  readonly data: Data
  readonly env?: Env | undefined
  readonly inheritEnv?: InheritEnv | undefined
  readonly sandbox?: Sandbox | undefined
}) => {
  const cwd = normalizeCwd(options.cwd)
  return Shell.Test({
    bin: PackageManager.bin,
    args: [
      "test",
      ...(cwd === undefined ? [] : ["--cwd", cwd]),
      ...(options.args ?? []),
      ...(options.files ?? [])
    ],
    data: [...options.data, Input.nodeModules("//."), ...manifestsFor(cwd), Input.glob("//bunfig.toml")],
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.inheritEnv === undefined ? {} : { inheritEnv: options.inheritEnv }),
    ...(options.sandbox === undefined ? {} : { sandbox: options.sandbox })
  })
}

/**
 * Produce the npm archive under `pack/` without publishing it.
 *
 * @category targets
 * @since 1.0.0
 */
export const Pack = (options: {
  readonly cwd?: string | undefined
  readonly data: Data
}) => {
  const cwd = normalizeCwd(options.cwd)
  return Shell.Build({
    bin: PackageManager.bin,
    args: [
      "pm",
      "pack",
      ...(cwd === undefined ? [] : ["--cwd", cwd]),
      "--destination",
      "pack"
    ],
    data: [
      ...options.data,
      ...manifestsFor(cwd),
      Input.glob("//bunfig.toml"),
      Input.file("//.gitignore"),
      Input.file(cwd === undefined ? "//.npmignore" : `//${cwd}/.npmignore`)
    ],
    outDirs: [cwd === undefined ? "pack" : `${cwd}/pack`]
  })
}
