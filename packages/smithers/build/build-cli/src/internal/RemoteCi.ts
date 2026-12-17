/**
 * Runs the parts of a CI plan on declared machines and merges their results.
 *
 * `ci --remote <name>` plans locally, splits the roots across the machines an
 * `S.Remotes` entry declares (as `--shard` splits them), ships the workspace
 * tree to each machine, runs `ci` there on that machine's roots, reads its
 * `--results-file` back, and merges every part into one summary.
 *
 * A part runs as one flow action, so a machine that is lost (its provider
 * failed, or it wrote no readable results file reporting every root it was
 * given) is retried by the flow
 * engine's own retry policy, once, on a fresh session in a fresh directory. A
 * second loss reports each of the part's roots failed with the reason.
 *
 * The coordinator reaches machines only through `Sandbox.Provider`;
 * {@link providers} is the one place a declaration's tag picks a provider.
 *
 * @since 1.0.0
 */

import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter, RetryPolicy } from "@smthrs/flow"
import * as CommandSandbox from "@smthrs/sandbox/CommandSandbox"
import * as HttpSandbox from "@smthrs/sandbox/HttpSandbox"
import type * as Sandbox from "@smthrs/sandbox/Sandbox"
import * as SecretProxy from "@smthrs/targets/SecretProxy"
import * as Target from "@smthrs/targets/Target"
import * as WorkspaceDeclaration from "@smthrs/targets/WorkspaceDeclaration"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import { HttpClient } from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type * as Executor from "../Executor.ts"
import * as Shards from "./Shards.ts"

/**
 * One machine's share of a run: its one-based position in `machines` and the
 * roots it runs.
 *
 * @category models
 * @since 1.0.0
 */
export interface Part {
  readonly machine: number
  readonly roots: ReadonlyArray<string>
}

/**
 * One row of a `--results-file`, as a machine wrote it, plus the error a
 * coordinator gives a root it could not run.
 *
 * @category schemas
 * @since 1.0.0
 */
export const Row = Schema.Struct({
  label: Schema.String,
  status: Schema.Literals(["hit", "ran", "failed", "skipped", "cancelled"]),
  key: Schema.String,
  durationMs: Schema.Finite,
  blocking: Schema.optionalKey(Schema.Boolean),
  failureDigest: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String)
})

/**
 * One results row.
 *
 * @category models
 * @since 1.0.0
 */
export type Row = typeof Row.Type

const ResultsFile = Schema.fromJsonString(Schema.Struct({ results: Schema.Array(Row) }))

/**
 * The rows of one machine's `--results-file`.
 *
 * @category parsing
 * @since 1.0.0
 */
export const parseResults = (content: string): ReadonlyArray<Row> =>
  Schema.decodeUnknownSync(ResultsFile)(content).results

/** How bad each status is when several machines report one label: the worst wins. */
const severity: Readonly<Record<Row["status"], number>> = { hit: 0, ran: 1, skipped: 2, cancelled: 3, failed: 4 }

/**
 * Merges every part's rows into one summary.
 *
 * Rows come out in `order`, the local plan's targets, then any label the plan
 * lacks in the order the parts reported it. A label several parts ran (a
 * shared dependency) keeps its worst status and its longest duration; the
 * counts and `ok` are recomputed from the merged rows.
 *
 * @category merging
 * @since 1.0.0
 */
export const merge = (
  order: ReadonlyArray<{ readonly label: string; readonly target: string }>,
  parts: ReadonlyArray<ReadonlyArray<Row>>,
  run: { readonly pattern: string; readonly jobs: number; readonly durationMs: number }
): Executor.Summary => {
  const merged = new Map<string, Row>()
  for (const row of parts.flat()) {
    const seen = merged.get(row.label)
    const worst = seen === undefined || severity[row.status] > severity[seen.status] ? row : seen
    merged.set(row.label, { ...worst, durationMs: Math.max(row.durationMs, seen?.durationMs ?? 0) })
  }
  const targets = new Map(order.map(({ label, target }) => [label, target]))
  const labels = [...new Set([...order.map(({ label }) => label), ...merged.keys()])]
  const results = labels.flatMap((label): ReadonlyArray<Executor.TargetReport> => {
    const row = merged.get(label)
    return row === undefined ? [] : [{ ...row, target: targets.get(label) ?? "" }]
  })
  const count = (status: Row["status"]) => results.filter((row) => row.status === status).length
  const cancelled = count("cancelled")
  const counts = {
    hit: count("hit"),
    ran: count("ran"),
    failed: count("failed"),
    skipped: count("skipped"),
    ...(cancelled === 0 ? {} : { cancelled })
  }
  return { verb: "ci", ...run, counts, ok: counts.failed === 0 && cancelled === 0, results }
}

/**
 * Every root of a part, failed with one error: what a coordinator reports for
 * a part it could not run.
 *
 * @category merging
 * @since 1.0.0
 */
export const failedRoots = (roots: ReadonlyArray<string>, error: string): ReadonlyArray<Row> =>
  roots.map((label) => ({ label, status: "failed", key: "", durationMs: 0, error }))

/**
 * Every unstarted or interrupted root, cancelled under `--fail-fast`.
 *
 * @category merging
 * @since 1.0.0
 */
export const cancelledRoots = (roots: ReadonlyArray<string>): ReadonlyArray<Row> =>
  roots.map((label) => ({ label, status: "cancelled", key: "", durationMs: 0 }))

/**
 * One file to ship: its workspace-relative path, permission bits, modification
 * time and bytes.
 *
 * @category models
 * @since 1.0.0
 */
export interface TreeFile {
  readonly path: string
  readonly mode: number
  readonly mtimeMs: number
  readonly content: Uint8Array
}

const encoder = new TextEncoder()

/** One 512-byte tar header block. */
const header = (name: Uint8Array, size: number, mode: number, mtimeMs: number, type: string): Uint8Array => {
  const block = new Uint8Array(512)
  const field = (offset: number, length: number, text: string) =>
    block.set(encoder.encode(text).subarray(0, length), offset)
  const octal = (offset: number, length: number, value: number) =>
    field(offset, length, `${Math.trunc(value).toString(8).padStart(length - 1, "0")}\0`)
  block.set(name, 0)
  octal(100, 8, mode & 0o7777)
  octal(108, 8, 0)
  octal(116, 8, 0)
  octal(124, 12, size)
  octal(136, 12, Math.max(0, mtimeMs / 1000))
  field(148, 8, "        ")
  field(156, 1, type)
  field(257, 8, "ustar\u000000")
  const sum = block.reduce((total, byte) => total + byte, 0)
  field(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `)
  return block
}

/** A POSIX extended-header record, `<length> path=<path>\n`, whose length counts itself. */
const paxPath = (path: string): Uint8Array => {
  const body = encoder.encode(` path=${path}\n`).length
  let length = body + String(body).length
  if (String(length).length !== String(body).length) length += 1
  return encoder.encode(`${length} path=${path}\n`)
}

const padding = (size: number): Uint8Array => new Uint8Array((512 - (size % 512)) % 512)

/**
 * Packs files into one POSIX tar archive, every file a regular member. A path
 * longer than a ustar name carries a POSIX extended header, which GNU tar,
 * BusyBox tar and bsdtar all read.
 *
 * @category packing
 * @since 1.0.0
 */
export const pack = (files: ReadonlyArray<TreeFile>): Uint8Array => {
  const blocks: Array<Uint8Array> = []
  for (const file of files) {
    const name = encoder.encode(file.path)
    if (name.length > 100) {
      const record = paxPath(file.path)
      blocks.push(header(encoder.encode("././@PaxHeader"), record.length, 0o644, file.mtimeMs, "x"), record)
      blocks.push(padding(record.length))
    }
    blocks.push(header(name.subarray(0, 100), file.content.length, file.mode, file.mtimeMs, "0"), file.content)
    blocks.push(padding(file.content.length))
  }
  blocks.push(new Uint8Array(1024))
  const archive = new Uint8Array(blocks.reduce((total, block) => total + block.length, 0))
  let offset = 0
  for (const block of blocks) {
    archive.set(block, offset)
    offset += block.length
  }
  return archive
}

/**
 * Quotes one word for a POSIX shell; a word of only safe characters stays bare.
 *
 * @category commands
 * @since 1.0.0
 */
export const quote = (word: string): string =>
  /^[A-Za-z0-9_./:=@%+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`

/**
 * The machine was lost: its provider failed, or it wrote no readable results
 * file that reports every root it was given. The part action retries it once.
 *
 * @category errors
 * @since 1.0.0
 */
export class MachineLost extends Schema.TaggedError<MachineLost>()("@smthrs/build-cli/RemoteCi/MachineLost", {
  reason: Schema.String
}) {}

/**
 * Invalid `--workers` or `--jobs` bound supplied to dynamic remote execution.
 *
 * @category errors
 * @since 1.0.0
 */
export class InvalidWorkers extends Schema.TaggedError<InvalidWorkers>()("@smthrs/build-cli/RemoteCi/InvalidWorkers", {
  message: Schema.String
}) {}

/** The remote's service needs a token and the environment names none. */
class TokenMissing extends Schema.TaggedError<TokenMissing>()("@smthrs/build-cli/RemoteCi/TokenMissing", {
  message: Schema.String
}) {}

/**
 * The most dynamic workers one remote run may request, matching the maximum
 * machines a remote declaration accepts.
 *
 * @category constants
 * @since 1.0.0
 */
export const maximumWorkers: number = WorkspaceDeclaration.maximumRemoteMachines

/** Two attempts in all: a lost machine runs its part once more, on a fresh session. */
const retryPolicy = RetryPolicy.make({ initialMs: 1, factor: 1, maxMs: 1, maxAttempts: 2, jitterRatio: 0 })

const RunPart = Action.make("smthrs/ci/RunPart", {
  payload: { machine: Schema.Int },
  success: Schema.Array(Row),
  error: MachineLost,
  retryPolicy
})

const RemotePart = Flow.make("smthrs/ci/remote-part", {
  payload: { machine: Schema.Int },
  success: Schema.Array(Row),
  error: MachineLost,
  body: ({ machine }: { readonly machine: number }) => RunPart.call({ machine })
})

const PrepareOutcome = Schema.Union([
  Schema.TaggedStruct("Ready", {}),
  Schema.TaggedStruct("SetupFailed", { reason: Schema.String })
])

const PrepareWorker = Action.make("smthrs/ci/PrepareWorker", {
  payload: { machine: Schema.Int },
  success: PrepareOutcome,
  error: MachineLost,
  retryPolicy
})

const RemoteWorkerPrepare = Flow.make("smthrs/ci/remote-worker-prepare", {
  payload: { machine: Schema.Int },
  success: PrepareOutcome,
  error: MachineLost,
  body: ({ machine }: { readonly machine: number }) => PrepareWorker.call({ machine })
})

const BatchOutcome = Schema.Union([
  Schema.TaggedStruct("Completed", { rows: Schema.Array(Row) }),
  Schema.TaggedStruct("SetupFailed", { rows: Schema.Array(Row), reason: Schema.String })
])

const RunBatch = Action.make("smthrs/ci/RunBatch", {
  payload: { machine: Schema.Int, batch: Schema.Int },
  success: BatchOutcome,
  error: MachineLost,
  retryPolicy
})

const RemoteBatch = Flow.make("smthrs/ci/remote-batch", {
  payload: { machine: Schema.Int, batch: Schema.Int },
  success: BatchOutcome,
  error: MachineLost,
  body: ({ batch, machine }: { readonly batch: number; readonly machine: number }) => RunBatch.call({ machine, batch })
})

/**
 * How many machines a remote runs one part each on: one per argv prefix, or
 * the count an HTTP remote declares.
 *
 * @category providers
 * @since 1.0.0
 */
export const machineCount = (remote: WorkspaceDeclaration.RemoteDeclaration): number =>
  remote._tag === "RemoteCommand" ? remote.machines.length : remote.machines

/**
 * Builds how one remote's machines are reached: given a machine and its
 * session's working directory, the provider for it. This is the only place a
 * remote's tag picks a provider.
 *
 * An HTTP remote's token is read here, once, from `environment` (or the
 * secret's fallback); a remote whose token is unset is refused before any
 * machine is contacted.
 *
 * @category providers
 * @since 1.0.0
 */
export const providers = (
  remote: WorkspaceDeclaration.RemoteDeclaration,
  environment: Readonly<Record<string, string | undefined>>
): (machine: number, workdir: string) => Effect.Effect<Sandbox.Provider, never, ChildProcessSpawner | HttpClient> => {
  if (remote._tag === "RemoteCommand") {
    return (machine, workdir) =>
      Effect.gen(function*() {
        const spawner = yield* ChildProcessSpawner
        return CommandSandbox.make({
          spawner,
          prefix: remote.machines[machine - 1]!,
          workdir,
          name: `machine ${machine}`
        })
      })
  }
  const vault = SecretProxy.makeVault({ read: (name) => environment[name] || undefined })
  let token: string
  try {
    token = vault.resolve(remote.token)
  } catch (cause) {
    if (cause instanceof SecretProxy.SecretUnavailable) {
      throw new TokenMissing({ message: `the remote's token is not set: export ${remote.token.env}` })
    }
    throw cause
  }
  // The service names each machine's working directory; every path a part uses is absolute.
  return () =>
    Effect.gen(function*() {
      const client = yield* HttpClient
      return HttpSandbox.make({
        url: remote.url,
        token,
        client,
        ...(remote.limits === undefined ? {} : { limits: remote.limits })
      })
    })
}

/**
 * What {@link run} needs: the declaration, the packed tree, the parts, the
 * flags every machine's `ci` takes, where machine output goes, and how a
 * machine's provider is built.
 *
 * @category models
 * @since 1.0.0
 */
export interface RunOptions<R> {
  readonly remote: WorkspaceDeclaration.RemoteDeclaration
  /** Names this run's directories and sessions; unique per run. */
  readonly runId: string
  readonly tree: Uint8Array
  readonly parts: ReadonlyArray<Part>
  /** Flags appended to every machine's `ci`, already split into words. */
  readonly flags: ReadonlyArray<string>
  /** Receives every line a machine prints, already prefixed with its machine. */
  readonly output: (line: string) => void
  readonly provider: (machine: number, workdir: string) => Effect.Effect<Sandbox.Provider, never, R>
}

/** Runs one shell command in the session, forwarding its output line by line, and answers its exit code. */
const command = (
  session: Sandbox.Session,
  script: string,
  cwd: string,
  output: (line: string) => void
) =>
  Effect.scoped(Effect.gen(function*() {
    const process = yield* session.spawn(script, { cwd })
    const forward = (stream: typeof process.stdout) =>
      stream.pipe(Stream.decodeText(), Stream.splitLines, Stream.runForEach((line) => Effect.sync(() => output(line))))
    yield* Effect.all([forward(process.stdout), forward(process.stderr)], { concurrency: 2, discard: true })
    return yield* process.exitCode
  }))

/** One attempt at one part on a fresh session in a fresh directory. */
const attempt = <R>(options: RunOptions<R>, part: Part, number: number) =>
  Effect.scoped(Effect.gen(function*() {
    const { cli, setup, workdir } = options.remote
    const directory = `${workdir.replace(/\/+$/, "")}/${options.runId}/machine-${part.machine}-${number}`
    const tree = `${directory}/tree`
    const output = (line: string) => options.output(`machine ${part.machine}: ${line}`)
    const provider = yield* options.provider(part.machine, directory)
    const session = yield* provider.acquire(`smthrs-ci-${options.runId}-${part.machine}-${number}`)
    yield* Effect.addFinalizer(() =>
      Effect.ignore(
        command(
          session,
          `rm -rf ${quote(directory)}; rmdir ${quote(`${workdir}/${options.runId}`)} 2>/dev/null; true`,
          directory,
          output
        )
      )
    )
    yield* session.writeFile(`${directory}/tree.tar`, options.tree)
    const unpacked = yield* command(session, "mkdir tree && tar -xf tree.tar -C tree && rm tree.tar", directory, output)
    if (unpacked !== 0) {
      return yield* new MachineLost({ reason: `the tree could not be unpacked (tar exited ${unpacked})` })
    }
    for (const step of setup) {
      const code = yield* command(session, step, tree, output)
      if (code !== 0) return failedRoots(part.roots, `setup \`${step}\` exited ${code} on machine ${part.machine}`)
    }
    const results = `${directory}/results.json`
    const ci = [...cli, "ci", ...part.roots, "--results-file", results, ...options.flags].map(quote).join(" ")
    const code = yield* command(session, ci, tree, output)
    const content = yield* session.readFile(results).pipe(
      Effect.mapError(() => new MachineLost({ reason: `\`ci\` exited ${code} and wrote no results file` }))
    )
    const rows = yield* Effect.try({
      try: () => parseResults(new TextDecoder().decode(content)),
      catch: () => new MachineLost({ reason: `\`ci\` exited ${code} and its results file is not readable` })
    })
    // A run that failed before planning still writes an empty results file; it reported nothing it was given.
    const missing = part.roots.filter((root) => !rows.some((row) => row.label === root))
    if (missing.length > 0) {
      return yield* new MachineLost({
        reason: `\`ci\` exited ${code} and its results file does not report ${missing.join(", ")}`
      })
    }
    return rows
  })).pipe(
    Effect.mapError((error) => error instanceof MachineLost ? error : new MachineLost({ reason: error.message }))
  )

/**
 * Runs every non-empty part at once and answers each part's rows. A part
 * whose machine was lost twice answers its roots failed with the reason.
 * Interrupting the run closes every session.
 *
 * @category execution
 * @since 1.0.0
 */
export const run = <R>(options: RunOptions<R>): Effect.Effect<ReadonlyArray<ReadonlyArray<Row>>, never, R> =>
  Effect.forEach(
    options.parts.filter((part) => part.roots.length > 0),
    (part) => {
      const implementation = RunPart.toLayer(() =>
        Effect.gen(function*() {
          return yield* attempt(options, part, yield* Action.CurrentAttempt)
        })
      )
      const layer = Layer.mergeAll(implementation, Interpreter.layer(RemotePart)).pipe(
        Layer.provideMerge(Action.layerImplementations),
        Layer.provideMerge(FlowEngine.layerMemory),
        Layer.provideMerge(NodeCrypto.layer)
      )
      return RemotePart.execute({ machine: part.machine }, { executionId: `${options.runId}-${part.machine}` }).pipe(
        Effect.catchTag(
          "@smthrs/build-cli/RemoteCi/MachineLost",
          (lost) => Effect.succeed(failedRoots(part.roots, `machine ${part.machine} was lost: ${lost.reason}`))
        ),
        // The in-memory engine's own failures (a store, an identity conflict) are wiring defects, not a lost machine.
        Effect.orDie,
        Effect.provide(layer)
      )
    },
    { concurrency: "unbounded" }
  )

/**
 * Structural root metadata derived from a local merged plan: closure sizes
 * (used as fallback weight when no `--timings` are supplied) and roots that
 * must execute exclusively because they or a dependency declare `exclusive`.
 *
 * @category models
 * @since 1.0.0
 */
export interface RootMetadata {
  readonly estimates: ReadonlyMap<string, number>
  readonly exclusiveRoots: ReadonlySet<string>
}

/**
 * Computes each root's transitive dependency closure size and whether that
 * closure contains any exclusive target.
 *
 * @category planning
 * @since 1.0.0
 */
export const rootMetadata = (plan: {
  readonly roots: ReadonlyArray<string>
  readonly targets: ReadonlyArray<{
    readonly label: string
    readonly dependencies: ReadonlyArray<string>
    readonly attrs: unknown
  }>
}): RootMetadata => {
  const byLabel = new Map(plan.targets.map((target) => [target.label, target]))
  const estimates = new Map<string, number>()
  const exclusiveRoots = new Set<string>()
  for (const root of new Set(plan.roots)) {
    const visited = new Set<string>()
    const stack = [root]
    let exclusive = false
    while (stack.length > 0) {
      const label = stack.pop()!
      if (visited.has(label)) continue
      visited.add(label)
      const target = byLabel.get(label)
      if (target === undefined) continue
      if (Target.requiresExclusiveExecution(target.attrs)) exclusive = true
      for (const dependency of target.dependencies) stack.push(dependency)
    }
    estimates.set(root, Math.max(1, visited.size))
    if (exclusive) exclusiveRoots.add(root)
  }
  return { estimates, exclusiveRoots }
}

/**
 * Options for planning a dynamic work-sharing run across a remote pool.
 *
 * @category models
 * @since 1.0.0
 */
export interface DynamicPlanOptions {
  readonly remote: WorkspaceDeclaration.RemoteDeclaration
  readonly roots: ReadonlyArray<string>
  readonly workers: number
  readonly jobs?: number | undefined
  readonly measured?: ReadonlyMap<string, number> | undefined
  readonly estimates?: ReadonlyMap<string, number> | undefined
  readonly exclusiveRoots?: ReadonlySet<string> | undefined
}

/**
 * Planned dynamic work-sharing queues and bounded worker concurrency.
 *
 * @category models
 * @since 1.0.0
 */
export interface DynamicPlan {
  /** Number of worker sessions that will start (`min(maxWorkers, totalRoots)`). */
  readonly workers: number
  /** Requested worker cap validated against the remote pool's declared capacity. */
  readonly maxWorkers: number
  /** Ordinary roots ordered longest estimated duration first. */
  readonly queue: ReadonlyArray<string>
  /** Exclusive roots ordered longest estimated duration first; each runs alone. */
  readonly exclusive: ReadonlyArray<string>
}

/**
 * Validates strict worker and per-worker concurrency bounds and orders roots
 * longest-estimate-first into ordinary and exclusive queues.
 *
 * @category planning
 * @since 1.0.0
 */
export const planDynamic = (options: DynamicPlanOptions): DynamicPlan => {
  const available = machineCount(options.remote)
  if (!Number.isInteger(options.workers) || options.workers < 1 || options.workers > maximumWorkers) {
    throw new InvalidWorkers({
      message: `--workers must be a whole number from 1 to ${maximumWorkers}, received ${String(options.workers)}`
    })
  }
  if (options.workers > available) {
    throw new InvalidWorkers({
      message: `--workers ${options.workers} exceeds the remote's ${available} declared machine${
        available === 1 ? "" : "s"
      }`
    })
  }
  if (options.jobs !== undefined && (!Number.isInteger(options.jobs) || options.jobs < 1)) {
    throw new InvalidWorkers({
      message: `--jobs must be a positive integer, received ${String(options.jobs)}`
    })
  }
  const unique = [...new Set(options.roots)]
  const exclusiveSet = options.exclusiveRoots ?? new Set<string>()
  const measured = options.measured ?? new Map<string, number>()
  const queue = Shards.orderLongestFirst(
    unique.filter((root) => !exclusiveSet.has(root)),
    measured,
    options.estimates
  )
  const exclusive = Shards.orderLongestFirst(
    unique.filter((root) => exclusiveSet.has(root)),
    measured,
    options.estimates
  )
  return {
    workers: Math.min(options.workers, unique.length),
    maxWorkers: options.workers,
    queue,
    exclusive
  }
}

/**
 * Dynamic batch size for guided self-scheduling: saturates per-worker `--jobs`
 * when the queue is deep and tapers down to one root per batch so faster
 * workers pull additional work from slower ones without tail stragglers.
 *
 * @category planning
 * @since 1.0.0
 */
export const batchSize = (remaining: number, workers: number, jobs?: number | undefined): number => {
  const perWorker = jobs === undefined ? 1 : Math.max(1, Math.floor(jobs))
  if (remaining <= 1 || perWorker <= 1) return 1
  if (workers <= 1) return Math.min(remaining, perWorker)
  return Math.max(1, Math.min(perWorker, Math.floor(remaining / (workers * 2))))
}

/**
 * Options for {@link runDynamic}: dynamic work sharing across a bounded number
 * of persistent worker sessions in a remote pool.
 *
 * @category models
 * @since 1.0.0
 */
export interface DynamicRunOptions<R> {
  readonly remote: WorkspaceDeclaration.RemoteDeclaration
  /** Names this run's directories and sessions; unique per run. */
  readonly runId: string
  readonly tree: Uint8Array
  /** Selected roots to distribute dynamically across workers. */
  readonly roots: ReadonlyArray<string>
  /** Maximum concurrent worker sessions (`1 <= workers <= machineCount(remote)`). */
  readonly workers: number
  /** Per-worker concurrency cap (matching `--jobs`), bounding batch width. */
  readonly jobs?: number | undefined
  /** Measured durations from `--timings`, weighing longest-estimate-first order. */
  readonly measured?: ReadonlyMap<string, number> | undefined
  /** Optional structural weights (such as closure sizes) when no timings exist. */
  readonly estimates?: ReadonlyMap<string, number> | undefined
  /** Roots that must execute alone after ready ordinary work drains. */
  readonly exclusiveRoots?: ReadonlySet<string> | undefined
  /** Stop starting new batches and cancel in-flight batches on the first blocking failure. */
  readonly failFast?: boolean | undefined
  /** Flags appended to every worker's `ci`, already split into words. */
  readonly flags: ReadonlyArray<string>
  /** Receives every line a worker prints, already prefixed with its machine. */
  readonly output: (line: string) => void
  readonly provider: (machine: number, workdir: string) => Effect.Effect<Sandbox.Provider, never, R>
}

/**
 * One batch executed (or cancelled/failed when no worker remained) during a
 * dynamic work-sharing run.
 *
 * @category models
 * @since 1.0.0
 */
export interface DynamicBatchReport {
  readonly batch: number
  readonly machine: number
  readonly roots: ReadonlyArray<string>
  readonly rows: ReadonlyArray<Row>
}

/**
 * Complete deterministic output of {@link runDynamic}.
 *
 * @category models
 * @since 1.0.0
 */
export interface DynamicRunResult {
  /** Every batch's rows, ordered deterministically by batch number. */
  readonly rows: ReadonlyArray<ReadonlyArray<Row>>
  /** Per-batch execution records, ordered deterministically by batch number. */
  readonly batches: ReadonlyArray<DynamicBatchReport>
  /** Number of worker sessions actually started (`<= workers`, `<= roots.length`). */
  readonly workers: number
}

interface WorkerSession {
  readonly machine: number
  readonly number: number
  readonly directory: string
  readonly tree: string
  readonly session: Sandbox.Session
  readonly scope: Scope.Closeable
  batchCount: number
}

interface SessionSlot {
  session: WorkerSession | undefined
}

type OpenResult =
  | { readonly _tag: "Opened"; readonly session: WorkerSession }
  | { readonly _tag: "SetupFailed"; readonly reason: string }

/** Opens one worker session, unpacks the tree once, and runs setup once. */
const openSession = <R>(
  options: Pick<DynamicRunOptions<R>, "remote" | "runId" | "tree" | "output" | "provider">,
  machine: number,
  number: number,
  slot: SessionSlot
): Effect.Effect<OpenResult, MachineLost, R> =>
  Effect.gen(function*() {
    const { setup, workdir } = options.remote
    const directory = `${workdir.replace(/\/+$/, "")}/${options.runId}/machine-${machine}-${number}`
    const tree = `${directory}/tree`
    const output = (line: string) => options.output(`machine ${machine}: ${line}`)
    const sessionScope = yield* Scope.make()
    const close = Scope.close(sessionScope, Exit.void)
    const opened = yield* Effect.gen(function*() {
      const provider = yield* options.provider(machine, directory)
      const session = yield* provider.acquire(`smthrs-ci-${options.runId}-${machine}-${number}`)
      yield* Effect.addFinalizer(() =>
        Effect.ignore(
          command(
            session,
            `rm -rf ${quote(directory)}; rmdir ${quote(`${workdir}/${options.runId}`)} 2>/dev/null; true`,
            directory,
            output
          )
        )
      )
      yield* session.writeFile(`${directory}/tree.tar`, options.tree)
      const unpacked = yield* command(
        session,
        "mkdir tree && tar -xf tree.tar -C tree && rm tree.tar",
        directory,
        output
      )
      if (unpacked !== 0) {
        return yield* new MachineLost({ reason: `the tree could not be unpacked (tar exited ${unpacked})` })
      }
      for (const step of setup) {
        const code = yield* command(session, step, tree, output)
        if (code !== 0) {
          return {
            _tag: "SetupFailed" as const,
            reason: `setup \`${step}\` exited ${code} on machine ${machine}`
          }
        }
      }
      const held: WorkerSession = {
        machine,
        number,
        directory,
        tree,
        session,
        scope: sessionScope,
        batchCount: 0
      }
      // Hand ownership to the worker fiber atomically so interruption cannot orphan the open scope.
      yield* Effect.uninterruptible(Effect.sync(() => {
        slot.session = held
      }))
      return { _tag: "Opened" as const, session: held }
    }).pipe(
      Scope.provide(sessionScope),
      Effect.mapError((error) => error instanceof MachineLost ? error : new MachineLost({ reason: error.message })),
      Effect.onError(() => close),
      Effect.onInterrupt(() => slot.session?.scope === sessionScope ? Effect.void : close)
    )
    if (opened._tag === "SetupFailed") {
      yield* close
    }
    return opened
  })

/** Runs one batch of roots inside an already-prepared worker session. */
const runBatchCommand = <R>(
  options: Pick<DynamicRunOptions<R>, "remote" | "flags" | "output">,
  held: WorkerSession,
  roots: ReadonlyArray<string>
): Effect.Effect<ReadonlyArray<Row>, MachineLost> =>
  Effect.gen(function*() {
    const output = (line: string) => options.output(`machine ${held.machine}: ${line}`)
    held.batchCount += 1
    const results = `${held.directory}/results-${held.batchCount}.json`
    const ci = [...options.remote.cli, "ci", ...roots, "--results-file", results, ...options.flags]
      .map(quote)
      .join(" ")
    const code = yield* command(held.session, ci, held.tree, output)
    const content = yield* held.session.readFile(results).pipe(
      Effect.mapError(() => new MachineLost({ reason: `\`ci\` exited ${code} and wrote no results file` }))
    )
    const rows = yield* Effect.try({
      try: () => parseResults(new TextDecoder().decode(content)),
      catch: () => new MachineLost({ reason: `\`ci\` exited ${code} and its results file is not readable` })
    })
    const missing = roots.filter((root) => !rows.some((row) => row.label === root))
    if (missing.length > 0) {
      return yield* new MachineLost({
        reason: `\`ci\` exited ${code} and its results file does not report ${missing.join(", ")}`
      })
    }
    return rows
  }).pipe(
    Effect.mapError((error) => error instanceof MachineLost ? error : new MachineLost({ reason: error.message }))
  )

type Claim =
  | {
    readonly _tag: "batch"
    readonly batch: number
    readonly roots: ReadonlyArray<string>
    readonly exclusive: boolean
  }
  | { readonly _tag: "wait" }
  | { readonly _tag: "done" }

/**
 * Runs selected roots dynamically across up to `workers` persistent worker
 * sessions in the declared remote pool.
 *
 * Each worker unpacks the workspace tree and runs `setup` once per session,
 * then pulls longest-estimated batches as it finishes previous batches. Each
 * root runs locally with its full dependency closure on the worker that claims
 * it; cross-worker reuse comes only from an existing configured remote cache.
 * Exclusive roots run alone in singleton batches after ready ordinary work
 * drains. Lost sessions and lost batches retry once through the flow engine's
 * retry policy. Interrupting the run or triggering `--fail-fast` cancels
 * in-flight commands and closes every worker session.
 *
 * @category execution
 * @since 1.0.0
 */
export const runDynamic = <R>(options: DynamicRunOptions<R>): Effect.Effect<DynamicRunResult, InvalidWorkers, R> =>
  Effect.suspend(() => {
    let planned: DynamicPlan
    try {
      planned = planDynamic(options)
    } catch (cause) {
      if (cause instanceof InvalidWorkers) return Effect.fail(cause)
      return Effect.die(cause)
    }
    if (planned.workers === 0) {
      return Effect.succeed({ rows: [], batches: [], workers: 0 })
    }
    return Effect.scoped(Effect.gen(function*() {
      const ordinary = [...planned.queue]
      const exclusive = [...planned.exclusive]
      const inFlight = new Map<
        number,
        {
          readonly batch: number
          readonly machine: number
          readonly roots: ReadonlyArray<string>
          readonly exclusive: boolean
        }
      >()
      const completed = new Map<number, DynamicBatchReport>()
      const completedRoots = new Set<string>()
      const workerFailures = new Map<number, string>()
      const allSettled = yield* Deferred.make<void>()
      let waiters: Array<Deferred.Deferred<void>> = []
      let nextBatchId = 1
      let exclusiveInFlight = false
      let stopped = false
      let aliveWorkers = planned.workers

      const isDrained = (): boolean =>
        stopped || (ordinary.length === 0 && exclusive.length === 0 && inFlight.size === 0) || aliveWorkers === 0

      const notify = (): Effect.Effect<void> =>
        Effect.gen(function*() {
          const pending = waiters
          waiters = []
          for (const waiter of pending) {
            yield* Deferred.succeed(waiter, undefined)
          }
          if (isDrained()) {
            yield* Deferred.succeed(allSettled, undefined)
          }
        })

      const claimNext = (machine: number): Claim => {
        if (stopped || (ordinary.length === 0 && exclusive.length === 0)) return { _tag: "done" }
        if (exclusiveInFlight) return { _tag: "wait" }
        if (ordinary.length > 0) {
          const count = batchSize(ordinary.length, planned.workers, options.jobs)
          const roots = ordinary.splice(0, count)
          const batch = nextBatchId++
          inFlight.set(batch, { batch, machine, roots, exclusive: false })
          return { _tag: "batch", batch, roots, exclusive: false }
        }
        if (inFlight.size > 0) return { _tag: "wait" }
        const roots = [exclusive.shift()!]
        const batch = nextBatchId++
        exclusiveInFlight = true
        inFlight.set(batch, { batch, machine, roots, exclusive: true })
        return { _tag: "batch", batch, roots, exclusive: true }
      }

      const waitForChange = (): Effect.Effect<void> =>
        Effect.gen(function*() {
          const waiter = yield* Deferred.make<void>()
          // No yield between rechecking the condition and subscribing. A
          // completion may have released the exclusive queue since claimNext.
          if (isDrained() || inFlight.size === 0) return
          waiters.push(waiter)
          yield* Deferred.await(waiter)
        })

      const workerLoop = (machine: number): Effect.Effect<void, never, R> =>
        Effect.scoped(Effect.gen(function*() {
          const slot: SessionSlot = { session: undefined }
          const closeSlot = Effect.suspend(() => {
            const current = slot.session
            slot.session = undefined
            return current === undefined ? Effect.void : Scope.close(current.scope, Exit.void)
          })
          yield* Effect.addFinalizer(() => closeSlot)

          let sessionNumber = 0
          let retired = false
          const retire = (reason?: string): Effect.Effect<void> =>
            Effect.gen(function*() {
              if (retired) return
              retired = true
              if (reason !== undefined && !workerFailures.has(machine)) workerFailures.set(machine, reason)
              aliveWorkers -= 1
              yield* closeSlot
              yield* notify()
            })

          if (stopped || (ordinary.length === 0 && exclusive.length === 0)) {
            yield* retire()
            return
          }

          // Prepare this worker's session once through the flow engine's retry policy.
          const prepareLayer = Layer.mergeAll(
            PrepareWorker.toLayer(() =>
              Effect.gen(function*() {
                sessionNumber += 1
                const opened = yield* openSession(options, machine, sessionNumber, slot)
                return opened._tag === "SetupFailed"
                  ? { _tag: "SetupFailed" as const, reason: opened.reason }
                  : { _tag: "Ready" as const }
              })
            ),
            Interpreter.layer(RemoteWorkerPrepare)
          ).pipe(
            Layer.provideMerge(Action.layerImplementations),
            Layer.provideMerge(FlowEngine.layerMemory),
            Layer.provideMerge(NodeCrypto.layer)
          )

          const prepared = yield* RemoteWorkerPrepare.execute(
            { machine },
            { executionId: `${options.runId}-worker-${machine}` }
          ).pipe(
            Effect.catchTag(
              "@smthrs/build-cli/RemoteCi/MachineLost",
              (lost) => Effect.succeed({ _tag: "Lost" as const, reason: `machine ${machine} was lost: ${lost.reason}` })
            ),
            Effect.orDie,
            Effect.provide(prepareLayer)
          )

          if (prepared._tag !== "Ready") {
            yield* retire(prepared.reason)
            return
          }

          while (true) {
            const claim = yield* Effect.sync(() => claimNext(machine))
            if (claim._tag === "done") {
              yield* retire()
              return
            }
            if (claim._tag === "wait") {
              yield* waitForChange()
              continue
            }

            let sessionBrokenOnRetry = false
            const batchLayer = Layer.mergeAll(
              RunBatch.toLayer(() =>
                Effect.gen(function*() {
                  if (slot.session === undefined) {
                    sessionNumber += 1
                    const opened = yield* openSession(options, machine, sessionNumber, slot).pipe(
                      Effect.tapError(() =>
                        Effect.sync(() => {
                          sessionBrokenOnRetry = true
                        })
                      )
                    )
                    if (opened._tag === "SetupFailed") {
                      sessionBrokenOnRetry = true
                      return {
                        _tag: "SetupFailed" as const,
                        rows: failedRoots(claim.roots, opened.reason),
                        reason: opened.reason
                      }
                    }
                    sessionBrokenOnRetry = false
                  }
                  return yield* runBatchCommand(options, slot.session!, claim.roots).pipe(
                    Effect.map((rows) => ({ _tag: "Completed" as const, rows })),
                    Effect.tapError(() => closeSlot)
                  )
                })
              ),
              Interpreter.layer(RemoteBatch)
            ).pipe(
              Layer.provideMerge(Action.layerImplementations),
              Layer.provideMerge(FlowEngine.layerMemory),
              Layer.provideMerge(NodeCrypto.layer)
            )

            const outcome = yield* RemoteBatch.execute(
              { machine, batch: claim.batch },
              { executionId: `${options.runId}-batch-${claim.batch}` }
            ).pipe(
              Effect.catchTag(
                "@smthrs/build-cli/RemoteCi/MachineLost",
                (lost) => {
                  const reason = `machine ${machine} was lost: ${lost.reason}`
                  return Effect.succeed({
                    _tag: "Lost" as const,
                    rows: failedRoots(claim.roots, reason),
                    reason
                  })
                }
              ),
              Effect.orDie,
              Effect.provide(batchLayer)
            )

            const rows = outcome.rows
            const blockingFailure = outcome._tag !== "Completed" ||
              rows.some((row) => row.status === "failed" && row.blocking !== false)

            yield* Effect.sync(() => {
              inFlight.delete(claim.batch)
              if (claim.exclusive) exclusiveInFlight = false
              completed.set(claim.batch, { batch: claim.batch, machine, roots: claim.roots, rows })
              for (const root of claim.roots) completedRoots.add(root)
              if (options.failFast === true && blockingFailure) stopped = true
            })
            yield* notify()

            if (outcome._tag === "SetupFailed" || (outcome._tag === "Lost" && sessionBrokenOnRetry)) {
              yield* retire(outcome.reason)
              return
            }
          }
        }))

      const fibers: Array<Fiber.Fiber<void, never>> = []
      for (let machine = 1; machine <= planned.workers; machine += 1) {
        // A defect can bypass retire() while the coordinator is asleep. Wake it
        // with the original cause so the scope interrupts every other session.
        const supervised = workerLoop(machine).pipe(
          Effect.onError((cause) => Deferred.failCause(allSettled, cause))
        )
        fibers.push(yield* Effect.forkScoped(supervised))
      }

      yield* Deferred.await(allSettled)
      yield* Fiber.interruptAll(fibers)

      const batches: Array<DynamicBatchReport> = [...completed.values()].sort((left, right) => left.batch - right.batch)

      const interrupted = [...inFlight.values()]
        .filter((entry) => entry.roots.some((root) => !completedRoots.has(root)))
        .sort((left, right) => left.batch - right.batch)
      const queued = [...ordinary, ...exclusive].filter((root) => !completedRoots.has(root))

      if (stopped) {
        for (const entry of interrupted) {
          const remaining = entry.roots.filter((root) => !completedRoots.has(root))
          if (remaining.length === 0) continue
          batches.push({
            batch: entry.batch,
            machine: entry.machine,
            roots: remaining,
            rows: cancelledRoots(remaining)
          })
          for (const root of remaining) completedRoots.add(root)
        }
        if (queued.length > 0) {
          batches.push({
            batch: nextBatchId++,
            machine: 0,
            roots: queued,
            rows: cancelledRoots(queued)
          })
        }
      } else {
        const uncompleted = [
          ...interrupted.flatMap((entry) => entry.roots.filter((root) => !completedRoots.has(root))),
          ...queued
        ]
        if (uncompleted.length > 0) {
          const reason = [...workerFailures.entries()].sort(([left], [right]) => left - right)[0]?.[1] ??
            "no remote workers available"
          batches.push({
            batch: nextBatchId++,
            machine: 0,
            roots: uncompleted,
            rows: failedRoots(uncompleted, reason)
          })
        }
      }

      batches.sort((left, right) => left.batch - right.batch)
      return {
        rows: batches.map((entry) => entry.rows),
        batches,
        workers: planned.workers
      }
    }))
  })
