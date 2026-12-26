// Vitest collects child-process coverage at the end of each test file.
// Keep real CLI launches in separate suites to bound the per-worker merge.
import { execFile } from "node:child_process"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { promisify } from "node:util"
import { afterAll } from "vitest"
import { serve } from "./ServeCli.ts"

const executeFile = promisify(execFile)
const fixture = NodePath.join(import.meta.dirname, "../fixtures", "multi-repo")
const temporaryDirectories: Array<string> = []

afterAll(async () => {
  await Promise.all(temporaryDirectories.map((directory) => Fs.rm(directory, { recursive: true, force: true })))
})

export const git = async (root: string, args: ReadonlyArray<string>): Promise<void> => {
  await executeFile("git", ["-C", root, ...args])
}

export const workspace = async (source: string = fixture): Promise<string> => {
  const root = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-multi-repo-")))
  temporaryDirectories.push(root)
  await Fs.cp(source, root, { recursive: true })
  const child = NodePath.join(root, "child")
  await git(child, ["init", "--quiet"])
  await git(child, ["config", "user.name", "Smithers Test"])
  await git(child, ["config", "user.email", "smithers@example.invalid"])
  await git(child, ["add", "."])
  await git(child, ["commit", "--quiet", "-m", "test fixture"])
  return root
}

/** Collect the in-process CLI output in the same shape as a child process. */
export const serveCli = async (
  root: string,
  args: ReadonlyArray<string>
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> => {
  const { exitCode, output, logs } = await serve(root, args)
  return { exitCode, stdout: output, stderr: logs }
}
