// Reads trees and first-parent changes. No file from the measured repository is executed.
// `git` serves a bare clone, `jj` serves the Smithers repository, which its own rules reserve for jj.
import { execFileSync } from "node:child_process"
import { applyChanges, buildGraph, digestFile, needsText } from "./reuse.mjs"

/** Runs a command with optional text on standard input and returns its output bytes. */
export const run = (command, args, input) =>
  execFileSync(command, args, { input, maxBuffer: 2 ** 31 - 1, stdio: ["pipe", "pipe", "pipe"] })

/** `git` takes arguments and optional standard input, and returns the output bytes. */
export const gitAdapter = (git) => {
  return {
    commits: (tip, count) =>
      git(["rev-list", "--first-parent", `--max-count=${count}`, tip]).toString().trim().split("\n").reverse(),
    files: (revision) => git(["ls-tree", "-r", "-z", "--name-only", revision]).toString().split("\0").filter(Boolean),
    changes: (parent, commit) => {
      const parts = git(["diff", "--name-status", "--no-renames", "-z", parent, commit]).toString().split("\0")
      const out = []
      for (let i = 0; i + 1 < parts.length; i += 2) out.push({ deleted: parts[i] === "D", path: parts[i + 1] })
      return out
    },
    read: (revision, paths) => {
      if (paths.length === 0) return []
      const listed = paths.filter((path) => !path.includes("\n"))
      const output = git(["cat-file", "--batch"], listed.map((path) => `${revision}:${path}\n`).join(""))
      const texts = new Map()
      let at = 0
      for (const path of listed) {
        const end = output.indexOf(10, at)
        const header = output.subarray(at, end).toString()
        const size = / blob (\d+)$/.exec(header)
        at = end + 1
        if (!size) {
          // A submodule or a missing object has no body, any other object type does.
          const other = / (?:tree|commit|tag) (\d+)$/.exec(header)
          if (other) at += Number(other[1]) + 1
          continue
        }
        texts.set(path, output.subarray(at, at + Number(size[1])).toString())
        at += Number(size[1]) + 1
      }
      return paths.map((path) => texts.get(path) ?? "")
    }
  }
}

export const jjAdapter = (jj) => {
  const root = (path) => `root-file:${JSON.stringify(path)}`
  return {
    commits: (tip, count) =>
      jj(["log", "--no-graph", "-r", `first_ancestors(${tip}, ${count})`, "-T", "commit_id ++ \"\\n\""]).toString()
        .trim().split("\n").reverse(),
    files: (revision) =>
      jj(["file", "list", "-r", revision, "-T", "path ++ \"\\0\""]).toString().split("\0").filter(Boolean),
    changes: (parent, commit) => {
      const template = "status_char ++ \"\\0\" ++ source.path() ++ \"\\0\" ++ target.path() ++ \"\\0\""
      const parts = jj(["diff", "--from", parent, "--to", commit, "-T", template]).toString().split("\0")
      const out = []
      for (let i = 0; i + 2 < parts.length; i += 3) {
        if (parts[i] === "D" || parts[i] === "R") out.push({ deleted: true, path: parts[i + 1] })
        if (parts[i] !== "D") out.push({ deleted: false, path: parts[i + 2] })
      }
      return out
    },
    read: (revision, paths) => {
      const out = new Map()
      for (let i = 0; i < paths.length; i += 400) {
        const batch = paths.slice(i, i + 400)
        const mark = "\0@@smithers-forecast@@\0"
        const template = `"\\0@@smithers-forecast@@\\0" ++ path ++ "\\0"`
        const text = jj(["file", "show", "-r", revision, "-T", template, ...batch.map(root)]).toString()
        for (const part of text.split(mark).slice(1)) {
          const end = part.indexOf("\0")
          out.set(part.slice(0, end), part.slice(end + 1))
        }
      }
      return paths.map((path) => out.get(path) ?? "")
    }
  }
}

export const openHistory = ({ directory, jj }) =>
  jj
    ? jjAdapter((args) =>
      run(jj, ["--no-pager", "--ignore-working-copy", "--color=never", "-R", directory, ...args])
    )
    : gitAdapter((args, input) => run("git", ["-C", directory, ...args], input))

/** Yields one entry per commit after the first, oldest first, with graphs for the parent and the commit. */
export function* walk(history, commits, compilerCases) {
  const digests = (revision, paths) => {
    const wanted = paths.filter((path) => needsText(path, compilerCases))
    const texts = history.read(revision, wanted)
    return new Map(wanted.map((path, i) => [path, digestFile(path, texts[i])]))
  }
  const paths = history.files(commits[0])
  const parsed = digests(commits[0], paths)
  let files = new Map(paths.map((path) => [path, parsed.get(path) ?? null]))
  let before = buildGraph(files, compilerCases)
  yield { commit: commits[0], graph: before }
  for (let i = 1; i < commits.length; i++) {
    const changes = history.changes(commits[i - 1], commits[i])
    const next = digests(commits[i], changes.filter((c) => !c.deleted).map((c) => c.path))
    // Only edits to existing source files leave every import target where it was.
    const stable = changes.every((c) => !c.deleted && files.has(c.path) && !c.path.endsWith(".json"))
    files = applyChanges(files, changes.map(({ deleted, path }) => ({
      path,
      digest: deleted ? undefined : next.get(path) ?? null
    })))
    const graph = buildGraph(files, compilerCases, stable ? before.resolved : undefined)
    yield { commit: commits[i], before, changed: changes.map((c) => c.path), graph }
    before = graph
  }
}
