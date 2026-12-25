import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { beginInventory, openPackageIndex } from "../src/Cli.ts"
import { repositoryPnpmVersion } from "./helpers/RepositoryPnpm.ts"
import { serve } from "./helpers/ServeCli.ts"
import { write } from "./helpers/WriteFile.ts"

/** Temp directories this file created; removed after the suite so a run leaves nothing in the OS temp dir. */
const temporaryDirectories: Array<string> = []
const tracked = async (directory: Promise<string>): Promise<string> => {
  const resolved = await directory
  temporaryDirectories.push(resolved)
  return resolved
}
afterAll(async () => {
  await Promise.all(temporaryDirectories.map((directory) => Fs.rm(directory, { recursive: true, force: true })))
})

const workspaceModule = (cacheDirectory: string): string =>
  `import { Smithers as S } from "@smthrs/targets"
const packageJson = S.file("//package.json")
export const Workspace = S.Workspace("fixture", {
  repository: "git+https://example.invalid/fixture.git",
  cache: S.Cache({ directory: ${JSON.stringify(cacheDirectory)} }),
  runtime: S.Runtime.Node({ version: "26" }),
  packageManager: S.PackageManager.Yarn({ manifest: packageJson, lockfile: S.file("//yarn.lock") }),
  nodeModules: S.Npm.NodeModules({ packageJson }),
})
`

const packageModule = `import { Smithers as S } from "@smthrs/targets"
const runtime = S.Runtime.Node({ version: ">=26.4.0" })
const packageManager = S.PackageManager.Pnpm({ version: "${repositoryPnpmVersion}", runtime })
const install = S.Install({ packageManager })
export const Package = S.Package({ targets: { run: S.Shell.Run({ shell: "echo hi" }), install } })
`

const temporaryWorkspace = async (): Promise<string> =>
  tracked(Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-package-cli-"))))

describe("PACKAGE.ts CLI", () => {
  it("rechecks installed bytes, absent paths and redirected links at the end of a plan inventory", async () => {
    const root = await temporaryWorkspace()
    await write(root, "WORKSPACE.ts", workspaceModule(".flows"))
    await write(root, "package.json", JSON.stringify({ name: "fixture", private: true }))
    await write(root, "yarn.lock", "")
    await write(root, "case.test.mjs", "")
    await write(
      root,
      "PACKAGE.ts",
      `import { Smithers as S } from "@smthrs/targets"
export const Package = S.Package({ targets: {
  check: S.NodeTest({ runner: S.testRunner([S.file("case.test.mjs")]), srcs: [S.file("case.test.mjs")] })
} })
`
    )
    const planIndex = await openPackageIndex({ workspace: root })
    const plan = async (verb = "test") => {
      const result = await serve(root, [verb, "//:check", "--plan", "--json"], { planIndex })
      expect(result.exitCode, result.output + result.logs).toBe(0)
      return JSON.parse(result.output).targets[0].key
    }
    const refusal = (code: string, message: RegExp) => ({
      _tag: "smithers-build/InventoryRefused",
      code,
      message: expect.stringMatching(message)
    })
    const absent = beginInventory(planIndex)
    await plan()
    const modules = NodePath.join(root, "node_modules")
    const link = async (directory: string) => Fs.symlink(directory, modules, "junction")
    const first = await temporaryWorkspace()
    await write(first, "fixture/index.js", "A")
    await link(first)
    await expect(absent()).rejects.toMatchObject(refusal("path_changed", /changed during CI inventory/))
    const finish = beginInventory(planIndex)
    expect(() => beginInventory(planIndex)).toThrow(expect.objectContaining(refusal("active", /already active/)))
    const key = await plan()
    expect(key).toBeTruthy()
    await write(first, "fixture/index.js", "B")
    expect(await plan()).toBe(key)
    await expect(finish()).rejects.toMatchObject(refusal("dependencies_changed", /changed during CI inventory/))
    await expect(finish()).rejects.toMatchObject(refusal("closed", /closed/))
    expect(await plan()).not.toBe(key)
    const stable = beginInventory(planIndex)
    await plan()
    await stable()
    const redirect = beginInventory(planIndex)
    await plan("ci")
    const second = await temporaryWorkspace()
    await write(second, "fixture/index.js", "B")
    await Fs.unlink(modules)
    await link(second)
    await expect(redirect()).rejects.toMatchObject(refusal("path_changed", /changed during CI inventory/))
  })

  it("uses an embedded declaration snapshot only for matching root plans", async () => {
    const root = await temporaryWorkspace()
    const other = await temporaryWorkspace()
    for (const dir of [root, other]) {
      await write(dir, "WORKSPACE.ts", workspaceModule(".flows"))
      await write(dir, "PACKAGE.ts", packageModule)
    }
    const planIndex = await openPackageIndex({ workspace: root })
    const renamed = packageModule.replace("run: S.Shell.Run", "renamed: S.Shell.Run")
    await write(root, "PACKAGE.ts", renamed)
    await write(other, "PACKAGE.ts", renamed)
    const plan = ["target", "//:run", "--plan", "--json"]
    const fromSnapshot = await serve(root, plan, { planIndex })
    expect(fromSnapshot.exitCode, fromSnapshot.output).toBe(0)
    expect(fromSnapshot.output).toContain("//:run")
    for (
      const [dir, args] of [
        [root, ["target", "//:renamed"]],
        [other, ["target", "//:renamed", "--plan"]],
        [root, ["target", "//:renamed", "--plan", "--cache-dir", ".other"]]
      ] as const
    ) {
      const fresh = await serve(dir, args, { planIndex })
      expect(fresh.exitCode, fresh.output + fresh.logs).toBe(0)
    }
  })

  // The vitest process cwd is the build-cli package, which is outside every
  // temporary workspace, so each query here also proves the outside-cwd
  // path: absolute patterns never need a current package.
  it("answers query '//...' from a cwd outside the workspace", async () => {
    const root = await temporaryWorkspace()
    await write(root, "WORKSPACE.ts", workspaceModule(".flows"))
    await write(root, "PACKAGE.ts", packageModule)
    const { exitCode, output } = await serve(root, ["query", "//..."])
    expect(exitCode).toBe(0)
    expect(output).toContain("//:run")
  })

  it("runs the root Install target", async () => {
    const root = await temporaryWorkspace()
    await write(root, "WORKSPACE.ts", workspaceModule(".flows"))
    await write(root, "PACKAGE.ts", packageModule)
    await write(
      root,
      "package.json",
      `${
        JSON.stringify(
          {
            name: "fixture",
            private: true,
            packageManager: `pnpm@${repositoryPnpmVersion}`,
            dependencies: { "fixture-dep": "link:dep" }
          },
          undefined,
          2
        )
      }\n`
    )
    await write(
      root,
      "dep/package.json",
      `${JSON.stringify({ name: "fixture-dep", version: "1.0.0" }, undefined, 2)}\n`
    )
    await write(
      root,
      "pnpm-lock.yaml",
      "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\nimporters:\n  .:\n    dependencies:\n      fixture-dep:\n        specifier: link:dep\n        version: link:dep\n"
    )
    const { exitCode, output } = await serve(root, ["install"])
    expect(exitCode).toBe(0)
    expect(output).toContain("ok: true")
  })

  it("refuses a Bun workspace whose lockfile is not a text lockfile before anything spawns", async () => {
    const root = await temporaryWorkspace()
    await write(
      root,
      "WORKSPACE.ts",
      `import { Smithers as S } from "@smthrs/targets"
const packageJson = S.file("//package.json")
const runtime = S.Runtime.Bun({ version: ">=1.4.0" })
export const Workspace = S.Workspace("fixture", {
  repository: "git+https://example.invalid/fixture.git",
  cache: S.Cache({ directory: ".flows" }),
  runtime,
  packageManager: S.PackageManager.BunPackages({ runtime }),
  nodeModules: S.Npm.NodeModules({ packageJson }),
})
`
    )
    await write(
      root,
      "PACKAGE.ts",
      `import { Smithers as S } from "@smthrs/targets"
export const Package = S.Package({ targets: { install: S.Install({ lockfilePath: "bun.lock" }) } })
`
    )
    await write(root, "package.json", `${JSON.stringify({ name: "fixture", private: true }, undefined, 2)}\n`)
    await write(root, "bun.lock", "{}\n")
    const { exitCode, output, logs } = await serve(root, ["install"])
    expect(exitCode).toBe(1)
    // Measure reads the lockfile before any manager runs, so this needs no Bun on the host.
    expect(`${output}${logs}`).toContain("bun.lock is not a Bun text lockfile")
    expect(await Fs.access(NodePath.join(root, ".flows/store")).then(() => true, () => false)).toBe(false)
  })

  it("prunes the WORKSPACE-declared cache directory from discovery", async () => {
    const root = await temporaryWorkspace()
    await write(root, "WORKSPACE.ts", workspaceModule(".mycache"))
    await write(root, "PACKAGE.ts", packageModule)
    await write(
      root,
      ".mycache/PACKAGE.ts",
      `import { Smithers as S } from "@smthrs/targets"
export const Package = S.Package({ targets: { ghost: S.Shell.Run({ shell: "echo ghost" }) } })
`
    )
    const { exitCode, output } = await serve(root, ["query", "//..."])
    expect(exitCode).toBe(0)
    expect(output).toContain("//:run")
    expect(output).not.toContain(".mycache")
    expect(output).not.toContain("ghost")
  })

  it("keeps the --cache-dir flag override ahead of the declaration", async () => {
    const root = await temporaryWorkspace()
    await write(root, "WORKSPACE.ts", workspaceModule(".mycache"))
    await write(root, "PACKAGE.ts", packageModule)
    await write(
      root,
      ".flagcache/PACKAGE.ts",
      `import { Smithers as S } from "@smthrs/targets"
export const Package = S.Package({ targets: { ghost: S.Shell.Run({ shell: "echo ghost" }) } })
`
    )
    const { exitCode, output } = await serve(root, ["query", "//...", "--cache-dir", ".flagcache"])
    expect(exitCode).toBe(0)
    expect(output).toContain("//:run")
    expect(output).not.toContain("ghost")
  })
})
