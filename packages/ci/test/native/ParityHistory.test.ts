import * as Effect from "effect/Effect"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { read } from "../../src/inventory/index.vibe"
import { installScript, lockfile, manifest, ownFiles, packageOf, smthrs, workflowFor, workspace } from "./own.ts"
import { allPass, linkedOwn, parityFixture, type Parts, partsFor, refused } from "./parityFixture.ts"
import { commit, git, repository } from "./repo.ts"

const { keep, replay, said } = parityFixture()

describe("each commit runs its own CI", { timeout: 900_000 }, () => {
  /** A commit whose CI and package call the second target `old`, then the commit that renames it `b`. */
  const renamed = () => {
    const root = keep(repository({
      ...ownFiles(),
      ".github/workflows/ci.yml": workflowFor(["//:a", "//:old"]),
      "PACKAGE.ts": packageOf(["a", "old"]),
      "old.sh": "exit 0\n"
    }))
    const first = git(root, "rev-parse", "HEAD").trim()
    const second = commit(root, "rename old to b", {
      ".github/workflows/ci.yml": workflowFor(["//:a", "//:b", "//:c"]),
      "PACKAGE.ts": packageOf(["a", "b", "c"])
    })
    return { root, first, second }
  }

  it("replays an older commit with the patterns its own CI names", async () => {
    const { first, root, second } = renamed()
    const report = await replay(linkedOwn({ root, commits: 2, modes: ["normal"] }, partsFor("none")))
    expect(report.commits.map((entry) => entry.commit)).toEqual([first, second])
    expect(report.commits[0]?.baseline.counts).toEqual({ hit: 0, ran: 2, failed: 0, skipped: 0 })
    expect(report.commits[0]?.normal).toMatchObject({ ok: true })
    expect(report.commits[1]?.baseline.counts).toEqual(allPass)
    expect(report.targets).toEqual(["//:a", "//:b", "//:c"])
    expect(report.mismatches).toBe(0)
  })

  it("gives every commit the patterns the request names, without reading its CI", async () => {
    const { root } = renamed()
    let reads = 0
    const counting: Parts = { ...partsFor("none"), read: (at) => Effect.suspend(() => (reads += 1, read(at))) }
    const report = await replay(linkedOwn({ root, commits: 2, modes: ["normal"], targets: ["//:a"] }, counting))
    expect(reads).toBe(1)
    expect(report.commits.map((entry) => entry.baseline.counts.ran)).toEqual([1, 1])
  })

  it("leaves out an older commit whose CI cannot be read, and lists it with the reason", async () => {
    const { first, root, second } = renamed()
    // A commit with no CI that runs here is `unsupported`, and one whose CI does not parse is `invalid-document`.
    const refusing: Parts = {
      ...partsFor("none"),
      read: (at) =>
        existsSync(join(at, "old.sh"))
          ? Effect.fail({
            code: git(at, "rev-parse", "HEAD").trim() === first ? "unsupported" : "invalid-document",
            message: "the workflow does not parse",
            part: "inventory"
          })
          : read(at)
    }
    git(root, "rm", "--quiet", "old.sh")
    git(
      root,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "commit",
      "--quiet",
      "--message",
      "remove old.sh"
    )
    const head = git(root, "rev-parse", "HEAD").trim()
    const report = await replay(linkedOwn({ root, commits: 3, modes: ["normal"] }, refusing))
    expect(report.notReplayedCommits?.map((entry) => entry.commit)).toEqual([first, second])
    expect(report.notReplayedCommits?.[0]?.reason).toBe("the workflow does not parse")
    expect(report.commits.map((entry) => entry.commit)).toEqual([head])
    expect(said).toContain(`1/3 ${first.slice(0, 7)} not replayed`)
  })

  it("stops on any other failure to read an older commit", async () => {
    const { root, second } = renamed()
    const refusing: Parts = {
      ...partsFor("none"),
      read: (at) =>
        git(at, "rev-parse", "HEAD").trim() === second
          ? read(at)
          : Effect.fail({ code: "command-failed", message: "the disk is gone", part: "inventory" })
    }
    const failure = await refused(replay(linkedOwn({ root, commits: 2, modes: ["normal"] }, refusing)))
    expect(failure.message).toBe("the disk is gone")
  })

  it("installs an older commit for the workspace file that commit holds", async () => {
    // The first commit keeps its workspace and its install in `.smithers`, and the root has neither.
    const script = `${installScript(smthrs)}mkdirSync("../node_modules/@smthrs", { recursive: true })\nsymlinkSync(${
      JSON.stringify(join(smthrs, "../../@smthrs/targets"))
    }, "../node_modules/@smthrs/targets")\n`
    const { "WORKSPACE.ts": _w, "package.json": _m, "package-lock.json": _l, "tools/install.mjs": _t, ...shared } =
      ownFiles()
    const root = keep(repository({
      ...shared,
      ".gitignore": "node_modules\n.flows\n",
      ".smithers/WORKSPACE.ts": workspace,
      ".smithers/package.json": manifest,
      ".smithers/package-lock.json": lockfile,
      ".smithers/tools/install.mjs": script
    }))
    git(root, "rm", "--quiet", "-r", ".smithers")
    commit(root, "move the workspace to the root", ownFiles())
    const report = await replay(linkedOwn({ root, commits: 2, modes: ["normal"] }, partsFor("none")))
    expect(report.commits[0]?.baseline.counts).toEqual(allPass)
    expect(report.commits[1]?.baseline.counts).toEqual(allPass)
  })
})
