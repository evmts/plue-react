/** Real workspaces, and the one-by-one run on a plain copy that says what the right answer is. */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { CommandStep } from "../src/host.ts"

/** Nothing here is ever deleted. Set PORT_4412_SCRATCH to choose where runs are kept. */
export const freshDirectory = (name: string): string => {
  const parent = process.env.PORT_4412_SCRATCH ?? tmpdir()
  mkdirSync(parent, { recursive: true })
  return mkdtempSync(join(parent, `${name}-`))
}

export const writeFiles = (root: string, files: Readonly<Record<string, string>>): void => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
}

/** A plain copy. Modes are given when a file is made, so nothing's permissions are ever changed. */
export const copyTree = (from: string, to: string): void => {
  mkdirSync(to)
  for (const name of readdirSync(from)) {
    const [source, target] = [join(from, name), join(to, name)]
    const found = lstatSync(source)
    if (found.isDirectory()) copyTree(source, target)
    else if (found.isSymbolicLink()) symlinkSync(readlinkSync(source), target)
    else writeFileSync(target, readFileSync(source), { mode: found.mode & 0o7777 })
  }
}

/** Every path in a tree with its kind, mode and content. Times are not compared. */
export const treeOf = (root: string): Readonly<Record<string, string>> => {
  const tree: Record<string, string> = {}
  const walk = (directory: string, prefix: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const file = join(directory, name)
      const path = prefix + name
      const found = lstatSync(file)
      const mode = (found.mode & 0o7777).toString(8)
      if (found.isDirectory()) {
        tree[path] = `directory ${mode}`
        walk(file, `${path}/`)
      } else if (found.isSymbolicLink()) tree[path] = `link ${readlinkSync(file)}`
      else tree[path] = `file ${mode} ${createHash("sha256").update(readFileSync(file)).digest("hex")}`
    }
  }
  walk(root, "")
  return tree
}

export interface Answer {
  readonly tree: Readonly<Record<string, string>>
  readonly failed: { readonly id: string; readonly code: number } | undefined
  readonly elapsedMs: number
}

/** Runs the steps one by one in one plain copy, unobserved. */
export const oneByOne = (workspace: string, steps: ReadonlyArray<CommandStep>, scratch: string): Answer => {
  const copy = join(scratch, "serial")
  copyTree(workspace, copy)
  mkdirSync(join(scratch, "serial-tmp"))
  const started = performance.now()
  for (const step of steps) {
    const before = treeOf(copy)
    const { status } = spawnSync(step.command[0]!, step.command.slice(1), {
      cwd: copy,
      stdio: "ignore",
      env: { ...process.env, PWD: copy, TMPDIR: join(scratch, "serial-tmp") }
    })
    // A failed step contributes nothing, so the tree before it is the answer.
    if (status !== 0) return { tree: before, failed: { id: step.id, code: status! }, elapsedMs: performance.now() - started }
  }
  return { tree: treeOf(copy), failed: undefined, elapsedMs: performance.now() - started }
}
