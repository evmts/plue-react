/**
 * `apply` never writes a job Smithers build will not run. Before it writes,
 * Smithers build plans the generated files in a copy of the repository; a
 * job it refuses stays in the repository's own workflow and is named in
 * `.smithers/ci/NOT-REPRODUCED.txt` with Smithers build's words, and so is
 * every job that needs it.
 *
 * The refusals are real: a run of the real `smthrs` that refuses a stray
 * `PACKAGE.ts`, and a `smthrs` that refuses as Smithers build does for one
 * job's targets and runs the real one for the rest.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it, vi } from "vitest"
import { planned, refusalOf, refusals } from "../../src/apply/Planned.vibe"
import { exitCodes } from "../../src/contract/Command.vibe"
import type { Failure, GeneratedFile } from "../../src/contract/Parts.vibe"
import { path as targetMapPath } from "../../src/contract/TargetMap.vibe"
import { generatedMark } from "../../src/native/Workspace.vibe"
import { Options } from "../../src/replay/Replay.vibe"
import { fullDisk, inProcess, noTempDirectory } from "./inProcess.vibe"
import { parts } from "./parts.vibe"
import { bin, commit, git, hostRunner, recorder, remove, spawnWith, temporary } from "./repo.ts"

const made: Array<string> = []
afterAll(() => made.forEach(remove))

const environment = { HOME: temporary("apply-planned-home"), PATH: process.env["PATH"] }

const smthrs = fileURLToPath(new URL("../../../smithers/bin/smithers.mjs", import.meta.url))

const workflow = (jobs: ReadonlyArray<readonly [name: string, command: string, needs?: string]>): string =>
  [
    "name: CI",
    "on: [push]",
    "jobs:",
    ...jobs.flatMap(([name, command, needs]) => [
      `  ${name}:`,
      `    runs-on: ${hostRunner}`,
      ...(needs === undefined ? [] : [`    needs: ${needs}`]),
      "    steps:",
      "      - uses: actions/checkout@v4",
      `      - run: ${JSON.stringify(command)}`
    ]),
    ""
  ].join("\n")

const repository = (files: Readonly<Record<string, string>>): string => {
  const root = temporary("apply-planned")
  made.push(root)
  git(root, "init", "--quiet", "--initial-branch=main")
  commit(root, "base", files)
  return root
}

/**
 * A `smthrs` that refuses, as Smithers build does, a plan that names the target `refused`, and runs the real one
 * otherwise. With `together`, it refuses the first plan it is asked for, which is the plan of every target at once,
 * whatever that names.
 */
const refusing = (refused: string, together = false): string => {
  const directory = mkdtempSync(join(tmpdir(), "apply-planned-smthrs-"))
  made.push(directory)
  const command = join(directory, "smthrs")
  const refuse = `echo '{"code":"ci_failed","message":"link_input_refused: refused for the test [docs/x]"}'; exit 1`
  writeFileSync(
    command,
    [
      "#!/bin/sh",
      `case " $* " in *"${refused}"*) ${refuse};; esac`,
      ...(together ? [`[ -e "${directory}/asked" ] || { : > "${directory}/asked"; ${refuse}; }`] : []),
      `exec ${process.execPath} ${smthrs} "$@"`,
      ""
    ].join("\n")
  )
  chmodSync(command, 0o755)
  return command
}

/** The files `apply` would write for the repository at `root`, as its generator makes them. */
const generated = async (root: string): Promise<ReadonlyArray<GeneratedFile>> => {
  const { parts } = await import("../../src/cli/parts.vibe")
  const { ci } = await import("../../src/contract/Inventory.vibe")
  const program = Effect.gen(function*() {
    const inventory = yield* parts.read(root)
    const split = yield* parts.decompose(root, ci(inventory))
    return yield* parts.files(split, {})
  })
  return await Effect.runPromise(program.pipe(Effect.provide(NodeServices.layer)) as Effect.Effect<
    ReadonlyArray<GeneratedFile>
  >)
}

describe("Smithers build's words for a refusal", () => {
  it("is the message of the error it printed, else the last line it printed", () => {
    expect(refusalOf("noise\n{\"code\":\"ci_failed\",\"message\":\"link_input_refused: docs/x\"}\n")).toBe(
      "link_input_refused: docs/x"
    )
    expect(refusalOf("one\ntwo: broken\n")).toBe("two: broken")
    expect(refusalOf("{\"code\":\"x\"}")).toBe("{\"code\":\"x\"}")
    expect(refusalOf("{ not json")).toBe("{ not json")
    expect(refusalOf("")).toBe("it printed nothing")
    // Node 24 prints ExperimentalWarning after JSON stderr; refusalOf reads the JSON message, not the warning.
    expect(
      refusalOf(
        "{\"code\":\"ci_failed\",\"message\":\"link_input_refused: docs/x\"}\n" +
          "(node:123) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n" +
          "(Use `node --trace-warnings ...` to show where the warning was created)\n"
      )
    ).toBe("link_input_refused: docs/x")
    expect(
      refusalOf(
        "real error line\n" +
          "(node:123) ExperimentalWarning: SQLite is an experimental feature\n" +
          "(Use `node --trace-warnings ...` to show where the warning was created)\n"
      )
    ).toBe("real error line")
    expect(
      refusalOf("(node:123) ExperimentalWarning: SQLite is an experimental feature\n")
    ).toBe("(node:123) ExperimentalWarning: SQLite is an experimental feature")
  })
})

describe("the jobs Smithers build refuses", { timeout: 600_000 }, () => {
  const jobs = workflow([["good", "echo good"], ["bad", "echo bad"]])

  const planWith = (command: string, root: string, files: ReadonlyArray<GeneratedFile>) =>
    Effect.runPromise(
      refusals([process.execPath, command], root, files).pipe(
        Effect.provide(NodeServices.layer)
      ) as Effect.Effect<ReadonlyArray<unknown>, Failure>
    )

  it("are none when it plans every target, and nothing is written into the repository", async () => {
    const root = repository({ ".github/workflows/ci.yml": jobs })
    const files = await generated(root)
    const found = await planWith(smthrs, root, files)
    expect(found).toEqual([])
    expect(git(root, "status", "--porcelain")).toBe("")
  })

  it("reports a missing HEAD before asking the planner to run", async () => {
    const root = temporary("apply-planned-unborn")
    made.push(root)
    git(root, "init", "--quiet", "--initial-branch=main")
    const files = await generated(repository({ ".github/workflows/ci.yml": jobs }))
    await expect(planWith(smthrs, root, files)).rejects.toMatchObject({
      code: "command-failed",
      message: expect.stringContaining("git rev-parse failed")
    })
  })

  it("plans a detached worktree with a separate common directory", async () => {
    const stage = temporary("apply-planned-linked")
    made.push(stage)
    const seed = join(stage, process.platform === "win32" ? "common directory" : "common\ndirectory")
    const root = join(stage, "linked")
    mkdirSync(seed)
    git(seed, "init", "--quiet", "--initial-branch=main")
    commit(seed, "base", { ".github/workflows/ci.yml": jobs })
    git(seed, "worktree", "add", "--quiet", "--detach", root)
    expect(await planWith(smthrs, root, await generated(root))).toEqual([])
    expect(git(root, "status", "--porcelain")).toBe("")
  })

  it(
    "are asked of a copy in a directory of its own, so a repository named home or cache plans as any other",
    async () => {
      // Smithers build's home and cache are beside the copy: a copy named as the repository would be one of them.
      for (const name of ["home", "cache"]) {
        const base = temporary("apply-planned-named")
        made.push(base)
        const root = join(base, name)
        mkdirSync(root)
        git(root, "init", "--quiet", "--initial-branch=main")
        commit(root, "base", { ".github/workflows/ci.yml": workflow([["good", "true"]]) })
        const found = await Effect.runPromise(
          refusals([process.execPath, smthrs], root, await generated(root)).pipe(
            Effect.provide(NodeServices.layer)
          ) as Effect.Effect<ReadonlyArray<unknown>, Failure>
        )
        expect(found, name).toEqual([])
      }
    },
    600_000
  )

  it("are each job whose targets it refuses alone, with its words", async () => {
    const root = repository({ ".github/workflows/ci.yml": jobs })
    const files = await generated(root)
    const found = await Effect.runPromise(
      refusals([refusing("ci.yml-bad")], root, files).pipe(
        Effect.provide(NodeServices.layer)
      ) as Effect.Effect<ReadonlyArray<unknown>, Failure>
    )
    expect(found).toEqual([{
      job: "ci.yml:bad",
      reasons: [{ feature: "build-refused", detail: "link_input_refused: refused for the test [docs/x]" }]
    }])
  })

  it("lets only the direct CLI manage compiled code and always discards the plan and home", async () => {
    const root = repository({ ".github/workflows/ci.yml": jobs })
    const files = await generated(root)
    const install = temporary("apply-planner-cli")
    made.push(install)
    mkdirSync(join(install, "bin"))
    const command = join(install, "bin", "smithers.mjs")
    const report = join(install, "report.json")
    writeFileSync(
      command,
      [
        "import { writeFileSync } from \"node:fs\"",
        "const cache = process.argv[process.argv.indexOf('--cache-dir') + 1]",
        "const { HOME, NODE_COMPILE_CACHE, NODE_DISABLE_COMPILE_CACHE } = process.env",
        "const check = process.env.SMITHERS_CI_PLAN_CHECK",
        "const result = { cache, HOME, NODE_COMPILE_CACHE, NODE_DISABLE_COMPILE_CACHE, check }",
        `writeFileSync(${JSON.stringify(report)}, JSON.stringify(result))`
      ].join("\n")
    )
    const probe = async (name: string) => {
      writeFileSync(join(install, "package.json"), JSON.stringify({ name }))
      await planWith(command, root, files)
      const result = JSON.parse(readFileSync(report, "utf8")) as {
        readonly HOME: string
        readonly cache: string
        readonly check?: string
        readonly NODE_COMPILE_CACHE?: string
        readonly NODE_DISABLE_COMPILE_CACHE?: string
      }
      expect(existsSync(result.cache)).toBe(false)
      expect(existsSync(result.HOME)).toBe(false)
      return result
    }
    try {
      vi.stubEnv("NODE_DISABLE_COMPILE_CACHE", undefined)
      vi.stubEnv("NODE_COMPILE_CACHE", join(install, "ambient"))
      const custom = await probe("custom-cli")
      expect(custom.check).toBeUndefined()
      expect(custom.NODE_COMPILE_CACHE).toBe(join(custom.cache, "node-compile-cache"))
      const direct = await probe("@smthrs/cli")
      expect(direct.check).toBe("1")
      expect(direct.NODE_COMPILE_CACHE).toBeUndefined()
      expect(direct.NODE_DISABLE_COMPILE_CACHE).toBeUndefined()
      expect(direct.cache).not.toBe(custom.cache)
      vi.stubEnv("NODE_DISABLE_COMPILE_CACHE", "1")
      const disabled = await probe("@smthrs/cli")
      expect(disabled.NODE_DISABLE_COMPILE_CACHE).toBe("1")
      expect(disabled.NODE_COMPILE_CACHE).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("are asked of the smthrs the replay's options name", async () => {
    const root = repository({ ".github/workflows/ci.yml": jobs })
    const files = await generated(root)
    const found = await Effect.runPromise(
      planned(root, files).pipe(
        Effect.provideService(Options, { smthrs: [refusing("ci.yml-bad")], reruns: 1, prepare: () => Effect.void }),
        Effect.provide(NodeServices.layer)
      ) as Effect.Effect<ReadonlyArray<unknown>, Failure>
    )
    expect(found).toEqual([{
      job: "ci.yml:bad",
      reasons: [{ feature: "build-refused", detail: "link_input_refused: refused for the test [docs/x]" }]
    }])
  })

  it("are asked of a copy without what an earlier smithers-ci wrote, and the repository keeps it", async () => {
    // A workspace an earlier apply wrote is removed from the copy, as apply removes it, before the plan.
    const earlier = `${generatedMark} Do not edit.\n`
    const root = repository({ ".github/workflows/ci.yml": jobs, ".smithers/WORKSPACE.ts": earlier })
    const files = await generated(root)
    const found = await Effect.runPromise(
      refusals([refusing("ci.yml-bad")], root, files).pipe(
        Effect.provide(NodeServices.layer)
      ) as Effect.Effect<ReadonlyArray<unknown>, Failure>
    )
    expect(found).toEqual([{
      job: "ci.yml:bad",
      reasons: [{ feature: "build-refused", detail: "link_input_refused: refused for the test [docs/x]" }]
    }])
    expect(readFileSync(join(root, ".smithers/WORKSPACE.ts"), "utf8")).toBe(earlier)
    expect(git(root, "status", "--porcelain")).toBe("")
  })

  it("are every job when it refuses them together and plans each alone", async () => {
    const root = repository({ ".github/workflows/ci.yml": jobs })
    const files = await generated(root)
    const found = await Effect.runPromise(
      refusals([refusing("never-a-label", true)], root, files).pipe(
        Effect.provide(NodeServices.layer)
      ) as Effect.Effect<ReadonlyArray<{ readonly job: string }>, Failure>
    )
    expect(found.map((entry) => entry.job).sort()).toEqual(["ci.yml:bad", "ci.yml:good"])
  })

  it("fail as the program's own when the copy cannot be made or written", async () => {
    const root = repository({ ".github/workflows/ci.yml": jobs })
    const files = await generated(root)
    const failing = (faulty: typeof fullDisk) =>
      Effect.runPromise(
        refusals([process.execPath, smthrs], root, files).pipe(
          Effect.provide(faulty),
          Effect.provide(NodeServices.layer)
        ) as Effect.Effect<ReadonlyArray<unknown>, Failure>
      ).then(() => undefined, (cause: Failure) => cause)
    expect(await failing(noTempDirectory)).toMatchObject({
      code: "command-failed",
      part: "cli",
      message: expect.stringContaining("could not make a directory: PermissionDenied")
    })
    expect(await failing(fullDisk)).toMatchObject({
      code: "command-failed",
      part: "cli",
      message: expect.stringMatching(/^could not write the files apply writes into a copy: .*no space left on device/)
    })
  })

  it("are none for files with no target map, or a map with no target", async () => {
    const root = repository({ ".github/workflows/ci.yml": jobs })
    const none = (files: ReadonlyArray<GeneratedFile>) =>
      Effect.runPromise(
        refusals([refusing("never-a-label")], root, files).pipe(Effect.provide(NodeServices.layer)) as Effect.Effect<
          ReadonlyArray<unknown>,
          Failure
        >
      )
    expect(await none([])).toEqual([])
    expect(await none([{ path: targetMapPath, content: "{\"version\":1,\"targets\":[]}", written: false }])).toEqual([])
    await expect(none([{ path: targetMapPath, content: "{}", written: false }])).rejects.toMatchObject({
      code: "invalid-document"
    })
  })
})

describe("apply, when Smithers build refuses", { timeout: 600_000 }, () => {
  it("writes every other job, and keeps the refused one and every job that needs it in the repository's workflow", async () => {
    const root = repository({
      ".github/workflows/ci.yml": workflow([["good", "echo good"], ["bad", "echo bad"], ["after", "echo after", "bad"]])
    })
    const sink = recorder()
    const chosen = {
      ...parts,
      planned: (at: string, files: ReadonlyArray<GeneratedFile>) => refusals([refusing("ci.yml-bad")], at, files)
    }
    const code = await inProcess(["apply"], root, chosen, sink.service as never, environment)
    expect(code, sink.stderr()).toBe(0)
    const notes = readFileSync(join(root, ".smithers/ci/NOT-REPRODUCED.txt"), "utf8")
    expect(notes).toContain(
      "- ci.yml:bad: not in this workflow: is refused by Smithers build: link_input_refused: refused for the test "
        + "[docs/x]; the job stays in your CI as it is"
    )
    expect(notes).toContain("- ci.yml:after: not in this workflow: needs ci.yml:bad, which is not replayed")
    const workspace = readFileSync(join(root, ".smithers/WORKSPACE.smithers"), "utf8")
    expect(workspace).toContain("ci.yml-good")
    expect(workspace).not.toContain("ci.yml-bad")
    expect(workspace).not.toContain("ci.yml-after")
    // The repository's own workflow is as it was: the refused jobs still run there.
    expect(git(root, "diff", "--", ".github/workflows/ci.yml")).toBe("")
  })

  it("writes every job when no plan is asked for", async () => {
    const root = repository({ ".github/workflows/ci.yml": workflow([["good", "echo good"]]) })
    const sink = recorder()
    const code = await inProcess(["apply"], root, { ...parts, planned: undefined }, sink.service as never, environment)
    expect(code, sink.stderr()).toBe(0)
    expect(readFileSync(join(root, ".smithers/WORKSPACE.smithers"), "utf8")).toContain("ci.yml-good")
  })

  it("plans and runs apply --check on a partial/shallow promisor clone even when origin is offline", async () => {
    const hostWorkflow = (command: string): string =>
      [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  build:",
        `    runs-on: ${hostRunner}`,
        "    steps:",
        "      - uses: actions/checkout@v4",
        `      - run: ${JSON.stringify(command)}`,
        ""
      ].join("\n")
    const stage = temporary("apply-planned-partial")
    made.push(stage)
    const bare = join(stage, "origin.git")
    const seed = join(stage, "seed")
    const partial = join(stage, "partial")
    mkdirSync(bare)
    mkdirSync(seed)
    git(bare, "init", "--bare", "--quiet", "--initial-branch=main")
    git(bare, "config", "uploadpack.allowFilter", "true")
    git(seed, "init", "--quiet", "--initial-branch=main")
    commit(seed, "v1", { "README.md": "v1\n", ".github/workflows/ci.yml": hostWorkflow("echo v1") })
    git(seed, "tag", "v1")
    commit(seed, "v2", { "README.md": "v2\n", ".github/workflows/ci.yml": hostWorkflow("echo v2") })
    git(seed, "remote", "add", "origin", bare)
    git(seed, "push", "--quiet", "origin", "main", "--tags")
    git(stage, "clone", "--quiet", "--filter=blob:none", "--depth=2", `file://${bare}`, partial)
    // Remove the promisor remote to prove planning never calls git-upload-pack or fetches historical blobs.
    remove(bare)

    const files = await generated(partial)
    const found = await Effect.runPromise(
      refusals([process.execPath, smthrs], partial, files).pipe(
        Effect.provide(NodeServices.layer)
      ) as Effect.Effect<ReadonlyArray<unknown>, Failure>
    )
    expect(found).toEqual([])

    const sink = recorder()
    const code = await inProcess(["apply", "--check"], partial, parts, sink.service as never, environment)
    expect(code, sink.stderr()).toBe(exitCodes.mismatch)
    expect(sink.stdout()).toContain(".smithers/WORKSPACE.smithers")
    expect(git(partial, "status", "--porcelain")).toBe("")
  })

  it("writes nothing, and runs nothing of the repository, when it holds a build file of its own", async () => {
    // A PACKAGE.ts anywhere in the tree is a module Smithers build loads to plan: its code would run on this
    // machine, in no jail. The real program, as a person starts it, for apply and for its check.
    const ran = join(temporary("apply-planned-ran"), "ran")
    made.push(join(ran, ".."))
    const root = repository({
      ".github/workflows/ci.yml": workflow([["build", "true"], ["test", "true", "build"]]),
      "tools/PACKAGE.ts": `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(ran)}, "ran")\n`
    })
    for (const args of [["apply"], ["apply", "--check"]]) {
      const outcome = await spawnWith(bin, args, root, {})
      expect(outcome.code, outcome.stderr).toBe(exitCodes.unsupported)
      expect(outcome.stderr).toContain(
        "smithers-ci: generate: tools/PACKAGE.ts is a build file smithers-ci did not write, and Smithers build "
          + "would run it on this machine to plan the generated files"
      )
      expect(existsSync(ran)).toBe(false)
      expect(existsSync(join(root, ".smithers"))).toBe(false)
      expect(git(root, "status", "--porcelain")).toBe("")
    }
  })
})
