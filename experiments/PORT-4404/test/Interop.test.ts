/** Against Git itself, by way of an independent implementation. `DULWICH` names a directory that holds dulwich. */
import { Jj } from "@smthrs/jj"
import * as NodeJj from "@smthrs/jj/node/NodeJj"
import * as Effect from "effect/Effect"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import * as Agent from "../demo/agent-step.ts"
import { layerFor } from "../src/EmbeddedJj.ts"
import { fresh, open, put, refusal, run, tree } from "./support.ts"

const oracle = (...args: ReadonlyArray<string>): any =>
  JSON.parse(execFileSync("python3", ["-I", join(import.meta.dirname, "git_oracle.py"), ...args], { encoding: "utf8" }))
const fixture = () => {
  const root = join(fresh("git"), "repo")
  return { root, ...oracle("fixture", root) as { readonly first: string; readonly second: string } }
}
const today = (root: string): Jj => Effect.runSync(Effect.provide(Jj, NodeJj.layerAt(root)))
const digest = (path: string): string => createHash("sha1").update(fs.readFileSync(path)).digest("hex")

describe.skipIf(process.env.DULWICH === undefined)("a Git checkout as a clone leaves it", () => {
  it("diffs against and restores the user's own commits, out of a delta pack, without touching .git", async () => {
    const { first, root, second } = fixture(), jj = open(root), clean = tree(root)
    // The control: the current adapter can do nothing here.
    expect(await refusal(today(root).snapshot())).toMatchObject({ code: "not_installed" })
    await run(jj.snapshot())
    expect(await run(jj.status())).toContain("The working copy has no changes.")
    expect(await run(jj.diff("@-", "@"))).toBe("")
    put(root, "src/a.ts", "export const a = 9\n")
    put(root, "kept.log", "ignored by a rule, but the index has it\n")
    put(root, "other.log", "ignored\n")
    put(root, ".flows/notes", "not a snapshot's business\n")
    fs.unlinkSync(join(root, "tool.sh"))
    expect(await run(jj.status())).toMatch(/^Working copy changes:\nD tool\.sh\nM kept\.log\nM src\/a\.ts\n/)
    const diff = await run(jj.diff("@-", "@"))
    expect(diff).toContain("deleted file mode 100755\nindex ")
    expect(diff).toContain("-export const a = 1\n+export const a = 9\n")
    const history = await run(jj.diff(first, second))
    expect(history).toMatch(/^diff --git a\/\.gitignore b\/\.gitignore\nnew file[^]*-17 [0-9a-f]+\n\+seventeen /)
    expect(await run(jj.diff(first.slice(0, 9), "@"))).toContain("+seventeen ")
    await run(jj.restore("@-"))
    expect(tree(root)).toEqual({ ...clean, "other.log": expect.any(String) })
    await run(jj.restore(first))
    expect(fs.existsSync(join(root, ".gitignore"))).toBe(false)
    expect(fs.readFileSync(join(root, ".flows/notes"), "utf8")).toBe("not a snapshot's business\n")
    // A checkout that has moved still finds the user's history.
    fs.renameSync(root, `${root}-moved`)
    expect(await run(open(`${root}-moved`).diff("@-", second))).toBe("")
  })

  it("writes snapshots Git reads as commits on top of the user's history", async () => {
    const { first, root, second } = fixture(), jj = open(root)
    put(root, "new dir/é.txt", "new\n")
    put(root, "tool.sh", "#!/bin/sh\necho changed\n", 0o755)
    const { commitId } = await run(jj.snapshot())
    const read = oracle("read", join(root, ".flows/snapshots"), commitId)
    expect(read.ancestry).toEqual([commitId, second, first])
    expect(read.message).toBe("Smithers snapshot of default\n")
    const link = createHash("sha1").update("src/a.ts").digest("hex")
    expect(read.files).toEqual({
      ".gitignore": ["100644", digest(join(root, ".gitignore"))],
      "big.txt": ["100644", digest(join(root, "big.txt"))],
      current: ["120000", link],
      "kept.log": ["100644", digest(join(root, "kept.log"))],
      "new dir/é.txt": ["100644", digest(join(root, "new dir/é.txt"))],
      "src/a.ts": ["100644", digest(join(root, "src/a.ts"))],
      "src/deep/b.ts": ["100644", digest(join(root, "src/deep/b.ts"))],
      "tool.sh": ["100755", digest(join(root, "tool.sh"))]
    })
    // Many small snapshots are folded into fewer packs, and every one stays readable.
    const commits: Array<string> = []
    for (let n = 0; n < 60; n++) {
      put(root, "counter", `${n}`)
      commits.push((await run(jj.snapshot())).commitId)
    }
    expect(fs.readdirSync(join(root, ".flows/snapshots/objects/pack")).length).toBeLessThan(100)
    for (const n of [0, 31, 59]) {
      const { files } = oracle("read", join(root, ".flows/snapshots"), commits[n]!)
      expect(files.counter[1]).toBe(createHash("sha1").update(`${n}`).digest("hex"))
    }
  }, 60_000)

  it("restores after the user's own objects are gone, and leaves every byte of .git as it was", async () => {
    const { root } = fixture(), jj = open(root), git = tree(join(root, ".git"))
    const clean = tree(root, [".flows", ".git"]), { commitId } = await run(jj.snapshot())
    put(root, "big.txt", "gone")
    await run(jj.snapshot())
    expect(tree(join(root, ".git"))).toEqual(git)
    // The store does not show up as untracked files either.
    expect(oracle("status", root)).toEqual(["big.txt"])
    fs.renameSync(join(root, ".git/objects/pack"), join(root, "../pack-moved"))
    await run(open(root).restore(commitId))
    expect(tree(root, [".flows", ".git"])).toEqual(clean)
    expect(await refusal(open(root).diff("@-", "@"))).toMatchObject({ code: "invalid_ref" })
  })
})

describe("other shapes of checkout", () => {
  it("leaves a jj repository to NodeJj, and serves any other checkout", async () => {
    const root = fresh("adopt"), snapshot = Effect.flatMap(Jj, (jj) => jj.snapshot())
    const serve = () => run(Effect.provide(snapshot, layerFor(root)))
    put(root, "a", "1")
    expect(await serve()).toMatchObject({ commitId: expect.stringMatching(/^[0-9a-f]{40}$/) })
    fs.mkdirSync(join(root, ".jj"))
    await expect(serve()).rejects.toMatchObject({ code: "not_installed" })
  })

  it("works in a linked worktree, against that worktree's own HEAD", async () => {
    const root = fresh("worktree"), main = join(root, "main/.git"), linked = join(root, "linked")
    const jj = open(join(root, "main"))
    put(main, "HEAD", "ref: refs/heads/main\n")
    put(main, "objects/info/packs", "")
    put(root, "main/a", "1")
    const { commitId } = await run(jj.snapshot())
    // The store's own objects stand in for a commit the user made.
    put(main, "objects/info/alternates", `${join(root, "main/.flows/snapshots/objects")}\n`)
    put(main, "worktrees/linked/HEAD", `${commitId}\n`)
    put(main, "worktrees/linked/commondir", "../..\n")
    put(linked, ".git", `gitdir: ${join(main, "worktrees/linked")}\n`)
    put(linked, "a", "2")
    expect(await run(open(linked).diff("@-", "@"))).toContain("-1\n\\ No newline at end of file\n+2\n")
    await run(open(linked).restore("@-"))
    expect(fs.readFileSync(join(linked, "a"), "utf8")).toBe("1")
  })

  it.each([
    ["SHA-256 ids", { config: "[extensions]\n\tobjectformat = sha256\n", HEAD: `${"ab".repeat(32)}\n` }],
    ["reftable refs", { config: "[extensions]\n\trefstorage = reftable\n", HEAD: "ref: refs/heads/.invalid\n" }],
    ["a missing HEAD commit", { config: "", HEAD: `${"ab".repeat(20)}\n` }]
  ])("still undoes steps, but refuses \"@-\", in a repository with %s", async (_, files) => {
    const root = fresh("format"), jj = open(root)
    for (const [name, content] of Object.entries(files)) put(root, `.git/${name}`, content)
    put(root, "a", "1")
    const { commitId } = await run(jj.snapshot())
    put(root, "a", "2")
    expect(await run(jj.diff(commitId, "@"))).toContain("+2")
    await refusal(jj.diff("@-", "@"))
    await run(jj.restore(commitId))
    expect(fs.readFileSync(join(root, "a"), "utf8")).toBe("1")
  })
})

describe("the durable engine on a machine without jj", () => {
  const clean = JSON.stringify({ main: "good", executable: true, link: true, debris: false })

  it("cannot start a compensable step on NodeJj, and undoes a failed attempt on either candidate", async () => {
    const outcome = (adapter: keyof typeof Agent.adapters) => {
      const root = fresh(`engine-${adapter}`)
      Agent.checkout(root)
      return Agent.run(root, Agent.adapters[adapter](root))
    }
    expect(await outcome("node")).toEqual({ outcome: expect.stringContaining("No jj on PATH"), attempts: [] })
    expect(await outcome("wasm")).toEqual({ outcome: "done", attempts: [clean, clean] })
    expect(await outcome("embedded")).toEqual({ outcome: "done", attempts: [clean, clean] })
  }, 60_000)

  it("starts the next host from the clean tree after a SIGKILL inside the step", async () => {
    const root = fresh("engine-kill")
    Agent.checkout(root)
    const program = join(import.meta.dirname, "../demo/agent-step.ts")
    const host = spawn(process.execPath, [program, root, "embedded", "hang"], { stdio: ["ignore", "pipe", "ignore"] })
    await new Promise<void>((resolve) => {
      host.stdout.on("data", (text) => String(text).includes("HANGING") && resolve())
    })
    host.kill("SIGKILL")
    await new Promise((resolve) => host.once("exit", resolve))
    expect(fs.readFileSync(join(root, "main.txt"), "utf8")).toBe("half an edit\n")
    expect(await Agent.run(root, Agent.adapters.embedded(root))).toEqual({ outcome: "done", attempts: [clean] })
  }, 60_000)
})
