/**
 * The `Jj` service with nothing to install: all nine operations, in this process, over any checkout.
 *
 * `NodeJj` needs the `jj` executable and a jj repository; `BrowserJj` needs neither but cannot see links, modes or
 * the user's commits. This layer keeps snapshots as Git commits in a private bare repository under `.flows/snapshots`,
 * each a child of the commit the checkout is on, and never writes to the checkout's own `.git` or `.jj`.
 *
 * Every operation holds the same cross-process fence `NodeJj` uses, records itself in an operation log, and first
 * finishes any restore that a crash interrupted.
 */
import { Jj, JjError, jjErrorCause, type JjErrorCode, Repository, type Snapshot } from "@smthrs/jj"
import { layerAt as layerBinaryAt, withRepositoryMutation } from "@smthrs/jj/node/NodeJj"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { type Base, GitCheckout } from "./GitCheckout.ts"
import {
  type FileEntry,
  type Files,
  flatten,
  ObjectStore,
  syncDirectory,
  writeAtomic,
  writeTrees
} from "./ObjectStore.ts"
import { fold, OperationLog, type View, type Views } from "./OperationLog.ts"
import { SeenFiles } from "./SeenFiles.ts"
import { filePatch, merge, quotePath, type Side } from "./UnifiedDiff.ts"
import * as WorkingCopy from "./WorkingCopy.ts"
import { changedPaths, same, type Seen, type Steps } from "./WorkingCopy.ts"

const MODULE = "EmbeddedJj"
/** Smithers' own directory: its databases live here too, and a restore must never rewind those. */
const STATE = ".flows"
const STORE = join(STATE, "snapshots")
/** Marks a lane and names the store it belongs to. */
const LANE = `${STATE}/snapshots/lane.json`
/** The ceiling the other adapters put on one operation's output. */
const OUTPUT_LIMIT = 64 * 1024 * 1024
/** How long the event loop is held before other work gets a turn. */
const SLICE_MS = 8

class Failure extends Error {
  readonly code: JjErrorCode
  constructor(code: JjErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

const failureOf = (method: string, cause: unknown): JjError => {
  const code = cause instanceof Failure
    ? cause.code
    : cause instanceof WorkingCopy.Refusal
    ? "snapshot_refused"
    : cause instanceof WorkingCopy.Obstruction
    ? "conflict"
    : "unknown"
  const projected = jjErrorCause(cause)
  return new JjError({
    code,
    module: MODULE,
    method,
    command: `jj ${method}`,
    message: `jj ${method}: ${projected.message}`,
    ...(code === "unknown" ? { cause: projected } : {})
  })
}

/** Runs the steps in slices. An interruption is honoured only at a step that allows it, and waited for. */
const drive = <A>(method: string, steps: () => Steps<A>): Effect.Effect<A, JjError> =>
  Effect.callback<A, JjError>((resume) => {
    let interrupted = false
    let settle = (): void => {}
    const settled = new Promise<void>((resolve) => settle = resolve)
    const iterator = steps()
    const slice = (): void => {
      const until = performance.now() + SLICE_MS
      try {
        for (;;) {
          const next = iterator.next()
          if (next.done) {
            resume(Effect.succeed(next.value))
            break
          }
          if (next.value && interrupted) {
            iterator.return(undefined as never)
            break
          }
          if (performance.now() > until) return void setImmediate(slice)
        }
      } catch (cause) {
        resume(Effect.fail(failureOf(method, cause)))
      }
      settle()
    }
    slice()
    return Effect.promise(() => {
      interrupted = true
      return settled
    })
  })

/** Runs steps that must not be left half done. */
const drain = <A>(steps: Steps<A>): A => {
  for (;;) {
    const next = steps.next()
    if (next.done) return next.value
  }
}

const isWithin = (root: string, path: string): boolean =>
  path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)

/** A change id as jj spells one: hex, in the letters `z` down to `k`. */
const changeIdOf = (seed: string): string =>
  createHash("sha256").update(seed).digest("hex").slice(0, 32)
    .replace(/./g, (digit) => String.fromCharCode(122 - Number.parseInt(digit, 16)))

interface Pending {
  readonly kind: string
  readonly workspace: string
  readonly token: string
  readonly from: string
  readonly to: string
}

interface Target {
  readonly tree: string
  readonly base: string | null
}

/** The working copy as an operation found it. */
interface Now {
  readonly view: View
  readonly files: Map<string, Seen>
}

/** One checkout and the store it records into. Every method runs under the fence. */
class Snapshots {
  private readonly root: string
  private readonly directory: string
  private readonly workspace: string
  private readonly store: ObjectStore
  private readonly log: OperationLog
  private readonly seen: SeenFiles
  private readonly pending: string
  private git: GitCheckout | undefined

  constructor(root: string, directory: string, workspace: string) {
    this.root = root
    this.directory = directory
    this.workspace = workspace
    this.store = new ObjectStore(join(directory, "objects"))
    this.log = new OperationLog(directory)
    const name = createHash("sha256").update(workspace).digest("hex").slice(0, 16)
    this.seen = new SeenFiles(join(directory, `seen-${name}.jsonl`))
    this.pending = join(directory, `pending-${name}.json`)
  }

  private get views(): Views {
    return this.log.views
  }

  /** Wraps an operation: opens the store, finishes an interrupted restore, and drops unpublished objects. */
  *operation<A>(body: () => Steps<A>): Steps<A> {
    if (!fs.statSync(this.root).isDirectory()) throw new Error(`${this.root} is not a directory`)
    const git = GitCheckout.at(this.root)
    if (git?.gitDirectory !== this.git?.gitDirectory || git === undefined) this.git = git
    this.prepare()
    this.store.refresh()
    this.log.refresh()
    this.seen.load()
    try {
      yield* this.recover()
      const result = yield* body()
      this.store.consolidate()
      return result
    } finally {
      this.store.abandon()
    }
  }

  /** Lays out a bare repository Git tools can open. */
  private prepare(): void {
    // History older than a snapshot is read from the user's repository; a snapshot's own files are always copied.
    // Looked at every time, because a checkout can be moved, or become a Git repository later.
    const lend = (): void => {
      const path = join(this.directory, "objects/info/alternates"), wanted = `${this.git?.objects}\n`
      if (this.git === undefined || (fs.existsSync(path) && fs.readFileSync(path, "utf8") === wanted)) return
      writeAtomic(path, wanted)
      this.store.close()
    }
    if (fs.existsSync(join(this.directory, "HEAD"))) return lend()
    for (const path of ["objects/pack", "objects/info", "refs/heads", ".jj/repo"]) {
      fs.mkdirSync(join(this.directory, path), { recursive: true, mode: 0o700 })
    }
    // Keeps the store out of `git status` without editing the user's own ignore file.
    fs.writeFileSync(join(this.directory, ".gitignore"), "*\n")
    fs.writeFileSync(
      join(this.directory, "config"),
      "[core]\n\trepositoryformatversion = 0\n\tbare = true\n[gc]\n\tauto = 0\n"
    )
    lend()
    writeAtomic(join(this.directory, "HEAD"), "ref: refs/heads/default\n")
    syncDirectory(this.directory)
  }

  private base(): Base {
    return this.git?.head() ?? { oid: this.views.get(this.workspace)?.base ?? null }
  }

  private *scan(also: Iterable<string>): Steps<Map<string, Seen>> {
    const result = yield* WorkingCopy.scan({
      root: this.root,
      exclude: new Set([STATE, relative(this.root, this.directory).split(sep).join("/")]),
      laneMarker: LANE,
      git: this.git,
      seen: this.seen.files,
      also,
      write: (oid, content) => this.store.add("blob", content, oid)
    })
    return result.files
  }

  /** Records the working copy as it is, or answers the current operation when nothing changed. */
  private *capture(also: Iterable<string> = [], kind = "snapshot"): Steps<Now> {
    const files = yield* this.scan(also)
    return { view: this.record(kind, files, this.isUnchanged(files) ? this.seen.tree : undefined), files }
  }

  private isUnchanged(files: Files): boolean {
    if (this.seen.tree === undefined || files.size !== this.seen.files.size) return false
    for (const [path, entry] of files) if (!same(entry, this.seen.files.get(path))) return false
    return true
  }

  /** Publishes the objects, then the operation, then the cache: each names only what is already on disk. */
  private record(kind: string, files: Map<string, Seen>, known?: string): View {
    const view = this.views.get(this.workspace)
    const head = this.base()
    const base = "oid" in head ? head.oid : null
    const tree = known ?? writeTrees(this.store, files)
    if (view !== undefined && view.tree === tree && view.base === base) {
      this.seen.save(files, tree)
      return view
    }
    const operation = this.enter(kind, this.workspace, this.root, tree, base)
    this.seen.save(files, tree)
    return operation
  }

  /** Commits `tree` as a workspace's new state. */
  private enter(kind: string, workspace: string, path: string, tree: string, base: string | null): View {
    const change = changeIdOf(`${workspace}\0${base ?? ""}`)
    const who = `Smithers <snapshots@smithers.invalid> ${Math.floor(Date.now() / 1000)} +0000`
    const commit = this.store.add(
      "commit",
      Buffer.from(
        `tree ${tree}\n${base === null ? "" : `parent ${base}\n`}author ${who}\ncommitter ${who}\n`
          + `change-id ${change}\n\nSmithers snapshot of ${workspace.replace(/[\0-\x1f\x7f]/g, "?")}\n`
      )
    )
    this.store.commit()
    const operation = this.log.append({ kind, workspace, path, commit, tree, base, change })
    // A convenience for Git tools; the operation log is what this layer reads.
    if (!workspace.includes("/") && Repository.isRefName(`refs/heads/${workspace}`)) {
      writeAtomic(join(this.directory, "refs/heads", workspace), `${commit}\n`, false)
    }
    return operation as View
  }

  private read(oid: string): Buffer {
    const object = this.store.read(oid)
    if (object === undefined) throw new Error(`the repository lacks object ${oid}`)
    return object.body
  }

  /** A tree's files, without Smithers' own directory: if the user committed it, it is not this layer's to change. */
  private files(tree: string): Map<string, FileEntry> {
    const files = flatten(this.store, tree)
    for (const path of files.keys()) if (path.startsWith(`${STATE}/`)) files.delete(path)
    return files
  }

  private target(commit: string): Target {
    const object = this.store.read(commit)
    const header = object?.body.toString("latin1") ?? ""
    const [, tree, base] = /^tree ([0-9a-f]{40})\n(?:parent ([0-9a-f]{40})\n)?/.exec(header) ?? []
    if (object?.kind !== "commit" || tree === undefined) {
      throw new Failure("invalid_ref", `revision ${JSON.stringify(commit.slice(0, 80))} doesn't exist`)
    }
    return { tree, base: base ?? null }
  }

  /** What a revision names: `@`, `@-`, a prefix of any commit id, or a prefix of a change id this store recorded. */
  private resolve(revision: string, current: View): Target {
    if (!/^(?:@-?|[0-9a-f]+|[k-z]+)$/.test(revision)) {
      throw new Failure(
        "invalid_ref",
        revision === ""
          ? "empty revision string"
          : `${JSON.stringify(revision.slice(0, 80))} is not a commit id or change id`
      )
    }
    if (revision === "@") return current
    const nothing = { tree: Repository.EMPTY_TREE, base: null }
    if (revision === "@-") {
      const head = this.base()
      if ("unreadable" in head) throw new Error(`cannot read "@-": ${head.unreadable}`)
      return head.oid === null ? nothing : this.target(head.oid)
    }
    // jj's root commit and root change: every repository begins with nothing.
    if (/^(?:0+|z+)$/.test(revision)) return nothing
    if (/^[0-9a-f]{40}$/.test(revision)) return this.target(revision)
    // By what must be unique, the commit it stands for: a change's latest commit is the one it names.
    const found = new Map<string, string>()
    if (/^[0-9a-f]/.test(revision)) {
      for (const oid of this.store.starting(revision)) {
        if (this.store.read(oid)?.kind === "commit") found.set(oid, oid)
        if (found.size > 1) break
      }
    } else {
      for (const { change, commit } of this.log.operations) if (change?.startsWith(revision)) found.set(change, commit!)
    }
    if (found.size > 1) throw new Failure("invalid_ref", `revision ${JSON.stringify(revision)} is ambiguous`)
    return this.target([...found.values()][0] ?? revision)
  }

  /**
   * Makes the working copy hold `to`. The intent is on disk before the first file changes, so a host that dies in
   * the middle finishes the job at its next operation; a failure this process survives is undone at once.
   */
  private *become(kind: string, now: Now, to: Files): Steps<void> {
    const tree = writeTrees(this.store, to)
    if (tree === now.view.tree) return
    this.store.commit()
    const read = (oid: string): Buffer => this.read(oid)
    const paths = changedPaths(now.files, to)
    const plan = yield* WorkingCopy.plan(this.root, now.files, to, paths, read)
    const pending: Pending = {
      kind,
      workspace: this.workspace,
      token: createHash("sha256").update(`${process.pid} ${Date.now()} ${tree}`).digest("hex").slice(0, 16),
      from: now.view.tree,
      to: tree
    }
    writeAtomic(this.pending, JSON.stringify(pending))
    syncDirectory(this.directory)
    try {
      yield* this.converge(pending, now.files, to, plan)
    } catch (cause) {
      const files = drain(this.scan(to.keys()))
      const back = paths.filter((path) => same(files.get(path), to.get(path)))
      const undo = drain(WorkingCopy.plan(this.root, files, now.files, back, read))
      drain(WorkingCopy.apply(this.root, undo, now.files, read, `${pending.token}-undo`))
      fs.unlinkSync(this.pending)
      throw cause
    }
  }

  private *converge(pending: Pending, now: Map<string, Seen>, to: Files, plan: WorkingCopy.Plan): Steps<void> {
    const written = yield* WorkingCopy.apply(this.root, plan, to, (oid) => this.read(oid), pending.token)
    const files = new Map(now)
    for (const path of plan.removals) files.delete(path)
    for (const [path, seen] of written) files.set(path, seen)
    this.record(pending.kind, files)
    fs.unlinkSync(this.pending)
  }

  /**
   * Finishes a restore whose host died. The half-restored tree is recorded first, so nothing in it is lost, and only
   * paths still exactly as the restore found them are changed: an edit made since the crash stays.
   */
  private *recover(): Steps<void> {
    if (!fs.existsSync(this.pending)) return
    const pending = JSON.parse(fs.readFileSync(this.pending, "utf8")) as Pending
    const last = this.views.get(this.workspace)
    // The restore was recorded; only removing its intent was left.
    if (last?.kind === pending.kind && last.tree === pending.to) return fs.unlinkSync(this.pending)
    const from = this.files(pending.from), to = this.files(pending.to)
    for (const directory of new Set(["", ...[...to.keys()].map((file) => file.slice(0, file.lastIndexOf("/") + 1))])) {
      try {
        fs.unlinkSync(join(this.root, directory, `${WorkingCopy.TEMPORARY}${pending.token}`))
      } catch {
        // Only one directory, if any, holds the unfinished file.
      }
    }
    const now = yield* this.capture(to.keys(), "interrupted")
    const paths = changedPaths(from, to).filter((file) => same(now.files.get(file), from.get(file)))
    const plan = yield* WorkingCopy.plan(this.root, now.files, to, paths, (oid) => this.read(oid))
    yield* this.converge(pending, now.files, to, plan)
  }

  /** Captures the working copy, including ignored files `target` would overwrite, and flattens the target. */
  private *approach(revision: string): Steps<{ readonly now: Now; readonly target: Target; readonly files: Files }> {
    const now = yield* this.capture()
    const target = this.resolve(revision, now.view)
    const files = this.files(target.tree)
    const hidden = [...files.keys()].filter((path) => !now.files.has(path) && WorkingCopy.lstat(join(this.root, path)))
    return { now: hidden.length === 0 ? now : yield* this.capture(hidden), target, files }
  }

  *snapshot(): Steps<Snapshot> {
    const { view } = yield* this.capture()
    return { commitId: view.commit, changeId: view.change.slice(0, 12), operationId: view.id }
  }

  *restore(revision: string): Steps<void> {
    const { files, now } = yield* this.approach(revision)
    yield* this.become("restore", now, files)
  }

  private side(files: Files, path: string): Side | undefined {
    const entry = files.get(path)
    return entry === undefined ? undefined : {
      ...entry,
      content: entry.mode === "160000" ? Buffer.from(`Subproject commit ${entry.oid}\n`) : this.read(entry.oid)
    }
  }

  *diff(from: string, to: string): Steps<string> {
    const { files, view } = yield* this.capture()
    const filesOf = (revision: string): Files =>
      revision === "@" ? files : this.files(this.resolve(revision, view).tree)
    const before = filesOf(from), after = filesOf(to)
    const out: Array<string> = []
    let size = 0
    for (const path of changedPaths(before, after)) {
      const patch = filePatch(path, this.side(before, path), this.side(after, path))
      size += Buffer.byteLength(patch)
      if (size > OUTPUT_LIMIT) throw new Error(`diff output exceeded the ${OUTPUT_LIMIT}-byte ceiling`)
      out.push(patch)
      yield true
    }
    return out.join("")
  }

  *status(): Steps<string> {
    const { files, view } = yield* this.capture()
    const base = this.files(this.resolve("@-", view).tree)
    const lines = changedPaths(base, files)
      .map((path) => `${!base.has(path) ? "A" : files.has(path) ? "M" : "D"} ${quotePath(path)}\n`).sort()
    return `${lines.length === 0 ? "The working copy has no changes.\n" : `Working copy changes:\n${lines.join("")}`}`
      + `Working copy  (@) : ${view.change.slice(0, 12)}\n`
  }

  /** Undoes what one snapshot changed relative to its parent and keeps everything else, or changes nothing. */
  *revert(revision: string): Steps<{ readonly reverted: ReadonlyArray<string> }> {
    const { files: after, now, target } = yield* this.approach(revision)
    const before: Files = target.base === null ? new Map() : this.files(this.target(target.base).tree)
    const reverted = changedPaths(before, after)
    const next = new Map<string, { readonly mode: Repository.Mode; readonly oid: string }>(now.files)
    for (const path of reverted) {
      const ours = now.files.get(path), theirs = before.get(path), changed = after.get(path)
      if (same(ours, theirs)) continue
      if (same(ours, changed)) {
        if (theirs === undefined) next.delete(path)
        else next.set(path, theirs)
        continue
      }
      const regular = [ours, theirs, changed].every((entry) => entry?.mode.startsWith("100"))
      const merged = regular ? merge(this.read(changed!.oid), this.read(ours!.oid), this.read(theirs!.oid)) : undefined
      if (merged === undefined) {
        throw new Failure("conflict", `${JSON.stringify(path)} was changed again after ${revision.slice(0, 12)}`)
      }
      next.set(path, {
        mode: ours!.mode === changed!.mode ? theirs!.mode : ours!.mode,
        oid: this.store.add("blob", merged)
      })
    }
    yield* this.become("revert", now, next)
    return { reverted }
  }

  *opRestore(id: string): Steps<void> {
    const shown = JSON.stringify(id.slice(0, 80))
    if (!/^[0-9a-f]+$/.test(id)) throw new Failure("invalid_ref", `${shown} is not an operation id`)
    const now = yield* this.capture()
    const matching = this.log.operations.flatMap((operation, at) => operation.id.startsWith(id) ? [at] : [])
    if (matching.length !== 1) throw new Failure("invalid_ref", `no operation id matching ${shown}`)
    const then = fold(this.log.operations.slice(0, matching[0]! + 1)), current = this.views
    const moved = [...new Set([...then.keys(), ...current.keys()])]
      .filter((name) => name !== this.workspace && then.get(name)?.commit !== current.get(name)?.commit)
    if (moved.length > 0) {
      const names = moved.join(", ").slice(0, 400)
      throw new Failure("conflict", `workspace(s) changed after operation ${id.slice(0, 12)}: ${names}`)
    }
    const view = then.get(this.workspace)
    if (view === undefined) throw new Failure("conflict", "the operation is older than this workspace")
    const files = this.files(view.tree)
    yield* this.become("opRestore", now, files)
  }

  *workspaceAdd(name: string, path: string, revision?: string): Steps<void> {
    const lane = resolve(this.root, path)
    const { view } = yield* this.capture()
    if (name === "" || this.views.has(name)) throw new Error(`workspace ${JSON.stringify(name)} already exists`)
    const target = this.resolve(revision ?? "@-", view)
    // An unpinned lane starts beside `@`, on the same parent; a pinned one on the pinned revision's parent.
    const base = revision === undefined ? view.base : target.base
    if (fs.existsSync(lane) && fs.readdirSync(lane).length > 0) throw new Error(`${lane} exists and is not empty`)
    const files = this.files(target.tree)
    const read = (oid: string): Buffer => this.read(oid)
    fs.mkdirSync(join(lane, STORE), { recursive: true })
    const plan = yield* WorkingCopy.plan(lane, new Map(), files, [...files.keys()], read)
    yield* WorkingCopy.apply(lane, plan, files, read, "lane")
    fs.writeFileSync(join(lane, STORE, ".gitignore"), "*\n")
    const directory = relative(lane, this.directory)
    fs.writeFileSync(join(lane, LANE), JSON.stringify({ directory, workspace: name }))
    // The files may come from the user's repository, so the lane's commit is written with objects of its own.
    for (const { mode, oid } of files.values()) if (mode !== "160000") this.store.add("blob", read(oid), oid)
    this.enter("workspaceAdd", name, fs.realpathSync(lane), writeTrees(this.store, files), base)
  }

  *workspaceForget(name: string): Steps<void> {
    yield* this.capture()
    if (name === "default" || !this.views.has(name)) throw new Error(`cannot forget workspace ${JSON.stringify(name)}`)
    this.log.append({ kind: "workspaceForget", workspace: name })
  }

  *rootOf(from: string): Steps<string> {
    yield true
    const real = fs.realpathSync(resolve(this.root, from))
    const known = [this.root, ...[...this.views.values()].map((view) => view.path)]
    const roots = known.filter((root) => isWithin(root, real))
    if (roots.length === 0) throw new Error(`${from} is not inside the workspace root ${this.root}`)
    return roots.reduce((deepest, root) => root.length > deepest.length ? root : deepest)
  }
}

/**
 * Options for {@link make}: `root` is the absolute checkout, and `stateDirectory` moves the store out of its
 * `.flows/snapshots`.
 */
export interface Options {
  readonly root: string
  readonly stateDirectory?: string
}

/** Creates the service. Nothing is read or written until its first operation. */
export const make = (options: Options): Jj => {
  if (!isAbsolute(options.root)) throw new Error("EmbeddedJj needs an absolute repository root")
  let opened: { readonly directory: string; readonly snapshots: Snapshots } | undefined
  const open = () => {
    if (opened !== undefined) return opened
    const root = fs.realpathSync(options.root)
    let directory = resolve(options.stateDirectory ?? join(root, STORE)), workspace = "default"
    const marker = join(root, LANE)
    if (options.stateDirectory === undefined && fs.existsSync(marker)) {
      const lane = JSON.parse(fs.readFileSync(marker, "utf8")) as { directory: string; workspace: string }
      directory = resolve(root, lane.directory)
      workspace = lane.workspace
    }
    // `withRepositoryMutation` locks the nearest `.jj`; the store has one of its own for exactly that.
    fs.mkdirSync(join(directory, ".jj", "repo"), { recursive: true, mode: 0o700 })
    return opened = { directory, snapshots: new Snapshots(root, directory, workspace) }
  }
  const run = <A>(method: string, body: (snapshots: Snapshots) => Steps<A>): Effect.Effect<A, JjError> =>
    Effect.flatMap(
      Effect.try({ try: open, catch: (cause) => failureOf(method, cause) }),
      ({ directory, snapshots }) =>
        withRepositoryMutation(method, directory, drive(method, () => snapshots.operation(() => body(snapshots))))
    )
  return Jj.of({
    snapshot: () => run("snapshot", (snapshots) => snapshots.snapshot()),
    restore: (revision) => run("restore", (snapshots) => snapshots.restore(revision)),
    diff: (from, to) => run("diff", (snapshots) => snapshots.diff(from, to)),
    status: () => run("status", (snapshots) => snapshots.status()),
    revert: (revision) => run("revert", (snapshots) => snapshots.revert(revision)),
    opRestore: (operationId) => run("opRestore", (snapshots) => snapshots.opRestore(operationId)),
    workspaceAdd: (name, path, revision) =>
      run("workspaceAdd", (snapshots) => snapshots.workspaceAdd(name, path, revision)),
    workspaceForget: (name) => run("workspaceForget", (snapshots) => snapshots.workspaceForget(name)),
    root: (from) => run("root", (snapshots) => snapshots.rootOf(from))
  })
}

/** Provides {@link make} for one absolute checkout, in the slot `NodeJj.layerAt` fills. */
export const layerAt = (root: string, options?: Omit<Options, "root">): Layer.Layer<Jj> =>
  Layer.sync(Jj)(() => make({ ...options, root }))

/**
 * The adoption path: a jj repository keeps `NodeJj`, because the commit ids its recorded runs hold are jj's; any other
 * checkout, where `NodeJj` can only fail, gets this layer.
 */
export const layerFor = (root: string): Layer.Layer<Jj> =>
  Layer.suspend(() => fs.existsSync(join(root, ".jj")) ? layerBinaryAt(root) : layerAt(root))
