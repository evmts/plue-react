/**
 * Detached Git worktrees with a single immutable checkout per commit and
 * copy-on-write private files. All command state lives in Git's common dir.
 *
 * @since 1.0.0
 */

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
import { isolated } from "./Sandbox.ts"

const git = (cwd: string, args: ReadonlyArray<string>, index?: string, input?: Buffer): Buffer =>
  execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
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
    maxBuffer: 128 * 1024 * 1024
  })

const query = (cwd: string, ...args: Array<string>): string => git(cwd, args).toString().trim()

const directory = (path: string): string => {
  mkdirSync(path, { mode: 0o700, recursive: true })
  if (realpathSync(path) !== path) throw new Error("Refusing redirected workspace storage.")
  return path
}

const validName = (name: string): string => {
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name)) {
    throw new Error("Use a lowercase worktree name with letters, digits, underscores or dashes.")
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

// A per-view SQLite transaction is released even when a command crashes.
// Distinct agents do not hold each other's locks while running checks.
const exclusive = <T>(path: string, body: () => T): T => {
  const lock = new DatabaseSync(path)
  try {
    try {
      lock.exec("BEGIN IMMEDIATE")
    } catch (cause) {
      if ((cause as { errcode?: number }).errcode === 5) {
        throw new Error("Worktree locked by another operation. Retry after it finishes.")
      }
      throw cause
    }
    return body()
  } finally {
    lock.close()
  }
}

const temporary = <T>(parent: string, body: (dir: string) => T): T => {
  const temp = mkdtempSync(join(parent, ".prepare-"))
  try {
    return body(temp)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

/**
 * Disk figures describe logical file bytes, not blocks owned exclusively by
 * this worktree. Changed files can still share untouched extents with the base.
 *
 * @category models
 * @since 1.0.0
 */
export interface View {
  readonly name: string
  readonly path: string
  readonly base: string
  readonly started: boolean
  readonly edits: number
  readonly changedBytes: number
  readonly ignoredBytes: number
  readonly ignoredFiles: number
  readonly sharedSourceBytes: number
  readonly removable: boolean
}

/**
 * Create independent editable views of committed files in trusted local Git
 * repositories. No push, fetch, checkout of the caller's edits or cloud session.
 *
 * @category constructors
 * @since 1.0.0
 */
export const workspace = (cwd: string) => {
  const repo = realpathSync(query(cwd, "rev-parse", "--show-toplevel"))
  const common = realpathSync(resolve(repo, query(repo, "rev-parse", "--git-common-dir")))
  const state = join(common, "smithers-ci")
  const views = join(state, "views")
  const bases = join(state, "bases")
  const meta = join(state, "metadata")
  const baseFile = (name: string) => join(meta, validName(name) + ".base")
  const session = (name: string) => join(meta, validName(name) + ".session")
  const lock = <T>(name: string, body: () => T) => {
    validName(name)
    for (const path of [state, views, bases, meta]) directory(path)
    return exclusive(join(meta, name + ".sqlite"), body)
  }
  const catalog = <T>(body: () => T) => exclusive(join(state, "catalog.sqlite"), body)
  const prepared = (name: string) => {
    const path = join(views, validName(name))
    if (!existsSync(baseFile(name))) throw new Error("Unknown worktree " + name)
    const base = readFileSync(baseFile(name), "utf8")
    if (
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base) || realpathSync(path) !== path ||
      !lstatSync(join(path, ".git")).isFile() || realpathSync(query(path, "rev-parse", "--show-toplevel")) !== path ||
      realpathSync(resolve(path, query(path, "rev-parse", "--git-common-dir"))) !== common
    ) {
      throw new Error("Worktree identity changed. Preserve this directory and inspect it manually.")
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
    const removable = !started && !changed.size && !ignored.length && query(path, "rev-parse", "HEAD") === base &&
      !files(path, "-v").some((entry) => /^[a-zS] /.test(entry)) &&
      !query(path, "status", "--porcelain", "--untracked-files=all", "--ignored")
    return {
      name,
      path,
      base,
      started,
      edits: changed.size,
      changedBytes: size(path, changed),
      ignoredBytes: size(path, ignored),
      ignoredFiles: ignored.length,
      sharedSourceBytes: Number(readFileSync(join(bases, base, "bytes"), "utf8")),
      removable
    }
  }

  const list = (): Array<View> => {
    if (!existsSync(meta)) return []
    if (realpathSync(meta) !== meta) throw new Error("Refusing redirected workspace storage.")
    return readdirSync(meta).filter((file) => file.endsWith(".base"))
      .map((file) => inspect(file.slice(0, -5)))
  }

  const create = (name: string, from: string) =>
    lock(name, () =>
      catalog(() => {
        const path = join(views, name)
        if (existsSync(baseFile(name)) || existsSync(path)) throw new Error("Worktree name already in use.")
        const base = query(repo, "rev-parse", "--verify", "--end-of-options", from + "^{commit}")
        const baseDir = join(bases, base)
        const fs = statfsSync(views)
        const mac = process.platform === "darwin"
        if ((mac && fs.type !== 26) || (!mac && process.platform !== "linux")) {
          throw new Error("Local worktrees require APFS on macOS or a reflink-capable Linux volume.")
        }
        const fresh = !existsSync(baseDir)
        if (fresh) {
          temporary(state, (temp) => {
            const manifest = git(repo, ["ls-tree", "-rlz", base]).toString().split("\0")
            let bytes = 0
            for (const record of manifest) {
              if (!record) continue
              if (record.startsWith("160000 ")) throw new Error("Worktree contains unsupported submodules.")
              bytes += Number(record.slice(0, record.indexOf("\t")).trim().split(/\s+/).at(-1))
            }
            if (fs.bavail * fs.bsize < bytes + 64 * 1024 * 1024) {
              throw new Error("Low disk space. Free space before creating a shared base.")
            }
            const tree = directory(join(temp, "tree"))
            const index = join(temp, "index")
            git(repo, ["read-tree", base], index)
            git(repo, ["checkout-index", "--all", "--prefix=" + tree + sep], index)
            unlinkSync(index)
            writeFileSync(join(temp, "bytes"), String(bytes))
            renameSync(temp, baseDir)
          })
        }
        git(repo, ["worktree", "add", "--quiet", "--detach", "--no-checkout", path, base])
        try {
          // On macOS Node's COPYFILE_FICLONE_FORCE is ENOSYS. APFS cp -c uses
          // clonefile(2). On Linux insist on reflinks, including for small files.
          execFileSync("/bin/cp", [
            mac ? "-cRp" : "-a",
            ...(mac ? [] : ["--reflink=always"]),
            join(baseDir, "tree") + "/.",
            path
          ])
          git(path, ["read-tree", base])
          writeFileSync(baseFile(name), base, { flag: "wx", mode: 0o600 })
        } catch (cause) {
          git(repo, ["worktree", "remove", "--force", path])
          if (fresh) rmSync(baseDir, { recursive: true })
          throw cause
        }
        // A fresh view just cloned the base. Avoid hashing every byte twice
        // (diff, status) before the first edit. All later inspections and
        // removal independently validate the on-disk checkout.
        return {
          name,
          path,
          base,
          started: false,
          edits: 0,
          changedBytes: 0,
          ignoredBytes: 0,
          ignoredFiles: 0,
          sharedSourceBytes: Number(readFileSync(join(baseDir, "bytes"), "utf8")),
          removable: true
        }
      }))

  const remove = (name: string) =>
    lock(name, () =>
      catalog(() => {
        const view = inspect(name)
        if (!view.removable) {
          throw new Error("Worktree has an active session, commits, edits or ignored files. Preserve them first.")
        }
        git(repo, ["worktree", "remove", view.path])
        unlinkSync(baseFile(name))
        const retained = readdirSync(meta).some((file) =>
          file.endsWith(".base") && readFileSync(join(meta, file), "utf8") === view.base
        )
        if (!retained) rmSync(join(bases, view.base), { recursive: true })
      }))

  const exportPatch = (name: string, out: string) =>
    lock(name, () =>
      temporary(state, (temp) => {
        const view = inspect(name)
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
          throw new Error("No changes to export. Ignored files and staged-only edits are not exported.")
        }
        git(view.path, ["read-tree", view.base], index)
        git(view.path, ["apply", "--cached", "--binary", "-"], index, patch)
        if (git(view.path, ["write-tree"], index).toString() !== tree) {
          throw new Error("Could not verify the patch against its base.")
        }
        const output = resolve(cwd, out)
        writeFileSync(output, patch, { flag: "wx", mode: 0o600 })
        return { output, base: view.base, ignoredFiles: view.ignoredFiles }
      }))

  const start = (name: string, workers: number) =>
    lock(name, () => {
      const { path } = prepared(name)
      if (!Number.isSafeInteger(workers) || workers < 1 || workers > 128) {
        throw new Error("Choose between 1 and 128 workers.")
      }
      if (isolated(path, ["/usr/bin/true"], workers) !== 0) {
        throw new Error("Local isolation unavailable. No command ran.")
      }
      writeFileSync(session(name), String(workers), { flag: "wx", mode: 0o600 })
    })

  const exec = (name: string, command: ReadonlyArray<string>) =>
    lock(name, () => {
      const { path } = prepared(name)
      if (!existsSync(session(name))) throw new Error("Start the local sandbox first.")
      if (!command[0] || command[0].startsWith("-")) throw new Error("Pass an executable after --.")
      return isolated(path, command, Number(readFileSync(session(name), "utf8")))
    })

  const stop = (name: string) =>
    lock(name, () => {
      prepared(name)
      rmSync(session(name), { force: true })
    })

  return { create, inspect, list, remove, exportPatch, start, exec, stop }
}
