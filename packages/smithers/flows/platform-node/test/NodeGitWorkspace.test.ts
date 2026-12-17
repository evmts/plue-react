import { NamedWorkspace } from "@smthrs/sandbox"
import * as Effect from "effect/Effect"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { NodeGitWorkspace } from "../src/index.ts"
import { openRepository } from "../src/internal/GitWorkspaceHost.ts"

const unsupported = process.platform !== "darwin" && process.platform !== "linux"

it("requires an explicit trust decision before opening the catalog", () => {
  const repository: NodeGitWorkspace.TrustedRepository = { cwd: "missing", trust: "trusted-git-cow" }
  Reflect.deleteProperty(repository, "trust")
  expect(() => NodeGitWorkspace.workspace(repository)).toThrow(/trusted local repository/)
})

it.skipIf(unsupported)("shares committed views between the service and synchronous adapter", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "smthrs-git-")))
  const repository = { cwd, trust: "trusted-git-cow" } as const
  const git = (...args: Array<string>) =>
    execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
    })
  try {
    git("init", "--quiet")
    symlinkSync("target", join(cwd, "alias"))
    git("add", "alias")
    git("-c", "user.name=Fixture", "-c", "user.email=tests@example.invalid", "commit", "-qm", "base")
    const local = NodeGitWorkspace.workspace(repository)
    const view = await Effect.runPromise(
      Effect.flatMap(NamedWorkspace.Service, (catalog) => catalog.create("public", "HEAD")).pipe(
        Effect.provide(NodeGitWorkspace.layer(repository))
      )
    )
    expect(local.list()).toEqual([view])
    writeFileSync(join(view.path, "delta"), "new content")
    expect(() => local.remove("public")).toThrow(/edits/)
    const patch = local.exportPatch("public", "export.patch")
    expect(readFileSync(patch.output, "utf8")).toContain("+new content")
    expect(patch.base).toBe(view.base)
    rmSync(join(view.path, "delta"))
    local.remove("public")
    expect(existsSync(view.path)).toBe(false)

    // Missing bases cannot be silently replaced with ordinary copies.
    const host = openRepository(cwd)
    const plan = host.plan("missing", "HEAD")
    for (const mac of [true, false]) {
      expect(() => host.populate({ ...plan, mac })).toThrow()
    }
    expect(local.list()).toEqual([])
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
