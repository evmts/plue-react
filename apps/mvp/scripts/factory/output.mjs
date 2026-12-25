import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { digest, stackPath } from "./repository.mjs"

function approved(app) {
  const { base, edition, runs, changes, artifacts } = app.snapshot()
  const run = runs[0]
  if (
    !changes.length ||
    run?.edition !== edition ||
    run.state !== "Passed" ||
    !run.ci ||
    artifacts.some((row) => row.state !== "Accepted" || digest(row.body) !== row.digest)
  ) {
    throw new Error("Verify and accept every current output before export")
  }
  const manifest = { version: 1, changes: changes.map(({ rev, order, author, at, base, ...spec }) => spec) }
  const evidence = {
    base,
    edition,
    request: run.request,
    toolchain: run.toolchain,
    ci: run.ci,
    outputs: artifacts.map(({ id, output, digest, rev, seal }) => ({ id, output, digest, rev, seal }))
  }
  return { manifest: JSON.stringify(manifest, null, 2) + "\n", evidence, artifacts }
}

/** Destination must be new. Never write through an existing user's directory. */
export function exportStack(app, destination) {
  if (!destination) throw new Error("Choose a new output directory")
  const { manifest, evidence, artifacts } = approved(app)
  const path = resolve(destination)
  mkdirSync(path, { mode: 0o700 })
  try {
    writeFileSync(join(path, "stack.json"), manifest, { flag: "wx" })
    for (const item of artifacts) {
      const file = join(path, "files", item.output)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, item.body, { flag: "wx" })
    }
    writeFileSync(join(path, "evidence.json"), JSON.stringify(evidence, null, 2) + "\n", { flag: "wx" })
    return { path, ...evidence }
  } catch (error) {
    rmSync(path, { recursive: true, force: true })
    throw error
  }
}

/** Construct an unreferenced Git tree. No checkout, commit, branch movement or user index writes. */
export function tree(app) {
  const { manifest, evidence, artifacts } = approved(app)
  const work = mkdtempSync(join(app.repo.dir, "compose-"))
  try {
    const git = (args, input) =>
      execFileSync("git", ["-C", app.repo.root, ...args], {
        input,
        encoding: "utf8",
        env: { ...process.env, GIT_INDEX_FILE: join(work, "index") }
      }).trim()
    const files = [[stackPath, manifest], ...artifacts.map((row) => ["factory-output/" + row.output, row.body])]
    git(["read-tree", evidence.base])
    const lines = files.map(
      ([path, body]) => "100644 " + git(["hash-object", "-w", "--stdin"], body) + "\t" + path + "\n"
    )
    git(["update-index", "--index-info"], lines.join(""))
    const tree = git(["write-tree"])
    return { tree, base: evidence.base, edition: evidence.edition, paths: files.map(([path]) => path) }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** Maintainer feed. Excludes file bodies, specs, error details and host paths. */
export function feed(app) {
  const { base, edition, runs, changes, artifacts } = app.snapshot()
  const run = runs[0]?.edition === edition ? runs[0] : null
  const body = {
    base,
    edition,
    state: run?.state ?? "Draft",
    ms: run?.ms ?? 0,
    reused: run?.reused ?? 0,
    changes: changes.map(({ id, title, rev, output }, i) => ({
      id,
      title,
      rev,
      output,
      state: artifacts[i].state,
      digest: artifacts[i].digest ?? null
    }))
  }
  return { set: { "factory-stack": { visibility: "maintainers", body } } }
}
