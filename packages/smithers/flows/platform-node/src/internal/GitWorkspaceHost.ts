/**
 * Synchronous Node adapter for Git, SQLite and copy-on-write files.
 * The Effect program owns the lifetimes of locks and staging directories.
 *
 * @since 1.0.0
 */

import type { NamedWorkspace } from "@smthrs/sandbox"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  unlinkSync,
  writeFileSync
} from "node:fs"
import { join, resolve, sep } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { WorkspaceHostError } from "./WorkspaceHostError.ts"

type View = NamedWorkspace.View

const git = (cwd: string, args: ReadonlyArray<string>, index?: string, input?: Buffer): Buffer =>
  execFileSync("/usr/bin/git", [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "maintenance.auto=false",
    "-c",
    "gc.auto=0",
    ...args
  ], {
    cwd,
    env: {
      PATH: "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
      ...(index === undefined ? {} : { GIT_INDEX_FILE: index })
    },
    input,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 300_000,
    killSignal: "SIGKILL",
    maxBuffer: 128 * 1024 * 1024
  })

const query = (cwd: string, ...args: Array<string>): string => git(cwd, args).toString().trim()

const directory = (path: string): string => {
  mkdirSync(path, { mode: 0o700, recursive: true })
  if (realpathSync(path) !== path) throw new WorkspaceHostError("GitStorage", "Refusing redirected workspace storage.")
  return path
}

const validName = (name: string): string => {
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name)) {
    throw new WorkspaceHostError(
      "GitName",
      "Use a lowercase worktree name with letters, digits, underscores or dashes."
    )
  }
  return name
}

const files = (cwd: string, ...args: Array<string>): Array<string> =>
  git(cwd, ["ls-files", "-z", ...args]).toString().split("\0").filter(Boolean)

const size = (root: string, paths: Iterable<string>): number => {
  let bytes = 0
  for (const file of paths) {
    const stat = lstatSync(join(root, file), { throwIfNoEntry: false })
    if (stat) bytes += stat.size
  }
  return bytes
}

const lease = (path: string) => {
  const db = new DatabaseSync(path)
  try {
    db.exec("BEGIN IMMEDIATE")
    return () => db.close()
  } catch (cause) {
    db.close()
    if ((cause as { errcode?: number }).errcode === 5) {
      throw new WorkspaceHostError("GitLock", "Worktree locked by another operation. Retry after it finishes.")
    }
    throw cause
  }
}

/**
 * The removal check after validating the view's identity. Read the more
 * expensive Git evidence only if nothing earlier protects the view.
 *
 * @category worktrees
 * @since 1.0.0
 */
export const canRemove = (
  view: Pick<View, "started" | "edits" | "ignoredFiles" | "base"> & {
    readonly head: string
    readonly index: ReadonlyArray<string>
    readonly status: string
  }
): boolean =>
  !view.started && !view.edits && !view.ignoredFiles && view.head === view.base &&
  !view.index.some((entry) => /^[a-zS] /.test(entry)) && !view.status

const volume = (path: string) => {
  const fs = statfsSync(path)
  return { platform: process.platform, type: fs.type, free: fs.bavail * fs.bsize }
}

/**
 * Open the calling checkout without creating state until the first write.
 * @category adapters
 * @since 1.0.0
 */
export const openRepository = (cwd: string, probe = volume) => {
  const repo = realpathSync(query(cwd, "rev-parse", "--show-toplevel"))
  const common = realpathSync(resolve(repo, query(repo, "rev-parse", "--git-common-dir")))
  const state = join(common, "smithers-ci")
  const views = join(state, "views")
  const bases = join(state, "bases")
  const meta = join(state, "metadata")
  const baseFile = (name: string) => join(meta, validName(name) + ".base")
  const session = (name: string) => join(meta, validName(name) + ".session")
  const lock = (name: string) => {
    validName(name)
    for (const path of [state, views, bases, meta]) directory(path)
    return lease(join(meta, name + ".sqlite"))
  }
  const catalog = () => lease(join(state, "catalog.sqlite"))
  const stage = () => mkdtempSync(join(state, ".prepare-"))
  const discard = (path: string) => rmSync(path, { recursive: true, force: true })
  const prepared = (name: string) => {
    const path = join(views, validName(name))
    if (!existsSync(baseFile(name))) throw new WorkspaceHostError("GitMissing", "Unknown worktree " + name)
    const base = readFileSync(baseFile(name), "utf8")
    if (
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base) || realpathSync(path) !== path ||
      !lstatSync(join(path, ".git")).isFile() || realpathSync(query(path, "rev-parse", "--show-toplevel")) !== path ||
      realpathSync(resolve(path, query(path, "rev-parse", "--git-common-dir"))) !== common
    ) {
      throw new WorkspaceHostError(
        "GitIdentity",
        "Worktree identity changed. Preserve this directory and inspect it manually."
      )
    }
    return { path, base }
  }

  const inspect = (name: string): View => {
    const { path, base } = prepared(name)
    const changed = new Set([
      ...git(path, ["diff", "--name-only", "--no-ext-diff", "--no-renames", "-z", base, "--"]).toString().split("\0")
        .filter(Boolean),
      ...files(path, "--others", "--exclude-standard")
    ])
    const ignored = files(path, "--others", "--ignored", "--exclude-standard")
    const started = existsSync(session(name))
    const edits = changed.size
    const ignoredFiles = ignored.length
    const removable = canRemove({
      started,
      edits,
      ignoredFiles,
      base,
      get head() {
        return query(path, "rev-parse", "HEAD")
      },
      get index() {
        return files(path, "-v")
      },
      get status() {
        return query(path, "status", "--porcelain", "--untracked-files=all", "--ignored")
      }
    })
    return {
      name,
      path,
      base,
      started,
      edits,
      changedBytes: size(path, changed),
      ignoredBytes: size(path, ignored),
      ignoredFiles,
      sharedSourceBytes: Number(readFileSync(join(bases, base, "bytes"), "utf8")),
      removable
    }
  }

  const list = (): Array<View> => {
    if (!existsSync(meta)) return []
    if (realpathSync(meta) !== meta) {
      throw new WorkspaceHostError("GitStorage", "Refusing redirected workspace storage.")
    }
    return readdirSync(meta).filter((file) => file.endsWith(".base"))
      .map((file) => inspect(file.slice(0, -5)))
  }

  const plan = (name: string, from: string) => {
    const path = join(views, name)
    if (existsSync(baseFile(name)) || existsSync(path)) {
      throw new WorkspaceHostError("GitConflict", "Worktree name already in use.")
    }
    const base = query(repo, "rev-parse", "--verify", "--end-of-options", from + "^{commit}")
    const baseDir = join(bases, base)
    const { platform, type, free } = probe(views)
    const mac = platform === "darwin"
    if ((mac && type !== 26) || (!mac && platform !== "linux")) {
      throw new WorkspaceHostError(
        "GitVolume",
        "Local worktrees require APFS on macOS or a reflink-capable Linux volume."
      )
    }
    return { name, path, base, baseDir, fresh: !existsSync(baseDir), free, mac }
  }

  type Checkout = ReturnType<typeof plan>

  const measure = (base: string) => {
    const manifest = git(repo, ["ls-tree", "-rlz", base]).toString().split("\0")
    let bytes = 0
    for (const record of manifest) {
      if (!record) continue
      if (record.startsWith("160000 ")) {
        throw new WorkspaceHostError("GitSubmodule", "Worktree contains unsupported submodules.")
      }
      bytes += Number(record.slice(0, record.indexOf("\t")).trim().split(/\s+/).at(-1))
    }
    return bytes
  }

  const materialize = ({ base, baseDir }: Checkout, temp: string, bytes: number) => {
    const tree = directory(join(temp, "tree"))
    const index = join(temp, "index")
    git(repo, ["read-tree", base], index)
    git(repo, ["checkout-index", "--all", "--prefix=" + tree + sep], index)
    unlinkSync(index)
    writeFileSync(join(temp, "bytes"), String(bytes))
    renameSync(temp, baseDir)
  }

  const add = ({ path, base }: Checkout) => {
    git(repo, ["worktree", "add", "--quiet", "--detach", "--no-checkout", path, base])
  }
  const rollback = (path: string) => {
    git(repo, ["worktree", "remove", "--force", path])
  }
  const populate = ({ mac, path, base, name, baseDir }: Checkout) => {
    // On macOS Node's COPYFILE_FICLONE_FORCE is ENOSYS. APFS cp -c uses
    // clonefile(2). On Linux insist on reflinks, including for small files.
    execFileSync("/bin/cp", [
      mac ? "-cRp" : "-a",
      ...(mac ? [] : ["--reflink=always"]),
      join(baseDir, "tree") + "/.",
      path
    ], { timeout: 300_000, killSignal: "SIGKILL" })
    git(path, ["read-tree", base])
    writeFileSync(baseFile(name), base, { flag: "wx", mode: 0o600 })
  }
  const sharedBytes = (dir: string) => Number(readFileSync(join(dir, "bytes"), "utf8"))

  const remove = (name: string, view: View) => {
    git(repo, ["worktree", "remove", view.path])
    unlinkSync(baseFile(name))
    const retained = readdirSync(meta).some((file) =>
      file.endsWith(".base") && readFileSync(join(meta, file), "utf8") === view.base
    )
    if (!retained) rmSync(join(bases, view.base), { recursive: true })
  }

  const exportPatch = (view: View, out: string, temp: string) => {
    const index = join(temp, "index")
    git(view.path, ["read-tree", view.base], index)
    git(view.path, ["add", "--all", "--", "."], index)
    const tree = git(view.path, ["write-tree"], index).toString()
    const patch = git(
      view.path,
      ["diff", "--cached", "--no-ext-diff", "--binary", "--full-index", view.base, "--"],
      index
    )
    if (!patch.length) {
      throw new WorkspaceHostError(
        "GitPatch",
        "No changes to export. Ignored files and staged-only edits are not exported."
      )
    }
    git(view.path, ["read-tree", view.base], index)
    git(view.path, ["apply", "--cached", "--binary", "-"], index, patch)
    if (git(view.path, ["write-tree"], index).toString() !== tree) {
      throw new WorkspaceHostError("GitPatch", "Could not verify the patch against its base.")
    }
    const output = resolve(cwd, out)
    writeFileSync(output, patch, { flag: "wx", mode: 0o600 })
    return { output, base: view.base, ignoredFiles: view.ignoredFiles }
  }

  const start = (name: string, workers: number) =>
    writeFileSync(session(name), String(workers), { flag: "wx", mode: 0o600 })
  const workers = (name: string) => existsSync(session(name)) ? Number(readFileSync(session(name), "utf8")) : undefined
  const stop = (name: string) => rmSync(session(name), { force: true })
  return {
    lock,
    catalog,
    stage,
    discard,
    prepared,
    plan,
    measure,
    materialize,
    add,
    rollback,
    populate,
    sharedBytes,
    inspect,
    list,
    remove,
    exportPatch,
    start,
    workers,
    stop
  }
}
