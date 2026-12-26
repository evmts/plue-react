/**
 * Opaque local-repository acceptance: discovery and glob boundaries, child
 * query metadata/refusals, real nested execution, and clean-tree caching.
 */
import * as Input from "@smthrs/targets/Input"
import * as RepoTarget from "@smthrs/targets/RepoTarget"
import { execFile } from "node:child_process"
import * as Fs from "node:fs/promises"
import * as NodePath from "node:path"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { openPackageIndex } from "../src/Cli.ts"
import * as PackageDiscovery from "../src/PackageDiscovery.ts"
import { isPackageError } from "../src/PackageError.ts"
import * as PackageLoader from "../src/PackageLoader.ts"
import * as RepoResolution from "../src/RepoResolution.ts"
import { git, serveCli, workspace } from "./helpers/MultiRepoWorkspace.ts"
import { serve } from "./helpers/ServeCli.ts"

const executeFile = promisify(execFile)
const credentialsFixture = NodePath.join(import.meta.dirname, "fixtures", "multi-repo-credentials")
const cli = NodePath.resolve(import.meta.dirname, "../src/main.js")

const runCli = async (
  cwd: string,
  args: ReadonlyArray<string>,
  environment: Readonly<Record<string, string>> = {}
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> => {
  try {
    const result = await executeFile(process.execPath, [cli, ...args], {
      cwd,
      env: { ...process.env, ...environment, NO_COLOR: "1" },
      maxBuffer: 4 * 1024 * 1024
    })
    return { exitCode: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (cause) {
    const failed = cause as { readonly code?: unknown; readonly stdout?: unknown; readonly stderr?: unknown }
    return {
      exitCode: typeof failed.code === "number" ? failed.code : 1,
      stdout: typeof failed.stdout === "string" ? failed.stdout : "",
      stderr: typeof failed.stderr === "string" ? failed.stderr : ""
    }
  }
}

/** Every credential the parent workspace holds; none may reach the child. */
const parentCredentials = {
  MY_CACHE_TOKEN: "parent-read-secret",
  MY_CACHE_WRITE_TOKEN: "parent-write-secret",
  SMITHERS_CACHE_TOKEN: "parent-default-secret"
} as const

describe("child repositories never inherit the parent's cache credentials", () => {
  it("withholds them over the process entry", async () => {
    const root = await workspace(credentialsFixture)
    const query = await runCli(root, ["query", "//:childTest", "--format", "json"], parentCredentials)
    expect(`${query.stdout}\n${query.stderr}`).not.toContain("leaked")
    expect(query.exitCode).toBe(0)
    const plan = await runCli(root, ["//:childTest", "--plan"], parentCredentials)
    expect(`${plan.stdout}\n${plan.stderr}`).not.toContain("leaked")
    expect(plan.exitCode).toBe(0)
    const run = await runCli(root, ["//:childTest"], parentCredentials)
    expect(`${run.stdout}\n${run.stderr}`).not.toContain("leaked")
    // The child's tool exits 3 on a leak, so a green run proves its env clean.
    expect(run.stdout).toMatch(/"\/\/:childTest",Repo\.Target,ran,/)
    expect(run.exitCode).toBe(0)
  })

  it("withholds them over the in-process CLI, from the host and the injected environment", async () => {
    const root = await workspace(credentialsFixture)
    const saved = Object.fromEntries(Object.keys(parentCredentials).map((name) => [name, process.env[name]]))
    Object.assign(process.env, parentCredentials)
    try {
      const run = await serveCli(root, ["//:childTest"])
      expect(`${run.stdout}\n${run.stderr}`).not.toContain("leaked")
      expect(`${run.stdout}\n${run.stderr}`).toContain("child repository clean")
      expect(run.exitCode).toBe(0)
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
    const injected = await serve(root, ["query", "//:childTest", "--format", "json"], {
      environment: { ...process.env, ...parentCredentials }
    })
    expect(`${injected.output}\n${injected.logs}`).not.toContain("leaked")
    expect(injected.exitCode).toBe(0)
  })

  it("keeps process.env out of the repository spawn seam", async () => {
    const source = await Fs.readFile(NodePath.resolve(import.meta.dirname, "../src/RepoResolution.ts"), "utf8")
    expect(source).not.toMatch(/process\.env/)
  })

  it("scrubs the resolver environment of every declared credential name", async () => {
    const root = await workspace(credentialsFixture)
    const index = await openPackageIndex({ workspace: root })
    const resolver = RepoResolution.resolver(index, { ...parentCredentials, SMITHERS_CACHE_URL: "u", KEEP: "1" })
    expect(resolver.environment).toEqual({ KEEP: "1" })
  })
})

describe("opaque local repositories", () => {
  it("memoizes undeclared repository refusals without starting a child", async () => {
    const root = await workspace()
    const index = await openPackageIndex({ workspace: root })
    const target = RepoTarget.Target("missing", "//:test")
    const resolver = RepoResolution.resolver(index, process.env)
    const first = RepoResolution.resolve(resolver, target)
    expect(RepoResolution.resolve(resolver, target)).toBe(first)
    expect(await first).toMatchObject({
      kinds: [],
      refusal: "Repo.Target repository \"missing\" is not declared in Workspace repos"
    })
  })

  it("turns cancelled queries into refusals and rejects cancelled executions", async () => {
    const root = await workspace()
    const index = await openPackageIndex({ workspace: root })
    const target = index.resolve("//:childTest")[0]!.target
    const reason = new Error("repository operation cancelled")
    const signal = AbortSignal.abort(reason)
    const resolver = RepoResolution.resolver(index, process.env)
    const resolution = await RepoResolution.resolve(resolver, target, signal)
    expect(resolution.refusal).toContain(reason.message)
    await expect(RepoResolution.execute(resolver, resolution, { signal })).rejects.toBe(reason)
  })

  it("reports a non-repository git lookup as dirty, never a clean cache key", async () => {
    const root = await workspace()
    const index = await openPackageIndex({ workspace: root })
    const resolver = RepoResolution.resolver(index, process.env)
    const resolution = await RepoResolution.resolve(resolver, RepoTarget.Target("missing", "//:test"))
    expect(await RepoResolution.gitState(resolver, resolution)).toEqual({ head: "", dirty: true, status: "" })
  })

  it("never keys a child without its own .git on an enclosing checkout that ignores it", async () => {
    const root = await workspace()
    await Fs.rm(NodePath.join(root, "child", ".git"), { recursive: true, force: true })
    await Fs.writeFile(NodePath.join(root, ".gitignore"), "/child/\n")
    await git(root, ["init", "--quiet"])
    await git(root, ["config", "user.name", "Smithers Test"])
    await git(root, ["config", "user.email", "smithers@example.invalid"])
    await git(root, ["add", "."])
    await git(root, ["commit", "--quiet", "-m", "parent"])
    const index = await openPackageIndex({ workspace: root })
    const resolver = RepoResolution.resolver(index, process.env)
    const resolution: RepoResolution.Resolution = {
      repoName: "child",
      repoPath: "child",
      absolutePath: NodePath.join(root, "child"),
      label: "//:test",
      args: [],
      kinds: ["test"],
      refusal: undefined,
      externalLabel: "@child//:test"
    }
    // The parent would answer with its own HEAD and a clean status, a cache key
    // that never changes when the child's files do.
    expect(await RepoResolution.gitState(resolver, resolution)).toEqual({ head: "", dirty: true, status: "" })
    await Fs.writeFile(NodePath.join(root, "child", "src.ts"), "export const changed = true\n")
    expect(await RepoResolution.gitState(resolver, resolution)).toEqual({ head: "", dirty: true, status: "" })
  })

  it("prunes declared repositories from package discovery", async () => {
    const root = await workspace()
    const declaration = await PackageLoader.loadWorkspaceDeclaration(root, "WORKSPACE.ts")
    const discovery = await PackageDiscovery.discover(root, { repositories: declaration.repos })
    expect(discovery.packageFiles).toEqual(["PACKAGE.ts"])
    expect(discovery.repositories).toEqual([
      { name: "broken", path: "broken" },
      { name: "child", path: "child" }
    ])
  })

  it("refuses an undeclared nested workspace with its typed code", async () => {
    const root = await workspace()
    try {
      await PackageDiscovery.discover(root)
    } catch (cause) {
      expect(isPackageError(cause) ? cause.code : undefined).toBe("nested_workspace_undeclared")
      expect(String(cause)).toContain("S.LocalRepository")
      return
    }
    throw new Error("undeclared nested workspace did not refuse discovery")
  })

  it("refuses a declared repository without a workspace marker", async () => {
    const root = await workspace()
    await Fs.rm(NodePath.join(root, "broken", "WORKSPACE.ts"))
    const declaration = await PackageLoader.loadWorkspaceDeclaration(root, "WORKSPACE.ts")
    try {
      await PackageDiscovery.discover(root, { repositories: declaration.repos })
    } catch (cause) {
      expect(isPackageError(cause) ? cause.code : undefined).toBe("local_repository_invalid")
      expect(String(cause)).toContain("repo \"broken\" at broken")
      return
    }
    throw new Error("repository without a workspace marker did not refuse discovery")
  })

  it("treats broad globs as opaque while admitting an explicit child prefix", async () => {
    const root = await workspace()
    await Fs.mkdir(NodePath.join(root, "child", ".flows"), { recursive: true })
    await Fs.writeFile(NodePath.join(root, "child", ".flows", "ghost.txt"), "cache")
    const options = { repositoryBoundaries: ["child", "broken"] }
    const broad = await Input.expandGlob(root, "", "**", options)
    expect(broad.some((path) => path.startsWith("child/"))).toBe(false)
    expect(broad.some((path) => path.startsWith("broken/"))).toBe(false)
    const explicit = await Input.expandGlob(root, "", "child/**", options)
    expect(explicit).toContain("child/README.md")
    expect(explicit).toContain("child/PACKAGE.ts")
    expect(explicit.some((path) => path.includes("/.git/") || path.includes("/.flows/"))).toBe(false)
  })

  it("keeps // inputs anchored to the child workspace root", async () => {
    const root = await workspace()
    const child = NodePath.join(root, "child")
    const query = await runCli(child, ["query", "//...", "--format", "json"])
    expect(query.exitCode).toBe(0)
    expect(query.stdout).toContain("//:test")
    const execution = await runCli(child, ["//:test"])
    expect(execution.exitCode).toBe(0)
    expect(`${execution.stdout}\n${execution.stderr}`).toContain("//:test")
    // Two cold CLI processes, each loading the whole build graph. Measured at
    // 20 s on an idle developer machine and past 30 s on a two-core hosted
    // runner sharing itself with the rest of the package. The budget clears
    // the observed cost several times over and still bounds a hang.
  }, 180_000)

  it("lists child kinds and renders the external repository edge", async () => {
    const root = await workspace()
    const query = await serveCli(root, ["query", "//:childTest", "--format", "json"])
    expect(query.exitCode).toBe(0)
    const decoded = JSON.parse(query.stdout) as {
      readonly targets: ReadonlyArray<{ readonly target: string; readonly kinds: ReadonlyArray<string> }>
    }
    expect(decoded.targets).toEqual([{ label: "//:childTest", target: "Repo.Target", kinds: ["test"] }])
    const graph = await serveCli(root, ["graph", "//:childTest", "--format", "json"])
    expect(graph.exitCode).toBe(0)
    expect(graph.stdout).toContain("-repo-> @child//:test")
    const plan = await serveCli(root, ["//:childTest", "--plan"])
    expect(plan.exitCode).toBe(0)
    expect(`${plan.stdout}\n${plan.stderr}`).toContain("pattern: \"//:test\"")
    // Three cold CLI processes; 31 s on an idle developer machine, past 60 s
    // on a two-core hosted runner. Same reasoning as the case above.
  }, 240_000)
})
