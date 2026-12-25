/**
 * The kernel's `ProcessConfinement` seam over Landlock and seccomp.
 *
 * Today's Linux mechanism is bubblewrap, which must be installed and needs user
 * namespaces. This one needs neither: the keeper restricts its own process and
 * then becomes the command. It is not a drop-in equal. See the probe matrix in
 * the README for what it does and does not hide compared to bubblewrap.
 */
import * as CommandLine from "@smthrs/kernel/CommandLine"
import * as KernelConfinement from "@smthrs/kernel/ProcessConfinement"
import { Effect, Layer, Redacted } from "effect"
import * as PlatformError from "effect/PlatformError"
import * as ChildProcess from "effect/process/ChildProcess"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, isAbsolute, join, relative, resolve } from "node:path"

/** What a dynamically linked program needs before it reads anything of its own. */
const systemReads = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/localtime",
  "/etc/ssl",
  "/etc/hosts",
  "/etc/resolv.conf",
  "/etc/nsswitch.conf",
  "/proc"
]
const devices = ["/dev/null", "/dev/zero", "/dev/full", "/dev/random", "/dev/urandom"]
const searchPath = "/usr/bin:/bin:/usr/sbin:/sbin"
const credentials = [
  ".aws",
  ".ssh",
  ".gnupg",
  ".azure",
  ".kube",
  ".docker",
  ".config/gcloud",
  ".config/gh",
  ".npmrc",
  ".netrc",
  ".git-credentials",
  ".cargo/credentials",
  ".cargo/credentials.toml"
]

const within = (root: string, path: string): boolean => {
  const inside = relative(root, path)
  return inside === "" || (inside !== ".." && !inside.startsWith("../") && !isAbsolute(inside))
}

const refuse = (
  tag: PlatformError.SystemErrorTag,
  command: ChildProcess.StandardCommand,
  description: string
): PlatformError.PlatformError =>
  PlatformError.systemError({
    _tag: tag,
    module: "ProcessConfinement",
    method: "confine",
    pathOrDescriptor: CommandLine.executable(command),
    description
  })

export interface Options {
  /** The native keeper, outside the workspace. */
  readonly keeper: string
  /** Where each command gets its private home and temporary directory. */
  readonly scratch: string
  /**
   * Called with a command's private directory once its scope closes. The
   * default keeps it: this experiment never deletes files.
   */
  readonly retire?: ((directory: string) => void) | undefined
}

export const make = (options: Options): KernelConfinement.Service => {
  let abi: number | undefined
  const supported = () =>
    abi ??= Number(execFileSync(options.keeper, ["probe"], { encoding: "utf8", env: {}, timeout: 5_000 }).trim())
  return KernelConfinement.ProcessConfinement.of({
    confine: (command, profile) =>
      Effect.gen(function*() {
        const env = command.options.env ?? {}
        if (command.args.some(Redacted.isRedacted) || Object.values(env).some(Redacted.isRedacted)) {
          return yield* Effect.fail(refuse(
            "PermissionDenied",
            command,
            "confined command arguments and environment require opaque references for secrets"
          ))
        }
        const landlock = yield* Effect.try({
          try: supported,
          catch: () => refuse("NotFound", command, "the confinement helper did not run. This host refuses to spawn unconfined.")
        })
        if (!(landlock >= 3)) {
          return yield* Effect.fail(refuse(
            "NotFound",
            command,
            `this kernel offers Landlock ABI ${landlock}, and confinement needs 3 or later. This host refuses to spawn unconfined.`
          ))
        }
        // Landlock only adds access. A tree closed again inside a writable one
        // cannot be expressed, so it is refused instead of silently left open.
        if (profile.readOnly.length > 0) {
          return yield* Effect.fail(refuse("PermissionDenied", command, "a read-only tree inside a writable one cannot be enforced"))
        }
        const planned = yield* Effect.try({
          try: () => {
            const root = realpathSync(profile.workspaceRoot)
            const cwd = realpathSync(resolve(root, command.options.cwd ?? "."))
            if (!within(root, cwd)) throw new Error("command directory is outside the workspace")
            const grant = (path: string, create: boolean): ReadonlyArray<string> => {
              const lexical = resolve(root, path)
              if (!within(root, lexical)) throw new Error("a grant is outside the workspace")
              if (create) mkdirSync(lexical, { recursive: true })
              if (!existsSync(lexical)) return []
              if (realpathSync(lexical) !== lexical) throw new Error("a grant is a symbolic link")
              return [lexical]
            }
            const reads = profile.reads.flatMap((path) => grant(path, false))
            const writes = profile.writes.flatMap((path) => grant(path, true))
            for (const name of credentials) {
              const path = join(homedir(), name)
              if (existsSync(path) && [...reads, ...writes].some((open) => within(open, realpathSync(path)))) {
                throw new Error("a grant would open a credential directory, which this mechanism cannot close again")
              }
            }
            const own = mkdtempSync(join(options.scratch, "run-"))
            for (const name of ["home", "tmp", "cache", "config", "data", "state"]) mkdirSync(join(own, name))
            return { root, cwd, reads, writes, own }
          },
          catch: (cause) => refuse("PermissionDenied", command, cause instanceof Error ? cause.message : "could not plan")
        })
        if (options.retire !== undefined) {
          const retire = options.retire
          yield* Effect.addFinalizer(() => Effect.sync(() => retire(planned.own)))
        }
        const environment: Record<string, string> = Object.create(null)
        environment.PATH = searchPath
        for (const [name, value] of Object.entries(env)) {
          if (typeof value === "string") environment[name] = value
          else delete environment[name]
        }
        environment.HOME = join(planned.own, "home")
        for (const name of ["TMPDIR", "TMP", "TEMP"]) environment[name] = join(planned.own, "tmp")
        for (const name of ["cache", "config", "data", "state"]) {
          environment[`XDG_${name.toUpperCase()}_HOME`] = join(planned.own, name)
        }
        const shell = command.options.shell
        const argv = shell === undefined || shell === false
          ? [command.command, ...command.args as ReadonlyArray<string>]
          : [shell === true ? "/bin/sh" : shell, "-c", [command.command, ...command.args as ReadonlyArray<string>].join(" ")]
        // A program outside the runtime paths is opened by itself, never its directory.
        const program = isAbsolute(argv[0]!)
          ? argv[0]!
          : (environment.PATH ?? "").split(delimiter).filter((entry) => isAbsolute(entry))
            .map((entry) => join(entry, argv[0]!)).find((path) => existsSync(path) && statSync(path).isFile())
        const launch = program === undefined || !existsSync(program) ? [] : [realpathSync(program)]
        return ChildProcess.make(options.keeper, [
          "confine",
          `net=${profile.network}`,
          ...systemReads.map((path) => `ro=${path}`),
          ...devices.map((path) => `dev=${path}`),
          ...launch.map((path) => `ro=${path}`),
          ...planned.reads.map((path) => `ro=${path}`),
          ...planned.writes.map((path) => `rw=${path}`),
          `rw=${planned.own}`,
          "--",
          ...argv
        ], { ...command.options, cwd: planned.cwd, shell: false, env: environment, extendEnv: false })
      })
  })
}

export const layer = (options: Options): Layer.Layer<KernelConfinement.ProcessConfinement> =>
  Layer.sync(KernelConfinement.ProcessConfinement, () => make(options))
