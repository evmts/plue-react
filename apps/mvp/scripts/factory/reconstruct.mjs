import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { digest } from "./repository.mjs"
import { filePath } from "../../../../.smithers/flows/factory/recipe.ts"

/** Produce declarations without access to the expected source text. */
export function declare(style, path, paths, { indent = style === "paths" ? 8 : 4, wrapper = "Smithers.file" } = {}) {
  const dir = path.slice(0, path.lastIndexOf("/") + 1)
  const local = paths
    .filter((p) => p.startsWith(dir))
    .sort()
    .map((p) => filePath(p.slice(dir.length)))
  const external = paths
    .filter((p) => !p.startsWith(dir))
    .sort()
    .map((p) => "//" + filePath(p))
  const names = [...local, ...external].map((p) => JSON.stringify(p))
  const line = "\n" + " ".repeat(indent)
  if (style === "paths") return line + names.join("," + line) + "," + line
  if (style === "files") return line + names.map((p) => wrapper + "(" + p + ")").join("," + line) + line.slice(0, -2)
  throw new Error("Unknown declaration style")
}

/** Cut every managed span out of the same source before fitting any replacements. */
export function assemble(source, regions) {
  let cursor = 0
  const parts = []
  for (const { from, to, text } of [...regions].sort((a, b) => a.from - b.from)) {
    if (from < cursor || to <= from || to > source.length) throw new Error("Overlapping or invalid declaration regions")
    parts.push(source.slice(cursor, from), text)
    cursor = to
  }
  return parts.join("") + source.slice(cursor)
}

export function reconstruct(repo, tree, changes, rows) {
  const groups = new Map()
  for (const [i, c] of changes.entries()) {
    if (!c.declaration) continue
    const path = filePath(c.witness)
    const text = declare(c.declaration, path, JSON.parse(rows[i].body).paths, { indent: c.indent, wrapper: c.wrapper })
    const group = groups.get(path) ?? { source: tree.read(path), regions: [] }
    const start = group.source.indexOf(c.start)
    const from = start + c.start.length
    const to = group.source.indexOf(c.end, from)
    if (start < 0 || group.source.lastIndexOf(c.start) !== start || to <= from)
      throw new Error("Declaration boundary changed in " + path)
    group.regions.push({ from, to, text, id: c.id })
    groups.set(path, group)
  }
  if (!groups.size) return
  const temp = mkdtempSync(join(repo.dir, "reconstruct-"))
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(temp, "index"), GIT_NO_REPLACE_OBJECTS: "1" }
    const git = (args, input) =>
      execFileSync("git", ["-C", repo.root, ...args], {
        input,
        encoding: "utf8",
        env
      }).trim()
    const expected = git(["rev-parse", tree.sha + "^{tree}"])
    // Isolate mismatched objects. No candidate bytes or trees remain in the repository.
    const objects = git(["rev-parse", "--path-format=absolute", "--git-path", "objects"])
    env.GIT_OBJECT_DIRECTORY = join(temp, "objects")
    mkdirSync(env.GIT_OBJECT_DIRECTORY)
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(objects)
    const mismatches = []
    const files = []
    const entries = []
    for (const [path, { source, regions }] of groups) {
      const body = assemble(source, regions)
      const oid = git(["hash-object", "-w", "--stdin"], body)
      const original = tree.files.get(path)
      for (const { from, to, text, id } of regions) {
        const before = source.slice(from, to)
        if (before === text) continue
        let offset = 0
        while (before[offset] === text[offset]) offset++
        const line = source.slice(0, from + offset).split("\n").length
        mismatches.push({
          id,
          path,
          line,
          message: "Reconstructed bytes differ from Git in " + path + ":" + line + " (" + id + ")"
        })
      }
      entries.push(original.mode + " " + oid + "\t" + path + "\n")
      files.push({ path, oid, digest: digest(body), bytes: Buffer.byteLength(body), regions, body })
    }
    // Replace all managed paths before comparing, including files with different bytes.
    git(["read-tree", tree.sha])
    git(["update-index", "--force-remove", "--", ...groups.keys()])
    git(["update-index", "--index-info"], entries.join(""))
    const actual = git(["write-tree"])
    if (actual !== expected || mismatches.length) {
      throw Object.assign(new Error(mismatches[0]?.message ?? "Reconstructed tree differs from Git"), {
        comparison: { expected, actual, mismatches }
      })
    }
    return { expected, actual, files }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
