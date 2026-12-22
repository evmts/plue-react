import { chmodSync, statSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { parts } from "../../src/cli/parts.vibe"
import { exitCodes } from "../../src/contract/Command.vibe"
import { generatedMark } from "../../src/native/index.vibe"
import { deniedChange, inProcess } from "./inProcess.vibe"
import {
  bin,
  changed,
  commit,
  compilerCaches,
  read,
  recorder,
  remove,
  repository,
  snapshot,
  spawn,
  temporary
} from "./repo.ts"

it("checks and repairs an apply interrupted during both publication and cleanup", async ({ onTestFinished }) => {
  const root = repository(["first"])
  const home = temporary("apply-home")
  onTestFinished(() => {
    remove(home)
    remove(root)
  })
  const env = { ...compilerCaches, HOME: home, TMPDIR: process.env.TMPDIR, PATH: process.env.PATH }
  const workflow = ".github/workflows/smithers-ci.yml"
  const workspace = ".smithers/WORKSPACE.smithers"
  const ignore = ".smithers/.npmignore"
  const former = ".smithers/WORKSPACE.ts"
  const old = `${generatedMark} Do not edit.\n`
  commit(root, "previous layout", {
    [workspace]: old,
    "PACKAGE.ts": old,
    [former]: old,
    ".gitignore": "build/\n"
  })
  chmodSync(join(root, workspace), 0o640)
  const interrupted = async (operation: "rename" | "remove", file: string) => {
    const sink = recorder()
    const target = join(root, file)
    const code = await inProcess(["apply"], root, parts, sink.service as never, env, deniedChange(operation, target))
    expect(code, sink.stderr()).toBe(exitCodes.failed)
    expect(sink.stderr()).toContain(`could not ${operation === "rename" ? "write" : "remove"} ${target}`)
    expect(read(target)).toBe(old)
    return sink.stdout()
  }
  const check = async (code: number, stdout: string) => {
    const before = snapshot(root)
    expect(await spawn(bin, ["apply", "--check"], root, env)).toEqual({ code, stdout, stderr: "" })
    expect(snapshot(root)).toEqual(before)
  }

  const before = snapshot(root)
  expect(await interrupted("rename", workspace)).toBe(`wrote ${workflow}\n`)
  const partial = snapshot(root)
  expect(changed(before, partial)).toEqual([workflow])
  const pending = `${former} is no longer used: run smithers-ci apply\n`
  await check(
    exitCodes.mismatch,
    [
      `${workspace} is out of date: run smithers-ci apply`,
      `${ignore} is missing: run smithers-ci apply`,
      "PACKAGE.ts is no longer used: run smithers-ci apply",
      pending
    ].join("\n")
  )

  expect(await interrupted("remove", former)).toBe(
    `wrote ${workflow}\nwrote ${workspace}\nwrote ${ignore}\nremoved PACKAGE.ts\n`
  )
  const published = snapshot(root)
  expect(changed(partial, published)).toEqual([ignore, workspace, "PACKAGE.ts"])
  expect(statSync(join(root, workspace)).mode & 0o777).toBe(0o640)
  expect(read(join(root, workspace))).toContain("export const Package = S.Package({")
  await check(exitCodes.mismatch, pending)

  const repaired = await spawn(bin, ["apply"], root, env)
  expect(repaired.code, repaired.stderr).toBe(exitCodes.ok)
  expect(repaired.stdout).toContain(`removed ${former}\nsmithers-ci: wrote 3 files\n`)
  expect(changed(published, snapshot(root))).toEqual([former])
  await check(exitCodes.ok, "smithers-ci: the generated files are up to date\n")
}, 300_000)
