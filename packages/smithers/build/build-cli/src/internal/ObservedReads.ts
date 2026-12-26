/**
 * What a run read, and whether it would read the same again.
 *
 * A shell command can open any file it can reach, so its declared inputs are
 * the most it may depend on, not what it does depend on. A target that asks
 * to be observed runs under a system-call trace. The trace names every path
 * the run looked at: each file it opened or asked about, each directory it
 * listed, each path it probed and found missing. The stored result holds
 * those paths and what was there. A later run is answered from the store
 * when every one of them still holds the same thing, whatever else changed.
 *
 * Three rules keep that answer honest:
 *
 * - A path the run made before it looked at it is the run's own product and
 *   never an input, under whatever name the run moved it to. A path it found
 *   missing and then made matches when it is missing again or still as the
 *   run left it. A path it found and then changed, removed or put something
 *   else at matches only when it is as the run found it: the run read what
 *   was there, so a tree where the path is already as the run left it is not
 *   the tree the run read. The build measures, before a run, the files
 *   earlier runs wrote; a path whose state before the run was not measured
 *   matches nothing until it is. A call that only succeeds where something
 *   is (`rm`, `chmod`, an open to append) found its path as a look does. Any
 *   other path is compared with what the run left there.
 * - A run whose reads cannot all be known stores nothing: it reached a
 *   program or a network the trace does not cover, changed its own view of
 *   the file system, left a trace that cannot be read in full, or read a
 *   path that cannot be read once it is over, as a file too large to hold or
 *   one the build has no right to read.
 * - A file somebody else changed while the run was going stores nothing,
 *   because what the run saw there can no longer be measured.
 *
 * A run can also read what a step it depends on wrote: an install leaves a
 * tree, a build leaves its products. Such a path is recorded with the step it
 * came from. It matches when it still holds what the run read there, or when
 * it is missing and that step is itself answered from the record this run read
 * it under: the step would write it again as it was. So a job whose every
 * step reads what it read before is answered whole, and no step of it runs.
 *
 * One kind of network connection does not stop a result from being stored:
 * that of a package manager told to install exactly what a lockfile pins
 * (`npm ci`, `pnpm install --frozen-lockfile`, `uv sync --locked`), and of the
 * processes it starts. What it fetches is fixed by a file the run read. A
 * program the workspace itself holds is no package manager, whatever its
 * name, and the command an install goes on to run (`uv run --locked pytest`)
 * is no install: its connections are the run's own. For
 * the same reason what such an install writes outside the workspace, its own
 * cache, is no input of the run: it rewrites entries of that cache at every
 * run, and a cache restored from another run would never match.
 *
 * A build tool fetches the same way when a lockfile is there: `cargo test`
 * downloads the crates `Cargo.lock` pins, `go test` the modules `go.sum`
 * pins. Its own connections do not stop a result from being stored when the
 * run read that lockfile and nothing wrote it afterwards: a lockfile the tool
 * made or changed is the sign that it chose a version, and such a run stores
 * nothing. Only the tool's own connections are covered. A test it starts
 * that reaches the network still stores nothing.
 *
 * A run is also given variables of the host whose values differ from one
 * run to the next, such as the commit a CI run is for. No trace shows a
 * process reading its environment: every shell copies all of it when it
 * starts, and so does the call that starts a program. So a record holds a
 * variable's value when the run shows it could have used it: the variable's
 * name is in the command's text, appears in an environment access in a
 * JS/TS input, or occurs in another workspace input that git does not
 * ignore. Its value can also appear in what the run printed, in a
 * file it wrote and left, or in the arguments of a program it started. A
 * record answers a later run only while each of those variables holds the
 * same value.
 *
 * The recorder is `smthrs-observe` where it runs (Linux 5.19 or later, x86_64
 * or aarch64): a seccomp filter hands each file-system call to it, only the
 * calling thread waits, and the call then goes on in the kernel as the run
 * made it. Elsewhere it is `strace` with a seccomp filter, which stops every
 * thread at each file-system call and when it starts and ends. Both refuse
 * `io_uring` to a run, as a container does: the kernel takes a ring's requests
 * from memory the run shares with it, which no recorder reads as the kernel
 * takes it, and a program falls back to calls a trace shows. strace also
 * refuses `pidfd_open`: strace reaps a traced process that ended before its parent
 * can, so a parent that a pidfd told the child ended would find it not ended
 * yet (tokio, and so uv, panics then), and refused one waits for its children
 * as on a kernel without pidfds. A traced run ends when its command
 * ends, and a process the command left running is stopped, as a sandbox
 * stops it.
 *
 * @since 1.0.0
 */

import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import * as NodeFs from "node:fs"
import * as NodeModule from "node:module"
const findPackageJSON = (
  specifier: string | URL,
  base?: string | URL
): string | undefined => NodeModule.findPackageJSON(specifier, base)
import * as NodeOs from "node:os"
import * as NodePath from "node:path"
import * as Environment from "../Environment.ts"
import type { Recorder } from "../Executor.ts"
import * as EnvironmentReads from "./EnvironmentReads.ts"
import * as ObservedManifest from "./ObservedManifest.ts"
import * as ObservedOverlay from "./ObservedOverlay.ts"
import * as RecordedCalls from "./RecordedCalls.ts"
import { byCodeUnit } from "./Text.ts"

/**
 * The format tag of a stored set of records; any other tag is ignored.
 *
 * Records of form 4 held a path the run read and then removed as gone, held
 * nothing of a file it removed, cut short or opened to append without
 * looking first, and matched a path that could not be read whatever it
 * held. Form 5 holds each as the run found it, so a record of form 4 is no
 * record: its step runs once more. Form 7 holds the types of producer entries in a listing and
 * requires transport and bind ownership evidence for local connections.
 * Form 8 includes links and listings from producer-owned directories. Earlier
 * receipts cannot prove equality across different producer records.
 * Form 9 excludes ambiguous installs with conflicting lock switches. Older
 * records may have omitted their network dependencies.
 * Form 10 holds the prior contents of nonexclusive, nontruncating creates.
 * Older records may have missed a descriptor-only read of an untracked file.
 *
 * @category constants
 * @since 1.0.0
 */
export const format = "smthrs-observed-reads/10"

/**
 * Records kept for one declaration. A fresh checkout and a tree a run has
 * already been through read differently, and each keeps its own record.
 *
 * @category constants
 * @since 1.0.0
 */
export const maximumRecords = 4

/**
 * The most paths one record holds: what its run read, the directories it
 * listed and the files steps before it gave it. A run that read more is not
 * stored. A TypeScript build of 64 packages of elizaOS/eliza reads 168,803.
 *
 * @category constants
 * @since 1.0.0
 */
export const maximumPaths = 400_000

/**
 * The paths a record holds, counted against {@link maximumPaths}.
 *
 * @category results
 * @since 1.0.0
 */
export const pathsOf = (record: Record): number =>
  record.reads.length + record.lists.length + (record.links?.length ?? 0) + (record.given?.length ?? 0)

/** Symbolic links one path may pass through before resolving it fails. */
const maximumLinks = 40

/**
 * The longest path one call takes, in bytes: `PATH_MAX` less its closing zero. A run reaches a file by a longer
 * one through a working directory or a descriptor, and no later look can name that file again.
 */
const maximumPath = 4095

/** Whether a path is longer than one call takes. Nearly every path is far shorter: those are not counted. */
const tooLong = (path: string): boolean => path.length * 3 > maximumPath && Buffer.byteLength(path) > maximumPath

/** What the tracer is always started with, before the trace file and the command. */
const tracerFlags: ReadonlyArray<string> = [
  "-f",
  "-qq",
  "-y",
  "-s",
  "8192",
  "--seccomp-bpf",
  "-e",
  "signal=none",
  "-e",
  // Socket options and identity help tell a dual-stack listener from a separate IPv4 endpoint.
  `trace=${RecordedCalls.traced.join(",")},?getsockname,?socket,?setsockopt`,
  "-e",
  "inject=io_uring_setup:error=ENOSYS",
  "-e",
  "inject=pidfd_open:error=ENOSYS"
]

const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`

/**
 * Runs a command under the tracer and ends when the command ends. `$1` is
 * the tracer, `$2` the trace file, `$3` `keep` or `end`, and the rest the
 * command.
 *
 * With `keep` the command runs as a step of a job whose processes live until
 * the job ends: what it leaves running is not killed, the tracer follows it
 * and writes on into the trace file, and the step has ended once the status
 * file is written. The job's keeper reads that file; the job's end ends the
 * tracer with everything it follows.
 *
 * The tracer waits for every process it follows, so a command that leaves
 * one running would hold the run until that process ends. A shell inside the
 * trace writes the command's exit status, and the tracer's process id,
 * beside the trace file the moment the command ends. A watcher then kills
 * any process the tracer still follows a second later: one the tracer let go
 * would keep the tracer's filter and fail every file call. A tracer that has
 * to be killed itself may not have written its last lines, so a line no
 * trace holds is added and the run stores nothing.
 *
 * The watcher is the background job, and the tracer with the command keeps
 * the foreground: a shell makes its background jobs ignore the interrupt and
 * quit signals and gives them no input, and the command would inherit both.
 */
const supervisor = [
  "tracer=$1",
  "out=$2",
  "keep=$3",
  "shift 3",
  "(",
  `  while [ ! -s "$out.status" ]; do sleep 0.1; done`,
  `  if [ "$keep" = keep ]; then exit 0; fi`,
  `  read -r status tracing < "$out.status"`,
  "  rounds=0",
  `  while kill -0 "$tracing" 2>/dev/null; do`,
  "    rounds=$((rounds + 1))",
  `    if [ "$rounds" -gt 10 ]; then`,
  `      for left in $(grep -l -s "^TracerPid:[[:space:]]*$tracing\\$" /proc/[0-9]*/status); do`,
  "        left=${left#/proc/}",
  `        kill -KILL "\${left%/status}" 2>/dev/null`,
  "      done",
  "    fi",
  `    if [ "$rounds" -gt 100 ]; then`,
  // The shell below ends this watcher as soon as the tracer is gone: not before the line is written.
  "      trap '' TERM",
  `      kill -KILL "$tracing" 2>/dev/null`,
  `      echo "the tracer was stopped before it wrote its last lines" >> "$out"`,
  "    fi",
  "    sleep 0.1",
  "  done",
  ") > /dev/null 2>&1 &",
  "watching=$!",
  `"$tracer" ${tracerFlags.map(quoted).join(" ")} -o "$out" -- \\`,
  `  /bin/sh -c '"$@"; status=$?; echo "$status $PPID" > "$0"; exit "$status"' "$out.status" "$@"`,
  "code=$?",
  `kill "$watching" 2>/dev/null`,
  `wait "$watching" 2>/dev/null`,
  `if [ -s "$out.status" ]; then read -r code tracing < "$out.status"; fi`,
  `rm -f "$out.status"`,
  `exit "$code"`
].join("\n")

/**
 * The argv that runs `argv` under the tracer and writes its trace to
 * `traceFile`. It exits as the command exits, and as soon as it does. The
 * command's exit status passes through a file named `traceFile` with
 * `.status` added, which is removed again.
 *
 * @category tracing
 * @since 1.0.0
 */
export const command = (
  tracer: string,
  traceFile: string,
  argv: ReadonlyArray<string>,
  keep = false
): ReadonlyArray<string> => [
  "/bin/sh",
  "-c",
  supervisor,
  "smthrs-observe",
  tracer,
  traceFile,
  keep ? "keep" : "end",
  ...argv
]

/**
 * The argv that runs `argv` under the recorder a host has: `smthrs-observe`
 * when `supervisor` is set, else strace ({@link command}), through `guard`
 * when the host has one: `smthrs-observe --guard`, without which strace lets
 * a call it has no name for go by unseen (`native/observe.c`).
 *
 * @category tracing
 * @since 1.0.0
 */
export const commandFor = (
  observer: { readonly tracer: string; readonly supervisor?: true | undefined; readonly guard?: string | undefined },
  traceFile: string,
  argv: ReadonlyArray<string>,
  keep = false
): ReadonlyArray<string> =>
  observer.supervisor === true
    ? [observer.tracer, ...(keep ? ["--keep"] : []), traceFile, "--", ...argv]
    : command(
      observer.tracer,
      traceFile,
      // Every step, a step of a job that keeps what it leaves running too: strace follows what the step leaves until
      // the job ends, and the guard's filter goes with it.
      observer.guard === undefined ? argv : [observer.guard, "--guard", "--", ...argv],
      keep
    )

/**
 * A host's answer to whether it can observe a run: the recorder's path, and
 * whether it is `smthrs-observe`, or why there is none. `why` says why a
 * host records with strace where `smthrs-observe` is built for it: strace
 * was asked for, the installation holds no `smthrs-observe` for the host,
 * or `smthrs-observe` cannot run here.
 *
 * @category models
 * @since 1.0.0
 */
export type Observer =
  | {
    readonly tracer: string
    readonly supervisor?: true | undefined
    readonly why?: string | undefined
    /** `smthrs-observe`, which strace runs the command through so that it sees every call ({@link commandFor}). */
    readonly guard?: string | undefined
  }
  | { readonly reason: string }

/**
 * What recorded the reads of a run, as its summary names it, from the
 * host's answer: `smthrs-observe`, `strace`, or `none` with the reason.
 *
 * @category tracing
 * @since 1.0.0
 */
export const recorderOf = (observer: Observer): Recorder =>
  "reason" in observer
    ? { name: "none", why: observer.reason }
    : observer.supervisor === true
    ? { name: "smthrs-observe" }
    : observer.why === undefined
    ? { name: "strace" }
    : { name: "strace", why: observer.why }

/**
 * The variable that picks the recorder: `SMTHRS_OBSERVE_WITH=strace` records
 * with strace. Unset, or `smthrs-observe`, a build records with
 * `smthrs-observe` on x86_64 and aarch64 Linux where it runs, and with strace
 * elsewhere.
 *
 * @category constants
 * @since 1.0.0
 */
export const recorderVariable = "SMTHRS_OBSERVE_WITH"

/**
 * Where this package holds `smthrs-observe` for this host, built for Linux on
 * x86_64 and aarch64 (`native/out/linux-<arch>/smthrs-observe`), unless
 * `SMTHRS_OBSERVE_WITH=strace` asks for strace; `undefined` on any other host
 * or where the package holds none. Resolve the installation from `moduleUrl`.
 *
 * @category tracing
 * @since 1.0.0
 */
export const supervisorPath = (
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  environment: { readonly [name: string]: string | undefined } = Environment.ambientEnvironment(),
  moduleUrl = import.meta.url
): string | undefined => {
  if (platform !== "linux" || (arch !== "x64" && arch !== "arm64")) return undefined
  if (environment[recorderVariable] === "strace") return undefined
  // The installed `smthrs` is one file of another package, which has this one installed beside it.
  for (const manifest of [packageOf("@smthrs/build-cli", moduleUrl), packageOf(moduleUrl, moduleUrl)]) {
    if (manifest === undefined) continue
    const path = NodePath.join(NodePath.dirname(manifest), "native", "out", `linux-${arch}`, "smthrs-observe")
    if (NodeFs.existsSync(path)) return path
  }
  return undefined
}

const reapers = new Map<string, string | undefined>()

/**
 * `smthrs-observe`, where it answers `--reap`: the program a step of a CI job
 * runs under when its job has no process namespace to keep what the step
 * leaves running ({@link reaped}). `path` is the one this installation built
 * for the host, whether or not it records (strace may be asked for). It is
 * asked once (`--probe --reap`); `undefined` where there is none, or one
 * built before it could reap.
 *
 * @category tracing
 * @since 1.0.0
 */
export const reaperPath = (
  path?: string,
  moduleUrl?: string
): string | undefined => {
  path ??= supervisorPath(process.platform, process.arch, {}, moduleUrl)
  if (path === undefined) return undefined
  if (!reapers.has(path)) {
    const answered = spawnSync(path, ["--probe", "--reap"], { stdio: "ignore", timeout: 30_000 })
    reapers.set(path, answered.status === 0 ? path : undefined)
  }
  return reapers.get(path)
}

/**
 * `argv` run under `reaper` (`smthrs-observe --reap`), which ends whatever the
 * command leaves running, however it detached, a second after the command has
 * ended: as on a CI runner, where nothing a job started outlives the job. A
 * step whose job keeps its programs in a namespace of their own runs without
 * it. `argv` as it is where there is no reaper.
 *
 * @category tracing
 * @since 1.0.0
 */
export const reaped = (
  argv: readonly [string, ...Array<string>],
  reaper: string | undefined
): readonly [string, ...Array<string>] => reaper === undefined ? argv : [reaper, "--reap", "--", ...argv]

/**
 * Why this host has no `smthrs-observe` to record with though the package
 * builds one for it (Linux on x86_64 and aarch64): `SMTHRS_OBSERVE_WITH=strace`
 * asks for strace, or this installation holds none for the host.
 * `undefined` where the host has one, and on any other host.
 *
 * @category tracing
 * @since 1.0.0
 */
export const unsupervised = (
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  environment: { readonly [name: string]: string | undefined } = Environment.ambientEnvironment(),
  moduleUrl?: string
): string | undefined => {
  if (platform !== "linux" || (arch !== "x64" && arch !== "arm64")) return undefined
  if (environment[recorderVariable] === "strace") return `${recorderVariable}=strace asks for strace`
  return supervisorPath(platform, arch, environment, moduleUrl) === undefined
    ? `this installation of @smthrs/build-cli holds no smthrs-observe for linux-${arch}`
    : undefined
}

/** The package.json a module specifier or URL belongs to, as Node resolves it from the given module. */
const packageOf = (specifier: string, moduleUrl: string): string | undefined => {
  try {
    return findPackageJSON(specifier, moduleUrl)
  } catch {
    return undefined
  }
}

let identity: string | undefined

/**
 * What records the reads of an observed run on this host, as part of its
 * key: the digest of `smthrs-observe` where the package holds one, else
 * `strace`. Another recorder is another tool, so its records are kept apart.
 *
 * @category tracing
 * @since 1.0.0
 */
export const recorder = (): string => {
  if (identity !== undefined) return identity
  const path = supervisorPath()
  identity = path === undefined
    ? "strace"
    : `smthrs-observe:${createHash("sha256").update(NodeFs.readFileSync(path)).digest("hex")}`
  return identity
}

/**
 * What an observed step's key holds of its recorder: nothing for strace, so
 * the records strace made keep their keys, and the digest of
 * `smthrs-observe` where it records. Another recorder is another tool, and a
 * record it made is kept apart.
 *
 * @category tracing
 * @since 1.0.0
 */
export const recorderKey = (): { readonly recorder?: string } => {
  const used = recorder()
  return used === "strace" ? {} : { recorder: used }
}

/**
 * Finds the tracer on a host and proves it can trace a process here. A
 * container may forbid tracing, and an old tracer lacks the filter. Where
 * strace records though `smthrs-observe` is built for the host, the answer
 * says why: the first line `smthrs-observe --probe` printed when it refused,
 * or `host.unsupervised` when there is none to probe. When nothing can
 * record, that leads the reason.
 *
 * @category tracing
 * @since 1.0.0
 */
export const observer = (host: {
  readonly platform: NodeJS.Platform
  readonly executable: (name: string) => string | undefined
  /** `smthrs-observe`, when the host has one ({@link supervisorPath}). */
  readonly supervisor?: string | undefined
  /** Why the host has none though one is built for it ({@link unsupervised}). */
  readonly unsupervised?: string | undefined
  /** `smthrs-observe` to run a command strace records through; the one this package holds, unless given. */
  readonly guard?: string | undefined
}): Observer => {
  if (host.platform !== "linux") return { reason: `reads cannot be observed on ${host.platform}` }
  // The kernel must give a listener that waits for the supervisor without being cut short by a signal (5.19), and
  // let it copy a descriptor of the process it watches (a container refuses that without CAP_SYS_PTRACE). Where it
  // cannot run, it says why, and that leads the reason when strace cannot record either.
  let why = host.unsupervised
  // It is asked with `--keep`, as a step whose job keeps what it leaves running asks it: one built before it could
  // follow such a program refuses the pair, and strace records instead of a recorder that would stop every such step.
  if (host.supervisor !== undefined) {
    const supervised = spawnSync(host.supervisor, ["--probe", "--keep"], { encoding: "utf8", timeout: 30_000 })
    if (supervised.status === 0) return { tracer: host.supervisor, supervisor: true }
    const plain = spawnSync(host.supervisor, ["--probe"], { encoding: "utf8", timeout: 30_000 })
    const said = (plain.stderr ?? "").trim().split("\n")[0]!
    why = plain.status === 0
      ? "smthrs-observe was built before it could follow a program a step leaves running: build it again"
      : said === ""
      ? "smthrs-observe cannot run here"
      : said
  }
  const refused = why === undefined ? "" : `${why}, and `
  const tracer = host.executable("strace")
  if (tracer === undefined) return { reason: `${refused}strace is not installed` }
  // strace sees every call only through the guard: a host that refuses it cannot record exactly with strace.
  const guard = "guard" in host
    ? host.guard
    : supervisorPath(process.platform, process.arch, { [recorderVariable]: "smthrs-observe" })
  const guarded = guard === undefined ? [] : [guard, "--guard", "--"]
  const probe = spawnSync(tracer, [...tracerFlags, "-o", "/dev/null", "--", ...guarded, tracer, "-V"], {
    encoding: "utf8",
    timeout: 30_000
  })
  if (probe.status === 0) {
    return { tracer, ...(why === undefined ? {} : { why }), ...(guard === undefined ? {} : { guard }) }
  }
  // A tracer that could not be started at all said nothing.
  const said = (probe.stderr ?? "").trim().split("\n")[0]!
  // strace that runs, with a guard that does not, would record less than a run reads.
  if (
    guard !== undefined &&
    spawnSync(tracer, [...tracerFlags, "-o", "/dev/null", "--", tracer, "-V"], { timeout: 30_000 }).status === 0
  ) {
    return { reason: `${refused}strace cannot see every call here without smthrs-observe --guard: ${said}` }
  }
  return { reason: `${refused}strace cannot trace a process on this host${said === "" ? "" : `: ${said}`}` }
}

/**
 * What a trace says a run did, by path. Every path is absolute, written as
 * the run wrote it against its working directory. Each map holds the line of
 * the trace where the path first appears that way.
 *
 * @category models
 * @since 1.0.0
 */
export interface Trace {
  /** Paths the run looked at and found, or whose answer the trace does not hold. */
  readonly found: ReadonlyMap<string, number>
  /**
   * Paths the run looked at without following a link at their end (`lstat`, `readlink`, `AT_SYMLINK_NOFOLLOW`): it
   * read the name, a link's target text with it, and nothing the link leads to.
   */
  readonly unfollowed?: ReadonlyMap<string, number> | undefined
  /** Paths whose file status (`stat`, `newfstatat`, `statx` following links) succeeded, so mode/nlink may matter. */
  readonly stated?: ReadonlySet<string> | undefined
  /** Paths whose file status without following a trailing link (`lstat`, `AT_SYMLINK_NOFOLLOW`) succeeded. */
  readonly statedUnfollowed?: ReadonlySet<string> | undefined
  /** Paths the run looked at and found missing. */
  readonly missing: ReadonlyMap<string, number>
  /** Directories the run listed. */
  readonly listed: ReadonlyMap<string, number>
  /** Names the run made: a directory, a link, a file that had to be new, the new name of a moved file. */
  readonly made: ReadonlyMap<string, number>
  /** Files the run emptied before it wrote them, through any link in the path. */
  readonly emptied: ReadonlyMap<string, number>
  /** Names made by calls that require absence, by their first successful call. */
  readonly exclusive?: ReadonlyMap<string, number> | undefined
  /** Names first seen during or after an open that could have created them. */
  readonly possiblyCreated?: ReadonlySet<string> | undefined
  /** Targets that had to exist for a successful truncation without O_CREAT. */
  readonly required?: ReadonlyMap<string, number> | undefined
  /** Paths of links created or moved into place and later removed or overwritten. */
  readonly transientLinks?: ReadonlySet<string> | undefined
  /** Names involved in moving a pre-existing tree. Its descendants cannot be recovered from the final layout. */
  readonly renamed?: ReadonlySet<string> | undefined
  /** Paths the run changed in place, removed or moved away. */
  readonly changed: ReadonlySet<string>
  /** Paths whose non-measured metadata (timestamps, owner, xattrs, hard-link count) the run changed. */
  readonly meta?: ReadonlySet<string> | undefined
  /** Programs the run started. */
  readonly started: ReadonlyMap<string, number>
  /** Paths the run removed or moved away. */
  readonly removed: ReadonlySet<string>
  /**
   * Names the run took away with a call that removes a name that is no directory (`unlink`), having neither
   * looked at them nor written them before: all it learned of each is that such a name was there.
   */
  readonly unlinked?: ReadonlySet<string> | undefined
  /** Directories successfully removed without first observing their entries. */
  readonly removedEmpty?: ReadonlySet<string> | undefined
  /** Paths written by a package manager installing what a lockfile pins, or by a process it started. */
  readonly fetched: ReadonlySet<string>
  /** Why what the run read cannot all be known, when it cannot. */
  readonly refusals: ReadonlyArray<string>
  /**
   * Of those, the ones that say the run reached outside itself: the network,
   * or a program it did not start. Such a run stores nothing however it is
   * read, so the next runs of its declaration need no trace.
   */
  readonly outside?: ReadonlyArray<string> | undefined
  /**
   * Paths a run named through a directory descriptor of a process (`/proc/self/fd/3/x`), each with the file the
   * call's own answer says it opened: the two are the same file only when the trace placed the descriptor right.
   */
  readonly reached?: ReadonlyArray<readonly [path: string, named: string, opened: string]> | undefined
  /** Ordinary path opens for which strace named the result. */
  readonly openedPaths?: ReadonlyArray<readonly [path: string, named: string, opened: string]> | undefined
  /** Files a run opened with `openat2` and `RESOLVE_*` flags, in the order the calls began: see {@link Walk}. */
  readonly walks?: ReadonlyArray<Walk> | undefined
  /**
   * Pairs of names a `renameat2` with `RENAME_EXCHANGE` swapped. Two files are followed exactly; two directories
   * are not: a file read below one afterwards held what was below the other.
   */
  readonly exchanged?: ReadonlyArray<readonly [string, string]> | undefined
  /** The programs `smthrs-observe` saw the run start whose file asks for rights the run did not have. */
  readonly rights?: ReadonlyArray<string> | undefined
  /**
   * The Unix sockets and IP endpoints (family, port and address) the run
   * listened on. A program the run left running may still listen on them.
   */
  readonly bound?: ReadonlySet<string> | undefined
  /**
   * The directories the run made where nothing was that are still the ones it made: nothing it removed, moved
   * away or moved something onto. Such a directory held nothing when it was made, so what is in it the run put
   * there.
   */
  readonly built?: ReadonlySet<string> | undefined
  /**
   * The names the run made as a file or a directory, where nothing was or in a directory in `built`, and that are
   * still those: not a link, not the new name of something moved, not taken away since. One in a directory in
   * `built` is the run's own, and leads nowhere else.
   */
  readonly plainMade?: ReadonlySet<string> | undefined
  /** How many times `smthrs-observe` stopped a thread of the run for a signal; absent when none did. */
  readonly signalStops?: number | undefined
  /** The run asked for an io_uring, which no recorded run gets: a step that cannot do without one fails recorded. */
  readonly ringAsked?: true | undefined
}

/**
 * Why a step that asked for an io_uring failed recorded and passed plain: what its line says after "failed while
 * its reads were recorded".
 *
 * @category tracing
 * @since 1.0.0
 */
export const ringRefused = "where it asked for io_uring, which a recorded step does not get"

/**
 * The signal stops of a recorded run from which the build says so: each is a round trip to the recorder, and a
 * timer that fires every few tens of microseconds makes a recorded step many times slower than unrecorded.
 *
 * @category tracing
 * @since 1.0.0
 */
export const notedSignalStops = 10_000

/**
 * A path a run opened with `openat2` and `RESOLVE_*` flags. The kernel walks
 * such a path by other rules than an open's (`RESOLVE_IN_ROOT` keeps it inside
 * the directory it starts from), so no path an open names can stand for it:
 * {@link observe} walks it again by those rules, notes each directory and link
 * on the way, and holds where the walk ended against `opened`.
 *
 * @category tracing
 * @since 1.0.0
 */
export interface Walk {
  /** The line the call began on. */
  readonly at: number
  /** The directory the walk starts from: the descriptor's, or the working directory. */
  readonly start: string
  /** The path as the call named it. */
  readonly path: string
  /** The call's `RESOLVE_*` flags. */
  readonly resolve: ReadonlyArray<string>
  /** Whether a link at the end of the path is followed (no `O_NOFOLLOW`). */
  readonly follow: boolean
  /** Whether the call reads the file the path ends at, and not only writes it. */
  readonly reads: boolean
  /** Existence reported by a failed open, including one made only to write. */
  readonly existence?: "found" | "missing"
  /** The file the call's answer says it opened, as the kernel names its descriptor; `undefined` when it failed. */
  readonly opened: string | undefined
}

/**
 * Why a run stores nothing when it reached a file in a way the recorder does
 * not follow exactly: `form` names the call, and the flag or form of it.
 *
 * @category tracing
 * @since 1.0.0
 */
export const cannotFollow: (form: string) => string = RecordedCalls.cannotFollow

/** The flags of `openat2`, which are in its `how`, as a row of the table: those of an open. */
const opening: RecordedCalls.Call = { name: "openat2", kind: "open", follows: RecordedCalls.openFlags }

/** The `RESOLVE_*` flags of `openat2`, as a row of the table. */
const resolving: RecordedCalls.Call = { name: "openat2", kind: "open", follows: RecordedCalls.resolveFlags }

/** Decodes a quoted string as the tracer prints it; `undefined` when it is cut short or malformed. */
const unquote = (text: string): string | undefined => {
  if (!text.startsWith("\"") || !text.endsWith("\"") || text.length < 2) return undefined
  const body = text.slice(1, -1)
  // The tracer escapes every byte that is not printable ASCII, so a string with no escape is itself. Nearly every
  // path of a trace is one, and a trace holds hundreds of thousands.
  if (!body.includes("\\")) return body.isWellFormed() ? body : undefined
  const bytes: Array<number> = []
  for (let index = 0; index < body.length; index += 1) {
    const code = body.charCodeAt(index)
    if (code !== backslash) {
      if (code < 0x80) bytes.push(code)
      else {
        const point = body.codePointAt(index)!
        if (point >= 0xd800 && point <= 0xdfff) return undefined
        for (const byte of Buffer.from(String.fromCodePoint(point), "utf8")) bytes.push(byte)
        if (point > 0xffff) index += 1
      }
      continue
    }
    index += 1
    const next = body[index]
    const simple = next === undefined ? undefined : escapes[next]
    if (simple !== undefined) {
      bytes.push(simple)
      continue
    }
    if (next === "x" && hexDigits.test(body.slice(index + 1, index + 3))) {
      bytes.push(Number.parseInt(body.slice(index + 1, index + 3), 16))
      index += 2
      continue
    }
    let end = index
    while (end < index + 3 && end < body.length && isOctal(body.charCodeAt(end))) end += 1
    if (end === index) return undefined
    bytes.push(Number.parseInt(body.slice(index, end), 8) & 0xff)
    index = end - 1
  }
  return Buffer.from(bytes).toString("utf8")
}

const backslash = 0x5c
const hexDigits = /^[0-9a-fA-F]{2}$/
const isOctal = (code: number): boolean => code >= 0x30 && code <= 0x37

const escapes: { readonly [character: string]: number } = {
  "\"": 0x22,
  "\\": 0x5c,
  "n": 0x0a,
  "t": 0x09,
  "r": 0x0d,
  "v": 0x0b,
  "f": 0x0c,
  "a": 0x07,
  "b": 0x08,
  "e": 0x1b
}

const space = /\s/

/**
 * Where the string that starts before `from` ends: the first quote no backslash escapes, or the text's end. Each
 * backslash escapes the character after it, so a quote after a run of backslashes is escaped when the run is odd.
 */
const stringEnd = (text: string, from: number): number => {
  for (let index = from;;) {
    const quote = text.indexOf("\"", index)
    if (quote === -1) return text.length
    let before = quote
    while (before > from && text.charCodeAt(before - 1) === backslash) before -= 1
    if ((quote - before) % 2 === 0) return quote
    index = quote + 1
  }
}

/** A descriptor ends before the next argument. strace can mark deletion inside or after the brackets. */
const descriptorEnd = (text: string, from: number): number => {
  for (let index = from;;) {
    const close = text.indexOf(">", index)
    if (close === -1) return text.length
    const end = text.startsWith("(deleted)", close + 1) ? close + 1 + "(deleted)".length : close + 1
    if (end === text.length) return end - 1
    if (text.charCodeAt(end) === comma && end + 1 < text.length && space.test(text[end + 1]!)) return end - 1
    index = close + 1
  }
}

const comma = 0x2c

/**
 * Splits a call's arguments at the commas that are not inside a string, a structure or a descriptor's path. A trace
 * holds millions of calls, nearly every one with a path in a string: the strings and paths are crossed at once.
 *
 * @category recording
 * @since 1.0.0
 */
export const split = (text: string): ReadonlyArray<string> => {
  const parts: Array<string> = []
  let depth = 0
  let start = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 0x22) index = stringEnd(text, index + 1)
    else if (code === 0x3c && depth === 0 && /^(?:\d+|AT_FDCWD)$/.test(text.slice(start, index).trim())) {
      // A descriptor's path ends at the `>` that closes the argument: the last character, or the one before a
      // comma and a space.
      index = descriptorEnd(text, index + 1)
    } else if (code === 0x7b || code === 0x5b || code === 0x28) depth += 1
    else if (code === 0x7d || code === 0x5d || code === 0x29) depth -= 1
    else if (code === comma && depth === 0) {
      parts.push(text.slice(start, index).trim())
      start = index + 1
    }
  }
  const last = text.slice(start).trim()
  if (last !== "" || parts.length > 0) parts.push(last)
  return parts
}

/**
 * The path a descriptor argument names (`3</tmp/x>`), or `undefined` when the tracer printed none. The tracer escapes
 * it as it does a quoted string, and `<` and `>` too: `</tmp/a\nb\74c\76>` is the directory `a`, newline, `b<c>`.
 */
const descriptorPath = (argument: string, keepDeleted = false): string | undefined => {
  const match = /^(?:\d+|AT_FDCWD)<(.*)>(\(deleted\))?$/s.exec(argument)
  if (match === null) return undefined
  const raw = match[1]!
  // Nearly every path holds no escape, and is itself.
  const path = raw.includes("\\") ? unquote(`"${raw}"`) : raw
  if (path?.startsWith("/") !== true) return undefined
  if (match[2] !== undefined) return keepDeleted ? `${path} (deleted)` : path
  return keepDeleted ? path : path.replace(/ \(deleted\)$/, "")
}

/** The words of a command line a tracer printed as `["npm", "ci"]`; `undefined` when it is cut short. */
const wordsOf = (text: string | undefined): ReadonlyArray<string> | undefined => {
  if (text === undefined || !text.startsWith("[") || !text.endsWith("]")) return undefined
  const words: Array<string> = []
  for (const part of split(text.slice(1, -1))) {
    const word = unquote(part)
    if (word === undefined) return undefined
    words.push(word)
  }
  return words
}

/** Programs that run the program their arguments name: `node /usr/lib/node_modules/npm/bin/npm-cli.js ci`. */
const runners = /^(?:env|node|nodejs|corepack|python[0-9.]*)$/

/** Non-evaluating Node runtime flags that may precede an installed package manager entrypoint. */
const nodeRunnerPlainFlags = new Set([
  "--no-warnings",
  "--no-deprecation",
  "--throw-deprecation",
  "--trace-deprecation",
  "--trace-warnings",
  "--openssl-legacy-provider",
  "--preserve-symlinks",
  "--preserve-symlinks-main",
  "--enable-source-maps",
  "--experimental-strip-types",
  "--no-experimental-strip-types",
  "--experimental-vm-modules"
])

const nodeRunnerValuedFlags = new Set([
  "--max-old-space-size",
  "--max-semi-space-size",
  "--disable-warning",
  "--dns-result-order",
  "--unhandled-rejections",
  "--title",
  "--conditions",
  "-C"
])

const versionedYarn = /^yarn-\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/

const normalizeManagerName = (requested: string | undefined): Manager | undefined => {
  if (requested === undefined) return undefined
  if (requested === "yarnpkg" || versionedYarn.test(requested)) return "yarn"
  if (requested === "pip3") return "pip"
  return managers.get(requested)?.name
}

/**
 * The names of a command line's words as a tool is known by them (`npm` for `npm-cli.js`), and where the program
 * is among them: past each program that runs the program its arguments name.
 */
const programOf = (
  argv: ReadonlyArray<string>
): { readonly names: ReadonlyArray<string>; readonly at: number; readonly checked: ReadonlyArray<number> } => {
  const names = argv.map((word) =>
    word.slice(word.lastIndexOf("/") + 1).replace(/\.(?:[cm]?js|exe)$/, "").replace(/-cli$/, "")
  )
  const checked: Array<number> = argv.length > 0 ? [0] : []
  let at = 0
  while (at < names.length - 1 && runners.test(names[at]!)) {
    const runner = names[at]!
    if (runner === "node" || runner === "nodejs") {
      let next = at + 1
      while (next < argv.length - 1 && argv[next]!.startsWith("-")) {
        const word = argv[next]!
        const equals = word.indexOf("=")
        const flag = equals < 0 ? word : word.slice(0, equals)
        if (nodeRunnerPlainFlags.has(word)) {
          next += 1
        } else if (nodeRunnerValuedFlags.has(flag)) {
          if (equals < 0) {
            if (next + 1 >= argv.length - 1 || argv[next + 1]!.startsWith("-")) break
            next += 2
          } else {
            next += 1
          }
        } else break
      }
      at = next
      checked.push(at)
      continue
    }
    if (names[at + 1] === "-m") {
      checked.push(at + 1)
      at += 2
      if (at < argv.length) checked.push(at)
      continue
    }
    at += 1
    checked.push(at)
  }
  return { names, at, checked }
}

/**
 * The files a tool keeps for its own bookkeeping under any of its commands, by the tool's name.
 *
 * pnpm 11.20 to 11.25 notes in `node_modules/.pnpm-workspace-state-v1.json` when it last checked that
 * `node_modules` matches the lockfile and the manifests, with the settings it checked under. Before a script runs
 * it reads the note only to skip that check when no manifest, lockfile, patch or pnpmfile changed since; a script
 * that has to install first writes the note again with the time. The rest of the note is a copy of what pnpm reads
 * from those files, which the script reads too, so no script's result depends on the note. Counted, it would run
 * the step after such a script again at every commit, for the new time alone.
 */
const notes: ReadonlyMap<string, RegExp> = new Map([
  ["pnpm", /\/node_modules\/\.pnpm-workspace-state-v1\.json$/]
])

/**
 * The paths a tool reads for its own bookkeeping under any of its commands
 * (`node_modules/.pnpm-workspace-state-v1.json` for `pnpm`), or `undefined`
 * for a program that keeps none. As with the paths of {@link lockedBuild},
 * what the tool itself reads there is no input of the run; a program it
 * starts that reads them did read them.
 *
 * @category tracing
 * @since 1.0.0
 */
export const bookkeeping = (argv: ReadonlyArray<string>, workspace?: string, program?: string): RegExp | undefined => {
  const { at, checked, names } = programOf(argv)
  const name = names[at]
  return name !== undefined && verifiedProgram(argv, names, at, workspace, program, checked)
    ? notes.get(name)
    : undefined
}

/**
 * The flags a package manager takes before its command: those that take the next word as their value, and those
 * that take none. A word after a flag is the command only when the flag is known to take no value: `ci` in
 * `pnpm --filter ci test` is a package's name. A flag that is in neither list leaves the command unknown.
 */
interface Flags {
  readonly valued: ReadonlySet<string>
  readonly plain: ReadonlySet<string>
}

const flagsOf = (valued: string, plain: string): Flags => ({
  valued: new Set(valued.split(" ")),
  plain: new Set(plain.split(" "))
})

const supportedManagers = [
  [
    "npm",
    flagsOf(
      "--prefix -C -w --workspace --loglevel --userconfig --globalconfig --cache --registry --tag --otp --scope " +
        "--include --omit --logs-dir --logs-max --script-shell --cpu --os --libc --maxsockets --fetch-retries " +
        "--fetch-retry-mintimeout --fetch-retry-maxtimeout --fetch-timeout --proxy --https-proxy --noproxy " +
        "--cafile --install-strategy",
      "--silent -s --quiet -q --verbose -d -dd -ddd --no-audit --audit --no-fund --fund --ignore-scripts --offline " +
        "--prefer-offline --no-prefer-offline --prefer-online --no-progress --progress --force -f --yes -y " +
        "--legacy-peer-deps --strict-peer-deps -ws --workspaces --no-workspaces --include-workspace-root " +
        "--no-include-workspace-root --production --no-optional --foreground-scripts --no-update-notifier " +
        "--update-notifier --no-color --color --no-save --engine-strict --no-engine-strict --no-bin-links " +
        "--bin-links --strict-ssl --no-strict-ssl --install-links --no-install-links"
    )
  ],
  [
    "pnpm",
    flagsOf(
      "--filter -F --filter-prod -C --dir --store-dir --virtual-store-dir --reporter --loglevel --config " +
        "--registry --workspace-concurrency --child-concurrency --network-concurrency --lockfile-dir " +
        "--modules-dir --test-pattern --changed-files-ignore-pattern --fetch-retries --fetch-timeout " +
        "--public-hoist-pattern --hoist-pattern",
      "-r --recursive -w --workspace-root --silent -s --verbose --frozen-lockfile --prefer-frozen-lockfile " +
        "--prefer-offline --offline --ignore-scripts --no-color --color --stream --aggregate-output --prod -P " +
        "--dev -D --no-optional --force --ignore-workspace --include-workspace-root --use-stderr --bail --no-bail " +
        "--parallel --yes -y --strict-peer-dependencies --no-strict-peer-dependencies --shamefully-hoist " +
        "--no-shamefully-hoist --ignore-pnpmfile --ignore-workspace-root-check --verify-store-integrity " +
        "--no-verify-store-integrity --hoist --no-hoist"
    )
  ],
  [
    "bun",
    flagsOf(
      "--cwd --config -c --filter --registry --cache-dir --backend --concurrent-scripts " +
        "--network-concurrency --env-file --elide-lines --cafile --linker --omit --cpu --os",
      "--frozen-lockfile --silent --verbose --no-progress --no-summary --ignore-scripts --production -p " +
        "--dry-run --force -f --no-cache --no-save --no-verify --yarn -y --global -g --bun -b --trust --exact " +
        "--no-optional --optional --peer --no-peer --dev --no-dev"
    )
  ],
  [
    "yarn",
    flagsOf(
      "--cwd --modules-folder --cache-folder --registry --mutex --network-concurrency --network-timeout " +
        "--use-yarnrc --global-folder --preferred-cache-folder --link-folder --mode --https-proxy --proxy",
      "--frozen-lockfile --immutable --immutable-cache --check-cache --inline-builds --no-inline-builds " +
        "--skip-builds --silent -s --verbose --non-interactive --prefer-offline --offline --ignore-scripts " +
        "--ignore-engines --ignore-platform --ignore-optional --no-progress --production --prod --check-files " +
        "--force --json --no-bin-links --flat --har --no-default-rc --skip-integrity-check " +
        "--no-node-version-check --focus"
    )
  ],
  [
    "vp",
    flagsOf(
      "--filter -F --filter-prod -C --dir --cwd --store-dir --virtual-store-dir --reporter --loglevel --config " +
        "--registry --workspace-concurrency --child-concurrency --network-concurrency --lockfile-dir " +
        "--modules-dir --fetch-retries --fetch-timeout --cache-dir --cache --prefix",
      "-r --recursive -w --workspace-root --silent -s --verbose --frozen-lockfile --prefer-frozen-lockfile " +
        "--immutable --prefer-offline --offline --ignore-scripts --no-color --color --stream --aggregate-output " +
        "--prod -P --production --dev -D --no-optional --force --ignore-workspace --include-workspace-root " +
        "--use-stderr --bail --no-bail --parallel --yes -y --strict-peer-dependencies " +
        "--no-strict-peer-dependencies --shamefully-hoist --no-shamefully-hoist --ignore-pnpmfile " +
        "--ignore-workspace-root-check --verify-store-integrity --no-verify-store-integrity --hoist --no-hoist"
    )
  ],
  [
    "uv",
    flagsOf(
      "--directory --project --config-file --cache-dir --color --python -p --allow-insecure-host " +
        "--python-preference",
      "--quiet -q --verbose -v --no-cache -n --offline --no-progress --no-config --native-tls " +
        "--no-python-downloads --managed-python --no-managed-python"
    )
  ],
  [
    "pip",
    flagsOf(
      "--python --log --proxy --retries --timeout --exists-action --trusted-host --cert --client-cert " +
        "--cache-dir --keyring-provider --use-feature --use-deprecated --resume-retries",
      "--isolated --require-virtualenv --debug -v -vv -vvv --verbose -q -qq -qqq --quiet --no-input " +
        "--no-cache-dir --disable-pip-version-check --no-color --no-python-version-warning"
    )
  ],
  ["go", flagsOf("-C", "")],
  ["cargo", flagsOf("--color --config -Z -C", "--locked --frozen --offline -q --quiet -v -vv --verbose")],
  ["deno", flagsOf("", "-q --quiet")]
] as const

type Manager = (typeof supportedManagers)[number][0]
const managers = new Map<string, { readonly name: Manager; readonly flags: Flags }>(
  supportedManagers.map(([name, flags]) => [name, { name, flags }])
)

// Options recognized only after the install command.
const installOptions: { readonly [K in Manager]?: Flags } = {
  uv: flagsOf(
    "--group --extra --package --no-group",
    "--locked --frozen --no-default-groups --all-groups --all-extras --no-dev"
  ),
  pip: flagsOf("-r --requirement -c --constraint --index-url --extra-index-url", "--require-hashes --no-deps"),
  cargo: flagsOf("--manifest-path --target", ""),
  deno: flagsOf("--config -c --lock", "--frozen")
}

/** Consume only known options, collecting bare switches separately from their values.
 * Before the verb, stop at the verb. After it, stop at the first operand, which may
 * start another program (`uv run --locked pytest`).
 */
const commandOf = (
  flags: Flags,
  rest: ReadonlyArray<string>,
  start = 0,
  extra?: Flags
): {
  readonly at: number
  readonly switches: ReadonlySet<string>
  readonly disabled: ReadonlySet<string>
  readonly directories: ReadonlyArray<string>
} | undefined => {
  const switches = new Set<string>()
  const disabled = new Set<string>()
  const directories: Array<string> = []
  let at = start
  for (; at < rest.length; at += 1) {
    const word = rest[at]!
    if (!word.startsWith("-")) break
    const equals = word.indexOf("=")
    const name = equals < 0 ? word : word.slice(0, equals)
    if (flags.valued.has(name) || extra?.valued.has(name)) {
      let value: string | undefined
      if (equals < 0) {
        value = rest[++at]
        if (value === undefined || value.startsWith("-")) return undefined
      } else {
        value = word.slice(equals + 1)
      }
      if (
        (name === "--dir" || name === "-C" || name === "--cwd" || name === "--lockfile-dir" || name === "--prefix") &&
        value !== ""
      ) {
        directories.push(value)
      }
    } else if (flags.plain.has(word) || extra?.plain.has(word)) {
      switches.add(word)
    } else if (equals > 0 && (flags.plain.has(name) || extra?.plain.has(name))) {
      const value = word.slice(equals + 1)
      if (value === "true") switches.add(name)
      else if (value === "false") disabled.add(name)
      else return undefined
    } else return undefined
  }
  return { at, switches, disabled, directories }
}

/** A path in a tree of installed packages: a package manager a lockfile put there is the package manager. */
const installedTool = /(?:^|\/)node_modules\//

/**
 * Whether a program named by a path is one the workspace did not write: `node scripts/npm.js ci` and a
 * repository's own `bin/uv` are the repository's programs under a package manager's name. A name with no slash is
 * found on the search path; a path is trusted where it is absolute and outside `workspace`, or in a tree of
 * installed packages.
 */
const notOfWorkspace = (path: string, workspace: string | undefined, searched = true): boolean =>
  (searched && !path.includes("/")) || installedTool.test(NodePath.posix.normalize(path)) ||
  (path.startsWith("/") && (workspace === undefined || !under(NodePath.posix.normalize(path), workspace)))

/** Every wrapper and the manager must be installed tools, including the executable actually started. */
const verifiedProgram = (
  argv: ReadonlyArray<string>,
  names: ReadonlyArray<string>,
  at: number,
  workspace?: string,
  program?: string,
  checked?: ReadonlyArray<number>
): boolean => {
  const indices = checked ?? Array.from({ length: at + 1 }, (_, index) => index)
  for (let pos = 0; pos < indices.length; pos++) {
    const i = indices[pos]!
    const prev = pos === 0 ? undefined : indices[pos - 1]!
    const searched = i === 0 || (prev !== undefined && (names[prev] === "env" || names[prev] === "corepack"))
    if (!notOfWorkspace(argv[i]!, workspace, searched)) return false
  }
  return program === undefined || (notOfWorkspace(program, workspace) &&
    NodePath.posix.basename(program) === NodePath.posix.basename(argv[0]!))
}

/**
 * How a command line is a package manager told to install exactly what a lockfile pins: `install` for one that
 * only installs, `run` for one that installs and then runs a command it was given (`uv run --locked`), and
 * `undefined` for any other.
 */
const lockedKind = (
  argv: ReadonlyArray<string>,
  workspace: string | undefined,
  program: string | undefined
): "install" | "run" | undefined => {
  const { at, checked, names } = programOf(argv)
  const normalized = normalizeManagerName(names[at])
  const manager = normalized === undefined ? undefined : managers.get(normalized)
  if (manager === undefined) return undefined
  const { name, flags } = manager
  if (!verifiedProgram(argv, names, at, workspace, program, checked)) return undefined
  // cargo takes a toolchain before anything else (`cargo +nightly fetch`).
  const rest = argv.slice(at + 1 + (name === "cargo" && argv[at + 1]?.startsWith("+") === true ? 1 : 0))
  // A lock in a second command or forwarded as data cannot authorize a network read.
  if (rest.some((word) => /^(?:--|&&?|\|\|?|\|&|;|\n)$/.test(word))) return undefined
  const command = commandOf(flags, rest)
  if (command === undefined) return undefined
  const verb = rest[command.at]
  if (name === "go") {
    const args = rest.slice(command.at + 1)
    // Explicit queries can select moving branches or version prefixes independently of go.mod.
    return verb === "mod" && args[0] === "download" && !args.some((word) => word.includes("@"))
      ? "install" :
      undefined
  }
  const start = verb === undefined ? command.at : command.at + 1
  const options = commandOf(flags, rest, start, installOptions[name])
  if (options === undefined) return undefined
  // A disabled lock makes even a second spelling or an implicit lock (ci)
  // ambiguous. Only inspect parsed manager flags, never a child command.
  for (const flag of ["--frozen-lockfile", "--immutable", "--locked", "--frozen", "--require-hashes"]) {
    if (command.disabled.has(flag) || options.disabled.has(flag)) return undefined
  }
  if (name === "uv" && verb === "run") {
    // Only verbosity can precede the lock. The child command's own options never count.
    const first = rest.slice(start, options.at).find((word) => !["--verbose", "-v", "--quiet", "-q"].includes(word))
    return first === "--locked" || first === "--frozen" ? "run" : undefined
  }
  if (options.at !== rest.length) return undefined
  const has = (flag: string): boolean => command.switches.has(flag) || options.switches.has(flag)
  const installs = verb === "install" || verb === "i"
  const locked = ((): boolean => {
    switch (name) {
      case "npm":
        return ["ci", "clean-install", "install-clean", "ic"].includes(verb!)
      case "pnpm":
      case "bun":
        return verb === "ci" || (installs && has("--frozen-lockfile"))
      case "vp":
        return verb === "ci" || (installs && (has("--frozen-lockfile") || has("--immutable")))
      case "yarn":
        return (installs || verb === undefined) && (has("--frozen-lockfile") || has("--immutable"))
      case "uv":
        return verb === "sync" && (has("--locked") || has("--frozen"))
      case "pip":
        return verb === "install" && has("--require-hashes")
      case "cargo":
        return verb === "fetch" && (has("--locked") || has("--frozen"))
      case "deno":
        return verb === "install" && has("--frozen")
    }
  })()
  return locked ? "install" : undefined
}

/**
 * Whether a command line is a package manager told to install exactly what a
 * lockfile pins, and to fail when it cannot. What such an install fetches is
 * fixed by the lockfile, which the run reads, so a connection it opens does
 * not make its result depend on the network's answer.
 *
 * Known options consume their own values before and after the command.
 * Unknown options, separators and ambiguous values disable the exemption.
 * For example, `pnpm --filter ci test` selects a package named `ci`. A
 * program the workspace itself holds is no package manager, whatever its
 * name: `workspace` is the directory the run started in, and `program` the
 * file that was started, where the caller knows them.
 *
 * @category tracing
 * @since 1.0.0
 */
export const lockedInstall = (argv: ReadonlyArray<string>, workspace?: string, program?: string): boolean =>
  lockedKind(argv, workspace, program) !== undefined

/**
 * The programs a package manager starts to fetch for it, by name: `uv run --locked` starts git for a dependency
 * a lockfile pins to a commit. Any other program started under it is the command it was given.
 */
const fetchers = /^(?:git(?:-[a-z-]+)?|ssh)$/

/** The build tools that fetch what a lockfile pins, the commands that do, and the files that pin and are rewritten. */
const lockedBuilds: ReadonlyMap<
  string,
  {
    readonly commands: ReadonlyArray<string>
    readonly pins: ReadonlyArray<string>
    readonly rewrites: ReadonlyArray<string>
    readonly own?: RegExp
  }
> = new Map([
  ["cargo", {
    commands: [
      "build",
      "b",
      "check",
      "c",
      "test",
      "t",
      "doc",
      "d",
      "run",
      "r",
      "bench",
      "rustc",
      "rustdoc",
      "fetch",
      "metadata",
      "tree"
    ],
    pins: ["Cargo.lock"],
    rewrites: ["Cargo.lock"],
    // For these commands cargo asks git only which files a package holds, to tell whether a build it kept is
    // older than a source, and keeps what it asked the compiler in `.rustc_info.json`, which it checks against
    // the compiler before it uses it and writes with its entries in another order at every run. In its home it
    // notes when each downloaded crate was last used, in `.global-cache`, to remove the ones long unused.
    own: /\/\.git(?:\/|$)|\/\.rustc_info\.json$|\/\.global-cache(?:-journal)?$/
  }],
  ["go", {
    commands: ["build", "test", "vet"],
    pins: ["go.sum"],
    rewrites: ["go.sum", "go.mod", "go.work.sum", "go.work"]
  }]
])

const denoPassiveCommands = new Set(["cache", "check", "lint", "fmt", "doc", "info", "compile", "install"])
const denoExecCommands = new Set(["test", "bench", "run"])
const denoInstallCommands = new Set(["cache", "install"])
// Short permissions can be grouped and carry a value, as in -RN=example.com.
const denoNetPermissionFlag = /^(?:--(?:allow-all|allow-net|permission-set)(?:=|$)|-[A-Za-z]*[ANP])/

const lockedBuildInfo = (
  argv: ReadonlyArray<string>,
  workspace?: string,
  program?: string
):
  | {
    readonly pins: ReadonlyArray<string>
    readonly rewrites: ReadonlyArray<string>
    readonly own?: RegExp
    readonly install?: true
    readonly directories?: ReadonlyArray<string>
  }
  | undefined =>
{
  const { at, checked, names } = programOf(argv)
  const normalized = normalizeManagerName(names[at])
  if (normalized === undefined) return undefined
  if (!verifiedProgram(argv, names, at, workspace, program, checked)) return undefined

  if (normalized === "cargo" || normalized === "go") {
    // cargo and go are direct executables, never wrapped through node/corepack.
    if (at !== 0) return undefined
    const known = lockedBuilds.get(normalized)!
    const flags = managers.get(normalized)!.flags
    const rest = argv.slice(normalized === "cargo" && argv[1]?.startsWith("+") ? 2 : 1)
    const parsed = commandOf(flags, rest)
    const command = parsed === undefined ? undefined : rest[parsed.at]
    return command !== undefined && known.commands.includes(command)
      ? {
        pins: known.pins,
        rewrites: known.rewrites,
        ...(known.own === undefined ? {} : { own: known.own }),
        ...(parsed!.directories.length === 0 ? {} : { directories: parsed!.directories })
      }
      : undefined
  }

  if (normalized === "pnpm" || normalized === "yarn" || normalized === "bun" || normalized === "vp") {
    const flags = managers.get(normalized)!.flags
    const rest = argv.slice(at + 1)
    if (rest.some((word) => /^(?:--|&&?|\|\|?|\|&|;|\n)$/.test(word))) return undefined
    const command = commandOf(flags, rest)
    if (command === undefined) return undefined
    const verb = rest[command.at]
    const start = verb === undefined ? command.at : command.at + 1
    const options = commandOf(flags, rest, start, installOptions[normalized])
    if (options === undefined || options.at !== rest.length) return undefined
    const has = (flag: string): boolean => command.switches.has(flag) || options.switches.has(flag)
    const off = (flag: string): boolean => command.disabled.has(flag) || options.disabled.has(flag)
    const directories = [...command.directories, ...options.directories]
    if (normalized === "pnpm") {
      if (
        (verb !== "install" && verb !== "i" && verb !== "fetch") || off("--frozen-lockfile") ||
        off("--prefer-frozen-lockfile")
      ) {
        return undefined
      }
      return {
        pins: ["pnpm-lock.yaml"],
        rewrites: ["pnpm-lock.yaml"],
        install: true,
        ...(directories.length === 0 ? {} : { directories })
      }
    }
    if (normalized === "vp") {
      if (
        (verb !== "install" && verb !== "i") || off("--frozen-lockfile") ||
        off("--prefer-frozen-lockfile") || off("--immutable")
      ) {
        return undefined
      }
      const locks = [
        "pnpm-lock.yaml",
        "package-lock.json",
        "npm-shrinkwrap.json",
        "yarn.lock",
        "bun.lock",
        "bun.lockb"
      ]
      return {
        pins: locks,
        rewrites: locks,
        install: true,
        ...(directories.length === 0 ? {} : { directories })
      }
    }
    if (normalized === "yarn") {
      if ((verb !== "install" && verb !== undefined) || off("--immutable") || off("--frozen-lockfile")) {
        return undefined
      }
      return {
        pins: ["yarn.lock"],
        rewrites: ["yarn.lock"],
        install: true,
        ...(directories.length === 0 ? {} : { directories })
      }
    }
    if ((verb !== "install" && verb !== "i") || has("--no-save") || off("--frozen-lockfile")) return undefined
    return {
      pins: ["bun.lock", "bun.lockb"],
      rewrites: ["bun.lock", "bun.lockb"],
      install: true,
      ...(directories.length === 0 ? {} : { directories })
    }
  }

  if (normalized === "deno") {
    if (at !== 0) return undefined
    const flags = managers.get("deno")!.flags
    const rest = argv.slice(1)
    if (rest.some((word) => /^(?:&&?|\|\|?|\|&|;|\n)$/.test(word))) return undefined
    const parsed = commandOf(flags, rest)
    const verb = parsed === undefined ? undefined : rest[parsed.at]
    if (verb === undefined) return undefined
    const passive = denoPassiveCommands.has(verb)
    const exec = denoExecCommands.has(verb)
    if (!passive && !exec) return undefined
    const afterVerb = rest.slice(parsed!.at + 1)
    const sep = afterVerb.indexOf("--")
    const subArgs = sep < 0 ? afterVerb : afterVerb.slice(0, sep)
    if (subArgs.some((word) => word === "--no-lock" || word === "--no-lock=true" || word === "--lock-write")) {
      return undefined
    }
    if (exec) {
      const noRun = (verb === "test" || verb === "bench") && subArgs.includes("--no-run")
      if (!noRun && subArgs.some((word) => denoNetPermissionFlag.test(word))) return undefined
    }
    // Deno executes user code in the same process. A read of latest_release.txt can be a project input.
    return {
      pins: ["deno.lock"],
      rewrites: ["deno.lock"],
      ...(denoInstallCommands.has(verb) ? { install: true as const } : {})
    }
  }

  return undefined
}

/**
 * The lockfile of a build tool's or lockfile-verified install's command line,
 * when the command builds or installs what a lockfile of that name pins:
 * `pins` are the names that fix what it fetches, `rewrites` the names it
 * writes when it chooses a version instead. `cargo test`, `go build`,
 * `pnpm install`, `yarn install`, `bun install`, and network-denied `deno`
 * commands are such commands; `cargo install`, `cargo update`, `go get`,
 * `go run`, `deno test --allow-net`, and `npm install` are not.
 *
 * `own`, when the tool has one, matches the paths the tool reads for its own
 * bookkeeping under these commands. What the tool itself reads there is no
 * input of the run; a program the tool starts that reads the same paths did
 * read them.
 *
 * @category tracing
 * @since 1.0.0
 */
export const lockedBuild = (
  argv: ReadonlyArray<string>,
  workspace?: string,
  program?: string
):
  | {
    readonly pins: ReadonlyArray<string>
    readonly rewrites: ReadonlyArray<string>
    readonly own?: RegExp
    readonly install?: true
  }
  | undefined =>
{
  const info = lockedBuildInfo(argv, workspace, program)
  if (info === undefined) return undefined
  return {
    pins: info.pins,
    rewrites: info.rewrites,
    ...(info.own === undefined ? {} : { own: info.own }),
    ...(info.install ? { install: true as const } : {})
  }
}

/**
 * A build tool's process, and its threads: the lockfiles that would pin what
 * it fetches, by path, the paths whose writing says it chose a version, and
 * whether it has read one of the first.
 */
interface Build {
  /** The lockfile's name, for the line that says why a run stores nothing. */
  readonly lock: string
  readonly pins: ReadonlySet<string>
  readonly rewrites: ReadonlySet<string>
  /** The paths the tool reads for its own bookkeeping. */
  readonly own: RegExp | undefined
  /** Whether writes outside the workspace by this pinned install are package-manager cache writes. */
  readonly install: boolean
  pinned: boolean
}

/** One process's working directory. Threads that share it share the cell. */
interface Cell {
  path: string | undefined
}

const cloneCall = /^(\d+)\s+(?:(clone3?|v?fork)\(|<\.\.\. (clone3?|v?fork) resumed>)/

/** An argument the tracer printed as an address. */
const address = /^0x[0-9a-f]+$/

/** What the tracer ends a line with when a thread ends in the middle of the line. */
const detachedMark = "<detached ...>"

/** The first and the last line `smthrs-observe` writes, after the process id. */
const supervisorFirst = "+++ smthrs-observe 1 +++"
const supervisorLast = "+++ complete +++"

/** The answers a call that starts a program can have: it started, or it did not and the answer names why. */
const startAnswer = /^(?:0|-1 E[A-Z0-9]+\b.*)$/
const racingExec = "a program started while its executable was being replaced"

/**
 * Whether an address a run connected or bound to is on this machine: its loopback, or the unspecified address
 * (`0.0.0.0`, `::`), which Linux connects to this machine itself.
 */
const loopback = (address: string): boolean =>
  /inet_addr\("(?:127\.|0\.0\.0\.0")/.test(address) ||
  /inet_pton\(AF_INET6, "(?:::1|::|::ffff:127\.[0-9.]+|::ffff:0\.0\.0\.0)"/.test(address)

const portOf = (address: string): string | undefined => /sin6?_port=htons\((\d+)\)/.exec(address)?.[1]

/** IPv4-mapped destinations use IPv4, even when the calling socket is AF_INET6. */
type Transport = "tcp" | "udp"
const endpointOf = (
  address: string,
  transport: Transport | undefined
): { key: string; wildcard: string; port: string; ipv4: boolean } | undefined => {
  const port = portOf(address)
  if (port === undefined || transport === undefined) return undefined
  const v6 = /sa_family=AF_INET6,.*inet_pton\(AF_INET6, "([^"]+)"/.exec(address)?.[1]
  const v4 = /sa_family=AF_INET,.*inet_addr\("([^"]+)"\)/.exec(address)?.[1] ??
    /^::ffff:([0-9.]+)$/.exec(v6 ?? "")?.[1]
  if (v4 !== undefined) {
    return { key: `${transport}:inet:${port}:${v4}`, wildcard: `${transport}:inet:${port}:0.0.0.0`, port, ipv4: true }
  }
  return v6 === undefined
    ? undefined
    : { key: `${transport}:inet6:${port}:${v6}`, wildcard: `${transport}:inet6:${port}:::`, port, ipv4: false }
}

/**
 * Each address a send names, as the tracer prints it (`{sa_family=...}`), in the order it names them; a send whose
 * socket is connected names none. What it sends is a quoted string, which may hold any text: it is passed over.
 */
const addressesIn = (body: string): ReadonlyArray<string> => {
  const found: Array<string> = []
  let start = -1
  let depth = 0
  for (let at = 0; at < body.length; at++) {
    const character = body[at]
    if (character === "\"") {
      for (at++; at < body.length && body[at] !== "\""; at++) if (body[at] === "\\") at++
    } else if (character === "{") {
      if (start < 0 && body.startsWith("{sa_family=", at)) start = at
      if (start >= 0) depth++
    } else if (character === "}" && start >= 0 && --depth === 0) {
      const marker = /^ \/\* smthrs: (?:tcp|udp) \*\//.exec(body.slice(at + 1))
      found.push(body.slice(start, at + 1) + (marker?.[0] ?? ""))
      start = -1
    }
  }
  return found
}

/** Which program reached which address, for the line that says why a run stores nothing. */
const reached = (program: string | undefined, address: string): string => {
  const host = /inet_addr\("([^"]+)"\)/.exec(address)?.[1] ?? /inet_pton\(AF_INET6, "([^"]+)"/.exec(address)?.[1]
  const port = portOf(address)
  const where = `${host ?? "an address the trace does not show"}${port === undefined ? "" : ` port ${port}`}`
  return `${program === undefined ? "" : `${program} `}to ${where}`
}

/**
 * A path as the run wrote it, in one spelling: `a//b/` and `a/./b` both name
 * `a/b`. A tool that makes `dir/` and then writes `dir/file` wrote both into
 * one directory, and moving that directory must carry both along.
 */
const spelled = (path: string): string => {
  // Nearly every path is in one spelling already: no `//`, no `/./`, no `/.` or `/` at its end.
  if (
    path.length > 1 && !path.includes("//") && !path.includes("/./") && !path.endsWith("/.") && !path.endsWith("/")
  ) return path
  const text = path.replaceAll(/\/(?:\.?\/)+/g, "/").replace(/\/\.$/, "").replace(/(?<=.)\/+$/, "")
  return text === "" ? "/" : text
}

const isDigit = (code: number): boolean => code >= 0x30 && code <= 0x39
const isWordCharacter = (code: number): boolean =>
  isDigit(code) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f

/**
 * A trace line's process id and what follows the spaces after it, as `/^(\d+)\s+(.*)$/s` reads it; `undefined` for
 * a line that starts otherwise. A trace holds millions of lines, and a scan reads one faster than the expression.
 *
 * @category recording
 * @since 1.0.0
 */
export const pidOf = (line: string): { readonly pid: number; readonly rest: string } | undefined => {
  let digits = 0
  while (digits < line.length && isDigit(line.charCodeAt(digits))) digits += 1
  let rest = digits
  while (rest < line.length && space.test(line[rest]!)) rest += 1
  if (digits === 0 || rest === digits) return undefined
  return { pid: Number(line.slice(0, digits)), rest: line.slice(rest) }
}

/**
 * A call's name, its arguments and its answer, as `/^(\w+)\((.*)\)\s+= (.*)$/s` reads them: the answer follows the
 * last `)` with spaces and `= ` after it. `undefined` for a text that is no call.
 *
 * @category recording
 * @since 1.0.0
 */
export const callOf = (
  text: string
): { readonly name: string; readonly body: string; readonly answer: string } | undefined => {
  let name = 0
  while (name < text.length && isWordCharacter(text.charCodeAt(name))) name += 1
  if (name === 0 || text.charCodeAt(name) !== 0x28) return undefined
  // From the last `= `: the one whose spaces before it follow a `)` past the name's `(`.
  for (let equals = text.lastIndexOf("= "); equals > name; equals = text.lastIndexOf("= ", equals - 1)) {
    let close = equals
    while (close > 0 && space.test(text[close - 1]!)) close -= 1
    if (close === equals || close - 1 <= name || text.charCodeAt(close - 1) !== 0x29) continue
    return { name: text.slice(0, name), body: text.slice(name + 1, close - 1), answer: text.slice(equals + 2) }
  }
  return undefined
}

/** Where a path passes through a link the kernel makes for a process: which link, and the parts after it. */
interface ProcessLink {
  readonly process: "self" | "thread-self" | number
  readonly thread: number | undefined
  readonly link: "root" | "cwd" | "exe" | "fd"
  readonly fd: number | undefined
  readonly rest: ReadonlyArray<string>
}

const wholeNumber = /^\d{1,9}$/

/**
 * The link the kernel makes for a process that an absolute path passes
 * through: `/proc/self`, `/proc/thread-self` or `/proc/<pid>`, also under
 * `task/<tid>`, then `root`, `cwd`, `exe` or `fd/<n>`; and `/dev/fd/<n>`,
 * `/dev/stdin`, `/dev/stdout` and `/dev/stderr`, which are
 * `/proc/self/fd/<n>`. `undefined` for any other path, and `"up"` for one that
 * goes back up (`..`) before it reaches its link, which cannot be followed as
 * it ran.
 */
const processLinkOf = (path: string): ProcessLink | "up" | undefined => {
  const parts = path.split("/").filter((part) => part !== "" && part !== ".")
  let at = 0
  const next = (): string | undefined => parts[at++]
  const other = (): "up" | undefined => parts.includes("..") ? "up" : undefined
  /** The link a descriptor number names, or why it names none. */
  const descriptor = (
    process: ProcessLink["process"],
    thread: number | undefined,
    fd: string | undefined
  ): ProcessLink | "up" | undefined =>
    fd !== undefined && wholeNumber.test(fd)
      ? { process, thread, link: "fd", fd: Number(fd), rest: parts.slice(at) }
      : other()
  const first = next()
  if (first === "dev") {
    const second = next()
    const standard = ["stdin", "stdout", "stderr"].indexOf(String(second))
    if (standard >= 0) return { process: "self", thread: undefined, link: "fd", fd: standard, rest: parts.slice(at) }
    return second === "fd" ? descriptor("self", undefined, next()) : other()
  }
  if (first !== "proc") return undefined
  const named = next()
  const process = named === "self" || named === "thread-self"
    ? named
    : named !== undefined && wholeNumber.test(named)
    ? Number(named)
    : undefined
  if (process === undefined) return other()
  let link = next()
  let thread: number | undefined
  if (process !== "thread-self" && link === "task") {
    const task = next()
    if (task === undefined || !wholeNumber.test(task)) return other()
    thread = Number(task)
    link = next()
  }
  if (link === "root" || link === "cwd" || link === "exe") {
    return { process, thread, link, fd: undefined, rest: parts.slice(at) }
  }
  return link === "fd" ? descriptor(process, thread, next()) : other()
}

/** A directory with no link in it and the parts that follow it: a `..` right after it goes up from there. */
const joinedFrom = (directory: string, rest: ReadonlyArray<string>): string => {
  let base = directory
  let index = 0
  for (; rest[index] === ".."; index += 1) base = NodePath.posix.dirname(base)
  const tail = rest.slice(index).join("/")
  return tail === "" ? base : base === "/" ? `/${tail}` : `${base}/${tail}`
}

/** A descriptor as the tracer prints it with the file it names: `3</tmp/x>`, `1<pipe:[123]>`. */
const decorated = /^(\d+)<(.*)>(?:\(deleted\))?$/s

/**
 * Why `smthrs-observe` stopped a run: its signals came faster than a
 * recorded call completes, so a call cut short by each never ended where it
 * ends unrecorded. The build runs such a step again without the recording.
 *
 * @category recording
 * @since 1.0.0
 */
export const signalStorm = "signals arrive faster than a recorded call completes"

/**
 * Marks when a run begins: writes `file`, and answers its change time on the
 * file system's clock, taken again until it is later than the first. A file
 * written in the same tick as the mark, as the files a build puts back for a
 * step are, has the same time, and would count as changed while the run ran;
 * every file written before this mark is older than it. A file system that
 * keeps whole seconds is waited on for up to `limitMs`, and then the first
 * time is answered.
 *
 * @category recording
 * @since 1.0.0
 */
export const markStart = (
  file: string,
  limitMs = 3000,
  changeTime: (path: string) => number = (path) => NodeFs.statSync(path).ctimeMs
): number => {
  NodeFs.writeFileSync(file, "")
  const first = changeTime(file)
  const pause = new Int32Array(new SharedArrayBuffer(4))
  for (let waited = 0; waited < limitMs; waited += 1) {
    NodeFs.writeFileSync(file, waited % 2 === 0 ? "\n" : "")
    const now = changeTime(file)
    if (now > first) return now
    Atomics.wait(pause, 0, 0, 1)
  }
  return first
}

/**
 * Whether a trace `smthrs-observe` wrote is whole: it ends with the line the
 * supervisor writes once every process of the run has ended.
 *
 * @category tracing
 * @since 1.0.0
 */
export const whole = (traceFile: string): boolean => {
  try {
    const descriptor = NodeFs.openSync(traceFile, "r")
    try {
      const size = NodeFs.fstatSync(descriptor).size
      const tail = Buffer.alloc(Math.min(size, 256))
      NodeFs.readSync(descriptor, tail, 0, tail.length, size - tail.length)
      return / \+\+\+ complete \+\+\+\n$/.test(tail.toString("latin1"))
    } finally {
      NodeFs.closeSync(descriptor)
    }
  } catch {
    return false
  }
}

/**
 * Reads a trace. `lines` is called twice and gives the trace's lines each
 * time; `cwd` is the directory the traced command started in.
 *
 * A line the reader cannot follow becomes a refusal, never a guess: a path
 * cut short, a relative path whose directory is unknown, a call whose
 * arguments do not parse.
 *
 * `quiet` holds words that mark a question the command asks for itself: a
 * process started with one of them among its arguments, and every process it
 * starts, reads nothing the trace holds. What such a process writes is the
 * run's, as any write is.
 *
 * `inside` holds the Unix sockets and IP endpoints programs of the run's job listen on that an earlier step of
 * the job started ({@link Trace.bound}): talking to one is talking to the
 * job, not reaching outside the run.
 *
 * @category tracing
 * @since 1.0.0
 */
export const read = (
  lines: () => Iterable<string>,
  cwd: string,
  quiet: ReadonlyArray<string> = [],
  inside: ReadonlySet<string> = new Set()
): Trace => readTrace(lines, cwd, quiet, inside)

const readTrace = (
  lines: () => Iterable<string>,
  cwd: string,
  quiet: ReadonlyArray<string>,
  inside: ReadonlySet<string>,
  after?: number
): Trace & {
  readonly bound: ReadonlySet<string>
  readonly exclusive: ReadonlyMap<string, number>
  readonly outside: ReadonlyArray<string>
  readonly required: ReadonlyMap<string, number>
} => {
  const found = new Map<string, number>()
  const unfollowed = new Map<string, number>()
  const stated = new Set<string>()
  const statedUnfollowed = new Set<string>()
  const missing = new Map<string, number>()
  const listed = new Map<string, number>()
  const made = new Map<string, number>()
  const emptied = new Map<string, number>()
  const required = new Map<string, number>()
  const walkedReads = new Set<string>()
  const changed = new Set<string>()
  const meta = new Set<string>()
  const started = new Map<string, number>()
  // A rename can replace a pre-existing executable. If exec and rename
  // overlap, neither the original nor the new bytes are a proven input.
  const execEnds = new Map<string, number>()
  const renameEnds = new Map<string, number>()
  const refusals = new Set<string>()
  const outside = new Set<string>()
  /** Refuses a run that reached outside itself. */
  const reach = (how: string): void => {
    refusals.add(how)
    outside.add(how)
  }
  const first = (map: Map<string, number>, path: string, at: number): void => {
    if (!map.has(path)) map.set(path, at)
  }
  /** The paths the run wrote, by the directory each is in. */
  const below = new Map<string, Set<string>>()
  const write = (path: string): void => {
    changed.add(path)
    const parent = path.slice(0, path.lastIndexOf("/"))
    let paths = below.get(parent)
    if (paths === undefined) below.set(parent, paths = new Set())
    paths.add(path)
  }
  /**
   * A directory the run moved takes along what the run wrote in it: each such
   * path is the run's own under its new name too, made there when the run
   * made it under the old one.
   */
  const carry = (from: string, to: string, at: number): void => {
    const moves: Array<readonly [string, string]> = [[from, to]]
    for (let index = 0; index < moves.length; index += 1) {
      const [source, target] = moves[index]!
      for (const path of [...(below.get(source) ?? [])]) {
        const moved = `${target}${path.slice(source.length)}`
        write(moved)
        replaced(moved)
        if (symlinks.has(path)) {
          replaced(path)
          symlinks.add(moved)
          notPlain.add(moved)
        }
        if (fetched.has(path)) fetched.add(moved)
        if (made.has(path)) first(made, moved, at)
        if (emptied.has(path)) first(emptied, moved, at)
        moves.push([path, moved])
      }
    }
  }
  /**
   * Where the first call that found each path ended, where `found` holds where it began, and the same for
   * `unfollowed`: each has its own first call, so each has its own end.
   */
  const ended = new Map<string, number>()
  const endedUnfollowed = new Map<string, number>()
  /** Where the call began that made each name the run made where nothing was: a directory, a link, a new file. */
  const began = new Map<string, number>()
  const creating = new Map<string, number>()
  /**
   * The directories the run made with a call that only succeeds where nothing
   * was, and that are still the ones it made: a directory it removed or moved,
   * or moved another onto, is no longer one. Such a directory held nothing
   * when it was made, so whatever is in it the run put there.
   */
  const built = new Set<string>()
  /**
   * Every directory above one in `built`, with the names under it that are in
   * `built` or above one. A name not here has nothing of `built` below it, so
   * taking it away is looked up, not searched: an install links thousands of
   * files into the thousands of directories it made. A name here is taken away
   * by walking only what is under it: an install keeps thousands of
   * directories it made while it moves each package it unpacked into place.
   */
  const aboveBuilt = new Map<string, Set<string>>()
  const build = (path: string): void => {
    built.add(path)
    for (let below = path, above = NodePath.posix.dirname(path); above !== "/";) {
      const names = aboveBuilt.get(above)
      if (names !== undefined) {
        names.add(below)
        break
      }
      aboveBuilt.set(above, new Set([below]))
      below = above
      above = NodePath.posix.dirname(above)
    }
  }
  /** A name is taken away or given to something else: neither it nor anything under it is a directory the run made. */
  const unbuilt = (path: string): void => {
    built.delete(path)
    const under = [path]
    for (let index = 0; index < under.length; index += 1) {
      const names = aboveBuilt.get(under[index]!)
      if (names === undefined) continue
      aboveBuilt.delete(under[index]!)
      for (const name of names) {
        built.delete(name)
        under.push(name)
      }
    }
  }
  /** Names the run removed or moved away. */
  const removed = new Set<string>()
  /** Names the run took away with `unlink` before it had looked at them or written them ({@link Trace.unlinked}). */
  const unlinked = new Set<string>()
  const removedEmpty = new Set<string>()
  /** The names the run made as a file or a directory and that are still those ({@link Trace.plainMade}). */
  const plainMade = new Set<string>()
  /** The names the run made as a link or moved something onto, until it takes them away: a call may go through them. */
  const notPlain = new Set<string>()
  const symlinks = new Set<string>()
  const transientLinks = new Set<string>()
  const renamed = new Set<string>()
  const replaced = (path: string): void => {
    notPlain.delete(path)
    if (symlinks.delete(path)) transientLinks.add(path)
  }
  const madePlain = (path: string): void => {
    if (!notPlain.has(path)) plainMade.add(path)
  }
  /** The calls that take a name away. */
  const removers = new Set(["unlink", "unlinkat", "rmdir", "rename", "renameat", "renameat2"])
  /** The program each process is running, by the name it was started under. */
  const programs = new Map<number, string>()
  let networked = false
  /** A locked install, its threads and verified fetch helpers, then children awaiting exec. */
  const installing = new Set<number>()
  const installed = new Set<number>()
  const installingChildren = new Set<number>()
  /** What those processes wrote. */
  const fetched = new Set<string>()
  /** Processes started with a word of `quiet`, and the processes started under one: none of their reads is the run's. */
  const hushed = new Set<number>()
  /** Processes that are a build tool fetching what a lockfile pins, each with its threads. Never what it starts. */
  const building = new Map<number, Build>()
  /** Direct forked children of a lockfile-verified install awaiting exec (only fetch helpers inherit). */
  const buildInstallChildren = new Map<number, Build>()
  /** Paths written by each lockfile-verified install, merged into `fetched` only when pinned and unrewritten. */
  const buildFetched = new Map<Build, Set<string>>()
  /** Processes that are a tool with notes of its own ({@link bookkeeping}), each with its threads. */
  const noting = new Map<number, RegExp>()
  /** The first connection of each such build that a lockfile it had read pinned: who reached what. */
  const pinnedConnections = new Map<Build, string>()

  // Which line starts each process, and whether it shares its parent's directory.
  const children = new Map<
    number,
    { readonly child: number; readonly shared: boolean; readonly thread: boolean; readonly files: boolean }
  >()
  {
    const open = new Map<string, { readonly at: number; readonly text: string }>()
    let at = 0
    for (const line of lines()) {
      at += 1
      const match = cloneCall.exec(line)
      if (match === null) continue
      const pid = match[1]!
      const entered = match[2] !== undefined ? { at, text: line } : open.get(pid)
      if (line.endsWith("<unfinished ...>")) {
        open.set(pid, { at, text: line })
        continue
      }
      open.delete(pid)
      const child = /\)\s+= (\d+)$/.exec(line)
      if (entered === undefined || child === null) continue
      children.set(entered.at, {
        child: Number(child[1]),
        shared: /CLONE_FS|CLONE_THREAD/.test(entered.text) || /CLONE_FS|CLONE_THREAD/.test(line),
        thread: /CLONE_THREAD/.test(entered.text) || /CLONE_THREAD/.test(line),
        files: /CLONE_FILES/.test(entered.text) || /CLONE_FILES/.test(line)
      })
    }
  }

  const cells = new Map<number, Cell>()
  const pending = new Map<number, { readonly at: number; readonly text: string }>()
  /** Whether the supervisor wrote the trace, and whether its last line came last. */
  let supervised = false
  let sealed = false
  /** Unix socket paths and loopback ports the run itself listens on, and those its job's programs listen on. */
  const bound = new Map<string, number>()
  /** Those the run itself listens on. */
  const listened = new Set<string>()
  /** The sockets and ports the run reached before anything of it listened there, with what reaching them says. */
  const unbound: Array<{
    key: string
    how: string
    end: number
    wildcard?: string | undefined
    dual?: { port: string; socket: string } | undefined
    nativePathConnect?: boolean
  }> = []
  /**
   * The sockets the run bound to port 0, where the system chooses the port, as strace names a socket
   * (`socket:[<inode>]`). The trace says which port that was only where the run asked (`getsockname`): a program
   * that tells anyone its port asked. `smthrs-observe` writes the chosen port in the bind's own line.
   */
  const chosen = new Map<string, number>()
  /** A dual-stack alias needs positive evidence of TCP and an explicit IPV6_V6ONLY setting on the bound socket. */
  const transports = new Map<string, Transport>()
  const transportOf = (address: string, socket?: string): Transport | undefined => {
    if (supervised) return / \/\* smthrs: (tcp|udp)(?: dual-stack)? \*\/$/.exec(address)?.[1] as Transport | undefined
    return socket === undefined ? undefined : transports.get(socket)
  }
  const dualStack = new Set<string>()
  const reusable = new Set<string>()
  const dualPorts = new Map<string, string>()
  const ipv4Binds = new Set<string>()
  const opens: Array<readonly [path: string, named: string, opened: string]> = []
  const addEndpoint = (key: string, address: string, socket: string | undefined, entered: number): void => {
    const port = portOf(address)
    bound.set(key, Math.min(bound.get(key) ?? entered, entered))
    listened.add(key)
    if (port === undefined) return
    if (key.startsWith("tcp:inet:")) ipv4Binds.add(port)
    if (key !== `tcp:inet6:${port}:::`) return
    if (supervised && address.endsWith(" /* smthrs: tcp dual-stack */")) dualPorts.set(port, `bind:${at}`)
    else if (
      socket !== undefined && transports.get(socket) === "tcp" && dualStack.has(socket) && !reusable.has(socket)
    ) {
      dualPorts.set(port, socket)
    }
  }
  const socketOf = (argument: string | undefined): string | undefined =>
    argument === undefined ? undefined : /<(socket:\[\d+\])>/.exec(argument)?.[1]
  let root: number | undefined
  let at = 0

  /**
   * What each thread's descriptors were last seen to name, as the tracer printed them beside a call. Threads that
   * share their descriptors share one table.
   */
  const tables = new Map<number, Map<number, string>>()
  const tableOf = (pid: number): Map<number, string> => {
    let table = tables.get(pid)
    if (table === undefined) tables.set(pid, table = new Map())
    return table
  }
  /** The process each thread belongs to, for a thread that is not the process's first. */
  const leaders = new Map<number, number>()
  const reachedThrough: Array<readonly [path: string, named: string, opened: string]> = []
  const rights = new Set<string>()
  let signalStops = 0
  let ringAsked = false
  const walks: Array<Walk> = []
  /** Pairs of names a `RENAME_EXCHANGE` swapped. */
  const exchanged: Array<readonly [string, string]> = []

  /**
   * A path as the process that named it found it: through a link the kernel makes for a process
   * ({@link processLinkOf}), the rest of the path goes on from where that link led for that process, as the trace
   * shows it. `smthrs-observe` writes each such path as it led, read at the call; strace writes it as the run
   * named it, and the trace says where `root` and `cwd` led. A descriptor alone (`/dev/stdin`, `/proc/self/exe`)
   * is a file the run opened or started where its trace shows it, or no file at all (a pipe, a socket): it adds
   * nothing. A path below a descriptor's directory is followed only where the call opened a file and its answer
   * names it: a descriptor's number is used again by calls no trace shows, so what the trace last saw it name is
   * held against that answer. Any other such path, and one that goes back up (`..`) before its link, leaves
   * `undefined` with a refusal.
   */
  const viewed = (pid: number, path: string, opened: string | undefined): string | undefined => {
    let current = path
    for (let hop = 0; hop < maximumLinks; hop += 1) {
      if (!(current.startsWith("/proc/") || current.startsWith("/dev/"))) return current
      const link = processLinkOf(current)
      if (link === undefined) return current
      if (link === "up") {
        refusals.add(`it named ${path}, which goes back up inside /proc or /dev and cannot be followed as it ran`)
        return undefined
      }
      if (supervised) {
        // smthrs-observe writes a link of the calling process as it led. A link of a process by its number is
        // left as the run named it: one of a process the run did not start leads to a file no trace shows.
        if (
          typeof link.process === "number" && !cells.has(link.thread ?? link.process)
        ) {
          refusals.add(`it named ${path}, a file of a process outside the run`)
          return undefined
        }
        return current
      }
      const thread = link.thread ??
        (link.process === "self" ? leaders.get(pid) ?? pid : link.process === "thread-self" ? pid : link.process)
      if (!cells.has(thread)) {
        refusals.add(`it named ${path}, a file of a process outside the run`)
        return undefined
      }
      if (link.link === "exe" || (link.link === "fd" && link.rest.length === 0)) return current
      const target = link.link === "root"
        ? "/"
        : link.link === "cwd"
        ? cells.get(thread)!.path
        : opened === undefined
        ? undefined
        : tables.get(thread)?.get(link.fd!)
      if (target === undefined || !target.startsWith("/") || target.endsWith(" (deleted)")) {
        refusals.add(`its trace does not say where ${path} led`)
        return undefined
      }
      current = spelled(joinedFrom(target, link.rest))
      if (link.link === "fd") reachedThrough.push([path, current, opened!])
    }
    refusals.add(`${path} passes through too many links`)
    return undefined
  }

  /**
   * A connection or a send that reached an address: the network, or a program outside the run, stores nothing. A
   * socket path or a loopback port the run listens on is its own. The kernel's own netlink end (`nl_pid` 0, no
   * group) answers with the machine's state, as `/proc` does, and is no program.
   */
  const unixName = (address: string, cwd: string | undefined) => {
    const raw = /sun_path=(@?"(?:[^"\\]|\\.)*")/.exec(address)?.[1]
    if (raw === undefined || raw.startsWith("@")) return { raw, key: raw, path: undefined }
    const named = unquote(raw)
    const path = named === undefined || named === "" ?
      undefined
      : named.startsWith("/")
      ? spelled(named)
      : cwd === undefined
      ? undefined
      : spelled(`${cwd}/${named}`)
    return { raw, key: path, path }
  }
  const reachAddress = (pid: number, address: string, socket?: string, connecting = false): void => {
    const family = /sa_family=([^,}]+)/.exec(address)?.[1]
    if (family === undefined || family === "AF_UNSPEC" || family === "0") return
    if (family === "AF_NETLINK") {
      if (/nl_pid=0,/.test(address) && /nl_groups=0+\b/.test(address)) return
      return reach("it reached a program outside the run through a netlink socket")
    }
    // What a locked install fetches, and whom it asks for an address, is fixed by the lockfile it read.
    if (installing.has(pid) || installed.has(pid)) return
    // So is what a build tool fetches once it has read its lockfile, while nothing writes that lockfile.
    const build = building.get(pid)
    if (
      build?.pinned === true && (
        family === "AF_INET" || family === "AF_INET6" ||
        (build.install && family === "AF_UNIX" &&
          unixName(address, cells.get(pid)!.path).path === "/var/run/nscd/socket")
      )
    ) {
      if (!pinnedConnections.has(build)) pinnedConnections.set(build, reached(programs.get(pid), address))
      return
    }
    if (family === "AF_UNIX") {
      const unix = unixName(address, cells.get(pid)!.path)
      if (unix.key === undefined) reach("it reached a program outside the run through the socket it was given")
      else {
        unbound.push({
          key: `unix:${unix.key}`,
          how: `it reached a program outside the run through the socket ${unix.raw}`,
          end: at,
          nativePathConnect: supervised && connecting && unix.path !== undefined
        })
      }
    } else if (family === "AF_INET" || family === "AF_INET6") {
      if (!loopback(address)) {
        // The first connection is named; a run that opened one usually opened many.
        if (!networked) {
          reach(
            `it opened a network connection (${reached(programs.get(pid), address)})${
              build === undefined ? "" : `, with no ${build.lock} to say what it fetches`
            }`
          )
        }
        networked = true
      } else {
        const transport = transportOf(address, socket)
        const endpoint = endpointOf(address, transport)
        const how = `it reached a program outside the run on local port ${portOf(address)}`
        if (endpoint === undefined) reach(how)
        else {
          const dual = endpoint.ipv4 && transport === "tcp" ? dualPorts.get(endpoint.port) : undefined
          unbound.push({
            key: endpoint.key,
            how,
            end: at,
            wildcard: endpoint.wildcard,
            dual: dual === undefined ? undefined : { port: endpoint.port, socket: dual }
          })
        }
      }
    } else if (family === "AF_PACKET") {
      // Frames on an interface reach whatever is on it, of the run or not.
      reach(`it sent frames on a network interface (${programs.get(pid) ?? "a program"})`)
    } else {
      reach(`it reached a program outside the run through an address of family ${family.replace(/ .*/s, "")}`)
    }
  }

  const handle = (pid: number, name: string, body: string, result: string | undefined, entered: number): void => {
    // A call spanning the seal can observe the later step. Keep it at the start of that window.
    if (after !== undefined && at > after) entered = Math.max(entered, after + 1)
    const cell = cells.get(pid)!
    const args = split(body)
    const failed = result !== undefined && result.startsWith("-1 ")
    const errno = failed ? result.split(" ")[1]! : undefined
    // ENOTDIR says a name on the way is no directory. A call that asks for a directory at the end of its path (rmdir,
    // unlinkat with AT_REMOVEDIR, chdir, an open with O_DIRECTORY) gets it from the last name too, which may be the
    // file the run then reads: such a path is not known to be missing.
    const asksDirectory = name === "rmdir" || name === "chdir" ||
      (name === "unlinkat" && /AT_REMOVEDIR/.test(args[2] ?? "")) ||
      ((name === "open" || name === "openat" || name === "openat2") && /O_DIRECTORY/.test(body))
    const gone = errno === "ENOENT" || (errno === "ENOTDIR" && !asksDirectory)
    // An answer that starts with `?` is no answer: the thread ended inside the call.
    const ok = result !== undefined && !failed && !result.startsWith("?")
    // Every descriptor the tracer printed says what it named at that call.
    if (!supervised) {
      for (const argument of args) {
        const seen = decorated.exec(argument)
        if (seen !== null) tableOf(pid).set(Number(seen[1]), descriptorPath(argument, true) ?? seen[2]!)
      }
    }
    const answered = ok && !supervised && result !== undefined ? decorated.exec(result) : null
    // A marker outside the brackets describes the descriptor after open.
    // It is not part of the path the call reached. Preserve it in the table
    // so a later lookup through a deleted descriptor still refuses.
    const marked = answered !== null && result!.endsWith(">(deleted)")
    const opened = answered === null ? undefined : descriptorPath(result!, !marked)
    if (answered !== null) {
      tableOf(pid).set(
        Number(answered[1]),
        marked && opened !== undefined ? `${opened} (deleted)` : opened ?? answered[2]!
      )
    }

    /** The absolute path an argument names from a directory, or `undefined` when it names none. */
    const pathOf = (argument: string | undefined, base: string | undefined): string | undefined => {
      if (argument === undefined || argument === "NULL") {
        if (ok) refusals.add(`its trace omits the pathname for ${name}`)
        return undefined
      }
      const text = unquote(argument)
      if (text === undefined) {
        // An address where a path belongs: the tracer could not read the path from the thread. Either the thread
        // was killed where it stopped before the call, or the address is no memory of the process and the call
        // failed on it. Neither opened a file. A call that succeeded on such a path did read something.
        if (address.test(argument) && !ok) return undefined
        // A path longer than a call takes, which the tracer cut short: the call failed on it, and read nothing.
        if (errno === "ENAMETOOLONG") return undefined
        refusals.add(`its trace holds a path that cannot be read: ${argument.slice(0, 80)}`)
        return undefined
      }
      if (text.startsWith("/")) return viewed(pid, spelled(text), opened)
      // An empty path names the descriptor itself, which the run already opened.
      if (text === "") return base
      if (base === undefined) {
        refusals.add(`its trace does not say which directory ${JSON.stringify(text)} was read from`)
        return undefined
      }
      return viewed(pid, spelled(`${base}/${text}`), opened)
    }
    /** The directory a descriptor argument stands for. */
    const baseOf = (argument: string | undefined): string | undefined => {
      if (argument === undefined) return undefined
      const named = descriptorPath(argument)
      if (argument.startsWith("AT_FDCWD")) {
        if (named !== undefined) cell.path = named
        return cell.path
      }
      return named
    }
    /** Whether a path is one a build tool reads for its own bookkeeping, read by the tool itself. */
    const own = (path: string): boolean =>
      building.get(pid)?.own?.test(path) === true || noting.get(pid)?.test(path) === true
    const saw = (path: string, follow = true): void => {
      if (hushed.has(pid)) return
      if (own(path)) return
      const seen = follow ? found : unfollowed
      if (!seen.has(path)) (follow ? ended : endedUnfollowed).set(path, at)
      first(seen, path, entered)
    }
    const looked = (path: string | undefined, follow = true): void => {
      if (path === undefined || hushed.has(pid)) return
      if (!gone) saw(path, follow)
      else if (!own(path)) first(missing, path, entered)
    }
    /**
     * A call that only succeeds where something is, and did, on a path the run has not written: the run found
     * the path there, as a look would have. `rm stale.txt` fails where the file is gone, and a file opened to
     * append keeps what it held. A path the run wrote before is its own already, and says nothing new. Answers
     * the path, for the write that follows.
     */
    const foundFirst = (path: string | undefined, follow = true): string | undefined => {
      if (ok && path !== undefined && !changed.has(path)) saw(path, follow)
      return path
    }
    /**
     * Notes a write. `creates` says the call would have made the name: when it
     * finds nothing, the directory the name goes in is what was missing.
     */
    const wrote = (
      path: string | undefined,
      how: "made" | "emptied" | "changed" | "meta",
      creates = false,
      fresh = how === "made"
    ): void => {
      if (path === undefined) return
      if (gone) {
        first(missing, path, entered)
        if (creates) first(missing, NodePath.posix.dirname(path), entered)
        return
      }
      if (failed) return saw(path)
      if (how === "meta") {
        if (ok) meta.add(path)
        return
      }
      // A nontruncating open can keep earlier bytes or inspect the size through its descriptor.
      // Neither lseek nor a direct fstat needs another path lookup. Treat the open itself as the
      // first observation, without claiming the file existed before the call began.
      if (
        ok && creates && !fresh && how === "changed" && !changed.has(path) && !missing.has(path) &&
        !built.has(NodePath.posix.dirname(path)) && !hushed.has(pid) && !own(path)
      ) first(found, path, entered)
      write(path)
      if (installing.has(pid) || installed.has(pid) || installingChildren.has(pid)) fetched.add(path)
      else {
        const build = building.get(pid) ?? buildInstallChildren.get(pid)
        if (build?.install === true) {
          let paths = buildFetched.get(build)
          if (paths === undefined) buildFetched.set(build, paths = new Set())
          paths.add(path)
        }
      }
      if (!ok) return
      if (fresh && !made.has(path)) first(began, path, entered)
      if (creates && !fresh && how === "changed" && entered < (creating.get(path) ?? Infinity)) {
        creating.set(path, entered)
      }
      if (how !== "changed") first(how === "made" ? made : emptied, path, at)
      if (how === "made") madePlain(path)
      // A call that only succeeds where nothing was says so: the name was not there when it began.
      // A name the run found missing and then opened to write, making it if need be, is one the run made. So is
      // one it opens that way in a directory it made: the directory held nothing when it was made, so the run
      // wrote whatever is there. `go` writes an entry of a new cache so, with nothing asked about it first.
      if (
        !fresh && creates && how === "changed" && (missing.has(path) || built.has(NodePath.posix.dirname(path)))
      ) {
        first(made, path, at)
        madePlain(path)
      }
      if (how === "changed" && removers.has(name)) {
        removed.add(path)
        unbuilt(path)
        plainMade.delete(path)
        replaced(path)
      }
    }
    /** Notes a link the run made: a name that leads elsewhere. */
    const linked = (path: string | undefined): void => {
      wrote(path, "made", true)
      if (path === undefined || !ok) return
      symlinks.add(path)
      notPlain.add(path)
      plainMade.delete(path)
    }
    /** Notes a directory the run made. */
    const madeDirectory = (path: string | undefined): void => {
      wrote(path, "made", true)
      if (path !== undefined && ok) build(path)
    }

    /**
     * An `openat2` with `RESOLVE_*` flags: its path is walked again by the kernel's rules once the run is over
     * ({@link Walk}). What it wrote is the file its answer names.
     */
    const walkOpen = (flags: string, resolve: string): void => {
      const unknown = RecordedCalls.unfollowed(resolving, resolve)
      if (unknown !== undefined) {
        refusals.add(cannotFollow(unknown))
        return
      }
      const bits = resolve.split("|").map((bit) => bit.trim())
      // A path longer than a call takes: the call failed on it, and read nothing.
      if (errno === "ENAMETOOLONG") return
      const rawPath = args[1]
      if (rawPath === undefined || rawPath === "NULL") {
        if (ok) refusals.add(`its trace omits the pathname for ${name}`)
        return
      }
      // The flags come after the path, so the line names one.
      const text = unquote(rawPath)
      if (text === undefined) {
        refusals.add(`its trace holds a path that cannot be read: ${rawPath.slice(0, 80)}`)
        return
      }
      const start = baseOf(args[0])
      // A path from `/` that the call does not hold inside its directory starts where any absolute path does.
      const from = text.startsWith("/") && !bits.includes("RESOLVE_IN_ROOT") ? "/" : start
      if (from === undefined) {
        refusals.add(`its trace does not say which directory ${JSON.stringify(text)} was read from`)
        return
      }
      const opened = ok ? descriptorPath(result) : undefined
      if (ok && opened === undefined) {
        refusals.add(`its trace does not say which file ${JSON.stringify(text)} opened`)
        return
      }
      const creates = /O_CREAT/.test(flags)
      // An unnamed file is made in the directory the path names, and nothing is read or written by name.
      const unnamed = /O_TMPFILE/.test(flags)
      const how_ = creates && /O_EXCL/.test(flags) ? "made" : /O_TRUNC/.test(flags) ? "emptied" : undefined
      const writes = !unnamed && (how_ !== undefined || /O_WRONLY|O_RDWR/.test(flags))
      const reads = !unnamed && how_ === undefined && !/O_WRONLY/.test(flags)
      if (!hushed.has(pid)) {
        const follow = how_ !== "made" && !/O_NOFOLLOW/.test(flags)
        // An unnamed file's descriptor names no path the walk could end at.
        walks.push({
          at: entered,
          start: from,
          path: text,
          resolve: bits,
          follow,
          reads,
          ...(gone
            ? { existence: "missing" as const }
            : how_ === "made" && errno === "EEXIST"
            ? { existence: "found" as const }
            : {}),
          opened: unnamed ? undefined : opened
        })
      }
      if (reads && opened !== undefined && !hushed.has(pid)) {
        const target = spelled(opened)
        walkedReads.add(target)
        if (ok && !writes && !changed.has(target)) {
          const build = building.get(pid)
          if (build?.pins.has(target) === true) build.pinned = true
        }
      }
      if (writes && opened !== undefined) {
        const target = spelled(opened)
        if (how_ === "emptied" && !/O_WRONLY/.test(flags) && missing.has(target)) saw(target)
        if (how_ === "emptied" && !creates && !changed.has(target)) first(required, target, entered)
        if (!creates && how_ === undefined && !reads) foundFirst(target)
        wrote(target, how_ ?? "changed", creates)
      }
    }

    // A call strace has no name for: its number says which, and its arguments are numbers, so no path it named
    // can be read. One the table does not know may name a file in any way.
    const numbered = name.startsWith("syscall_0x") ? /^syscall_0x([0-9a-f]+)$/.exec(name) : null
    if (numbered !== null) {
      const number = Number.parseInt(numbered[1]!, 16)
      const known = RecordedCalls.byNumber.get(number)
      if (known === undefined && number > RecordedCalls.lastKnown) {
        refusals.add(cannotFollow(`a system call it does not know, numbered ${number}`))
      } else if (known !== undefined && known.kind !== "none") refusals.add(cannotFollow(known.name))
      return
    }
    if (name === "socket") {
      const socket = socketOf(result)
      if (ok && socket !== undefined) {
        transports.delete(socket)
        dualStack.delete(socket)
        reusable.delete(socket)
        chosen.delete(socket)
        if (/^AF_INET6?$/.test(args[0] ?? "")) {
          const type = args[1]?.split("|")[0]
          const protocol = args[2] ?? ""
          if (type === "SOCK_STREAM" && /^(?:IPPROTO_IP|IPPROTO_TCP|0)$/.test(protocol)) transports.set(socket, "tcp")
          if (type === "SOCK_DGRAM" && /^(?:IPPROTO_IP|IPPROTO_UDP|0)$/.test(protocol)) transports.set(socket, "udp")
        }
      }
      return
    }
    if (name === "setsockopt") {
      const socket = socketOf(args[0])
      if (ok && socket !== undefined) {
        if (args[2] === "IPV6_V6ONLY" && (args[1] === "SOL_IPV6" || args[1] === "IPPROTO_IPV6")) {
          if (args[3] === "[0]") dualStack.add(socket)
          else dualStack.delete(socket)
        }
        if (args[1] === "SOL_SOCKET" && args[2] === "SO_REUSEPORT" && args[3] !== "[0]") reusable.add(socket)
      }
      return
    }
    // The port the system chose for a socket the run bound to port 0: the run listens there.
    if (name === "getsockname") {
      const socket = socketOf(args[0])
      const address = args[1] ?? ""
      const endpoint = endpointOf(address, transportOf(address, socket))
      const start = socket === undefined ? undefined : chosen.get(socket)
      if (ok && start !== undefined && endpoint !== undefined && portOf(address) !== "0") {
        addEndpoint(endpoint.key, address, socket, start)
      }
      return
    }
    const row = RecordedCalls.byName.get(name)
    if (row === undefined) {
      if (ok && name !== "close" && name !== "listen") refusals.add(cannotFollow(name))
      return
    }
    // A flag the table does not follow for this call may name a file another way.
    const how = name === "openat2" ? args[2] ?? "" : undefined
    const unfollowedFlag = how !== undefined
      ? RecordedCalls.unfollowed(opening, /flags=([^,}]*)/.exec(how)?.[1] ?? "0")
      : row.flags === undefined
      ? undefined
      : RecordedCalls.unfollowed(row, args[row.flags] ?? "0")
    if (unfollowedFlag !== undefined) {
      refusals.add(cannotFollow(unfollowedFlag))
      return
    }
    // A call that names a file no record can hold, and did: a failed one reached nothing.
    if (row.kind === "refused") {
      if (ok) refusals.add(cannotFollow(name))
      return
    }
    /** The path a row's arguments name: the path at `index`, from the directory at `dir`. */
    const pathAt = (dir: number | undefined, index: number | undefined): string | undefined =>
      pathOf(args[index!], dir === RecordedCalls.cwd ? cell.path : baseOf(args[dir!]))

    switch (name) {
      case "open":
      case "openat":
      case "openat2":
      case "creat": {
        const resolve = how === undefined ? undefined : /resolve=([^,}]*)/.exec(how)?.[1]?.trim()
        const given = how === undefined ? undefined : /flags=([^,}]*)/.exec(how)?.[1] ?? ""
        if (resolve !== undefined && resolve !== "0") return walkOpen(given!, resolve)
        const path = pathAt(row.dir, row.path)
        const flags = name === "creat" ? "O_WRONLY|O_CREAT|O_TRUNC" : given ?? args[row.flags!] ?? ""
        const creates = /O_CREAT/.test(flags)
        if (
          ok && opened?.startsWith("/") && path !== undefined && !pseudo(path) && !hushed.has(pid) &&
          !/O_WRONLY|O_TRUNC|O_TMPFILE|O_NOFOLLOW/.test(flags)
        ) {
          opens.push([path, path, spelled(opened)])
        }
        if (creates && /O_EXCL/.test(flags)) wrote(path, "made", true)
        else if (/O_TRUNC/.test(flags)) {
          // O_RDWR can read generated code back without another open.
          if (ok && path !== undefined && !/O_WRONLY/.test(flags) && missing.has(path)) saw(path)
          if (!creates && ok && path !== undefined && !changed.has(path)) first(required, path, entered)
          wrote(path, "emptied", creates)
        } // Opened to write without reading, and not emptied: what was there stays under what the run writes. Where
        // the call could have made the file, only a pre-run measurement can establish what was there.
        else if (/O_WRONLY/.test(flags)) wrote(creates ? path : foundFirst(path), "changed", creates)
        // Opened to read, making it if need be, in a directory the run made: the directory held nothing when
        // it was made, so the run finds there only what it put there. The name is the run's own and nothing it
        // read, as a lock or a manifest a tool opens in its own new cache directory is.
        else if (creates && ok && path !== undefined && built.has(NodePath.posix.dirname(path))) {
          wrote(path, "made", true)
        } else {
          looked(path)
          if (/O_RDWR/.test(flags)) wrote(path, "changed", creates)
          // A lockfile a build tool read that nothing in the run had written says what the tool fetches.
          else if (ok && path !== undefined && !changed.has(path)) {
            const build = building.get(pid)
            if (build?.pins.has(path) === true) build.pinned = true
          }
        }
        return
      }
      case "chdir": {
        const path = pathOf(args[0], cell.path)
        looked(path)
        if (ok) cell.path = path
        return
      }
      case "fchdir": {
        const path = baseOf(args[0])
        if (ok) cell.path = path
        return
      }
      case "getdents":
      case "getdents64": {
        const path = baseOf(args[0])
        if (path === undefined) {
          // A descriptor may have been reused. Never substitute an earlier path, or log unparsed trace text.
          const descriptor = /^\d+$/.test(args[0] ?? "") ? "descriptor without a path" : "unreadable descriptor"
          const outcome = failed
            ? "failed"
            : !ok
            ? "no answer"
            : result === "0"
            ? "end of directory"
            : "returned entries"
          refusals.add(`its trace does not name a directory it listed (${name}, ${descriptor}, ${outcome})`)
        } else if (!own(path) && !hushed.has(pid)) {
          // Overlapping listings can finish out of order. A later call must
          // not move the first read past a change to the directory.
          const previous = listed.get(path)
          if (previous === undefined || entered < previous) listed.set(path, entered)
        }
        return
      }
      case "execve":
      case "execveat": {
        // Any other answer is not this call's. The tracer lost its place, as it does when a thread other than
        // the first starts a program, and the first call the new program made is then in no line.
        const lostPlace = result !== undefined && !result.startsWith("?") && !startAnswer.test(result)
        const rawArg = args[row.path!]
        const path = lostPlace && (rawArg === undefined || rawArg === "NULL") ? undefined : pathAt(row.dir, row.path)
        const words = ok ? wordsOf(args[name === "execve" ? 1 : 2]) : undefined
        // A question the command asks for itself is no read of the run's, nor is the program that answers it.
        if (words !== undefined && words.some((word) => quiet.includes(word))) hushed.add(pid)
        looked(path)
        if (lostPlace) {
          refusals.add(`the tracer lost its place when a thread started ${path ?? "a program"}`)
        }
        if (path !== undefined && !failed) {
          if ((renameEnds.get(path) ?? -1) > entered) refusals.add(racingExec)
          execEnds.set(path, at)
          if (!hushed.has(pid)) first(started, path, entered)
          programs.set(pid, path.slice(path.lastIndexOf("/") + 1))
          // A process that goes on to run another program is that program from here on.
          const locked = words === undefined ? undefined : lockedKind(words, cwd, path)
          if (locked === undefined) {
            installing.delete(pid)
            // Only a fetch helper inherits the waiver through exec. Lifecycle hooks and their children
            // can read arbitrary services, even when the package manager itself is pinned.
            installed.delete(pid)
            if (
              installingChildren.has(pid) && fetchers.test(NodePath.posix.basename(path)) && notOfWorkspace(path, cwd)
            ) {
              installed.add(pid)
            }
          } else {
            installing.add(pid)
          }
          installingChildren.delete(pid)
          const kept = words === undefined ? undefined : bookkeeping(words, cwd, path)
          if (kept === undefined) noting.delete(pid)
          else noting.set(pid, kept)
          // A build tool finds its lockfile in the directory it starts in, or in one above it.
          const build = locked !== undefined || words === undefined ? undefined : lockedBuildInfo(words, cwd, path)
          if (build === undefined || cell.path === undefined) {
            building.delete(pid)
            const parentBuild = buildInstallChildren.get(pid)
            if (
              parentBuild !== undefined && fetchers.test(NodePath.posix.basename(path)) && notOfWorkspace(path, cwd)
            ) {
              building.set(pid, parentBuild)
            }
          } else {
            const baseDir = cell.path
            const roots = [
              baseDir,
              ...(build.directories ?? []).map((dir) =>
                dir.startsWith("/") ? NodePath.posix.normalize(dir) : NodePath.posix.resolve(baseDir, dir)
              )
            ]
            const beside = (names: ReadonlyArray<string>): ReadonlySet<string> => {
              const paths = new Set<string>()
              for (const startDir of roots) {
                for (let directory = startDir;; directory = NodePath.posix.dirname(directory)) {
                  for (const lock of names) paths.add(NodePath.posix.join(directory, lock))
                  if (directory === "/") break
                }
              }
              return paths
            }
            building.set(pid, {
              lock: build.pins[0]!,
              pins: beside(build.pins),
              rewrites: beside(build.rewrites),
              own: build.own,
              install: build.install === true,
              pinned: false
            })
          }
          buildInstallChildren.delete(pid)
        }
        return
      }
      case "utimensat": {
        // With no path, the descriptor itself is the file.
        if (args[1] === "NULL") return wrote(baseOf(args[0]), "meta")
        return wrote(foundFirst(pathAt(row.dir, row.path), !/AT_SYMLINK_NOFOLLOW/.test(args[3] ?? "")), "meta")
      }
      case "rename":
      case "link":
      case "renameat":
      case "renameat2":
      case "linkat": {
        // The new path holds what the old one held, so the old one was read.
        const from = pathAt(row.dir, row.path)
        const to = pathAt(row.dir2, row.path2)
        const flags = name === "renameat2" ? (args[4] ?? "0").split("|").map((flag) => flag.trim()) : []
        const linking = row.kind === "link"
        const linkSource = from !== undefined && symlinks.has(from)
        if (!linking && ok && to !== undefined && from !== to) {
          if ((execEnds.get(to) ?? -1) > entered) refusals.add(racingExec)
          renameEnds.set(to, at)
        }
        looked(from)
        if (flags.includes("RENAME_EXCHANGE")) {
          // Each name now holds what the other held: both were read, both are written, and neither is gone.
          looked(to)
          if (!ok || from === undefined || to === undefined) return
          const linkTarget = symlinks.has(to)
          // Neither name holds what the run made there any more.
          for (const path of [from, to]) {
            write(path)
            unbuilt(path)
            replaced(path)
            notPlain.add(path)
            plainMade.delete(path)
          }
          if (linkSource) symlinks.add(to)
          if (linkTarget) symlinks.add(from)
          exchanged.push([from, to])
          return
        }
        // A name there already stops the call: the run found it.
        if (flags.includes("RENAME_NOREPLACE") && errno === "EEXIST") return looked(to)
        if (!linking && ok && from !== undefined && to !== undefined && from !== to && !built.has(from)) {
          renamed.add(from)
          renamed.add(to)
        }
        if (linking) {
          if (from !== undefined && ok) meta.add(from)
        } else wrote(from, "changed")
        if (to !== undefined && ok) unbuilt(to)
        wrote(to, "made", false, linking || flags.includes("RENAME_NOREPLACE"))
        if (!linking && to !== undefined && ok) {
          replaced(to)
          notPlain.add(to)
        }
        if (ok && to !== undefined && linkSource) symlinks.add(to)
        if (!linking && to !== undefined) plainMade.delete(to)
        if (!linking && ok && from !== undefined && to !== undefined && from !== to) carry(from, to, at)
        return
      }
      case "sendto":
      case "sendmsg":
      case "sendmmsg":
        // A send reaches what is at its address whatever it was answered: a datagram has no answer to wait for.
        for (const address of addressesIn(body)) reachAddress(pid, address, socketOf(args[0]))
        return
      case "bind":
      case "connect": {
        const address = args[1] ?? ""
        const family = /sa_family=(AF_[A-Z0-9_]+)/.exec(address)?.[1]
        const unix = unixName(address, cell.path)
        const fd = socketOf(args[0])
        const key = family === "AF_UNIX"
          ? unix.key === undefined ? undefined : `unix:${unix.key}`
          : endpointOf(address, transportOf(address, fd))?.key
        const socket = unix.path
        if (name === "bind") {
          if (failed) {
            if (errno === "EADDRINUSE") looked(socket)
            return
          }
          // A port the system chose is the run's own once the trace says which it was. Until then no port is: a
          // bind to port 0 says nothing of the database or the daemon a later connection reaches on another port.
          if (!ok) return
          if (key !== undefined && portOf(address) === "0") {
            if (fd !== undefined) chosen.set(fd, entered)
          } else if (key !== undefined) {
            addEndpoint(key, address, fd, entered)
          }
          if (socket !== undefined) wrote(socket, "made", true)
          return
        }
        // A connection that was refused or found nothing read nothing but whether its path is there.
        if (failed && !["EINPROGRESS", "EINTR", "EALREADY", "EISCONN"].includes(errno!)) {
          if (errno === "ENOENT" || errno === "ECONNREFUSED") looked(socket)
          return
        }
        return reachAddress(pid, address, fd, ok)
      }
      case "unshare": {
        if (!ok) return
        if (/CLONE_NEW/.test(args[0]!)) refusals.add("it made a namespace of its own")
        // A process that stops sharing its working directory, or its descriptors, has its own from here on.
        if (/CLONE_FS/.test(args[0]!)) cells.set(pid, { path: cell.path })
        if (/CLONE_FILES/.test(args[0]!)) tables.set(pid, new Map(tableOf(pid)))
        return
      }
      case "io_uring_setup":
      case "io_uring_enter":
      case "io_uring_register":
        // Both recorders answer a ring's setup ENOSYS: the run went on without one.
        if (name === "io_uring_setup" && errno === "ENOSYS") ringAsked = true
        if (ok) refusals.add(RecordedCalls.ringUsed(name))
        return
    }
    // The rest by what the table says the call does.
    switch (row.kind) {
      case "look": {
        if (
          (name === "getxattr" || name === "lgetxattr" || name === "getxattrat") &&
          (ok || errno === "ERANGE")
        ) {
          refusals.add(cannotFollow(name))
        } else if (
          (name === "listxattr" || name === "llistxattr" || name === "listxattrat") &&
          (errno === "ERANGE" || (ok && Number.parseInt(result ?? "0", 10) > 0))
        ) {
          refusals.add(cannotFollow(name))
        }
        const target = pathAt(row.dir, row.path)
        const follow = row.nofollow !== true &&
          !/AT_SYMLINK_NOFOLLOW/.test(row.flags === undefined ? "" : args[row.flags] ?? "")
        looked(target, follow)
        if (
          target !== undefined && ok && !hushed.has(pid) && !own(target) &&
          (name === "stat" || name === "lstat" || name === "newfstatat" || name === "statx")
        ) {
          ;(follow ? stated : statedUnfollowed).add(target)
        }
        return
      }
      // A new mode, owner, time, size or attribute changes when the file last changed, as a write does.
      // Calls that cannot alter file bytes or the execute bit only mark `meta`, suppressing `moved` without
      // discarding what the run read.
      case "remove": {
        const path = pathAt(row.dir, row.path)
        // The first the run has to do with the name: all it learns is that a name was there to take away.
        const unseen = ok && path !== undefined && !changed.has(path) && !found.has(path) &&
          !unfollowed.has(path) && !missing.has(path) && !walkedReads.has(path)
        foundFirst(path, false)
        const directory = name === "rmdir" || /AT_REMOVEDIR/.test(args[2] ?? "")
        if (unseen && unfollowed.has(path)) {
          if (!directory) unlinked.add(path)
          else if (!listed.has(path)) removedEmpty.add(path)
        }
        return wrote(path, "changed")
      }
      case "change": {
        const altersMeasure = name === "chmod" || name === "fchmodat" || name === "fchmodat2" || name === "truncate"
        const follows = row.nofollow !== true &&
          !/AT_SYMLINK_NOFOLLOW/.test(row.flags === undefined ? "" : args[row.flags] ?? "")
        return wrote(foundFirst(pathAt(row.dir, row.path), follows), altersMeasure ? "changed" : "meta")
      }
      case "changeFd":
        return wrote(baseOf(args[0]), name === "fchmod" ? "changed" : "meta")
      case "mkdir":
        return madeDirectory(pathAt(row.dir, row.path))
      case "make":
        return wrote(pathAt(row.dir, row.path), "made", true)
      case "symlink":
        return linked(pathAt(row.dir2, row.path2))
      default:
        return
    }
  }

  /**
   * The threads, by the working directory they share, in the middle of a change of directory (`moving`) or of a call
   * that names a path from it (`naming`). The tracer reads the directory when a call begins and the kernel when it
   * looks the path up, so a thread that changes the directory between the two puts the call in another directory
   * than its line names: which one cannot be known.
   */
  const moving = new Map<Cell, Set<number>>()
  const naming = new Map<Cell, Set<number>>()
  const changesDirectory = (text: string): boolean => /^f?chdir\(/.test(text)
  const namesFromCwd = (text: string): boolean => /^\w+\((?:AT_FDCWD\b|"(?!\/))/.test(text)
  const others = (sets: Map<Cell, Set<number>>, cell: Cell, pid: number): boolean =>
    [...(sets.get(cell) ?? [])].some((thread) => thread !== pid)
  /** A call of `pid` begins (`begins`) or ends: a change of directory and a call from it under way at once. */
  const directoryRace = (pid: number, text: string, begins: boolean): void => {
    const cell = cells.get(pid)
    if (supervised || cell === undefined) return
    const [mine, theirs] = changesDirectory(text) ? [moving, naming] : namesFromCwd(text) ? [naming, moving] : []
    if (mine === undefined || theirs === undefined) return
    if (others(theirs, cell, pid)) {
      refusals.add(
        "a thread changed its process's working directory while another thread named a path from it, so which " +
          "directory that path was in cannot be known"
      )
    }
    let threads = mine.get(cell)
    if (begins) {
      if (threads === undefined) mine.set(cell, threads = new Set())
      threads.add(pid)
    } else {
      threads?.delete(pid)
    }
  }

  /** A call cut off by the end of its thread still happened, with an answer nobody saw. */
  const cutOff = (pid: number, open: { readonly at: number; readonly text: string }): void => {
    const paren = open.text.indexOf("(")
    if (paren > 0) handle(pid, open.text.slice(0, paren), open.text.slice(paren + 1), undefined, open.at)
  }

  // Preserve the processes, descriptors and links from the prefix. At its seal, start fresh path evidence:
  // a daemon reading the same file in two steps makes each step depend on that file. Reset the supporting
  // indexes too, so a creation or removal in the prefix cannot mark a later step's input as its own.
  function* windowLines(): Iterable<string> {
    for (const line of lines()) {
      yield line
      if (at === after) {
        for (
          const paths of [
            found,
            unfollowed,
            missing,
            listed,
            made,
            began,
            creating,
            required,
            emptied,
            started,
            execEnds,
            renameEnds,
            meta,
            unlinked,
            fetched,
            transientLinks,
            renamed,
            changed,
            removed,
            ended,
            endedUnfollowed,
            walkedReads,
            below,
            built,
            aboveBuilt,
            removedEmpty,
            plainMade
          ]
        ) paths.clear()
      }
    }
  }
  for (const line of after === undefined ? lines() : windowLines()) {
    at += 1
    const numbered = pidOf(line)
    if (numbered === undefined) {
      if (line.trim() !== "") refusals.add(`its trace holds a line that cannot be read: ${line.slice(0, 80)}`)
      continue
    }
    const pid = numbered.pid
    let rest = numbered.rest
    if (root === undefined) {
      root = pid
      cells.set(pid, { path: cwd })
    }
    if (!cells.has(pid)) cells.set(pid, { path: undefined })
    // The tracer's and the supervisor's own lines start with `+++`; the rest of the lines are calls.
    const marked = rest.charCodeAt(0) === 0x2b
    const superseded = marked ? /^\+\+\+ superseded by execve in pid (\d+) \+\+\+$/.exec(rest) : null
    if (superseded !== null) {
      // A thread that starts a program becomes the process, and the tracer names it by the process from here on:
      // the call that starts the program is answered under that name. A call the first thread was in is cut off.
      const thread = Number(superseded[1])
      const own = pending.get(pid)
      if (own !== undefined) cutOff(pid, own)
      const starting = pending.get(thread)
      pending.delete(thread)
      if (starting === undefined) pending.delete(pid)
      else pending.set(pid, starting)
      continue
    }
    // The supervisor's own lines: its first, a run it could not see whole, and its last, which every line it
    // wrote comes before.
    if (rest === supervisorFirst) {
      supervised = true
      continue
    }
    if (rest === supervisorLast) {
      sealed = true
      continue
    }
    sealed = false
    const unseen = marked ? /^\+\+\+ unrecorded: (.*) \+\+\+$/s.exec(rest) : null
    if (unseen !== null) {
      refusals.add(unseen[1]!)
      continue
    }
    const asking = marked ? /^\+\+\+ rights: (.*) \+\+\+$/s.exec(rest) : null
    if (asking !== null) {
      rights.add(asking[1]!)
      continue
    }
    const stopped = marked ? /^\+\+\+ signal stops: (\d+) \+\+\+$/.exec(rest) : null
    if (stopped !== null) {
      signalStops = Number(stopped[1])
      continue
    }
    if (rest.startsWith("+++") || rest.startsWith("---")) continue
    // The tracer writes `???` for a call it could not ask the thread about: the thread was killed where it stopped
    // before the call, by a thread that ended the process or started another program. The call never ran.
    if (rest.startsWith("???(") || rest.startsWith("<... ??? resumed>")) {
      pending.delete(pid)
      continue
    }
    // A thread that ended in the middle of its line: the call began, and nobody saw the answer.
    const detached = rest.endsWith(detachedMark)
    if (detached) rest = rest.slice(0, -detachedMark.length)
    let entered = at
    const resumed = rest.startsWith("<... ") ? /^<\.\.\. (\w+) resumed>/.exec(rest) : null
    if (resumed !== null) {
      const open = pending.get(pid)
      pending.delete(pid)
      if (open === undefined) {
        refusals.add(`its trace resumes a call it never started: ${rest.slice(0, 80)}`)
        continue
      }
      const startedCall = /^(\w+)\(/.exec(open.text)?.[1]
      if (startedCall !== resumed[1]) {
        refusals.add(`its trace resumes ${resumed[1]} on ${startedCall ?? "another call"}: ${rest.slice(0, 80)}`)
        directoryRace(pid, open.text, false)
        continue
      }
      entered = open.at
      // strace 6.19 can resume with the comma after a descriptor. The
      // space before <unfinished ...> belongs to the marker, not the fd.
      // Preserve the separator when the comma was already on the first line.
      // A thread that ends inside the call can leave a second marker before
      // the unknown result. Keep the original arguments as dependencies.
      const tail = rest.slice(resumed[0].length)
      if (/^\s+<unfinished \.\.\.>\)\s+= \?(?: <unavailable>)?$/.test(tail)) {
        rest = open.text.trimEnd() + ") = ?"
      } else {
        rest = (tail.startsWith(",") ? open.text.trimEnd() : open.text) + tail
      }
      directoryRace(pid, open.text, false)
    } else if (!rest.endsWith("<unfinished ...>")) {
      directoryRace(pid, rest, true)
      directoryRace(pid, rest, false)
    }
    const start = resumed === null ? children.get(at) : undefined
    if (start !== undefined) {
      // A process id comes round again. A call its last holder never finished was cut off when that one ended.
      const unfinished = pending.get(start.child)
      if (unfinished !== undefined) {
        pending.delete(start.child)
        cutOff(start.child, unfinished)
      }
      const parent = cells.get(pid)!
      cells.set(start.child, start.shared ? parent : { path: parent.path })
      const table = tableOf(pid)
      tables.set(start.child, start.files ? table : new Map(table))
      if (start.thread) leaders.set(start.child, leaders.get(pid) ?? pid)
      else leaders.delete(start.child)
      const program = programs.get(pid)
      if (program !== undefined) programs.set(start.child, program)
      // A process id comes round again: a child is an install's only under an install.
      installing.delete(start.child)
      installed.delete(start.child)
      installingChildren.delete(start.child)
      if (installing.has(pid) || installed.has(pid)) {
        if (start.thread) installed.add(start.child)
        else installingChildren.add(start.child)
      }
      // A process id comes round again, so a child is quiet only under a quiet parent.
      if (hushed.has(pid)) hushed.add(start.child)
      else hushed.delete(start.child)
      // A thread of a build tool is the tool. A process it starts is a compiler or a test, and is not,
      // except a verified fetch helper spawned directly by a lockfile-verified install.
      const parentBuild = building.get(pid)
      buildInstallChildren.delete(start.child)
      if (start.thread) {
        if (parentBuild === undefined) building.delete(start.child)
        else building.set(start.child, parentBuild)
      } else {
        building.delete(start.child)
        if (parentBuild?.install === true) buildInstallChildren.set(start.child, parentBuild)
      }
      const kept = start.thread ? noting.get(pid) : undefined
      if (kept === undefined) noting.delete(start.child)
      else noting.set(start.child, kept)
    }
    if (detached) {
      cutOff(pid, { at: entered, text: rest })
      continue
    }
    if (rest.endsWith("<unfinished ...>")) {
      pending.set(pid, { at: entered, text: rest.slice(0, -"<unfinished ...>".length) })
      directoryRace(pid, rest, true)
      continue
    }
    // The answer follows the last `) = `, which the tracer pads to a column.
    const call = callOf(rest)
    if (call === undefined) {
      refusals.add(`its trace holds a line that cannot be read: ${rest.slice(0, 80)}`)
      continue
    }
    handle(pid, call.name, call.body, call.answer.trim(), entered)
  }
  // Calls of two threads overlap in a trace, and a call is placed where it began. A name the run made where
  // nothing was cannot have been found before it was made: a call that found it, and ended after the making
  // began, came after the making, so the name is the run's own and not something it read.
  for (const [path, start] of began) {
    for (const [seen, ends] of [[found, ended], [unfollowed, endedUnfollowed]] as const) {
      const looked = seen.get(path)
      if (looked === undefined || removed.has(path)) continue
      if (looked < made.get(path)! && ends.get(path)! > start) seen.delete(path)
    }
  }
  // O_CREAT without O_EXCL can open an existing input. Keep the ambiguity only when
  // no lookup had already proved presence before the open started.
  const possiblyCreated = new Set<string>()
  for (const [path, start] of creating) {
    if (
      (found.has(path) || unfollowed.has(path)) &&
      (ended.get(path) ?? Infinity) > start && (endedUnfollowed.get(path) ?? Infinity) > start
    ) possiblyCreated.add(path)
  }
  // Every traced run starts a program, so a trace without a line is not a run's trace.
  if (root === undefined) refusals.add("its trace is empty")
  // The supervisor writes its last line when every process of the run has ended and every line is written.
  if (supervised && !sealed) refusals.add("its trace was cut short")
  for (const [pid, open] of pending) cutOff(pid, open)
  // An overlapping bind may finish later. A bind begun after the connection returned could not have answered it.
  const ownedAt = (key: string, end: number): boolean => inside.has(key) || (bound.get(key) ?? Infinity) <= end
  for (const { key, how, end, wildcard, dual, nativePathConnect } of unbound) {
    if (ownedAt(key, end) || (wildcard !== undefined && ownedAt(wildcard, end))) continue
    if (
      dual !== undefined && !ipv4Binds.has(dual.port) && !reusable.has(dual.socket) &&
      dualPorts.get(dual.port) === dual.socket
    ) continue
    // The native recorder orders calls by entry, then corrects the connect result in place.
    // A later bind of that path could have answered it. Keep refusing reuse either way.
    reach(nativePathConnect && bound.has(key) ? `a program it connected to started while it connected, or ${how}` : how)
  }
  // A build tool that wrote its lockfile chose a version: the lockfile it read did not fix what it fetched.
  for (const [build, connection] of pinnedConnections) {
    const lock = [...build.rewrites].find((path) => changed.has(path))
    if (lock !== undefined) {
      reach(
        `it opened a network connection (${connection}), and wrote ${lock.slice(lock.lastIndexOf("/") + 1)}: ` +
          "no lockfile fixed what it fetched"
      )
    }
  }
  // Cache writes outside the workspace of a lockfile-verified install count as fetched only when it actually
  // read an existing lockfile and did not rewrite it.
  for (const [build, paths] of buildFetched) {
    if (build.pinned && ![...build.rewrites].some((path) => changed.has(path))) {
      for (const path of paths) fetched.add(path)
    }
  }
  return {
    found,
    ...(unfollowed.size === 0 ? {} : { unfollowed }),
    ...(stated.size === 0 ? {} : { stated }),
    ...(statedUnfollowed.size === 0 ? {} : { statedUnfollowed }),
    missing,
    listed,
    made,
    exclusive: began,
    ...(possiblyCreated.size === 0 ? {} : { possiblyCreated }),
    required,
    transientLinks,
    renamed,
    emptied,
    changed,
    ...(meta.size === 0 ? {} : { meta }),
    started,
    removed,
    ...(unlinked.size === 0 ? {} : { unlinked }),
    ...(removedEmpty.size === 0 ? {} : { removedEmpty }),
    fetched,
    refusals: [...refusals],
    outside: [...outside],
    ...(reachedThrough.length === 0 ? {} : { reached: reachedThrough }),
    ...(opens.length === 0 ? {} : { openedPaths: opens }),
    ...(walks.length === 0 ? {} : { walks }),
    ...(exchanged.length === 0 ? {} : { exchanged }),
    ...(supervised ? { rights: [...rights] } : {}),
    ...(signalStops === 0 ? {} : { signalStops }),
    ...(ringAsked ? { ringAsked: true as const } : {}),
    bound: listened,
    built,
    plainMade
  }
}

/** The mode bits that make a program run as its file's owner or group. */
const setIdBits = 0o6000

/**
 * Which of some programs ask for rights in their file: what `smthrs-observe
 * --rights` answers where this package holds one for this host (`supervisor`,
 * `false` for none), and otherwise which are set-user-id or set-group-id. A
 * program that cannot be looked at asks for none.
 *
 * @category tracing
 * @since 1.0.0
 */
export const askingRights = (
  programs: ReadonlyArray<string>,
  supervisor?: string | false
): ReadonlyArray<string> => {
  if (programs.length === 0) return []
  const asking = supervisor ?? supervisorPath(process.platform, process.arch, { [recorderVariable]: "smthrs-observe" })
  if (typeof asking === "string") {
    const asked = spawnSync(asking, ["--rights", ...programs], { encoding: "utf8", timeout: 30_000 })
    if (asked.status === 0) return asked.stdout.split("\n").filter((line) => line !== "")
  }
  return programs.filter((program) => {
    try {
      const stats = NodeFs.statSync(program)
      return stats.isFile() && (stats.mode & setIdBits) !== 0
    } catch {
      return false
    }
  })
}

/**
 * The programs a recorded run started whose file asks for rights
 * (set-user-id, set-group-id, file capabilities). Either recorder gives a run
 * no new privileges, so each one ran without what its file asks for, as it
 * would not on a CI runner: the run's verdict is not the step's.
 * `smthrs-observe` names them in its trace, read at each start; for a trace
 * strace wrote, the programs the run started are asked ({@link askingRights}).
 *
 * @category tracing
 * @since 1.0.0
 */
export const rightsIn = (
  trace: Trace,
  ask: (programs: ReadonlyArray<string>) => ReadonlyArray<string> = askingRights
): ReadonlyArray<string> => trace.rights ?? ask([...trace.started.keys()].sort(byCodeUnit))

/**
 * A step whose programs ran on after it, for the steps after it in its job:
 * its label, the id of the record its run is held under (none where no
 * record holds it), the directory it started in, its own trace and the lines
 * its recorder wrote since, and how to have the recorder write every line it
 * holds (`false` when it did not answer).
 *
 * @category models
 * @since 1.0.0
 */
export interface KeptStep {
  readonly label: string
  readonly id: string | undefined
  readonly cwd: string
  readonly step: () => Iterable<string>
  readonly after: () => Iterable<string>
  readonly flush: () => Promise<boolean>
}

let asked = 0

/**
 * Asks `smthrs-observe --keep`, which follows what a step left running, to
 * write every line it holds, and waits until it has: `false` when it did not
 * answer within `limitMs`. Once every process it followed has ended it has
 * written them all, and answers every request.
 *
 * @category tracing
 * @since 1.0.0
 */
export const askFlush = async (traceFile: string, limitMs = 10_000): Promise<boolean> => {
  const number = ++asked
  NodeFs.writeFileSync(`${traceFile}.ask.writing`, `${number}\n`)
  NodeFs.renameSync(`${traceFile}.ask.writing`, `${traceFile}.ask`)
  const until = Date.now() + limitMs
  for (;;) {
    let text = ""
    try {
      text = NodeFs.readFileSync(`${traceFile}.answered`, "utf8")
    } catch {
      // Not answered yet.
    }
    if (Number.parseInt(text, 10) >= number) return true
    if (Date.now() > until) return false
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/**
 * A step that left a program running, as the steps after it in its job read
 * it: `smthrs-observe` wrote the step's trace whole and writes what follows
 * beside it ({@link askFlush}); strace writes on into the trace after `cut`
 * ({@link stepLength}), each line as its call ends, so what a step after it
 * caused is written once that step has ended.
 *
 * @category tracing
 * @since 1.0.0
 */
export const keptStep = (
  label: string,
  id: string | undefined,
  cwd: string,
  traceFile: string,
  supervised: boolean,
  cut = 0
): KeptStep => {
  const file = supervised ? `${traceFile}.kept` : traceFile
  const from = supervised ? 0 : cut
  let snapshot: { size: number; ino: number; dev: number } | undefined
  let failed: unknown
  return {
    label,
    id,
    cwd,
    step: () => rangeLines(traceFile, { to: supervised ? undefined : cut, required: true, complete: supervised }),
    after: function*() {
      if (failed !== undefined) throw failed
      yield* rangeLines(file, { from, snapshot, required: true, complete: supervised })
    },
    flush: async () => {
      if (supervised && !(await askFlush(traceFile))) return false
      try {
        // Both passes of the parser must see the same acknowledged bytes, even if the daemon writes again.
        const { size, ino, dev } = NodeFs.statSync(file)
        snapshot = { size, ino, dev }
        failed = undefined
      } catch (cause) {
        failed = cause
      }
      return failed === undefined
    }
  }
}

/**
 * A step that left a program running and holds no record of its own: the
 * steps after it in its job are held to nothing it did, so none stores a
 * record.
 *
 * @category tracing
 * @since 1.0.0
 */
export const unrecordedStep = (label: string): KeptStep => ({
  label,
  id: undefined,
  cwd: "/",
  step: () => [],
  after: () => [],
  flush: () => Promise.resolve(true)
})

/**
 * The paths a run wrote, by what {@link observe} said of it: none where its
 * reads could not be known.
 *
 * @category recording
 * @since 1.0.0
 */
export const wrote = (
  observed: Observation | { readonly refusal: string }
): { readonly made: ReadonlySet<string>; readonly touched: ReadonlySet<string> } =>
  "refusal" in observed ? { made: new Set(), touched: new Set() } : { made: observed.made, touched: observed.touched }

/** The last line `smthrs-observe` writes, once every line before it is written. */
const sealLine = / \+\+\+ complete \+\+\+$/

/**
 * What the programs a step left running read once the step's command had
 * ended: while the later steps of its job ran. `step` gives the lines of the
 * step's own trace and `after` the lines its recorder wrote since, which go
 * on from it, so a path is read against the directories the step's trace
 * leaves each process in. The trace holds the paths found, found missing and
 * listed in `after`, with the line of the whole where each first appears
 * there, what they wrote there, the refusals `after` adds, and every socket
 * and port the programs listened on (`bound`): a later step that talks to one talks to its job.
 *
 * @category tracing
 * @since 1.0.0
 */
export const servedBy = (
  step: () => Iterable<string>,
  after: () => Iterable<string>,
  cwd: string,
  quiet: ReadonlyArray<string> = []
): Trace & { readonly bound: ReadonlySet<string> } => {
  let count = 0
  let seal: string | undefined
  let readError: string | undefined
  const first = function*(): Iterable<string> {
    try {
      for (const line of step()) {
        if (sealLine.test(line)) seal = line
        else yield line
      }
    } catch (cause) {
      readError = `the recorder's step trace could not be read (${
        cause instanceof TraceRangeError ? cause.message : codeOf(cause)
      })`
    }
  }
  for (const _line of first()) count += 1
  // A sealed trace is sealed again after what followed it: the recorder wrote those lines whole too.
  const whole = readTrace(
    function*() {
      yield* first()
      try {
        yield* after()
      } catch (cause) {
        readError = `the recorder's continuation could not be read (${
          cause instanceof TraceRangeError ? cause.message : codeOf(cause)
        })`
      }
      if (seal !== undefined) yield seal
    },
    cwd,
    quiet,
    new Set(),
    count
  )
  const own = readTrace(
    function*() {
      yield* first()
      if (seal !== undefined) yield seal
    },
    cwd,
    quiet,
    new Set()
  )
  const before = new Set(own.refusals)
  const earlier = new Set(own.outside)
  const rights = new Set(own.rights ?? [])
  const walks = (whole.walks ?? []).filter((walk) => walk.at > count)
  // The step's lines come first in both readings, so what they gave comes first in both.
  const reached = (whole.reached ?? []).slice((own.reached ?? []).length)
  const openedPaths = (whole.openedPaths ?? []).slice((own.openedPaths ?? []).length)
  const exchanged = (whole.exchanged ?? []).slice((own.exchanged ?? []).length)
  const asked = (whole.rights ?? []).filter((program) => !rights.has(program))
  return {
    found: whole.found,
    ...(whole.unfollowed === undefined ? {} : { unfollowed: whole.unfollowed }),
    ...(whole.stated === undefined ? {} : { stated: whole.stated }),
    ...(whole.statedUnfollowed === undefined ? {} : { statedUnfollowed: whole.statedUnfollowed }),
    missing: whole.missing,
    listed: whole.listed,
    made: whole.made,
    exclusive: whole.exclusive,
    possiblyCreated: whole.possiblyCreated,
    required: whole.required,
    transientLinks: whole.transientLinks,
    renamed: whole.renamed,
    emptied: whole.emptied,
    changed: whole.changed,
    ...(whole.meta === undefined ? {} : { meta: whole.meta }),
    started: whole.started,
    removed: whole.removed,
    ...(whole.unlinked === undefined ? {} : { unlinked: whole.unlinked }),
    fetched: whole.fetched,
    refusals: [
      ...(readError === undefined ? [] : [readError]),
      ...whole.refusals.filter((reason) => !before.has(reason))
    ],
    outside: whole.outside.filter((refusal) => !earlier.has(refusal)),
    ...(reached.length === 0 ? {} : { reached }),
    ...(openedPaths.length === 0 ? {} : { openedPaths }),
    ...(walks.length === 0 ? {} : { walks }),
    ...(exchanged.length === 0 ? {} : { exchanged }),
    ...(asked.length === 0 ? {} : { rights: asked }),
    bound: whole.bound
  }
}

/**
 * A run's trace with what the programs its job left running read while it
 * ran ({@link servedBy}): the paths they found, looked at without following,
 * found missing, listed, walked and wrote count as the run's, placed after
 * every line of its own, so a path the run made before they read it stays
 * the run's own. Their refusals are the run's, and the rights their programs
 * ask for.
 *
 * @category tracing
 * @since 1.0.0
 */
export const withServed = (own: Trace, served: ReadonlyArray<Trace>): Trace => {
  let last = 0
  for (const walk of own.walks ?? []) last = Math.max(last, walk.at)
  for (
    const map of [own.found, own.unfollowed ?? new Map(), own.missing, own.listed, own.made, own.emptied, own.started]
  ) {
    for (const at of map.values()) last = Math.max(last, at)
  }
  const joined = (pick: (trace: Trace) => ReadonlyMap<string, number>): ReadonlyMap<string, number> => {
    const all = new Map(pick(own))
    for (const trace of served) {
      for (const [path, at] of pick(trace)) if (!all.has(path)) all.set(path, last + at)
    }
    return all
  }
  const united = (pick: (trace: Trace) => ReadonlySet<string> | undefined): ReadonlySet<string> =>
    new Set([own, ...served].flatMap((trace) => [...pick(trace) ?? []]))
  const listed = <A>(pick: (trace: Trace) => ReadonlyArray<A> | undefined): ReadonlyArray<A> => [
    ...pick(own) ?? [],
    ...served.flatMap((trace) => pick(trace) ?? [])
  ]
  const unfollowed = joined((trace) => trace.unfollowed ?? new Map())
  const stated = united((trace) => trace.stated)
  const statedUnfollowed = united((trace) => trace.statedUnfollowed)
  const meta = united((trace) => trace.meta)
  // A name a program took away unseen is one the run never looked at either, or it is the run's by its own line.
  const unlinked = new Set(
    [...united((trace) => trace.unlinked)].filter((path) =>
      own.unlinked?.has(path) === true ||
      !(own.found.has(path) || own.unfollowed?.has(path) === true || own.missing.has(path) || own.changed.has(path))
    )
  )
  const reached = listed((trace) => trace.reached)
  const openedPaths = listed((trace) => trace.openedPaths)
  const exchanged = listed((trace) => trace.exchanged)
  // A walk is placed by its line, as a path is.
  const walks = [
    ...own.walks ?? [],
    ...served.flatMap((trace) => (trace.walks ?? []).map((walk) => ({ ...walk, at: last + walk.at })))
  ]
  const rights = [...new Set(listed((trace) => trace.rights))]
  return {
    ...own,
    // A continuation does not preserve when its writes happened relative to the consumer's rmdir.
    ...(served.length === 0 ? {} : { removedEmpty: undefined }),
    started: joined((trace) => trace.started),
    found: joined((trace) => trace.found),
    ...(unfollowed.size === 0 ? {} : { unfollowed }),
    ...(stated.size === 0 ? {} : { stated }),
    ...(statedUnfollowed.size === 0 ? {} : { statedUnfollowed }),
    missing: joined((trace) => trace.missing),
    listed: joined((trace) => trace.listed),
    // A name a program made, emptied, changed or removed while the run ran is changed in the run's tree: a file
    // the run read before the program wrote it is held as the run found it, and never as the program left it.
    made: joined((trace) => trace.made),
    exclusive: joined((trace) => trace.exclusive ?? new Map()),
    // Interleaved traces do not establish which lookup came first.
    possiblyCreated: served.length === 0 ? own.possiblyCreated : undefined,
    required: joined((trace) => trace.required ?? new Map()),
    transientLinks: united((trace) => trace.transientLinks),
    renamed: united((trace) => trace.renamed),
    emptied: joined((trace) => trace.emptied),
    changed: united((trace) => trace.changed),
    ...(meta.size === 0 ? {} : { meta }),
    removed: united((trace) => trace.removed),
    ...(unlinked.size === 0 ? {} : { unlinked }),
    fetched: united((trace) => trace.fetched),
    refusals: [...new Set([...own.refusals, ...served.flatMap((trace) => trace.refusals)])],
    outside: [...new Set([...own.outside ?? [], ...served.flatMap((trace) => trace.outside ?? [])])],
    ...(reached.length === 0 ? {} : { reached }),
    ...(openedPaths.length === 0 ? {} : { openedPaths }),
    ...(walks.length === 0 ? {} : { walks }),
    ...(exchanged.length === 0 ? {} : { exchanged }),
    ...(own.rights === undefined && rights.length === 0 ? {} : { rights })
  }
}

/**
 * The file-system reads a measurement makes; a test supplies a failing one.
 *
 * @category models
 * @since 1.0.0
 */
export interface Io {
  /** Bind mounts visible in this filesystem view, in the same path space as its reads. */
  readonly mounts?: (() => Mounts) | undefined
  readonly lstat: (path: string) => NodeFs.Stats
  readonly readlink: (path: string) => string
  readonly readdir: (path: string) => ReadonlyArray<string>
  readonly readFile: (path: string) => Buffer
  /** The first `length` bytes of a file, or fewer when it is shorter. */
  readonly head: (path: string, length: number) => Buffer
  /**
   * The SHA-256 of a file's bytes, in hex, where these reads can give it without holding the file whole. Without
   * it a file is digested as {@link digestOf} says.
   */
  readonly digest?: ((path: string) => string) | undefined
}

/**
 * The host file system.
 *
 * @category constructors
 * @since 1.0.0
 */
export const defaultIo: Io = {
  lstat: (path) => NodeFs.lstatSync(path),
  readlink: (path) => NodeFs.readlinkSync(path),
  readdir: (path) => NodeFs.readdirSync(path),
  readFile: (path) => NodeFs.readFileSync(path),
  head: (path, length) => {
    const descriptor = NodeFs.openSync(path, "r")
    try {
      const block = Buffer.alloc(length)
      return block.subarray(0, NodeFs.readSync(descriptor, block, 0, length, 0))
    } finally {
      NodeFs.closeSync(descriptor)
    }
  }
}

/** One block of a file being digested: the reads are synchronous, so every file shares it. */
const block = Buffer.allocUnsafe(1024 * 1024)

/** The SHA-256 of a host file's bytes, read a block at a time: a file of any size, and never held whole. */
const streamed = (path: string, scan?: (bytes: Buffer) => void): string => {
  const descriptor = NodeFs.openSync(path, "r")
  try {
    const hash = createHash("sha256")
    for (;;) {
      const got = NodeFs.readSync(descriptor, block, 0, block.length, null)
      if (got === 0) return hash.digest("hex")
      const bytes = block.subarray(0, got)
      hash.update(bytes)
      scan?.(bytes)
    }
  } finally {
    NodeFs.closeSync(descriptor)
  }
}

/**
 * The SHA-256 of a file's bytes, in hex. The host's own file is read a block
 * at a time: `readFileSync` refuses a file over 2 GiB, and holds a smaller
 * one whole. Reads a test or a caller supplies are used as given: by their
 * `digest` when they have one, else by their `readFile`.
 *
 * @category measuring
 * @since 1.0.0
 */
export const digestOf = (path: string, io: Io = defaultIo): string =>
  io.digest !== undefined
    ? io.digest(path)
    : io.readFile === defaultIo.readFile
    ? streamed(path)
    : createHash("sha256").update(io.readFile(path)).digest("hex")

const codeOf = (cause: unknown): string =>
  typeof cause === "object" && cause !== null && typeof (cause as { readonly code?: unknown }).code === "string"
    ? (cause as { readonly code: string }).code
    : "EIO"

const absent = "-"

/** Sentinel for a file the run found and changed whose prior bytes were not measured: never matches any real state. */
const unmeasured = "?"

/**
 * What stands for the state of a name the run took away without looking at it: a name that is no directory,
 * whatever it holds. `unlink` succeeds on any such name, and the run read nothing of it.
 */
const nameOnly = "*"

/** Truncation followed this path to a regular file. A new symlink could be dangling or lead to a directory. */
const regularOnly = "f:*"

/**
 * Whether a state says only that its path could not be read (`!<code>`). Such a state says nothing of what is
 * there: it is the same text for every content a file may hold, so it never holds a path.
 */
const unread = (state: string): boolean => state.charCodeAt(0) === 33

/**
 * The state a row holds for a path the run found and then changed, from what was measured there before the run
 * (`before`) and what the run left (`state`). `?`, which nothing matches, stands where the measurement cannot
 * hold the path as the run found it: nothing was there, though the run found something; it could not be read; it
 * was a directory or a symbolic link, whose prior contents or target cannot be measured after replacement;
 * or the run listed entries whose prior types and names are unknown.
 */
const priorOf = (before: string, listed: boolean): string =>
  before === absent || unread(before) || listed || before === "d" || before.startsWith("l:") ?
    unmeasured :
    before

const matchesPrior = (now: string, prior: string): boolean =>
  prior === nameOnly ?
    now !== absent && now !== "d" && !unread(now) :
    prior === regularOnly
    ? now.startsWith("f:")
    : prior !== unmeasured && same(now, prior)

/** Why a run that read a path that cannot be read now stores nothing. */
const unreadable = (name: string, state: string): string =>
  `${name} cannot be read now (${state.slice(1)}), so what the run read there cannot be known`

/**
 * Whether a path that holds `now` is as a record held it. A state that says the path could not be read matches
 * nothing, itself included: the same failure at the next look says nothing of what is there then.
 */
const same = (now: string, held: string): boolean => now === held && !unread(held)

/**
 * What is at a path, as one comparable text: `-` when nothing is, `d` for a
 * directory, `l:<target>` for a symbolic link, `f:<digest>` for a file (with
 * `:x` when it can be executed), `o:<kind>` for anything else, and `!<code>`
 * when it cannot be read. A `!<code>` state holds no path: {@link observe}
 * stores nothing for a run that read one, and {@link changed} never finds
 * one unchanged.
 *
 * @category measuring
 * @since 1.0.0
 */
export const measure = (path: string, io: Io = defaultIo): string => {
  try {
    const stats = io.lstat(path)
    if (stats.isSymbolicLink()) return `l:${io.readlink(path)}`
    if (stats.isDirectory()) return "d"
    if (!stats.isFile()) return `o:${stats.mode & NodeFs.constants.S_IFMT}`
    return `f:${digestOf(path, io)}${(stats.mode & 0o111) === 0 ? "" : ":x"}`
  } catch (cause) {
    const code = codeOf(cause)
    return code === "ENOENT" || code === "ENOTDIR" ? absent : `!${code}`
  }
}

type Mounts = ReadonlyArray<readonly [at: string, from: string]>

/** Mount order is the namespace order. A more specific bind can take precedence over its parent. */
const placedBy = (path: string, mounts: Mounts): string => {
  for (const [at, from] of mounts) {
    if (under(path, at)) return from + path.slice(at.length)
  }
  return path
}

/** The visible directories backed by this path and the mounts that supply entries in those directories. */
const mountView = (path: string, mounts: Mounts) => {
  const origins = new Set<string>()
  const children = new Map<string, string | undefined>()
  for (const [at, from] of mounts) {
    if (at === from || !under(path, from)) continue
    const visible = at + path.slice(from.length)
    if (placedBy(visible, mounts) !== path) continue
    origins.add(at)
    for (const [child, source] of mounts) {
      if (child === visible || !under(child, visible)) continue
      const suffix = child.slice(visible.length + 1)
      const slash = suffix.indexOf("/")
      if (slash < 0) children.set(suffix, source)
      else if (!children.has(suffix.slice(0, slash))) children.set(suffix.slice(0, slash), undefined)
    }
  }
  return { children, origins: [...origins].sort(byCodeUnit), covered: placedBy(path, mounts) !== path }
}

const entryType = (stat: NodeFs.Stats): string =>
  stat.isFile()
    ? "f"
    : stat.isDirectory()
    ? "d"
    : stat.isSymbolicLink()
    ? "l"
    : `o:${stat.mode & NodeFs.constants.S_IFMT}`

const listedTypeOfState = (state: string): string | undefined =>
  state === absent
    ? absent
    : state === "d"
    ? "d"
    : state.startsWith("f:")
    ? "f"
    : state.startsWith("l:")
    ? "l"
    : state.startsWith("o:")
    ? state
    : undefined

/** The entry type, the absent state, or no answer when the entry could not be inspected. */
const listedType = (path: string, io: Io): string | undefined => {
  try {
    return entryType(io.lstat(path))
  } catch (cause) {
    return codeOf(cause) === "ENOENT" ? absent : undefined
  }
}

/** A bind mount exposes its source's referent, including when its last component is a symbolic link. */
const mountedType = (source: string, io: Io): string | undefined => {
  let path = source
  for (let depth = 0; depth <= maximumLinks; depth++) {
    const stat = io.lstat(path)
    if (!stat.isSymbolicLink()) return entryType(stat)
    const target = io.readlink(path)
    path = target.startsWith("/") ? target : `${NodePath.posix.dirname(path)}/${target}`
  }
  return undefined
}

/**
 * The names and types in a directory apart from `own`, as one digest; `undefined` when
 * the path is not a directory that can be listed.
 *
 * @category measuring
 * @since 1.0.0
 */
export const listing = (
  path: string,
  own: ReadonlyArray<string>,
  io: Io = defaultIo,
  mounts: Mounts = []
): string | undefined => {
  try {
    const skipped = new Set(own)
    const entries = new Map<string, string>()
    const { children: mounted, covered, origins } = mountView(path, mounts)
    for (const name of io.readdir(path)) {
      if (skipped.has(name) || mounted.has(name)) continue
      entries.set(name, entryType(io.lstat(path.endsWith("/") ? `${path}${name}` : `${path}/${name}`)))
    }
    for (const [name, source] of mounted) {
      const type = source === undefined ? "d" : mountedType(source, io)
      if (type === undefined) return undefined
      entries.set(name, `m:${type}`)
    }
    const sorted = [...entries].sort(([a], [b]) => byCodeUnit(a, b))
    // Name the view under which the entries were read. If its backing moves, the old backing
    // directory can still exist with exactly the same entries, though the run no longer sees them.
    const view = origins.length > 0 ? ["mounted", origins, sorted] : covered ? ["covered", sorted] : sorted
    return createHash("sha256").update(JSON.stringify(view)).digest("hex")
  } catch {
    return undefined
  }
}

/**
 * The link count of a directory excluding direct subdirectories in `own`;
 * `undefined` when the path is not a directory that can be inspected, or is
 * one on a file system that keeps no such count (a count under 2).
 *
 * @category measuring
 * @since 1.0.0
 */
export const dirLinks = (path: string, own: ReadonlyArray<string>, io: Io = defaultIo): number | undefined => {
  try {
    const stats = io.lstat(path)
    if (!stats.isDirectory()) return undefined
    // A file system that does not count a directory's directories (btrfs, overlayfs: always 1) has no count to
    // hold: less the run's own directories it would differ in every fresh tree, and it never moves otherwise.
    if (stats.nlink < 2) return undefined
    let extra = 0
    for (const name of new Set(own)) {
      try {
        if (io.lstat(path === "/" ? `/${name}` : `${path}/${name}`).isDirectory()) extra += 1
      } catch {
        // Not present now.
      }
    }
    return stats.nlink - extra
  } catch {
    return undefined
  }
}

/**
 * What one run read. A path inside the workspace is written from its root; a
 * path outside it is absolute.
 *
 * @category models
 * @since 1.0.0
 */
export interface Record {
  /**
   * Each path with what the run left there. A third state marks a path the run wrote, and says what the path
   * must hold: `-` when the run found the path missing and made it, which holds missing or as it was left;
   * otherwise what the run found there before it changed, removed or replaced it, which alone holds; `?`,
   * which nothing matches, where that was not measured; or `*` for a name the run took away without looking at
   * it, which holds while a name that is no directory is there. A successful truncation without creation holds
   * a regular target (`f:*`), independent of the old bytes.
   */
  readonly reads: ReadonlyArray<readonly [path: string, state: string] | readonly [string, string, string]>
  /**
   * Each directory the run listed: its listing's digest, the names the run
   * itself added or removed, and the names a step in `from` wrote there, each
   * with that step's place in `from` and the entry type the listing exposed. The digest leaves both sets of names out.
   */
  readonly lists: ReadonlyArray<
    | readonly [path: string, digest: string, own: ReadonlyArray<string>]
    | readonly [
      string,
      string,
      ReadonlyArray<string>,
      ReadonlyArray<readonly [name: string, from: number, type: string]>
    ]
  >
  /**
   * Each non-listed directory the run inspected (`stat`/`open`): its link count
   * excluding direct subdirectories the run or a step in `from` wrote there.
   */
  readonly links?: ReadonlyArray<
    | readonly [path: string, nlink: number, own: ReadonlyArray<string>]
    | readonly [string, number, ReadonlyArray<string>, ReadonlyArray<readonly [name: string, from: number]>]
  >
  /**
   * Each file, symlink, or directory whose status (`stat`/`lstat`/`newfstatat`/`statx`) succeeded without modification:
   * its permission/mode bits (`mode & 0o7777`) and, for non-directories, its link count (`nlink`; `-1` for directories).
   */
  readonly stats?: ReadonlyArray<readonly [path: string, mode: number, nlink: number]>
  /** The steps the run depends on whose files it read: each one's label, and the id of the record its run stored. */
  readonly from?: ReadonlyArray<readonly [label: string, id: string]>
  /** A producer input, its final state and producer index, and its required preimage if this run changed it. */
  readonly given?: ReadonlyArray<readonly [path: string, state: string, from: number, prior?: string]>
  /**
   * Set when the run left something behind: a file, a directory or a link it wrote, or the absence of a path it
   * found and removed where its files are kept. A step that only removes files leaves their absence.
   */
  readonly left?: true
  /**
   * The names of the workspace the run made where its commit held nothing, from the root: a directory, a file,
   * a link, a socket, each one only where nothing above it is in the list. The run found nothing there, and a
   * commit that puts something there makes it run again: `mkdir out` fails where `out` is a file. What the run
   * itself left there, which git does not track, is no change.
   */
  readonly made?: ReadonlyArray<string>
  /**
   * Set when the run left a program running when its command ended, as a server started in the background is:
   * a step after it in its job talks to that program, which no record of files holds. Such a step runs again,
   * before a later step of its job that has to run.
   */
  readonly running?: true
  /**
   * The steps of the run's job whose programs were running while it ran, each with the id of the record of the run
   * that started them. What those programs read while it ran is in `reads`; what they read before is in their own
   * records. The run holds only while each of those steps is answered from that same record: a step that started
   * the program anew, or another program, makes the run happen again.
   */
  readonly served?: ReadonlyArray<readonly [label: string, id: string]>
  /**
   * Set when what the run left in the workspace and in the temporary
   * directory is kept beside the record, to be put back in place of running
   * the step again. `outside` holds what it left anywhere else, with what was
   * there: the kept files stand for the run only while each of those is
   * unchanged. `gone` holds the paths the run removed. `archive` names the
   * kept files: the id the record had when they were kept.
   */
  readonly kept?: {
    readonly archive: string
    readonly outside: ReadonlyArray<readonly [path: string, state: string]>
    readonly gone: ReadonlyArray<string>
    readonly manifest?: ObservedManifest.Reference | undefined
  }
  /**
   * Each variable of the host the run could have used, with a digest of the
   * value it held, or `-` when the host did not set it. See {@link Variables}.
   */
  readonly variables?: ReadonlyArray<readonly [name: string, held: string]>
  /** Names this record among the records of its declaration: a digest of everything above. */
  readonly id?: string
}

/**
 * A step that ran before a run, and that the run depends on: its label, the
 * id of the record its run stored, and the absolute paths it wrote. `made`
 * holds the names it made, so everything under a directory in it is its own.
 *
 * @category models
 * @since 1.0.0
 */
export interface Producer {
  readonly label: string
  readonly id: string
  readonly made: ReadonlySet<string>
  readonly touched: ReadonlySet<string>
}

/**
 * What a run did to the file system: the record of what it read, and the
 * absolute paths it wrote, for the runs after it.
 *
 * @category models
 * @since 1.0.0
 */
export interface Observation {
  readonly record: Record
  readonly made: ReadonlySet<string>
  readonly touched: ReadonlySet<string>
  /** What the run left behind, when it wrote or removed anything that is kept: what to keep, or why it cannot be. */
  readonly left?: Left | { readonly refusal: string }
  /**
   * Normalized host paths the run wrote or removed outside what `left` keeps (such as a locked package manager's
   * fetched cache or a removed path outside the workspace and temporary directories), recorded in the producer's
   * output manifest so downstream preflight refuses conservatively when a read overlaps them.
   */
  readonly omitted?: ReadonlyArray<string> | undefined
  /**
   * Set when `left.keep` does not account for every surviving output (for example, a skipped socket/FIFO or a moved
   * directory with untouched visible children); no output manifest is published for such a run.
   */
  readonly incomplete?: true | undefined
}

/**
 * What a run left behind, sorted so that a directory comes before what it
 * holds. `keep` is every file, directory and link it wrote that is still
 * there, in the workspace (written from its root) or under a temporary
 * directory (absolute). A machine's home and its temporary directory count
 * as temporary directories: the caller names them. `gone` is every path in
 * those places it removed.
 * `outside` is what it wrote anywhere else and left there, with what is
 * there now, apart from what a locked install fetched: a package manager's
 * own cache, which it fills again when a file is missing.
 *
 * @category models
 * @since 1.0.0
 */
export interface Left {
  readonly keep: ReadonlyArray<string>
  readonly gone: ReadonlyArray<string>
  readonly outside: ReadonlyArray<readonly [path: string, state: string]>
}

/**
 * The most paths kept for one run, the most bytes in them, and the most
 * paths a run may leave outside the workspace and still be kept.
 *
 * @category constants
 * @since 1.0.0
 */
export const keptLimits: { readonly paths: number; readonly bytes: number; readonly outside: number } = {
  paths: 300_000,
  bytes: 2 * 1024 * 1024 * 1024,
  outside: 2_000
}

/**
 * The id of a record: a digest of what it holds.
 *
 * @category results
 * @since 1.0.0
 */
export const idOf = (record: Omit<Record, "id">): string =>
  createHash("sha256")
    .update(JSON.stringify([
      record.reads,
      record.lists,
      ...(record.links === undefined ? [] : ["links", record.links]),
      ...(record.stats === undefined ? [] : ["stats", record.stats]),
      record.from ?? [],
      record.given ?? [],
      record.left ?? false,
      ...(record.made === undefined ? [] : ["made", record.made]),
      // A record with no variable keeps the id it had before records held any.
      ...(record.variables === undefined ? [] : [record.variables]),
      // A record of a run that left no program and talked to none keeps the id it had before records said so.
      ...(record.running === undefined && record.served === undefined
        ? []
        : ["programs", record.running ?? false, record.served ?? []])
    ]))
    .digest("hex")

/**
 * The host variables a run was given without their values entering its key,
 * and what besides the trace shows it used one.
 *
 * - `values`: each variable's name with the value the run was given, or
 *   `undefined` when the host does not set it.
 * - `text`: the command's own text. A name written in it is the run reading
 *   the variable.
 * - `shown`: the names whose values the run printed or passed to a program
 *   it started ({@link listening}).
 * - `ignored`: which of some absolute paths git leaves out of the workspace;
 *   {@link ignoredByGit} unless a test gives another.
 * - `readAsData`: files the run reads as data, from the workspace root, each
 *   a file or a directory with all it holds. A name in one of them does not
 *   show the run used the variable. Static JS/TS reads still count.
 * - `byValue`: the variables whose name in any file the run read shows
 *   nothing without a static JS/TS access, a mention in `text`, or its value showing.
 *
 * @category models
 * @since 1.0.0
 */
export interface Variables {
  readonly values: Readonly<{ readonly [name: string]: string | undefined }>
  readonly text: string
  readonly shown?: ReadonlySet<string> | undefined
  readonly ignored?: ((paths: ReadonlyArray<string>) => ReadonlySet<string>) | undefined
  readonly readAsData?: ReadonlyArray<string> | undefined
  readonly byValue?: ReadonlyArray<string> | undefined
  /** Bytes of workspace files to search for names above which git is asked first; a test gives a small one. */
  readonly searchFirstAbove?: number | undefined
}

/**
 * A variable's value as a record holds it: a digest, so a record never
 * shows a value, or `-` for a variable that is not set.
 *
 * @category measuring
 * @since 1.0.0
 */
export const heldAs = (value: string | undefined): string =>
  value === undefined ? absent : createHash("sha256").update(value).digest("hex")

/**
 * The fewest characters of a value that are looked for in what a run
 * produced. A shorter value, such as `1` or `main`, is in every output by
 * chance, so only its name shows a run used it.
 *
 * @category constants
 * @since 1.0.0
 */
export const minimumValueLength = 6

/** A commit id, or another id written the same way. */
const hexId = /^[0-9a-f]{40,}$/

const hexDigit = (character: string | undefined): boolean => character !== undefined && /[0-9a-f]/.test(character)

/**
 * Whether a text holds a variable's value: the whole value, or the first
 * seven characters of a hexadecimal id of forty or more, the short form a
 * commit is written in, where no other hexadecimal digit touches them. A
 * value shorter than {@link minimumValueLength} is never looked for.
 *
 * @category recording
 * @since 1.0.0
 */
export const holdsValue = (text: string, value: string): boolean => {
  if (value.length < minimumValueLength) return false
  if (text.includes(value)) return true
  if (!hexId.test(value)) return false
  const short = value.slice(0, 7)
  for (let at = text.indexOf(short); at >= 0; at = text.indexOf(short, at + 1)) {
    if (!hexDigit(text[at - 1]) && !hexDigit(text[at + short.length])) return true
  }
  return false
}

/** A text of ASCII alone, which every encoding of a file or of a program's output writes the same. */
const ascii = /^[\0-\x7f]*$/

/** The bytes of a value as a file of one-byte characters holds it; none when no such file can. */
const bytesOf = (value: string): Buffer | undefined => {
  for (let index = 0; index < value.length; index += 1) if (value.charCodeAt(index) > 0xff) return undefined
  return Buffer.from(value, "latin1")
}

const hexByte = (byte: number | undefined): boolean =>
  byte !== undefined && ((byte >= 0x30 && byte <= 0x39) || (byte >= 0x61 && byte <= 0x66))

/**
 * {@link holdsValue} over the bytes of a file, each read as one character,
 * as the text of the file is read in latin1: the file is searched where it
 * lies, with no text made of it.
 */
const bytesHoldValue = (data: Buffer, value: string): boolean => {
  // A value outside ASCII is in most files as UTF-8, where each of its characters is two bytes or more.
  if (!ascii.test(value) && data.includes(Buffer.from(value, "utf8"))) return true
  const whole = bytesOf(value)
  if (whole === undefined) return false
  if (!hexId.test(value)) return data.includes(whole)
  // One pass for a commit id: each place its first seven characters stand is the whole id, or the short form where
  // no other hexadecimal digit touches them.
  const short = whole.subarray(0, 7)
  for (let at = data.indexOf(short); at >= 0; at = data.indexOf(short, at + 1)) {
    if (data.length - at >= whole.length && data.compare(whole, 0, whole.length, at, at + whole.length) === 0) {
      return true
    }
    if (!hexByte(data[at - 1]) && !hexByte(data[at + short.length])) return true
  }
  return false
}

/** The fewest bytes a file holds that holds a value: a commit id is found by its first seven characters. */
const fewestBytes = (value: string): number => hexId.test(value) ? 7 : value.length

/**
 * Whether a text holds a variable's name, as most files write it or as a
 * file of two-byte characters does.
 *
 * @category recording
 * @since 1.0.0
 */
export const holdsName = (text: string, name: string): boolean =>
  text.includes(name) || text.includes([...name].join("\0"))

/** A text as a pattern that matches it and nothing else. */
const literally = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")

/**
 * The names among `names` that a text holds, each as {@link holdsName} finds
 * it, in the order given.
 *
 * A step reads thousands of files and is given tens of variables: a runner
 * gives about a hundred. The text is searched for all names at once, the
 * longest first; each time one is found, the search goes on from where it
 * started without that name. So the text is passed over once, and a name is
 * found once however often it occurs (a variable named `_` occurs at every
 * underscore). A name that starts where a longer one was found is found by the
 * next search, from the same place. Looking for each name in turn passed over
 * a file once a name, and with a runner's variables took 8 s of a reading
 * that takes 1 s without (eliza's types and lint, 6,031 files). The two-byte
 * form is looked for only in a text with a zero byte in it, which the form of
 * every name longer than a character has.
 *
 * @category recording
 * @since 1.0.0
 */
export const heldNames = (names: ReadonlyArray<string>): (text: string) => ReadonlyArray<string> => {
  if (names.length === 0) return () => []
  const wide = names.map((name) => [...name].join("\0"))
  /** The patterns made so far, by the forms each looks for: texts that hold the same names ask for the same ones. */
  const patterns = new Map<string, RegExp>()
  const patternOf = (forms: ReadonlyArray<string>): RegExp => {
    const key = JSON.stringify(forms)
    let pattern = patterns.get(key)
    if (pattern === undefined) patterns.set(key, pattern = new RegExp(forms.map(literally).join("|"), "g"))
    return pattern
  }
  const longestFirst = (forms: ReadonlyArray<string>): ReadonlyArray<string> =>
    [...new Set(forms)].sort((a, b) => b.length - a.length || byCodeUnit(a, b))
  /** The forms a text holds. */
  const held = (forms: ReadonlyArray<string>, text: string): ReadonlyArray<string> => {
    let left = forms
    let from = 0
    const found: Array<string> = []
    while (left.length > 0) {
      const pattern = patternOf(left)
      pattern.lastIndex = from
      const match = pattern.exec(text)
      if (match === null) break
      found.push(match[0])
      from = match.index
      left = left.filter((form) => form !== match[0])
    }
    return found
  }
  const plainForms = longestFirst(names)
  const wideForms = longestFirst(wide)
  return (text) => {
    const plain = new Set(held(plainForms, text))
    const two = text.includes("\0") ? new Set(held(wideForms, text)) : new Set<string>()
    return names.filter((name, index) => plain.has(name) || two.has(wide[index]!))
  }
}

/**
 * Listens to what a run prints and to the lines of its trace, and collects
 * the names of the variables whose values go by. `hear` takes what the run
 * wrote to its output, a block at a time: a value cut in two by the end of a
 * block is still found. `lines` gives a trace's lines back as they are, and
 * looks for the values in each line that starts a program, where the
 * program's arguments are.
 *
 * @category recording
 * @since 1.0.0
 */
export const listening = (
  values: Variables["values"]
): {
  readonly names: ReadonlySet<string>
  readonly hear: (block: Uint8Array) => void
  readonly lines: (trace: () => Iterable<string>) => () => Iterable<string>
} => {
  // What a run prints is read a byte a character. A value outside ASCII goes by as the bytes of its UTF-8, so
  // it is looked for as those bytes read the same way, beside the value as it is.
  const sought = Object.entries(values).flatMap(([name, value]) =>
    value === undefined || value.length < minimumValueLength
      ? []
      : [[name, ascii.test(value) ? [value] : [value, Buffer.from(value, "utf8").toString("latin1")]] as const]
  )
  const longest = Math.max(0, ...sought.flatMap(([, forms]) => forms.map((form) => form.length)))
  const names = new Set<string>()
  const look = (text: string): void => {
    for (const [name, forms] of sought) {
      if (!names.has(name) && forms.some((form) => holdsValue(text, form))) names.add(name)
    }
  }
  /**
   * The words a line that starts a program gives it, as the program got them: the tracer writes a quote, a
   * backslash and every byte outside ASCII escaped, so a value that holds one is in no line as it is.
   */
  const wordsIn = (line: string): ReadonlyArray<string> => {
    const call = callOf(/^\d+\s+(.*)$/s.exec(line)?.[1] ?? line)
    if (call === undefined) return []
    const args = split(call.body)
    return wordsOf(args[call.name === "execveat" ? 2 : 1]) ?? []
  }
  let rest = ""
  return {
    names,
    hear: (block) => {
      if (sought.length === 0) return
      const text = rest + Buffer.from(block.buffer, block.byteOffset, block.byteLength).toString("latin1")
      look(text)
      // Enough of the end to hold a value cut in two, and the character before it.
      rest = text.slice(-longest)
    },
    lines: (trace) =>
      function*() {
        for (const line of trace()) {
          if (sought.length > names.size && line.includes("execve")) {
            look(line)
            if (sought.length > names.size && line.includes("\\")) { for (const word of wordsIn(line)) look(word) }
          }
          yield line
        }
      }
  }
}

/**
 * Asks git which of some absolute paths it leaves out of the workspace at
 * `root`: what `.gitignore` names, such as installed packages and build
 * products. Every other path is the workspace's own. Where git cannot say,
 * because the workspace is no repository or git is not there, none is left
 * out.
 *
 * @category recording
 * @since 1.0.0
 */
export const ignoredByGit = (root: string) => (paths: ReadonlyArray<string>): ReadonlySet<string> => {
  const args = ["-c", "core.fsmonitor=false", "-C", root, "check-ignore", "-z", "--stdin"]
  const options = {
    timeout: 10_000,
    killSignal: "SIGKILL" as const,
    encoding: "utf8" as const,
    env: { ...process.env, LC_ALL: "C" },
    input: paths.map((path) => `${path}\0`).join(""),
    maxBuffer: 64 * 1024 * 1024
  }
  let asked = spawnSync("git", ["--literal-pathspecs", ...args], options)
  // Some versions reject literal pathspec magic in check-ignore itself. Its stdin is a list
  // of absolute filenames, so none can start with the ':' that introduces pathspec magic.
  if (asked.status === 128 && asked.stderr.endsWith("pathspec magic not supported by this command: 'literal'\n")) {
    asked = spawnSync("git", args, options)
  }
  return new Set(asked.status === 0 ? asked.stdout.split("\0").filter((path) => path !== "") : [])
}

/**
 * Asks git which of some names, from the workspace at `root`, the commit
 * checked out there holds: a file or a link git tracks, or a directory with
 * one below it. `undefined` where git cannot say, because the workspace is no
 * repository or git is not there.
 *
 * @category recording
 * @since 1.0.0
 */
export const heldByGit = (root: string) => (names: ReadonlyArray<string>): ReadonlySet<string> | undefined => {
  const files = trackedBelow(root, names)
  return files === undefined ? undefined : holding(names, files)
}

/**
 * {@link heldByGit} that asks git once, for every file it tracks, and answers
 * each later question from that answer. A build asks for each record of each
 * step it checks: git names 402 directories of eliza's 30,445 files in 130 ms
 * when asked for them, and all its files in 26 ms.
 *
 * @category recording
 * @since 1.0.0
 */
export const heldByGitOnce = (root: string): (names: ReadonlyArray<string>) => ReadonlySet<string> | undefined => {
  // A build primes this with [] before any step can change the checkout.
  // Take the snapshot then, but only decode and index its paths if a record
  // actually asks about a name. A failed snapshot must stay failed too.
  let commit: Buffer | ReadonlySet<string> | null | undefined
  return (names) => {
    if (commit === undefined) commit = trackedBytes(root, []) ?? null
    if (commit === null) return undefined
    if (names.length === 0) return new Set()
    if (Buffer.isBuffer(commit)) commit = withDirectories(trackedNames(commit))
    const held = commit
    return new Set(names.filter((name) => held.has(name)))
  }
}

/** Bytes of names past which git is asked for every file it tracks: a command line holds about 2 MB. */
const namedAtMost = 64 * 1024

/**
 * The files git tracks at or below some names, from `root`; `undefined` where git cannot say. Git is asked for what
 * is below the first part of each name: it matches each file against each name it is given, which costs more than
 * listing them all once there are hundreds.
 */
const trackedBelow = (root: string, names: ReadonlyArray<string>): ReadonlyArray<string> | undefined => {
  if (names.length === 0) return []
  const heads = [...new Set(names.map((name) => name.split("/")[0]!))]
  return tracked(root, heads.reduce((sum, head) => sum + head.length + 1, 0) > namedAtMost ? [] : heads)
}

/** The files git tracks below `pathspecs`, or all of them for none; `undefined` where git cannot say. */
const tracked = (root: string, pathspecs: ReadonlyArray<string>): ReadonlyArray<string> | undefined => {
  const bytes = trackedBytes(root, pathspecs)
  return bytes === undefined ? undefined : trackedNames(bytes)
}

const trackedNames = (bytes: Buffer): ReadonlyArray<string> =>
  bytes.toString("utf8").split("\0").filter((file) => file !== "")

const trackedBytes = (root: string, pathspecs: ReadonlyArray<string>): Buffer | undefined => {
  const asked = spawnSync(
    "git",
    // A command a configuration names never runs: a step may have written the repository's configuration.
    [
      "--literal-pathspecs",
      "-c",
      "core.fsmonitor=false",
      "-C",
      root,
      "ls-files",
      "-z",
      "--cached",
      ...(pathspecs.length === 0 ? [] : ["--", ...pathspecs])
    ],
    { maxBuffer: 1024 * 1024 * 1024 }
  )
  return asked.status === 0 ? asked.stdout : undefined
}

/** Each file, and every directory above it. */
const withDirectories = (files: ReadonlyArray<string>): ReadonlySet<string> => {
  const held = new Set<string>()
  for (const file of files) {
    for (let at = file; at !== "." && !held.has(at); at = NodePath.posix.dirname(at)) held.add(at)
  }
  return held
}

/** Which of some names hold one of `files`: the file itself, or a directory above it. */
const holding = (names: ReadonlyArray<string>, files: ReadonlyArray<string>): ReadonlySet<string> => {
  const held = withDirectories(files)
  return new Set(names.filter((name) => held.has(name)))
}

/**
 * The file system as one reading of a trace sees it: the status of each path
 * and the names in each directory are asked for once. The run has ended, so
 * a second answer would say the same, and a reading that resolves, measures
 * and checks ten thousand paths asked three times over. A directory's own,
 * produced and listed names then all come from one listing of it.
 *
 * `status` answers `undefined` where nothing is. On the host it asks without
 * an error for a missing path: Node takes about 20 µs to build one, against
 * 1.3 µs for the answer, and an install that wrote and moved away 266,000
 * files asks that 266,000 times (eliza's `bun install`, 2026-11-21).
 */
const onceEach = (io: Io): Io & { readonly status: (path: string) => NodeFs.Stats | undefined } => {
  /**
   * Each path's status, or why there is none: `missing` with the error that said nothing is there, `failed` with any
   * other error, and nothing at all where the host said nothing is there without an error.
   */
  const seen = new Map<
    string,
    NodeFs.Stats | { readonly missing: unknown } | { readonly failed: unknown } | undefined
  >()
  const listed = new Map<string, ReadonlyArray<string>>()
  const host = io.lstat === defaultIo.lstat
  const ask = (
    path: string
  ): NodeFs.Stats | { readonly missing: unknown } | { readonly failed: unknown } | undefined => {
    if (seen.has(path)) return seen.get(path)
    let stats: NodeFs.Stats | { readonly missing: unknown } | { readonly failed: unknown } | undefined
    try {
      stats = host ? NodeFs.lstatSync(path, { throwIfNoEntry: false }) : io.lstat(path)
    } catch (cause) {
      stats = codeOf(cause) === "ENOENT" ? { missing: cause } : { failed: cause }
    }
    seen.set(path, stats)
    return stats
  }
  const status = (path: string): NodeFs.Stats | undefined => {
    const stats = ask(path)
    if (stats === undefined || "missing" in stats) return undefined
    if ("failed" in stats) throw stats.failed
    return stats
  }
  return {
    ...io,
    status,
    readdir: (path) => {
      let names = listed.get(path)
      if (names === undefined) listed.set(path, names = io.readdir(path))
      return names
    },
    lstat: (path) => {
      const stats = ask(path)
      // A caller that wants the error for a path the host said nothing is at asks the host for it: that is rare,
      // and an error costs Node far more than the answer.
      if (stats === undefined) return io.lstat(path)
      if ("missing" in stats) throw stats.missing
      return status(path)!
    }
  }
}

/**
 * Bytes of workspace files to search for variable names above which git is
 * asked first which of them it leaves out. The search takes about a
 * millisecond a megabyte; starting git from a build's process takes about a
 * quarter of a second (measured 2026-11-20: a reading of 4,500 files of 9 MB
 * took 0.46 to 0.55 s with git asked, 0.22 to 0.32 s without).
 */
const searchedFirst = 256 * 1024 * 1024

/** Whether a path is absolute and written in one spelling, with no `.`, `..` or empty name in it. */
const plain = (path: string): boolean =>
  path.charCodeAt(0) === slash && !path.endsWith("/") && !path.includes("//") && !path.includes("/./") &&
  !path.includes("/../") && !path.endsWith("/.") && !path.endsWith("/..")

const hasDotDot = (path: string): boolean => /(?:^|\/)\.\.(?:\/|$)/.test(path)

const pseudo = (path: string): boolean =>
  /^\/(?:proc|sys|dev)(?:\/|$)/.test(path) && !hasDotDot(path) && !under(path, "/dev/shm")

const slash = 47

// Asked for every path of a trace against every directory left out: no text is built to answer.
const under = (path: string, directory: string): boolean =>
  path.startsWith(directory) && (path.length === directory.length || path.charCodeAt(directory.length) === slash)

/**
 * Turns a trace into the record of what its run read, or says why the run
 * stores nothing.
 *
 * `root` is the workspace root and `ignore` holds absolute paths whose
 * subtrees are left out: the build's own cache, and what the declaration
 * says never decides the result. `startedMs` is when the run began, read as
 * the status-change time of a file made just before it: file times come from
 * the file system's clock, which trails the system clock by up to a tick, so
 * only another file's time compares with them. A path changed in the same
 * tick counts as changed during the run.
 *
 * `producers` are the steps the run depends on that ran before it, in the
 * order they ran. A path one of them wrote is recorded in `given` with that
 * step, and the last one to write a path is the one it came from.
 *
 * @category recording
 * @since 1.0.0
 */
export const observe = (
  trace: Trace,
  options: {
    readonly root: string
    readonly ignore: ReadonlyArray<string>
    readonly startedMs: number
    readonly io?: Io | undefined
    readonly producers?: ReadonlyArray<Producer> | undefined
    /** The temporary directories, by their real paths: what a run left there is kept with what it left in the workspace. */
    readonly temporary?: ReadonlyArray<string> | undefined
    /**
     * The directories the run found in place of the host's own, each with where it really is: a run on a machine
     * finds the machine's temporary directory at `/tmp`. A path the run named under one is read where it is.
     */
    readonly mounts?: ReadonlyArray<readonly [at: string, from: string]> | undefined
    /** The limits on what is kept; {@link keptLimits} unless a test gives smaller ones. */
    readonly limits?: typeof keptLimits | undefined
    /** The host variables the run was given, whose values are in the record only when the run could have used them. */
    readonly variables?: Variables | undefined
    /**
     * Measures a path outside the workspace; {@link measure} unless given. A build gives one that remembers what
     * it measured ({@link remembering}): a compiler or an interpreter that every step reads is read and hashed
     * once in a build, and not once for every step.
     */
    readonly outside?: Measuring | undefined
    /**
     * Paths measured just before the run began, by their real paths, each with what was there. A path the run
     * found there and then changed, removed or replaced is held as it found it: the next run that finds it as
     * this one found it reads what this one read. A build measures the paths an earlier run wrote. A file a
     * cache step puts back at every run, which the step reads and rewrites, is the same input each time, though
     * never what the step left.
     */
    readonly found?: ReadonlyMap<string, string> | undefined
    /**
     * Measures what was at a workspace path before the run began when `found` does not name it
     * (e.g. from an untouched checkout when the step ran in a disposable machine copy).
     */
    readonly before?: ((path: string) => string | undefined) | undefined
    /** Whether the run left a program running when its command ended ({@link Record.running}). */
    readonly running?: boolean | undefined
    /** The steps whose programs were running while it ran, with their records' ids ({@link Record.served}). */
    readonly served?: ReadonlyArray<readonly [label: string, id: string]> | undefined
    /**
     * Which names, from the root, the commit the run ran at holds ({@link heldByGit} of the root unless given). A
     * build gives the answer it took before any step ran: a step can change the repository a later look would ask.
     */
    readonly held?: ((names: ReadonlyArray<string>) => ReadonlySet<string> | undefined) | undefined
  }
): Observation | { readonly refusal: string; readonly outside?: string | undefined } => {
  if (trace.refusals.length > 0) {
    const outside = trace.outside?.[0]
    return { refusal: trace.refusals[0]!, ...(outside === undefined ? {} : { outside }) }
  }
  const io = onceEach(options.io ?? defaultIo)
  /** Whether anything is at a path: nothing is below a directory a walk found missing. */
  const there = (path: string): boolean => {
    const parent = path.slice(0, path.lastIndexOf("/"))
    if (lostDirectories.has(parent) || (kinds.has(parent) && kinds.get(parent) === undefined)) return false
    try {
      return io.status(path) !== undefined
    } catch {
      return false
    }
  }
  const variables = options.variables
  const variableNames = Object.keys(variables?.values ?? {}).sort(byCodeUnit)
  /** The files of the workspace the run read that hold each variable's name. */
  const naming = new Map<string, Array<string>>()
  const namesHeld = heldNames(variableNames)
  const sourceReads = EnvironmentReads.collect(variableNames)
  // heldNames also matches names with a zero byte between characters.
  const overlap = variableNames.reduce((length, name) => Math.max(length, 2 * name.length - 2), 0)
  const beyond = options.outside?.using?.(io) ?? options.outside ?? ((path: string): string => measure(path, io))
  /**
   * The files of the workspace whose names count, where they were found before the search: a name in a file git
   * leaves out or in one the run reads as data says nothing (see `used`), so such a file is not searched. Unknown
   * (every file is searched, and `used` leaves those out after) until there is enough to search to ask git first.
   */
  let telling: ReadonlySet<string> | undefined
  /** Measures a path, and looks for the variables' names in a file of the workspace as it is read. */
  const measured = (path: string): string =>
    !under(path, options.root)
      ? beyond(path)
      : sourceReads.complete() || (telling?.has(path) === false && !EnvironmentReads.isSource(path))
      ? measure(path, io)
      : measure(path, {
        ...io,
        digest: (file) => {
          // Capture the exact bytes being hashed. Static accesses in installed
          // tools and in files labeled as data are still dependencies.
          const source = EnvironmentReads.isSource(file)
          const parts: Array<Buffer> = []
          let bytesRead = 0
          const found = new Set<string>()
          let tail = ""
          const scan = (bytes: Buffer): void => {
            if (source) {
              bytesRead += bytes.length
              if (bytesRead <= EnvironmentReads.sourceLimit) parts.push(Buffer.from(bytes))
              return
            }
            const text = tail + bytes.toString("latin1")
            for (const name of namesHeld(text)) found.add(name)
            tail = overlap === 0 ? "" : text.slice(-overlap)
          }
          let digest: string
          if (io.readFile === defaultIo.readFile) digest = streamed(file, scan)
          else {
            const data = io.readFile(file)
            for (let start = 0; start < data.length; start += block.length) {
              scan(data.subarray(start, start + block.length))
            }
            digest = createHash("sha256").update(data).digest("hex")
          }
          if (source) {
            if (bytesRead > EnvironmentReads.sourceLimit) sourceReads.uncertain()
            else sourceReads.source(file, parts.length === 1 ? parts[0]! : Buffer.concat(parts), digest)
          }
          for (const name of found) {
            const files = naming.get(name)
            if (files === undefined) naming.set(name, [path])
            else files.push(path)
          }
          return digest
        }
      })
  const mounts = options.mounts ?? []
  /** Where on the host a path is that the run named: under a mounted directory, under where that really is. */
  const placed = (path: string): string => placedBy(path, mounts)
  const kinds = new Map<string, { readonly link: string | undefined; readonly directory: boolean } | undefined>()
  const kindOf = (path: string): { readonly link: string | undefined; readonly directory: boolean } | undefined => {
    if (kinds.has(path)) return kinds.get(path)
    let kind: { readonly link: string | undefined; readonly directory: boolean } | undefined
    try {
      const stats = io.status(path)
      kind = stats === undefined
        ? undefined
        : { link: stats.isSymbolicLink() ? io.readlink(path) : undefined, directory: stats.isDirectory() }
    } catch {
      kind = undefined
    }
    kinds.set(path, kind)
    return kind
  }

  interface Entry {
    readonly first: "found" | "missing" | "made"
    made: boolean
    changed: boolean
    meta: boolean
    listed: boolean
  }
  const entries = new Map<string, Entry>()
  const own = new Map<string, Set<string>>()
  let refusal: string | undefined
  const touch = (path: string, first: Entry["first"]): Entry => {
    const entry = entries.get(path)
    if (entry === undefined) {
      const created: Entry = { first, made: first === "made", changed: false, meta: false, listed: false }
      entries.set(path, created)
      return created
    }
    // Events arrive in the order they happened, so the first one stays the first.
    if (first === "made") entry.made = true
    return entry
  }

  /**
   * The real path of a path as the run wrote it. Each symbolic link on the
   * way is something the run read, so it is noted as found. `after` holds the
   * name the run wrote below it, for a path whose directory alone is resolved.
   */
  /**
   * Where the walk of each directory a path was written under ended, by that directory as the run wrote it. A
   * trace names thousands of files in a few hundred directories: each directory is walked once, and every path
   * below it starts from there. The walk is the same either way: a link on the way was noted when it was first
   * walked, and the count of links goes on from where it stood.
   */
  const walked = new Map<string, { readonly shown: string; readonly current: string; readonly links: number }>()
  /** What each path resolved to, by the path as given and the names after it: a trace names a path in several lines. */
  const resolved = new Map<string, string | undefined>()
  /**
   * Where the walk of a directory that is not there ended, by that directory as the run wrote it: an install that
   * unpacks into a directory and moves it away names 150,000 files below one, and each walked every name from `/`.
   */
  const missing = new Map<string, string>()
  /** The real paths of those directories, where nothing is either. */
  const lostDirectories = new Set<string>()
  /**
   * What each path resolved to when its walk passed no link of a process, which alone reads the names after it: a
   * run writes thousands of names in one directory, and the directory resolves once for all of them.
   */
  const alone = new Map<string, string | undefined>()
  /** Whether the walk under way followed a link of a process, whose end depends on the names after the path. */
  let consulted = false
  const movedNames = new Set<string>()
  const checkReplacements = Boolean(trace.transientLinks?.size || trace.renamed?.size)
  const replaced = (path: string, ancestor: boolean): boolean =>
    trace.transientLinks?.has(path) === true || (ancestor && movedNames.has(placed(path)))
  const resolve = (path: string, after: ReadonlyArray<string> = [], reading = false): string | undefined => {
    if (reading && checkReplacements) return walk(path, after, true)
    if (alone.has(path)) return alone.get(path)
    const asked = after.length === 0 ? path : `${path}\0${after.join("/")}`
    if (resolved.has(asked)) return resolved.get(asked)
    consulted = false
    const result = walk(path, after)
    if (consulted) resolved.set(asked, result)
    else alone.set(path, result)
    return result
  }
  const walk = (path: string, after: ReadonlyArray<string>, checkLinks = false): string | undefined => {
    // The path as the run saw it, and where that is on the host: the two differ under a mounted directory.
    let shown = ""
    let current = ""
    let links = 0
    /** The parts of the path walked, and how many parts of link targets wait at the front of `queue`. */
    let key = ""
    let pending = 0
    let queue: Array<string>
    let remember: boolean
    // An absolute path in one spelling, whose directory was walked: only its last name is left to walk.
    const slash = path.lastIndexOf("/")
    const asked = !checkLinks && slash > 0 && plain(path) ? path.slice(1, slash) : undefined
    // Below a directory that is not there, a name is not there either, and resolves no further.
    const lost = asked === undefined ? undefined : missing.get(asked)
    if (lost !== undefined) return `${lost}/${path.slice(slash + 1)}`
    const known = asked === undefined ? undefined : walked.get(asked)
    if (known !== undefined) {
      ;({ current, links, shown } = known)
      key = path.slice(1, slash)
      queue = [path.slice(slash + 1)]
      remember = true
    } else {
      queue = path.split("/").filter((part) => part !== "" && part !== ".")
      // A path that steps up is walked whole, and remembers nothing.
      remember = !queue.includes("..")
    }
    while (queue.length > 0) {
      const part = queue.shift()!
      if (pending > 0) pending -= 1
      else key = key === "" ? part : `${key}/${part}`
      if (part === "..") {
        shown = shown.slice(0, Math.max(0, shown.lastIndexOf("/")))
        current = placed(shown)
      } else {
        const component = `${shown}/${part}`
        if (checkLinks && replaced(component, queue.length > 0)) {
          refusal ??= `${component} was replaced while it was used`
          return undefined
        }
        const candidate = placed(component)
        const kind = kindOf(candidate)
        if (kind === undefined) {
          // Nothing is here, so nothing below it resolves any further.
          const end = NodePath.posix.normalize([candidate, ...queue].join("/"))
          // While a name of the path asked is still to walk, the last of `queue` is the name asked for, and what is
          // left is its directory's end. Once the walk is inside the target of that name's own link, `queue` holds only
          // the target's names, and its end says nothing of the name's directory.
          if (asked !== undefined && queue.length > pending) {
            const directory = end.slice(0, end.lastIndexOf("/"))
            missing.set(asked, directory)
            lostDirectories.add(directory)
          }
          return end
        }
        if (kind.link === undefined) {
          shown = `${shown}/${part}`
          current = candidate
        } else {
          links += 1
          if (links > maximumLinks) {
            refusal ??= `${path} passes through too many symbolic links`
            return undefined
          }
          // A link into a process's own links leads where it led for the run's process, which only the run could
          // see. A descriptor or a program alone is a file the run opened or started where its trace shows it, or no
          // file.
          consulted ||= pseudo(candidate)
          const through = pseudo(candidate)
            ? processLinkOf([`${shown}/${part}`, ...queue, ...after].join("/"))
            : undefined
          if (through !== undefined) {
            if (through === "up" || through.rest.length > 0 || through.link === "root" || through.link === "cwd") {
              refusal ??= `${path} leads through a link of a process, which its trace does not follow`
              return undefined
            }
            return NodePath.posix.normalize([candidate, ...queue].join("/"))
          }
          if (!pseudo(candidate)) touch(candidate, "found")
          const target = kind.link.split("/").filter((piece) => piece !== "" && piece !== ".")
          queue.unshift(...target)
          pending += target.length
          if (kind.link.startsWith("/")) {
            shown = ""
            current = ""
          }
        }
      }
      if (remember && pending === 0) walked.set(key, { shown, current, links })
    }
    return current === "" ? "/" : current
  }

  /** Whether each directory is outside every path left out, by the directory. */
  const shownDirectories = new Map<string, boolean>()
  const outsideIgnored = (path: string): boolean => !options.ignore.some((directory) => under(path, directory))
  // A path is below a directory left out when it is that directory or its own directory is below one.
  const visible = (path: string): boolean => {
    if (pseudo(path)) return false
    const slash = path.lastIndexOf("/")
    if (slash <= 0) return outsideIgnored(path)
    const parent = path.slice(0, slash)
    let shown = shownDirectories.get(parent)
    if (shown === undefined) shownDirectories.set(parent, shown = outsideIgnored(parent))
    return shown && !options.ignore.includes(path)
  }

  /** The real path of a name the run wrote: only what leads to the name is followed. */
  const named = (raw: string): string | undefined => {
    // A name that is itself a mounted directory is where that directory really is, whatever holds its parent.
    if (mounts.some(([at]) => at === raw)) return placed(raw)
    const slash = raw.lastIndexOf("/")
    const simple = slash > 0 && plain(raw)
    const name = simple ? raw.slice(slash + 1) : NodePath.posix.basename(raw)
    const parent = resolve(simple ? raw.slice(0, slash) : NodePath.posix.dirname(raw), [name])
    if (parent === undefined) return undefined
    return parent === "/" ? `/${name}` : `${parent}/${name}`
  }

  /**
   * Whether a name is one the run made as a file or a directory in a directory that is still one it made: such a
   * name is the run's own, as the walk of it would find, and leads nowhere else. An install reads back each of
   * the 270,000 files it linked into the directories it made.
   */
  const ownName = (raw: string): boolean => {
    if (trace.plainMade?.has(raw) !== true) return false
    const slash = raw.lastIndexOf("/")
    return slash > 0 && trace.built?.has(raw.slice(0, slash)) === true
  }
  /**
   * Walks the path of an `openat2` with `RESOLVE_*` flags as the kernel walks it, and notes what the walk read:
   * each directory and link on the way below where it starts, and the file it ends at, or the first name it found
   * missing. `RESOLVE_IN_ROOT` holds the walk inside its start: `..` there stays there, and a link's absolute
   * target starts from there. `RESOLVE_BENEATH` ends the walk where it would leave its start, and
   * `RESOLVE_NO_SYMLINKS` at the first link: the call failed there. The other flags only make a call fail where an
   * open would not, so the walk goes on as an open's, and notes at most more than the call read. Under the first two,
   * a directory on the way is noted too: put a link there, and an open of the same path leads elsewhere than this
   * walk does.
   * Answers the path the walk ended at, which the call's answer must name.
   */
  const walkResolved = (walk: Walk): string | undefined => {
    const inRoot = walk.resolve.includes("RESOLVE_IN_ROOT")
    const beneath = walk.resolve.includes("RESOLVE_BENEATH")
    const noLinks = walk.resolve.includes("RESOLVE_NO_SYMLINKS")
    const start = spelled(walk.start)
    const note = (path: string, how: "found" | "missing"): void => {
      const host = placed(path)
      if (visible(host)) touch(host, how)
    }
    if (walk.path.startsWith("/") && beneath) return undefined
    let current = walk.path.startsWith("/") && !inRoot ? "/" : start
    let depth = 0
    let links = 0
    const queue = walk.path.split("/").filter((part) => part !== "" && part !== ".")
    while (queue.length > 0) {
      const part = queue.shift()!
      const last = queue.length === 0
      if (part === "..") {
        if (inRoot && current === start) continue
        if (beneath && depth === 0) return undefined
        current = NodePath.posix.dirname(current)
        depth -= 1
        continue
      }
      const candidate = current === "/" ? `/${part}` : `${current}/${part}`
      if (replaced(candidate, !last)) {
        refusal ??= `${candidate} was replaced while it was used`
        return undefined
      }
      if (pseudo(candidate)) {
        refusal ??= cannotFollow(`openat2 with RESOLVE flags through ${candidate}`)
        return undefined
      }
      const kind = kindOf(placed(candidate))
      if (kind === undefined) {
        // A file the call opened and the run then removed was found, and the record says it was removed.
        if (walk.existence === "found") note(candidate, "found")
        else if (!last || walk.reads || walk.existence === "missing") {
          note(candidate, last && walk.opened !== undefined ? "found" : "missing")
        }
        return candidate
      }
      if (kind.link !== undefined && (!last || walk.follow)) {
        note(candidate, "found")
        links += 1
        if (noLinks || links > maximumLinks) return undefined
        if (kind.link.startsWith("/")) {
          if (beneath) return undefined
          current = inRoot ? start : "/"
          depth = 0
        }
        queue.unshift(...kind.link.split("/").filter((part) => part !== "" && part !== "."))
        continue
      }
      // A directory on the way decides the walk only where the walk keeps to its start: elsewhere a link put there
      // leads where an open of the same path leads.
      if (last ? walk.reads && walk.existence === undefined : beneath || inRoot || !kind.directory) {
        note(candidate, "found")
      }
      if (!last && !kind.directory) return undefined
      current = candidate
      depth += 1
    }
    if (walk.existence !== undefined) note(current, walk.existence)
    return current
  }

  // Match both spellings of a moved name. The rename and the read can reach its parent through different links.
  for (const raw of trace.renamed ?? []) {
    movedNames.add(placed(raw))
    const path = named(raw)
    if (path !== undefined) movedNames.add(path)
  }
  // A transient link's target can only be reconstructed while the link exists.
  // Check every component, including one visited before a ".." in the path.
  if (checkReplacements) {
    const traversed = function*() {
      yield* trace.found.keys()
      yield* trace.listed.keys()
      for (const walk of trace.walks ?? []) {
        yield walk.path.startsWith("/") && !walk.resolve.includes("RESOLVE_IN_ROOT")
          ? walk.path
          : spelled(`${walk.start}/${walk.path}`)
        if (walk.opened !== undefined) yield walk.opened
      }
    }
    for (const raw of traversed()) {
      for (let path = raw; path !== "/"; path = NodePath.posix.dirname(path)) {
        if (replaced(path, path !== raw)) return { refusal: `${path} was replaced while it was used` }
      }
    }
  }
  const truncated = new Set<string>()
  const renamedOver = new Set<string>()
  const contentReads = new Set<string>()
  const events: Array<
    readonly [
      at: number,
      kind: "found" | "name" | "missing" | "made" | "emptied" | "listed" | "walk" | "required",
      path: string
    ]
  > = []
  for (const [index, walk] of (trace.walks ?? []).entries()) events.push([walk.at, "walk", String(index)])
  // What the run found of its own after it made it is its own already.
  for (const [path, at] of trace.found) {
    if (!(ownName(path) && trace.made.get(path)! < at)) events.push([at, "found", path])
  }
  for (const [path, at] of trace.unfollowed ?? []) events.push([at, "name", path])
  for (const [path, at] of trace.missing) events.push([at, "missing", path])
  for (const [path, at] of trace.required ?? []) events.push([at, "required", path])
  for (const [path, at] of trace.made) events.push([at, "made", path])
  // A name emptied when or after the run made it says nothing its making did not: an install opens each file it
  // writes with both, 480,000 times in eliza's.
  for (const [path, at] of trace.emptied) {
    const madeAt = trace.made.get(path)
    if (madeAt === undefined || madeAt > at) events.push([at, "emptied", path])
  }
  // A directory the run made and listed holds only what it put there: its listing says nothing it did not make.
  for (const [path, at] of trace.listed) {
    if (!(trace.built?.has(path) === true && (trace.made.get(path) ?? at) < at)) events.push([at, "listed", path])
  }
  // A program a run starts can name another that the kernel starts for it.
  for (const [path, at] of trace.started) {
    const chain = interpreters(placed(path), io)
    if (chain === undefined) return { refusal: `the ELF program headers of ${path} could not be read` }
    for (const interpreter of chain) events.push([at, "found", interpreter])
  }
  events.sort((left, right) => left[0] - right[0])
  for (const [, kind, raw] of events) {
    if (kind === "walk") {
      const walk = trace.walks![Number(raw)]!
      if (tooLong(`${walk.start}/${walk.path}`)) {
        refusal ??= cannotFollow(`a path longer than ${maximumPath} bytes`)
        continue
      }
      const ended = walkResolved(walk)
      if (walk.reads && walk.opened !== undefined) contentReads.add(placed(spelled(walk.opened)))
      // The kernel names the file the call opened: a walk that ended elsewhere did not see the run's file system.
      if (walk.opened !== undefined && (ended === undefined || placed(ended) !== placed(spelled(walk.opened)))) {
        refusal ??= `its trace does not say where ${walk.path} led`
      }
      continue
    }
    if (pseudo(raw)) continue
    if (tooLong(raw)) {
      refusal ??= cannotFollow(`a path longer than ${maximumPath} bytes`)
      continue
    }
    // What a run made, found missing or looked at without following is the name itself: a link put there since
    // leads somewhere the run never looked.
    const path = kind === "made" || kind === "missing" || kind === "name" ? named(raw) : resolve(raw, [], true)
    if (path === undefined || !visible(path)) continue
    if (kind === "found") contentReads.add(path)
    if (kind === "required") {
      if (!entries.has(path)) truncated.add(path)
      touch(path, "found")
      continue
    }
    if (kind === "listed") {
      const entry = touch(path, "found")
      if (!entry.made) entry.listed = true
      continue
    }
    touch(path, kind === "emptied" ? "made" : kind === "name" ? "found" : kind)
  }
  const touched = new Set<string>()
  const fetched = new Set<string>()
  /** Notes a path the run wrote under the name `raw`. */
  const noteWritten = (written: string, raw: string): void => {
    const entry = entries.get(written)
    if (entry !== undefined) entry.changed = true
    if (visible(written)) touched.add(written)
    if (trace.fetched.has(raw)) fetched.add(written)
  }
  function* writtenPaths(): Iterable<readonly [raw: string, path: string, real: string]> {
    for (const raw of trace.changed) {
      if (pseudo(raw)) continue
      if (tooLong(raw)) {
        refusal ??= cannotFollow(`a path longer than ${maximumPath} bytes`)
        continue
      }
      // A write may touch both an alias named by the run and the file it led to.
      const path = named(raw)
      if (path === undefined) continue
      yield [raw, path, ownName(raw) ? path : resolve(raw) ?? path]
    }
  }
  for (const [raw, path, real] of writtenPaths()) {
    noteWritten(path, raw)
    // Making a name writes the name: a link the run made leads to a file the run may never have written.
    if (real !== path) {
      const entry = entries.get(real)
      if (!trace.made.has(raw)) noteWritten(real, raw)
      else if (entry !== undefined) entry.changed = true
    }
    // The names it wrote count in any directory it listed or inspected: those are left out of its listing and link count.
    const slash = path.lastIndexOf("/")
    const parent = slash > 0 ? path.slice(0, slash) : NodePath.posix.dirname(path)
    const parentEntry = entries.get(parent)
    if (parentEntry === undefined || (!parentEntry.listed && kindOf(parent)?.directory !== true)) continue
    let names = own.get(parent)
    if (names === undefined) own.set(parent, names = new Set())
    names.add(slash > 0 ? path.slice(slash + 1) : NodePath.posix.basename(path))
  }
  for (const raw of trace.meta ?? []) {
    if (pseudo(raw) || tooLong(raw)) continue
    const path = named(raw)
    if (path === undefined) continue
    const real = ownName(raw) ? path : resolve(raw) ?? path
    const entry = entries.get(path)
    if (entry !== undefined) entry.meta = true
    if (real !== path) {
      const target = entries.get(real)
      if (target !== undefined) target.meta = true
    }
  }
  // Two directories swapped swap all below them: a file read below one afterwards held what was below the other.
  // A name gone by the end may have been either.
  for (const pair of trace.exchanged ?? []) {
    const kinds = pair.map((path) => pseudo(path) ? undefined : kindOf(placed(path)))
    if (kinds.some((kind) => kind === undefined || kind.directory)) {
      refusal ??= cannotFollow("renameat2 with RENAME_EXCHANGE of a directory")
    } else if (kinds.some((kind) => kind?.link !== undefined)) {
      refusal ??= cannotFollow("renameat2 with RENAME_EXCHANGE of a symbolic link")
    }
  }
  // A file a call opened below a descriptor is the one its answer names, or the trace placed the descriptor wrong.
  for (const [path, named, opened] of trace.reached ?? []) {
    if (refusal === undefined && resolve(named) !== placed(opened)) {
      refusal = `its trace does not say where ${path} led`
    }
  }
  // A workspace link ending at a process's own descriptor or executable cannot be resolved in this
  // process. Its trace must independently account for opening or starting the same file.
  for (const [path, named, opened] of trace.openedPaths ?? []) {
    if (refusal !== undefined) break
    const resolved = resolve(named)
    const actual = placed(opened)
    if (resolved === actual) continue
    const link = resolved === undefined ? undefined : processLinkOf(resolved)
    if (
      link !== undefined && link !== "up" && typeof link.process !== "number" && link.thread === undefined &&
      link.rest.length === 0 && (link.link === "fd" || link.link === "exe") && entries.get(actual)?.first === "found"
    ) continue
    refusal = `its trace does not say where ${path} led`
  }
  if (refusal !== undefined) return { refusal }

  const inside = (path: string): string =>
    path === options.root ? "." : under(path, options.root) ? path.slice(options.root.length + 1) : path
  /** Whether somebody changed a path after the run began. */
  const moved = (path: string): boolean => io.lstat(path).ctimeMs >= options.startedMs
  const made = new Set<string>()
  for (const raw of trace.made.keys()) {
    const path = pseudo(raw) ? undefined : named(raw)
    if (path !== undefined && visible(path)) made.add(path)
  }
  /** The names the run removed or moved away, and those it took away unseen ({@link Trace.unlinked}). */
  const takenAway = new Set<string>()
  const unseen = new Set<string>()
  for (const [raws, paths] of [[trace.removed, takenAway], [trace.unlinked ?? [], unseen]] as const) {
    for (const raw of raws) {
      const path = pseudo(raw) || tooLong(raw) ? undefined : named(raw)
      if (path !== undefined) paths.add(path)
    }
  }
  // A successful first rmdir proves emptiness only when no descendant or ancestor write could hide an earlier
  // entry. Alias rewrites, mount namespaces and another producer's outputs leave such a preimage unverified.
  const emptyBefore = new Set<string>()
  if (
    trace.removedEmpty !== undefined && mounts.length === 0 && !trace.transientLinks?.size &&
    (options.producers?.length ?? 0) === 0
  ) {
    for (const raw of trace.removedEmpty) {
      if (
        trace.built?.has(raw) !== true || entries.get(raw)?.listed !== false ||
        !takenAway.has(raw) || named(raw) !== raw || resolve(raw) !== raw
      ) continue
      const measured = options.found?.get(raw)
      if (measured !== undefined && measured !== "d") continue
      let parent = NodePath.posix.dirname(raw)
      while (parent !== "/" && !touched.has(parent)) parent = NodePath.posix.dirname(parent)
      if (parent === "/") emptyBefore.add(raw)
    }
  }
  if (emptyBefore.size > 0) {
    for (const [, path, real] of writtenPaths()) {
      for (const child of [path, real]) {
        for (let parent = NodePath.posix.dirname(child); parent !== "/"; parent = NodePath.posix.dirname(parent)) {
          emptyBefore.delete(parent)
        }
      }
    }
  }
  // A name the run wrote without first looking at it, where no call says nothing was there: whether something was
  // there is not in the trace. Where the commit holds the name, something was. A file written so without being
  // emptied (opened to append, or to write part of it) keeps bytes the run did not write, so it is an input, held
  // as the run found it. A file emptied so is the run's own by its bytes, but its name was there for whatever
  // listed its directory: the name counts in that listing again, and a commit that takes it away is a change.
  {
    const blind: Array<string> = []
    const emptiedOver: Array<string> = []
    for (const [raw, path, real] of writtenPaths()) {
      for (const candidate of real !== path && !trace.made.has(raw) ? [path, real] : [path]) {
        if (candidate === options.root || !under(candidate, options.root) || trace.exclusive?.has(raw)) continue
        const entry = entries.get(candidate)
        if (entry === undefined) blind.push(candidate)
        else if (entry.first === "made" && candidate === path) emptiedOver.push(candidate)
      }
    }
    const asked = [...new Set([...blind, ...emptiedOver])]
    const commit = asked.length === 0 ? undefined : (options.held ?? heldByGit(options.root))(asked.map(inside))
    if (commit !== undefined) {
      for (const path of blind) {
        if (!commit.has(inside(path)) || entries.has(path)) continue
        entries.set(path, { first: "found", made: false, changed: true, meta: false, listed: false })
      }
      for (const path of emptiedOver) {
        if (!commit.has(inside(path))) continue
        const slash = path.lastIndexOf("/")
        own.get(path.slice(0, slash))?.delete(path.slice(slash + 1))
        if (made.has(path)) {
          entries.set(path, { first: "found", changed: true, made: true, meta: false, listed: false })
          renamedOver.add(path)
        }
      }
    }
  }
  const producers = options.producers ?? []
  /** The last step the run depends on that wrote a path, or made a directory above it. */
  const producerOf = (path: string): number | undefined => {
    for (let index = producers.length - 1; index >= 0; index -= 1) {
      const producer = producers[index]!
      if (producer.touched.has(path)) return index
      for (let above = NodePath.posix.dirname(path); above !== "/"; above = NodePath.posix.dirname(above)) {
        if (producer.made.has(above)) return index
      }
    }
    return undefined
  }
  const from: Array<readonly [string, string]> = []
  const places = new Map<number, number>()
  /** The place in `from` of the step that wrote a path, when one did. */
  const placeOf = (path: string): number | undefined => {
    const producer = producerOf(path)
    if (producer === undefined) return undefined
    let place = places.get(producer)
    if (place === undefined) {
      place = from.length
      places.set(producer, place)
      from.push([producers[producer]!.label, producers[producer]!.id])
    }
    return place
  }
  /** The files of the workspace a name counts in, asked of git before the search when there is much to search. */
  const toldBefore = (given: Variables): ReadonlySet<string> | undefined => {
    const files: Array<string> = []
    let bytes = 0
    for (const [path, entry] of entries) {
      if (entry.first === "made" || !under(path, options.root) || !visible(path)) continue
      try {
        const stats = io.lstat(path)
        if (!stats.isFile()) continue
        bytes += stats.size
      } catch {
        continue
      }
      files.push(path)
    }
    if (bytes < (given.searchFirstAbove ?? searchedFirst)) return undefined
    const data = (given.readAsData ?? []).map((path) => NodePath.posix.join(options.root, path))
    const kept = files.filter((file) => !data.some((directory) => under(file, directory)))
    const left = (given.ignored ?? ignoredByGit(options.root))(kept)
    return new Set(kept.filter((file) => !left.has(file)))
  }
  const statTargets = new Set<string>()
  for (const raw of trace.stated ?? []) {
    if (pseudo(raw) || tooLong(raw)) continue
    const path = resolve(raw, [], true)
    if (path !== undefined && visible(path)) statTargets.add(path)
  }
  for (const raw of trace.statedUnfollowed ?? []) {
    if (pseudo(raw) || tooLong(raw)) continue
    const path = named(raw)
    if (path !== undefined && visible(path)) statTargets.add(path)
  }
  const reads: Array<readonly [string, string] | readonly [string, string, string]> = []
  const given: Array<NonNullable<Record["given"]>[number]> = []
  const lists: Array<Record["lists"][number]> = []
  const links: Array<NonNullable<Record["links"]>[number]> = []
  const stats: Array<NonNullable<Record["stats"]>[number]> = []
  const temporary = options.temporary ?? []
  if (variables !== undefined && variableNames.length > 0) telling = toldBefore(variables)
  // What the run made is no input of it, so it is left out before the paths are put in order: an install makes
  // hundreds of thousands, and ordering them all took about two seconds.
  const inputs: Array<string> = []
  for (const [path, entry] of entries) if (entry.first !== "made" && visible(path)) inputs.push(path)
  for (const path of inputs.sort(byCodeUnit)) {
    const entry = entries.get(path)!
    // What a locked install wrote outside the workspace is the package manager's own cache and scratch files,
    // in a home directory or a temporary one: a machine's home may itself lie in a temporary directory. What it
    // installs is fixed by the lockfile the run read, and it writes its cache again when a file of it is missing
    // or other: whatever the install found there first is no input of the run.
    if (fetched.has(path) && !under(path, options.root)) continue
    // An installer probes for an absent name, then creates it with O_TRUNC.
    // Preserve both absence and the output digest. Parsing an unread output as
    // input code would make the installer depend on its dependencies' env reads.
    // Check the original lookups too, including reads of newly created names.
    const outputOnly = entry.first === "missing" && entry.made && entry.changed &&
      trace.emptied.has(path) && !trace.made.has(path) && !trace.found.has(path) &&
      !contentReads.has(path) && under(path, options.root) && EnvironmentReads.isSource(path)
    const state = outputOnly ? measure(path, io) : measured(path)
    // A path longer than the system takes cannot be looked at, and neither can what a link there leads to: the
    // run's reads cannot all be known, and a state that only says so would match again whatever the run read.
    if (state === "!ENAMETOOLONG") {
      return { refusal: `it reached ${inside(path).slice(0, 60)}…, a path longer than this system can look at` }
    }
    // So is any path that cannot be read now, whatever the reason: a file too large for the reader, one the run
    // could read with rights the build does not have, a failure of the disk. The state would say only that, for
    // every content the file may hold.
    if (unread(state)) return { refusal: unreadable(inside(path), state) }
    // O_CREAT can open an existing file. A later lookup (including fstat on the returned descriptor)
    // saw the run's own file only if the pre-run tree proves absence and no producer supplied it.
    if (
      entry.first === "found" && entry.changed && trace.possiblyCreated?.has(path) &&
      under(path, options.root) && producerOf(path) === undefined &&
      (state === absent
        ? trace.removed.has(path)
        : state.startsWith("f:") && !takenAway.has(path) && !movedNames.has(path) &&
          !trace.transientLinks?.size && !entry.made && !entry.listed) &&
      (options.found?.get(path) ?? options.before?.(path)) === absent
    ) {
      // The command can inspect or append to an existing file. Even bytes identical to the
      // output would be a different input on the next run. Only absence can match.
      reads.push([inside(path), absent])
      continue
    }
    if (entry.first === "missing") {
      reads.push(state !== absent && entry.made ? [inside(path), state, absent] : [inside(path), absent])
      continue
    }
    if (!entry.changed) {
      if (state === absent) return { refusal: `${inside(path)} was removed while it ran` }
      if (!entry.meta && state !== "d" && moved(path)) return { refusal: `${inside(path)} changed while it ran` }
    }
    const place = producers.length === 0 ? undefined : placeOf(path)
    // Two processes can report a start before the rename that supplied its executable.
    // If the checkout proves the name was absent, no input can explain that order.
    if (
      place === undefined && movedNames.has(path) &&
      (trace.started.get(path) ?? Infinity) < (trace.made.get(path) ?? -1) &&
      (options.found?.get(path) ?? options.before?.(path)) === absent
    ) return { refusal: racingExec }
    // A path the run found and then changed is held only as it found it, never as it left it: a file it wrote
    // again, a file or a directory it removed or moved away, a name it put something else at. The run read what
    // was there before, so a tree where the path is already as the run left it (removed, say) is not the tree
    // the run read. Where what it found was not measured, the third state is `?` (never matches): the row still
    // marks a path the run changes, so the next run measures it before it begins.
    //
    // A directory that is still one is held as the run left it where the run never replaced its name.
    // The entries and link count of the original directory can be measured there. Its names and its count of
    // directories are held by their own rows. A name the run took away unseen is held as any name that is no
    // directory: that one was there is all the run learned.
    const steady = state === "d" && !(entry.made || takenAway.has(path))
    // The pristine checkout cannot stand in for bytes an earlier step produced, and a path the run found
    // there can never have a preimage of absent.
    const preimage = () => {
      const prior = options.found?.get(path) ?? (place === undefined ? options.before?.(path) : undefined)
      return prior === absent ? undefined : prior
    }
    const before = !entry.changed || steady
      ? undefined
      : truncated.has(path)
      ? ((made.has(path) || takenAway.has(path) ? preimage() : state)?.startsWith("f:") ? regularOnly : unmeasured)
      : renamedOver.has(path) && !contentReads.has(path)
      ? (state === "d" ? unmeasured : nameOnly)
      : state === absent && unseen.has(path) && !contentReads.has(path)
      ? nameOnly
      : preimage() ?? unmeasured
    const emptyDigest = state === "d" && emptyBefore.has(path)
      ? createHash("sha256").update("[]").digest("hex")
      : undefined
    const knownEmpty = emptyDigest !== undefined && listing(path, [], io, mounts) === emptyDigest
    const prior = knownEmpty ? "d" : before === undefined ? undefined : priorOf(before, entry.listed)
    if (place !== undefined) {
      given.push(prior === undefined ? [inside(path), state, place] : [inside(path), state, place, prior])
    } else reads.push(prior === undefined ? [inside(path), state] : [inside(path), state, prior])
    if (statTargets.has(path) && !entry.changed && !entry.meta) {
      try {
        const rawStats = io.lstat(path)
        stats.push([inside(path), rawStats.mode & 0o7777, rawStats.isDirectory() ? -1 : rawStats.nlink])
      } catch {
        return { refusal: `${inside(path)} cannot be inspected now` }
      }
    }
    if (knownEmpty) {
      lists.push([inside(path), emptyDigest, []])
      continue
    }
    const ignoredChildren = (directory: string): ReadonlyArray<string> => {
      const declared = (options.ignore ?? []).flatMap((ignoredPath) => {
        const clean = NodePath.posix.normalize(ignoredPath)
        if (clean === "/" || NodePath.posix.dirname(clean) !== directory) return []
        const name = NodePath.posix.basename(clean)
        return name !== "" && !visible(`${directory}/${name}`) ? [name] : []
      })
      return [...namesIn(directory, io).filter((name) => !visible(`${directory}/${name}`)), ...declared]
    }
    if (!entry.listed) {
      if (
        state === "d" && path !== "/" &&
        (path === options.root || under(path, options.root) ||
          (!under(options.root, path) && !temporary.some((dir) => under(dir, path))))
      ) {
        const names = [
          ...new Set([...(own.get(path) ?? []), ...ignoredChildren(path), ...mountView(path, mounts).children.keys()])
        ]
          .sort(byCodeUnit)
        const added: Array<readonly [string, number]> = []
        if (place === undefined && producers.length > 0) {
          for (const name of namesIn(path, io)) {
            if (names.includes(name)) continue
            const writer = placeOf(`${path}/${name}`)
            if (writer !== undefined) added.push([name, writer])
          }
        }
        const count = dirLinks(path, [...names, ...added.map(([name]) => name)], io)
        if (count !== undefined) {
          links.push(added.length === 0 ? [inside(path), count, names] : [inside(path), count, names, added])
        }
      }
      continue
    }
    const names = [...new Set([...(own.get(path) ?? []), ...ignoredChildren(path)])].sort(byCodeUnit)
    // In a directory no step made, the names a step added are that step's: each is checked on its own.
    const added: Array<readonly [string, number, string]> = []
    if (place === undefined && producers.length > 0) {
      for (const name of namesIn(path, io)) {
        if (names.includes(name)) continue
        const child = NodePath.posix.join(path, name)
        const writer = placeOf(child)
        if (writer === undefined) continue
        const type = listedType(child, io)
        if (type === undefined || type === absent) {
          return { refusal: `${inside(child)}, which it listed, cannot be inspected now` }
        }
        added.push([name, writer, type])
      }
    }
    const digest = listing(path, [...names, ...added.map(([name]) => name)], io, mounts)
    if (digest === undefined) {
      // No directory now: the run removed it or put something else there, and its row holds it as nothing matches
      // ({@link priorOf}). A directory that cannot be listed now leaves what the run listed there unknown.
      if (state === "d") return { refusal: `${inside(path)}, which it listed, cannot be listed now` }
      continue
    }
    // A directory the run itself removed, made or renamed changed because the run changed it, as a file it wrote
    // did: it is compared with what the run left there.
    if (
      names.length === 0 && !entry.changed && !entry.meta && moved(path) && mountView(path, mounts).children.size === 0
    ) {
      return { refusal: `${inside(path)} changed while it ran` }
    }
    lists.push(added.length === 0 ? [inside(path), digest, names] : [inside(path), digest, names, added])
  }
  const survivors = [...touched].filter((path) => path !== options.root && there(path)).sort(byCodeUnit)
  /** Whether the run wrote a path, or made a directory above it. */
  const wrote = (path: string, among: ReadonlySet<string>): boolean => {
    if (among.has(path)) return true
    for (let above = NodePath.posix.dirname(path); above !== "/"; above = NodePath.posix.dirname(above)) {
      if (among.has(above) && made.has(above)) return true
    }
    return false
  }
  /**
   * Where the run made names its commit held nothing at ({@link Record.made}): each name of the workspace the run
   * wrote and did not find there, raised to the highest directory on its way that the commit holds nothing in. A
   * name the commit holds, as a tracked file the run wrote again, is none. `undefined` where git cannot say: a
   * workspace that is no checkout has no commit to put a name there.
   */
  const madePlaces = (): ReadonlyArray<string> | undefined => {
    const names = new Set<string>()
    // No commit holds the repository's own store.
    const store = `${options.root}/.git`
    for (const path of [...touched, ...made]) {
      if (path === options.root || !under(path, options.root) || under(path, store) || fetched.has(path)) continue
      const entry = entries.get(path)
      if (entry !== undefined && entry.first !== "made") continue
      names.add(inside(path))
    }
    if (names.size === 0) return []
    const ways = new Set<string>()
    for (const name of names) {
      for (let end = name.indexOf("/"); end >= 0; end = name.indexOf("/", end + 1)) ways.add(name.slice(0, end))
      ways.add(name)
    }
    const commit = (options.held ?? heldByGit(options.root))([...ways])
    if (commit === undefined) return undefined
    const found = new Set<string>()
    for (const name of names) {
      for (let end = name.indexOf("/");; end = name.indexOf("/", end + 1)) {
        const at = end < 0 ? name : name.slice(0, end)
        if (!commit.has(at)) {
          found.add(at)
          break
        }
        if (end < 0) break
      }
    }
    return [...found].sort(byCodeUnit)
  }
  /** The variables the run could have used, each with what it held. */
  const used = (given: Variables): ReadonlyArray<readonly [string, string]> => {
    const names = new Set(given.shown)
    for (const name of sourceReads.finish()) names.add(name)
    const command = EnvironmentReads.commandNames(given.text)
    for (const name of variableNames) if (command.has(name)) names.add(name)
    // A name in a file git leaves out, such as an installed tool, says nothing: many tools hold names they never
    // act on. Nor does one in a file the run reads as data, such as a workflow that names what its runner sets. A
    // name in the rest of the workspace's own text is the run's to read.
    const data = (given.readAsData ?? []).map((path) => NodePath.posix.join(options.root, path))
    const holders = [...new Set([...naming.values()].flat())]
      .filter((file) => !data.some((directory) => under(file, directory)))
    const left = holders.length === 0 || telling !== undefined
      ? new Set<string>()
      : (given.ignored ?? ignoredByGit(options.root))(holders)
    const counted = new Set(holders.filter((file) => !left.has(file)))
    // A value made up for each run, such as a CI run's id, is nothing a file can be compared with: a file naming it
    // is code that may use it, and the run used it only when its value shows.
    const byValue = new Set(given.byValue)
    for (const [name, files] of naming) {
      if (!byValue.has(name) && files.some((file) => counted.has(file))) names.add(name)
    }
    // A value in a file the run wrote and left. What a locked install fetched is fixed by a lockfile, not by the run.
    const sought = variableNames.flatMap((name) => {
      const value = given.values[name]
      return names.has(name) || value === undefined || value.length < minimumValueLength ? [] : [[name, value] as const]
    })
    // A file smaller than every value, or no file, holds none of them, and is not read.
    const fewest = Math.min(...sought.map(([, value]) => fewestBytes(value)))
    for (const path of sought.length === 0 ? [] : survivors) {
      if (wrote(path, fetched)) continue
      let data: Buffer
      try {
        const stats = io.lstat(path)
        if (!stats.isFile() || stats.size < fewest) continue
        data = io.readFile(path)
      } catch {
        // A file that cannot be read may hold any of them.
        for (const [name] of sought) names.add(name)
        break
      }
      for (const [name, value] of sought) if (bytesHoldValue(data, value)) names.add(name)
    }
    return [...names].sort(byCodeUnit).map((name) => [name, heldAs(given.values[name])] as const)
  }
  const held = variables === undefined ? [] : used(variables)
  const madeAt = madePlaces()
  const limits = options.limits ?? keptLimits
  /** A path as it is kept: from the root inside the workspace, absolute under a temporary directory. */
  const keptAs = (path: string): string | undefined =>
    under(path, options.root)
      ? inside(path)
      : temporary.some((directory) => under(path, directory))
      ? path
      : undefined
  // What the run removed and left removed. A path that was there before the run and is gone after it is part of
  // what the run left: a step that only cleans up leaves nothing else, and a run answered from its record still
  // has to find those paths gone. A path the run made and removed again was never there for anyone else.
  const removedNames = new Set<string>()
  const omittedPaths = new Set<string>()
  let cleared = false
  for (const raw of trace.removed) {
    const path = pseudo(raw) ? undefined : named(raw)
    if (path === undefined || !visible(path) || there(path)) continue
    const name = keptAs(path)
    if (name === undefined) {
      omittedPaths.add(path)
      continue
    }
    removedNames.add(name)
    if (entries.get(path)?.first === "found") cleared = true
  }
  const gone = [...removedNames].sort(byCodeUnit)
  const body = {
    reads,
    lists,
    ...(links.length === 0 ? {} : { links }),
    ...(stats.length === 0 ? {} : { stats }),
    ...(from.length === 0 ? {} : { from, given }),
    ...(survivors.length > 0 || cleared || omittedPaths.size > 0 ? { left: true as const } : {}),
    ...(madeAt === undefined || madeAt.length === 0 ? {} : { made: madeAt }),
    ...(held.length === 0 ? {} : { variables: held }),
    ...(options.running === true ? { running: true as const } : {}),
    ...(options.served === undefined || options.served.length === 0 ? {} : { served: options.served })
  }
  const record = { ...body, id: idOf(body) }
  if (survivors.length === 0 && !cleared && omittedPaths.size === 0) return { record, made, touched }

  const survivorSet = new Set(survivors)
  let incomplete = false
  const leaves = (): Left | { readonly refusal: string } => {
    const keep: Array<string> = []
    const outside: Array<readonly [string, string]> = []
    let bytes = 0
    for (const path of survivors) {
      const name = keptAs(path)
      if (name === undefined) {
        // A package manager fills its own cache again when a file of it is missing.
        if (wrote(path, fetched)) {
          omittedPaths.add(path)
          continue
        }
        const state = measure(path, io)
        // What cannot be read cannot be held to what the run left there.
        if (unread(state)) return { refusal: `it left ${path} outside the workspace, which cannot be read` }
        outside.push([path, state])
        if (outside.length > limits.outside) return { refusal: "it left too many files outside the workspace to keep" }
        continue
      }
      if (under(path, `${options.root}/.git`)) return { refusal: `it wrote ${name}, in the repository's own store` }
      const stats = io.lstat(path)
      if (stats.isSymbolicLink()) {
        const target = NodePath.posix.resolve(NodePath.posix.dirname(path), io.readlink(path))
        if (keptAs(target) === undefined && wrote(target, touched)) {
          return { refusal: `${name} is a link to ${target}, which it wrote outside the workspace` }
        }
      } else if (stats.isFile()) bytes += stats.size
      // A socket or a pipe a process left is nothing to put back.
      else if (!stats.isDirectory()) {
        incomplete = true
        continue
      } else if (made.has(path) || movedNames.has(path)) {
        try {
          // Listed anew: a child that appeared while the reads were measured is not in what is kept.
          for (const child of (options.io ?? defaultIo).readdir(path)) {
            const childPath = path === "/" ? `/${child}` : `${path}/${child}`
            if (visible(childPath) && !survivorSet.has(childPath)) {
              incomplete = true
              break
            }
          }
        } catch {
          incomplete = true
        }
      }
      keep.push(name)
      if (keep.length > limits.paths || bytes > limits.bytes) return { refusal: "it left too much to keep" }
    }
    if (gone.length > limits.paths) return { refusal: "it left too much to keep" }
    return { keep, gone, outside }
  }
  const left = leaves()
  const omitted = [...omittedPaths].sort(byCodeUnit)
  return {
    record,
    made,
    touched,
    left,
    ...("refusal" in left || omitted.length === 0 ? {} : { omitted }),
    ...("refusal" in left || !incomplete ? {} : { incomplete: true as const })
  }
}

/**
 * Whether what a kept record's run left outside the workspace is still as
 * the run left it. The kept files stand for the run only then: a step after
 * it may read a program the run installed in the home directory.
 *
 * @category recording
 * @since 1.0.0
 */
export const outsideHolds = (stored: Record, measured: (path: string) => string = measure): boolean =>
  outsideChanged(stored, measured) === undefined

/**
 * The first path a kept record's run left outside the workspace that is no
 * longer as the run left it, or `undefined` when all of them are: why the
 * kept files cannot stand for the run.
 *
 * @category recording
 * @since 1.0.0
 */
export const outsideChanged = (stored: Record, measured: (path: string) => string = measure): string | undefined =>
  (stored.kept?.outside ?? []).find(([path, state]) => !same(measured(path), state))?.[0]

/**
 * The modification times to give the files of a run that are put back, in
 * nanoseconds, each for the time at the same place in `times`: the files as
 * if the run had just ended.
 *
 * A build tool that compares times, as `make` does, must find what a step
 * built newer than the sources it was built from, and the step's own files
 * in the order the step wrote them. The times an archive holds are the old
 * run's: older than a checkout made today. One time for every file would
 * lose their order. So the times move together, the newest to `now`, and
 * every one lands after `after`, the moment the files began to be put back:
 * whatever was there before is older than each of them.
 *
 * The times move by one offset when the run's files span less time than
 * there is between `after` and `now`. A run that took longer keeps the
 * order of its files and nothing else of their times: each distinct time
 * gets a place of its own, evenly spaced, ending at `now`.
 *
 * @category recording
 * @since 1.0.0
 */
export const putBackTimes = (times: ReadonlyArray<bigint>, after: bigint, now: bigint): ReadonlyArray<bigint> => {
  const distinct = [...new Set(times)].sort((left, right) => left < right ? -1 : 1)
  if (distinct.length === 0) return []
  const newest = distinct[distinct.length - 1]!
  const room = now > after ? now - after : 0n
  if (newest - distinct[0]! < room) return times.map((time) => time + (now - newest))
  const apart = room / BigInt(distinct.length)
  const place = new Map(distinct.map((time, index) => [time, BigInt(distinct.length - 1 - index)]))
  return times.map((time) => now - place.get(time)! * apart)
}

/**
 * Whether a name in a kept archive may be put back: a path inside the
 * workspace, written from its root in one spelling and never in a `.git`
 * directory at any depth, or an absolute path under one of the temporary
 * directories.
 *
 * @category recording
 * @since 1.0.0
 */
export const keptName = (name: string, temporary: ReadonlyArray<string>): boolean => {
  const parts = name.split("/")
  if (name === "" || name.includes("\0") || parts.includes("..")) return false
  // No `.`: `./.git/hooks/x` is in the repository's store under another spelling. No `.git` at any depth: a
  // nested repository's store runs what is put in it as the outer one's does.
  if (!name.startsWith("/")) return !parts.some((part) => part === "" || part === "." || part === ".git")
  return !parts.includes(".") && temporary.some((directory) => name.startsWith(`${directory}/`))
}

/** The names in a directory, sorted; none when it cannot be listed. */
const namesIn = (path: string, io: Io): ReadonlyArray<string> => {
  try {
    return [...io.readdir(path)].sort(byCodeUnit)
  } catch {
    return []
  }
}

/** Whether anything is at a path. */
const present = (path: string, io: Io): boolean => {
  try {
    io.lstat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Turns a trace into the record of what its run read, or says why the run
 * stores nothing: {@link observe} without the paths the run wrote.
 *
 * @category recording
 * @since 1.0.0
 */
export const record = (
  trace: Trace,
  options: Parameters<typeof observe>[1]
): Record | { readonly refusal: string } => {
  const observed = observe(trace, options)
  return "refusal" in observed ? observed : observed.record
}

/**
 * The programs the kernel starts in order to start `path`: the interpreter a
 * script's first line names, and the loader a dynamically linked program
 * names. Neither is opened by a system call, so no trace shows them.
 */
const interpreters = (path: string, io: Io): ReadonlyArray<string> | undefined => {
  const named: Array<string> = []
  let current = path
  for (let depth = 0; depth < 4; depth += 1) {
    let head: Buffer
    try {
      head = io.head(current, 64 * 1024)
    } catch {
      break
    }
    let next: string | undefined
    if (head[0] === 0x23 && head[1] === 0x21) {
      next = /^#!\s*(\S+)/.exec(head.subarray(0, 512).toString("latin1"))?.[1]
    } else if (head.length >= 6 && head.readUInt32BE(0) === 0x7f454c46 && head[4] === 2 && head[5] === 1) {
      if (head.length < 64) return undefined
      // A 64-bit little-endian ELF file: find the program header that names the loader.
      const offset = Number(head.readBigUInt64LE(0x20))
      const size = head.readUInt16LE(0x36)
      const count = head.readUInt16LE(0x38)
      if (count > 0 && (size < 56 || offset + count * size > head.length)) return undefined
      for (let index = 0; index < count; index += 1) {
        const header = offset + index * size
        if (head.readUInt32LE(header) !== 3) continue
        const from = Number(head.readBigUInt64LE(header + 8))
        const length = Number(head.readBigUInt64LE(header + 0x20))
        if (from + length > head.length) return undefined
        next = head.subarray(from, from + length).toString("latin1").replace(/\0+$/, "")
        break
      }
    }
    if (next === undefined || !next.startsWith("/") || named.includes(next)) break
    named.push(next)
    current = next
  }
  return named
}

/**
 * Says what a record's run read that is no longer the same, or `undefined`
 * when every path it read still holds what the run left there and every
 * variable it could have used holds, in `values`, the value it had. A path a
 * step before the run left is named with that step: `target/a.o, which
 * //:build left, changed` says the build ran again and left other bytes,
 * where `src/a.c changed` names a file of the commit.
 *
 * `answered` gives, for a step the run read files from, the ids of the
 * records that step is answered from while it has written nothing in this
 * run, and `undefined` once what it left is in place: it ran, or its files
 * were put back. A step answered from another of its runs would write other
 * files than this run read, whatever is at those paths now, so the record
 * does not hold. `served` gives the same for a step whose program answered
 * the run ({@link Record.served}), and `undefined` for one that ran: the
 * record holds only while that step is answered from the record it had.
 *
 * @category recording
 * @since 1.0.0
 */
export const changed = (
  stored: Record,
  root: string,
  measured: (path: string) => string = measure,
  io: Io = defaultIo,
  answered: (label: string) => ReadonlySet<string> | undefined = () => undefined,
  values: Variables["values"] = {},
  own: (path: string) => boolean = () => false,
  served: (label: string) => ReadonlySet<string> | undefined = answered,
  holds: (names: ReadonlyArray<string>) => ReadonlySet<string> | undefined = heldByGit(root),
  mounts?: Mounts,
  overlay?: ObservedOverlay.Overlay | undefined
): string | undefined => {
  // A program another step started answered this run: the run holds only with that step answered as it was then.
  for (const [label, id] of stored.served ?? []) {
    if (served(label)?.has(id) !== true) {
      return `the program ${label} started, which it talked to, is not the one it talked to`
    }
  }
  for (const [name, held] of stored.variables ?? []) {
    if (heldAs(values[name]) !== held) return `the variable ${name} has another value`
  }
  const view = overlay === undefined ? undefined : ObservedOverlay.createVirtualView(overlay, root, measured, io)
  const fromExpected = new Map<string, string>(view === undefined ? [] : (stored.from ?? []))
  const absolute = (path: string): string => path === "." ? root : path.startsWith("/") ? path : `${root}/${path}`
  // A matching output can explain a former miss only when the incoming checkout did not supply it.
  // Ask about all such workspace names together, and only if a present name needs that exception.
  let committed: ReadonlySet<string> | undefined
  let checked = false
  const heldCreated = (path: string): boolean | undefined => {
    if (path.startsWith("/")) return undefined
    if (!checked) {
      committed = holds(
        stored.reads.filter(([name, , prior]) => prior === absent && !name.startsWith("/")).map(([name]) => name)
      )
      checked = true
    }
    return committed?.has(path)
  }
  const leftover = (path: string): boolean =>
    stored.left === true && (path.startsWith("/") || heldCreated(path) === false)
  for (const [path, state, other] of cheapestFirst(stored.reads, absolute, io, own)) {
    const abs = absolute(path)
    if (view === undefined) {
      const now = measured(abs)
      if (
        other === undefined
          ? same(now, state)
          : other === absent
          ? now === absent || (same(now, state) && leftover(path))
          : matchesPrior(now, other)
      ) continue
      if (now === absent) return `${path} is gone`
      if (other === absent && stored.made?.includes(path) === true && heldCreated(path) === true) {
        return `${path}, which the run made, is in the commit now`
      }
      // A row with a third state is of a path the run wrote: one it left gone was there when the run found it.
      return state === absent && other === undefined ? `${path} now exists` : `${path} changed`
    }
    const diskNow = measured(abs)
    const virtNow = view.measure(abs)
    if (virtNow === ObservedOverlay.unverified) return `${path} cannot be verified`
    if (other === undefined) {
      if (state === absent) {
        if (virtNow === absent && (diskNow === absent || view.isDeleted(path))) continue
        return `${path} now exists`
      }
      if (same(virtNow, state) && (diskNow === absent || same(diskNow, state))) continue
      return virtNow === absent || diskNow === absent ? `${path} is gone` : `${path} changed`
    }
    if (other === absent) {
      if (view.hasEntry(path)) return `${path} now exists`
      if (
        view.isDeleted(path)
          ? virtNow === absent
          : diskNow === absent
          ? virtNow === absent
          : same(diskNow, state) && leftover(path) && (virtNow === absent || same(virtNow, state))
      ) continue
      if (stored.made?.includes(path) === true && heldCreated(path) === true) {
        return `${path}, which the run made, is in the commit now`
      }
      return `${path} changed`
    }
    if (matchesPrior(virtNow, other) && (diskNow === absent || matchesPrior(diskNow, other))) continue
    return virtNow === absent || diskNow === absent ? `${path} is gone` : `${path} changed`
  }
  // A name the run made where its commit held nothing: the run finds something there once a commit puts it there.
  // What the run itself left there, which git does not track, is no change. Where git cannot say, anything there
  // may be the commit's.
  if (stored.made !== undefined) {
    const held = holds(stored.made)
    if (view === undefined) {
      const there = held ?? new Set(stored.made.filter((name) => present(absolute(name), io)))
      const name = stored.made.find((made) => there.has(made))
      if (name !== undefined) {
        return `${name}, which the run made, ${held === undefined ? "is there now" : "is in the commit now"}`
      }
    } else {
      const givenUnderOrAt = (prefix: string): boolean =>
        (stored.given ?? []).some(([givenPath, givenState, , givenPrior]) =>
          givenPath === prefix
            ? (givenPrior ?? givenState) === "d"
            : givenPath.startsWith(`${prefix}/`) &&
              (givenState !== absent ||
                (givenPrior !== undefined && givenPrior !== absent && givenPrior !== unmeasured))
        )
      for (const name of stored.made) {
        if (held?.has(name) === true) return `${name}, which the run made, is in the commit now`
        if (view.isOmitted(name)) return `${name}, which the run made, cannot be verified`
        const touched = view.hasEntry(name) || view.hasDescendant(name)
        if (held === undefined) {
          if (touched || (!view.isDeleted(name) && present(absolute(name), io))) {
            return `${name}, which the run made, is there now`
          }
          continue
        }
        if (!touched) continue
        const virtState = view.measure(absolute(name))
        if (virtState === ObservedOverlay.unverified) return `${name}, which the run made, cannot be verified`
        if (virtState !== "d" || !givenUnderOrAt(name) || !view.onlyUnchangedOwners(name, fromExpected)) {
          return `${name}, which the run made, is there now`
        }
      }
    }
  }
  for (const [label, id] of stored.from ?? []) {
    if (answered(label)?.has(id) === false && (overlay === undefined || !overlay.coveredLabels.has(label))) {
      return `${label} is answered from another of its runs`
    }
  }
  /** Whether the step at a place in `from` is answered from the record this run read its files under. */
  const again = (place: number): boolean => {
    const [label, id] = stored.from![place]!
    return answered(label)?.has(id) === true
  }
  // A path a step wrote that is missing now is written again as it was when that step is answered from the same
  // record, or proven against a verified upstream output overlay.
  const givenPaths = new Set<string>()
  const pending = new Set<string>()
  for (const [path, state, place, prior] of stored.given ?? []) {
    givenPaths.add(path)
    const abs = absolute(path)
    const left = `${path}, which ${stored.from![place]![0]} left,`
    if (view === undefined) {
      const now = measured(abs)
      const expected = prior ?? state
      if (prior === undefined ? same(now, state) : matchesPrior(now, prior)) continue
      // A file a step before this one left is no file of the commit: the line names the step, which ran again.
      if (prior === unmeasured) return `${left} changed`
      if (now !== absent) return expected === absent ? `${path} now exists` : `${left} changed`
      if (!again(place)) return `${left} is gone`
      pending.add(path)
      continue
    }
    if (prior === unmeasured) return `${left} changed`
    const virtNow = view.measure(abs)
    if (virtNow === ObservedOverlay.unverified) return `${left} cannot be verified`
    const diskNow = measured(abs)
    const expected = prior ?? state
    const virtOk = prior === undefined ? same(virtNow, state) : matchesPrior(virtNow, prior)
    const diskOk = diskNow === absent || (prior === undefined ? same(diskNow, state) : matchesPrior(diskNow, prior))
    if (virtOk && diskOk) continue
    if (virtNow === absent) return `${left} is gone`
    return expected === absent ? `${path} now exists` : `${left} changed`
  }
  const wasAddedDir = (
    active: ObservedOverlay.VirtualView,
    childRel: string,
    place: number
  ): boolean | undefined => {
    for (const [gPath, gState, , gPrior] of stored.given ?? []) {
      if (gPath === childRel) {
        const effective = gPrior ?? gState
        if (effective === "d") return true
        if (effective !== absent && effective !== unmeasured && !unread(effective)) return false
      }
    }
    if (stored.lists.some(([lPath]) => lPath === childRel)) return true
    const prefix = `${childRel}/`
    for (const [gPath, gState, , gPrior] of stored.given ?? []) {
      if (gPath.startsWith(prefix)) {
        const effective = gPrior ?? gState
        if (effective !== absent && effective !== unmeasured && !unread(effective)) return true
      }
    }
    for (const [rPath, rState, rPrior] of stored.reads) {
      if (rPath.startsWith(prefix)) {
        const effective = rPrior ?? rState
        if (effective !== absent && effective !== unmeasured && !unread(effective)) return true
      }
    }
    const [label, oldId] = stored.from![place]!
    const prev = active.previousState(label, oldId, childRel)
    if (prev !== undefined && prev !== absent && !unread(prev)) return prev === "d"
    return undefined
  }
  for (const [path, count, ownNames, added = []] of stored.links ?? []) {
    if (view === undefined && pending.has(path)) continue
    const directory = absolute(path)
    if (view === undefined) {
      if (dirLinks(directory, [...ownNames, ...added.map(([name]) => name)], io) !== count) {
        return `${path} gained or lost a subdirectory`
      }
      for (const [name, place] of added) {
        if (!present(`${directory}/${name}`, io) && !again(place)) {
          return `${path === "." ? "" : `${path}/`}${name} is gone`
        }
      }
      continue
    }
    for (const ownName of ownNames) {
      const childRel = path === "." ? ownName : path === "/" ? `/${ownName}` : `${path}/${ownName}`
      if (view.isOmitted(childRel)) return `${path} cannot be verified`
      if (
        view.hasEntry(childRel) && !givenPaths.has(childRel) &&
        !view.onlyUnchangedOwners(childRel, fromExpected)
      ) {
        return `${path} gained or lost a subdirectory`
      }
    }
    const excluded = [...ownNames, ...added.map(([name]) => name)]
    const virtualCount = dirLinks(directory, excluded, view.io)
    if (view.unverified()) return `${path} cannot be verified`
    if (virtualCount !== count) return `${path} gained or lost a subdirectory`
    if (givenPaths.has(path) && !view.isDeleted(path) && measured(directory) === "d") {
      const diskCount = dirLinks(directory, excluded, io)
      if (diskCount !== count) {
        // A producer may have touched an existing directory (e.g. chmod .) and added children.
        // Before restore, only absent directories from the very same run can explain the deficit.
        const mismatch = `${path} gained or lost a subdirectory`
        if (diskCount === undefined || diskCount > count || overlay === undefined) return mismatch
        let missing = count - diskCount
        const ignored = new Set(excluded)
        for (const name of overlay.childrenByDir.get(path) ?? []) {
          if (ignored.has(name)) continue
          const child = path === "." ? name : path === "/" ? `/${name}` : `${path}/${name}`
          if (overlay.entries.get(child) !== "d") continue
          const state = measured(absolute(child))
          if (state === "d") continue
          const owner = overlay.owners.get(child)
          const expected = owner === undefined ? undefined : fromExpected.get(owner[0])
          if (
            state !== absent || view.isDeleted(child) || owner === undefined || expected === undefined ||
            !owner[1].has(expected) || answered(owner[0])?.has(expected) !== true
          ) return mismatch
          missing -= 1
        }
        if (missing !== 0) return mismatch
      }
    }
    for (const [name, place] of added) {
      const child = directory === "/" ? `/${name}` : `${directory}/${name}`
      const childRel = path === "." ? name : path === "/" ? `/${name}` : `${path}/${name}`
      const virtState = view.measure(child)
      if (virtState === ObservedOverlay.unverified) return `${childRel} cannot be verified`
      if (virtState === absent || unread(virtState)) return `${childRel} is gone`
      if (present(child, io)) {
        const diskState = measured(child)
        if (diskState === absent || unread(diskState)) return `${childRel} is gone`
        if ((diskState === "d") !== (virtState === "d")) return `${path} gained or lost a subdirectory`
      }
      if (!again(place)) {
        const wasDir = wasAddedDir(view, childRel, place)
        if (wasDir === undefined) return `${childRel} cannot be verified`
        if ((virtState === "d") !== wasDir) return `${path} gained or lost a subdirectory`
      }
    }
  }
  for (const [path, digest, ownNames, added = []] of stored.lists) {
    if (view === undefined && pending.has(path)) continue
    const directory = absolute(path)
    mounts ??= io.mounts?.() ?? []
    if (view === undefined) {
      if (listing(directory, [...ownNames, ...added.map(([name]) => name)], io, mounts) !== digest) {
        return `${path} gained or lost an entry`
      }
      for (const [name, place, type] of added) {
        const child = NodePath.posix.join(directory, name)
        const current = listedType(child, io)
        if (current === type || (current === absent && again(place))) continue
        return `${path === "." ? "" : `${path}/`}${name} ${
          current === absent ? "is gone" : current === undefined ? "cannot be inspected" : "changed type"
        }`
      }
      continue
    }
    for (const ownName of ownNames) {
      const childRel = path === "." ? ownName : path === "/" ? `/${ownName}` : `${path}/${ownName}`
      if (view.isOmitted(childRel)) return `${path} cannot be verified`
      if (
        view.hasEntry(childRel) && !givenPaths.has(childRel) &&
        !view.onlyUnchangedOwners(childRel, fromExpected)
      ) {
        return `${path} gained or lost an entry`
      }
    }
    const excluded = [...ownNames, ...added.map(([name]) => name)]
    const virtualDigest = listing(directory, excluded, view.io, mounts)
    if (view.unverified()) return `${path} cannot be verified`
    if (virtualDigest !== digest) return `${path} gained or lost an entry`
    if (
      givenPaths.has(path) && !view.isDeleted(path) && measured(directory) === "d" &&
      listing(directory, excluded, io, mounts) !== digest
    ) {
      return `${path} gained or lost an entry`
    }
    for (const [name, , type] of added) {
      const child = NodePath.posix.join(directory, name)
      const childRel = path === "." ? name : path === "/" ? `/${name}` : `${path}/${name}`
      const virtState = view.measure(child)
      if (virtState === ObservedOverlay.unverified) return `${childRel} cannot be inspected`
      const virtType = listedTypeOfState(virtState)
      if (virtType !== type) {
        return `${childRel} ${
          virtType === absent ? "is gone" : virtType === undefined ? "cannot be inspected" : "changed type"
        }`
      }
      const diskType = listedType(child, io)
      if (diskType !== absent && diskType !== type) {
        return `${childRel} ${diskType === undefined ? "cannot be inspected" : "changed type"}`
      }
    }
  }
  for (const [path, mode, nlink] of stored.stats ?? []) {
    if (view === undefined && pending.has(path)) continue
    const abs = absolute(path)
    if (view?.isOmitted(path)) return `${path} cannot be verified`
    const produced = view?.hasEntry(path)
    if (produced) {
      // Legacy rows lack stat evidence. An archive may contain only some hard links
      // or restore a file without its special permission bits. Check those on disk.
      const stat = overlay?.stats?.get(path)
      if (stat === undefined || stat[1] > 1 || (stat[0] & 0o7000) !== 0) return `${path} cannot be verified`
    }
    const differs = (current: NodeFs.Stats): boolean =>
      (current.mode & 0o7777) !== mode || (current.isDirectory() ? -1 : current.nlink) !== nlink
    try {
      if (differs((view?.io ?? io).lstat(abs))) return `${path} changed`
      // As with the bytes of a producer output, a present file must also agree on disk.
      if (produced && measured(abs) !== absent && differs(io.lstat(abs))) return `${path} changed`
    } catch {
      return `${path} cannot be inspected`
    }
  }
  return undefined
}

/**
 * The paths a run read, in the order they are held against the host: the
 * files `own` names first, which are the commit's own where the caller knows
 * them, then the rest of the workspace before what is outside it, and the
 * smallest files first. A change makes a run happen whichever path shows it,
 * and a commit changes its own files, never the tools or the packages a step
 * installed: held last, those are not read at all when the run has to happen.
 */
function* cheapestFirst(
  reads: Record["reads"],
  absolute: (path: string) => string,
  io: Io,
  own: (path: string) => boolean
): Iterable<Record["reads"][number]> {
  const cost = (path: string): number => {
    try {
      const stats = io.lstat(absolute(path))
      return stats.isFile() ? stats.size : 0
    } catch {
      return 0
    }
  }
  const tiers: Array<Array<readonly [Record["reads"][number], number]>> = [[], [], []]
  reads.forEach((read, index) => tiers[own(read[0]) ? 0 : read[0].startsWith("/") ? 2 : 1]!.push([read, index]))
  // Each group is sized only once every path before it held: a commit's own file that changed is found before
  // the status of any other path is asked for.
  for (const tier of tiers) {
    const sized = tier.map(([read, index]) => [read, cost(read[0]), index] as const)
    sized.sort((left, right) => left[1] - right[1] || left[2] - right[2])
    for (const [read] of sized) yield read
  }
}

/**
 * A record whose run read files of steps that have since run again and
 * stored new records: the same record under those steps' new ids. `idOf`
 * gives the id of the record a step's last run stored. `undefined` when no id
 * differs. Only a record whose every path still holds is moved this way: the
 * steps wrote again exactly what its run read.
 *
 * @category results
 * @since 1.0.0
 */
export const anchored = (stored: Record, latest: (label: string) => string | undefined): Record | undefined => {
  const before = stored.from ?? []
  const from = before.map(([label, id]) => [label, latest(label) ?? id] as const)
  if (from.every(([, id], place) => id === before[place]![1])) return undefined
  const body = {
    reads: stored.reads,
    lists: stored.lists,
    ...(stored.links === undefined ? {} : { links: stored.links }),
    ...(stored.stats === undefined ? {} : { stats: stored.stats }),
    from,
    given: stored.given ?? [],
    ...(stored.left === true ? { left: true as const } : {}),
    ...(stored.made === undefined ? {} : { made: stored.made }),
    ...(stored.variables === undefined ? {} : { variables: stored.variables }),
    ...(stored.running === true ? { running: true as const } : {}),
    ...(stored.served === undefined ? {} : { served: stored.served })
  }
  return { ...body, id: idOf(body), ...(stored.kept === undefined ? {} : { kept: stored.kept }) }
}

/**
 * What a measurement remembers, by path: the fingerprint a file had when it
 * was measured and what it held. A build keeps it between builds
 * ({@link loadDigests}, {@link saveDigests}).
 *
 * @category models
 * @since 1.0.0
 */
export type Digests = Map<string, readonly [fingerprint: string, state: string]>

/**
 * Measures a path outside the workspace. `using`, where there is one, gives
 * the same measurement through another view of the file system.
 *
 * @category measuring
 * @since 1.0.0
 */
export interface Measuring {
  (path: string): string
  readonly using?: ((io: Io) => (path: string) => string) | undefined
}

/**
 * A measurement that remembers a file's digest while its size, times, inode
 * and device stay the same, the trust Git's index places in the same fields.
 * A file changed less than two seconds ago is always read again. `memory`
 * holds what an earlier build measured, and is added to. `using` measures
 * through another view of the file system with the same memory: a reading of
 * a trace gives its own, which asks for each path's status once.
 *
 * @category measuring
 * @since 1.0.0
 */
export const remembering = (
  io: Io = defaultIo,
  now: () => number = Date.now,
  memory: Digests = new Map()
): Measuring & { readonly using: (io: Io) => (path: string) => string } => {
  const using = (io: Io) => (path: string): string => {
    let fingerprint: string | undefined
    try {
      const stats = io.lstat(path)
      if (stats.isFile() && now() - stats.ctimeMs > 2000) {
        fingerprint = `${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}:${stats.ino}:${stats.dev}:${stats.mode}`
      }
    } catch {
      fingerprint = undefined
    }
    const known = memory.get(path)
    // The last used is the last kept when there are too many to keep.
    memory.delete(path)
    if (fingerprint !== undefined && known !== undefined && known[0] === fingerprint) {
      memory.set(path, known)
      return known[1]
    }
    const state = measure(path, io)
    if (fingerprint !== undefined) memory.set(path, [fingerprint, state])
    return state
  }
  return Object.assign(using(io), { using })
}

/** One kept digest: a path, its fingerprint and what it held. */
const isDigest = (entry: unknown): entry is readonly [path: string, fingerprint: string, state: string] =>
  Array.isArray(entry) && entry.length === 3 && entry.every((part) => typeof part === "string")

/** The format tag of kept digests; a file with any other is not read. */
const digestsFormat = "smthrs-digests/1"

/**
 * The most digests kept between builds, the last used first.
 *
 * @category constants
 * @since 1.0.0
 */
export const maximumDigests = 200_000

/**
 * The digests an earlier build kept in `file`; none when there is no such
 * file or it cannot be read.
 *
 * @category measuring
 * @since 1.0.0
 */
export const loadDigests = (file: string): Digests => {
  const memory: Digests = new Map()
  try {
    const kept = JSON.parse(NodeFs.readFileSync(file, "utf8")) as {
      readonly format?: unknown
      readonly digests?: unknown
    }
    if (kept.format !== digestsFormat || !Array.isArray(kept.digests)) return memory
    for (const entry of kept.digests as ReadonlyArray<unknown>) {
      if (isDigest(entry)) memory.set(entry[0], [entry[1], entry[2]])
    }
  } catch {
    // No file, or not one a build wrote: nothing is remembered.
  }
  return memory
}

/**
 * Keeps the digests a build measured in `file` for the next build: those
 * `kept` holds, at most `maximum`, the last used first. The file
 * is replaced whole, so a build that reads it while another writes it reads
 * one or the other. With none to keep and no file, nothing is written.
 *
 * @category measuring
 * @since 1.0.0
 */
export const saveDigests = (
  file: string,
  memory: Digests,
  kept: (path: string) => boolean,
  maximum: number = maximumDigests
): void => {
  const digests: Array<readonly [string, string, string]> = []
  for (const [path, [fingerprint, state]] of memory) if (kept(path)) digests.push([path, fingerprint, state])
  // A build that measured nothing to keep leaves no file where there was none.
  if (digests.length === 0 && !NodeFs.existsSync(file)) return
  const written = `${file}.${randomUUID()}.tmp`
  NodeFs.mkdirSync(NodePath.dirname(file), { recursive: true })
  NodeFs.writeFileSync(
    written,
    JSON.stringify({ format: digestsFormat, digests: digests.slice(Math.max(0, digests.length - maximum)) }),
    { flag: "wx", mode: 0o600 }
  )
  NodeFs.renameSync(written, file)
}

/**
 * The absolute paths whose subtrees a record leaves out: the build's cache
 * directory and each path a declaration names. `~` stands for `home`,
 * `$TMPDIR` for `temporary`, the run's temporary directory, and a relative
 * path is read from the workspace root.
 *
 * @category recording
 * @since 1.0.0
 */
export const ignored = (
  root: string,
  home: string,
  cacheDirectory: string,
  declared: ReadonlyArray<string>,
  temporary: string = NodeOs.tmpdir()
): ReadonlyArray<string> =>
  [cacheDirectory, ...declared].map((entry) => {
    const path = entry === "~" || entry.startsWith("~/")
      ? NodePath.join(home, entry.slice(1))
      : entry === temporaryName || entry.startsWith(`${temporaryName}/`)
      ? NodePath.join(temporary, entry.slice(temporaryName.length))
      : NodePath.resolve(root, entry)
    try {
      return NodeFs.realpathSync(path)
    } catch {
      return path
    }
  })

/** How a declaration names the run's temporary directory in a path it leaves out. */
const temporaryName = "$TMPDIR"

/** The tag of a stored set of records. */
const kind = "observed"

/**
 * The stored form of a declaration's records.
 *
 * @category results
 * @since 1.0.0
 */
export interface Stored {
  readonly kind: "observed"
  readonly format: string
  readonly records: ReadonlyArray<Record>
}

const isKept = (value: unknown): boolean => {
  if (value === undefined) return true
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const { archive, gone, manifest, outside } = value as {
    readonly [key in "archive" | "gone" | "manifest" | "outside"]?: unknown
  }
  return typeof archive === "string" && /^[0-9a-f]{64}$/.test(archive) &&
    Array.isArray(gone) && gone.every((path) => typeof path === "string") && Array.isArray(outside) &&
    outside.every((row) => Array.isArray(row) && row.length === 2 && row.every((part) => typeof part === "string")) &&
    (manifest === undefined || ObservedManifest.isReference(manifest))
}

const isRecord = (value: unknown): value is Record => {
  if (typeof value !== "object" || value === null) return false
  const {
    from = [],
    given = [],
    id,
    kept,
    left,
    links = [],
    lists,
    made = [],
    reads,
    running,
    served = [],
    stats = [],
    variables = []
  } = value as {
    readonly [key in keyof Record]?: unknown
  }
  const text = (part: unknown): boolean => typeof part === "string"
  /** A place in `from`. */
  const place = (part: unknown): boolean =>
    Number.isInteger(part) && (part as number) >= 0 && (part as number) < (from as ReadonlyArray<unknown>).length
  return Array.isArray(reads) && Array.isArray(lists) && Array.isArray(from) && Array.isArray(given) &&
    typeof id === "string" && (left === undefined || left === true) && isKept(kept) &&
    // `changed` walks `served` and `idOf` digests both: a record that holds either as anything else is none.
    (running === undefined || running === true) &&
    Array.isArray(served) && served.every((row) => Array.isArray(row) && row.length === 2 && row.every(text)) &&
    Array.isArray(made) && made.every(text) &&
    Array.isArray(variables) && variables.every((row) => Array.isArray(row) && row.length === 2 && row.every(text)) &&
    reads.every((row) => Array.isArray(row) && (row.length === 2 || row.length === 3) && row.every(text)) &&
    from.every((row) => Array.isArray(row) && row.length === 2 && row.every(text)) &&
    given.every((row) =>
      Array.isArray(row) && (row.length === 3 || (row.length === 4 && text(row[3]))) &&
      text(row[0]) && text(row[1]) && place(row[2])
    ) &&
    Array.isArray(links) &&
    links.every((row) =>
      Array.isArray(row) && (row.length === 3 || row.length === 4) && text(row[0]) && Number.isInteger(row[1]) &&
      Array.isArray(row[2]) && row[2].every(text) &&
      (row[3] === undefined ||
        (Array.isArray(row[3]) &&
          row[3].every((added) => Array.isArray(added) && added.length === 2 && text(added[0]) && place(added[1]))))
    ) &&
    lists.every((row) =>
      Array.isArray(row) && (row.length === 3 || row.length === 4) && text(row[0]) && text(row[1]) &&
      Array.isArray(row[2]) && row[2].every(text) &&
      (row[3] === undefined ||
        (Array.isArray(row[3]) &&
          row[3].every((added) =>
            Array.isArray(added) && added.length === 3 && text(added[0]) && place(added[1]) && text(added[2])
          )))
    ) &&
    Array.isArray(stats) &&
    stats.every((row) =>
      Array.isArray(row) && row.length === 3 && text(row[0]) &&
      Number.isInteger(row[1]) && (row[1] as number) >= 0 && (row[1] as number) <= 0o7777 &&
      Number.isInteger(row[2]) && (row[2] as number) >= -1
    )
}

/**
 * A record read back from where it was kept; any other shape is none.
 *
 * @category results
 * @since 1.0.0
 */
export const asRecord = (value: unknown): Record | undefined => isRecord(value) ? value : undefined

/**
 * Puts a new record in front of the stored ones and keeps the newest
 * {@link maximumRecords}. `undefined` when the new record holds more than
 * {@link maximumPaths} paths.
 *
 * @category results
 * @since 1.0.0
 */
export const store = (added: Record, earlier: ReadonlyArray<Record>): Stored | undefined => {
  if (pathsOf(added) > maximumPaths) return undefined
  // A run that read what an earlier one read replaces that one's record.
  const others = earlier.filter((record) => record.id !== added.id)
  return { kind, format, records: [added, ...others].slice(0, maximumRecords) }
}

const traceReadChunkBytes = 64 * 1024

const pushAsciiBytes = (out: Array<number>, text: string): void => {
  for (let index = 0; index < text.length; index += 1) out.push(text.charCodeAt(index))
}

const statusOpenNeedles = (traceFile: string): ReadonlyArray<Buffer> => {
  const utf8 = Buffer.from(`${traceFile}.status`, "utf8")
  const variants = new Map<string, Buffer>()
  for (const style of ["raw", "octal", "hex"] as const) {
    const out: Array<number> = [0x22]
    for (const byte of utf8) {
      const named = byte === 0x22
        ? "\\\""
        : byte === 0x5c
        ? "\\\\"
        : byte === 0x0a
        ? "\\n"
        : byte === 0x09
        ? "\\t"
        : byte === 0x0d
        ? "\\r"
        : byte === 0x0b
        ? "\\v"
        : byte === 0x0c
        ? "\\f"
        : undefined
      if (named !== undefined) {
        pushAsciiBytes(out, named)
      } else if (style === "raw" ? byte >= 0x20 && byte !== 0x7f : byte >= 0x20 && byte < 0x7f) {
        out.push(byte)
      } else if (style === "octal") {
        pushAsciiBytes(out, `\\${byte.toString(8).padStart(3, "0")}`)
      } else {
        pushAsciiBytes(out, `\\x${byte.toString(16).padStart(2, "0")}`)
      }
    }
    pushAsciiBytes(out, "\", O_")
    const needle = Buffer.from(out)
    variants.set(needle.toString("hex"), needle)
  }
  return [...variants.values()]
}

/**
 * Where the last whole line of `file` ends: its size up to and with its last
 * newline, or 0 when it has none or is missing. A recorder that is still
 * writing leaves a line cut short after it.
 *
 * @category tracing
 * @since 1.0.0
 */
export const wholeLength = (file: string): number => {
  let fd: number
  try {
    fd = NodeFs.openSync(file, NodeFs.constants.O_RDONLY | NodeFs.constants.O_NONBLOCK)
  } catch (cause) {
    if (codeOf(cause) === "ENOENT") return 0
    throw cause
  }
  try {
    const stat = NodeFs.fstatSync(fd)
    if (!stat.isFile()) throw new TraceRangeError("trace is not a regular file")
    let end = stat.size
    if (end === 0) return 0
    const buf = Buffer.allocUnsafe(Math.min(traceReadChunkBytes, end))
    while (end > 0) {
      const start = Math.max(0, end - traceReadChunkBytes)
      const got = NodeFs.readSync(fd, buf, 0, end - start, start)
      if (got === 0) break
      const nl = buf.subarray(0, got).lastIndexOf(0x0a)
      if (nl >= 0) return start + nl + 1
      end = start
    }
    return 0
  } finally {
    NodeFs.closeSync(fd)
  }
}

/**
 * Where a step's own lines end in the trace strace writes on into
 * ({@link command} with `keep`): after the line where the step's shell opens
 * the status file to write the command's exit status, which it does once the
 * command has ended — and once any `<unfinished ...>` system call that was
 * open at that line (from a background process starting concurrently, or the
 * status open itself) has resumed, so splitting the trace never turns an
 * `ENOENT` lookup into an uncompleted call with no answer. Every later line is
 * of a program the step left running. Where no such line is written yet, the
 * end of the last whole line.
 *
 * @category tracing
 * @since 1.0.0
 */
export const stepLength = (traceFile: string): number => {
  let fd: number
  try {
    fd = NodeFs.openSync(traceFile, NodeFs.constants.O_RDONLY | NodeFs.constants.O_NONBLOCK)
  } catch (cause) {
    if (codeOf(cause) === "ENOENT") return 0
    throw cause
  }
  try {
    const stat = NodeFs.fstatSync(fd)
    if (!stat.isFile()) throw new TraceRangeError("trace is not a regular file")
    const needles = statusOpenNeedles(traceFile)
    const open = new Set<string>()
    const chunk = Buffer.allocUnsafe(traceReadChunkBytes)
    let parts: Array<Buffer> = []
    let lineStart = 0
    let lastNewline = 0
    let statusEnd: number | undefined
    const processLine = (lineBuf: Buffer, end: number): boolean => {
      const line = lineBuf.toString("utf8")
      const match = /^(\d+)\s+(.*)$/.exec(line)
      if (match !== null) {
        const pid = match[1]!
        let rest = match[2]!
        if (rest.endsWith(detachedMark)) rest = rest.slice(0, -detachedMark.length)
        const superseded = /^\+\+\+ superseded by execve in pid (\d+) \+\+\+$/.exec(rest)
        if (superseded !== null) {
          const thread = superseded[1]!
          if (open.delete(thread)) open.add(pid)
          else open.delete(pid)
        } else if (rest.startsWith("+++ exited ") || rest.startsWith("+++ killed ")) {
          open.delete(pid)
        } else if (rest.startsWith("???(") || rest.startsWith("<... ??? resumed>")) {
          open.delete(pid)
        } else if (/^<\.\.\. \w+ resumed>/.test(rest)) {
          open.delete(pid)
        } else if (rest.endsWith("<unfinished ...>")) {
          open.add(pid)
        }
      }
      if (statusEnd === undefined && needles.some((needle) => lineBuf.includes(needle))) {
        statusEnd = end
      }
      return statusEnd !== undefined && open.size === 0
    }
    for (let offset = 0;;) {
      const got = NodeFs.readSync(fd, chunk, 0, chunk.length, offset)
      if (got === 0) break
      offset += got
      const data = chunk.subarray(0, got)
      let start = 0
      for (let newline = data.indexOf(0x0a); newline >= 0; newline = data.indexOf(0x0a, start)) {
        const tail = data.subarray(start, newline)
        const lineBuf = parts.length === 0 ? tail : Buffer.concat([...parts, tail])
        parts = []
        const end = lineStart + lineBuf.length + 1
        lastNewline = end
        if (processLine(lineBuf, end)) return end
        lineStart = end
        start = newline + 1
      }
      if (start < got) parts.push(Buffer.from(data.subarray(start)))
    }
    return statusEnd ?? lastNewline
  } finally {
    NodeFs.closeSync(fd)
  }
}

/**
 * The lines of `file` from byte `from` to byte `to` (to the end of its last
 * whole line without it), read again at each call: a file a recorder still
 * writes gives more lines later. A missing file gives none.
 *
 * @category tracing
 * @since 1.0.0
 */
export const wholeLinesOf = (file: string, from = 0, to?: number): () => Iterable<string> => () =>
  rangeLines(file, { from, to })

class TraceRangeError extends Error {}

function* rangeLines(file: string, {
  from = 0,
  to,
  required,
  snapshot,
  complete
}: {
  from?: number
  to?: number | undefined
  required?: boolean
  snapshot?: { size: number; ino: number; dev: number } | undefined
  complete?: boolean
}): Iterable<string> {
  let fd: number
  try {
    fd = NodeFs.openSync(file, NodeFs.constants.O_RDONLY | NodeFs.constants.O_NONBLOCK)
  } catch (cause) {
    if (!required && codeOf(cause) === "ENOENT") return
    throw cause
  }
  try {
    const stat = NodeFs.fstatSync(fd)
    const end = snapshot?.size ?? (required ? to ?? stat.size : Math.min(to ?? stat.size, stat.size))
    if (!stat.isFile()) throw new TraceRangeError("trace is not a regular file")
    if (end > stat.size || (required && from > stat.size)) throw new TraceRangeError("trace was truncated")
    if (snapshot !== undefined && (stat.ino !== snapshot.ino || stat.dev !== snapshot.dev)) {
      throw new TraceRangeError("trace file was replaced")
    }
    const block = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(0, end - from)))
    let parts: Array<Buffer> = []
    for (let offset = from; offset < end;) {
      const got = NodeFs.readSync(fd, block, 0, Math.min(block.length, end - offset), offset)
      if (got === 0) throw new TraceRangeError("trace was truncated during the read")
      offset += got
      const data = block.subarray(0, got)
      let start = 0
      for (let newline = data.indexOf(10); newline >= 0; newline = data.indexOf(10, start)) {
        const last = data.subarray(start, newline)
        yield (parts.length === 0 ? last : Buffer.concat([...parts, last])).toString("utf8")
        parts = []
        start = newline + 1
      }
      if (start < got) parts.push(Buffer.from(data.subarray(start)))
    }
    if (complete && parts.length > 0) throw new TraceRangeError("trace ends inside a line")
  } finally {
    NodeFs.closeSync(fd)
  }
}

/**
 * The lines of a trace file, read a block at a time so a large trace is
 * never held whole.
 *
 * @category tracing
 * @since 1.0.0
 */
export const linesOf = (file: string): () => Iterable<string> =>
  function*() {
    const descriptor = NodeFs.openSync(file, "r")
    try {
      const block = Buffer.allocUnsafe(1024 * 1024)
      let rest = Buffer.alloc(0)
      for (;;) {
        const count = NodeFs.readSync(descriptor, block, 0, block.length, null)
        if (count === 0) break
        let data = Buffer.concat([rest, block.subarray(0, count)])
        for (;;) {
          const end = data.indexOf(0x0a)
          if (end < 0) break
          yield data.subarray(0, end).toString("utf8")
          data = data.subarray(end + 1)
        }
        rest = Buffer.from(data)
      }
      if (rest.length > 0) yield rest.toString("utf8")
    } finally {
      NodeFs.closeSync(descriptor)
    }
  }
