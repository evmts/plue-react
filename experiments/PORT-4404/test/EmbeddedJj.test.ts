import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import fsDefault, * as fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import * as WasmOnNode from "../bench/WasmOnNode.ts"
import { objectId, parseTree } from "../src/ObjectStore.ts"
import { apply } from "../src/WorkingCopy.ts"
import { begun, differing, fresh, open, pending, put, refusal, run, tree } from "./support.ts"

const child = (script: string, args: ReadonlyArray<string>) =>
  spawn(process.execPath, [join(import.meta.dirname, script), ...args], { stdio: ["ignore", "ignore", "inherit"] })

describe("what a snapshot holds", () => {
  it("restores bytes, links, modes, odd names and files swapped with directories", async () => {
    const root = fresh("round"), jj = open(root)
    put(root, "crlf.txt", "a\r\nb\r\n")
    put(root, "binary", Buffer.from([0, 255, 254, 10, 0, 13]))
    put(root, "empty", "")
    put(root, "bin/run", "#!/bin/sh\n", 0o755)
    put(root, "link", { link: "bin/run" })
    put(root, "dangling", { link: "../nowhere/é" })
    put(root, "dir as link", { link: "bin" })
    put(root, 'q "uo\tte\n é\\', "odd")
    put(root, "was-file", "file")
    put(root, "was-dir/a/b", "dir")
    const before = tree(root), first = await run(jj.snapshot())

    for (const path of ["was-file", "link", "bin/run", "was-dir/a/b", "empty", "dir as link"]) {
      fs.unlinkSync(join(root, path))
    }
    fs.rmdirSync(join(root, "was-dir/a"))
    fs.rmdirSync(join(root, "was-dir"))
    put(root, "was-dir", "now a file")
    put(root, "was-file/deep/er", "now a directory")
    put(root, "bin/run", "#!/bin/sh\n", 0o644)
    put(root, "link", "bin/run")
    put(root, "dir as link/x", "a directory")
    put(root, "crlf.txt", "a\nb\n")
    const after = tree(root), second = await run(jj.snapshot())
    expect(after).not.toEqual(before)

    await run(jj.restore(first.commitId))
    expect(tree(root)).toEqual(before)
    await run(jj.restore(second.commitId))
    expect(tree(root)).toEqual(after)
    await run(jj.opRestore(first.operationId!))
    expect(tree(root)).toEqual(before)
  })

  it("keeps one identity while nothing changes, and one change id while the tree does", async () => {
    const root = fresh("identity"), jj = open(root)
    put(root, "a", "1")
    const first = await run(jj.snapshot())
    expect(first.commitId).toMatch(/^[0-9a-f]{40}$/)
    expect(first.changeId).toMatch(/^[k-z]{12}$/)
    expect(await run(jj.snapshot())).toEqual(first)
    expect(await run(open(root).snapshot())).toEqual(first)
    put(root, "a", "2")
    const second = await run(jj.snapshot())
    expect(second.changeId).toBe(first.changeId)
    expect(second.commitId).not.toBe(first.commitId)
  })

  it("sees an edit that size and mtime hide, and one in the same clock tick as the last look", async () => {
    const root = fresh("racy"), store = join(root, ".flows/snapshots"), file = join(root, "a")
    put(root, "a", "one")
    const past = new Date(Date.now() - 60_000)
    fs.utimesSync(file, past, past)
    await new Promise((resolve) => setTimeout(resolve, 120))
    const { commitId } = await run(open(root).snapshot())
    fs.writeFileSync(file, "two")
    fs.utimesSync(file, past, past)
    expect(await run(open(root).diff(commitId, "@"))).toContain("+two")
    // A tick this short cannot be hit on purpose, so the cache is made to say what it would after one.
    fs.writeFileSync(file, "six")
    const cache = join(store, fs.readdirSync(store).find((name) => name.startsWith("seen-"))!)
    const pretend = async (readAfter: number): Promise<string> => {
      const { ctimeMs, ino, mtimeMs, size } = fs.statSync(file)
      const oid = createHash("sha1").update("blob 3\0two").digest("hex")
      const line = ["a", "100644", oid, size, mtimeMs, ctimeMs, ino, ctimeMs + readAfter]
      fs.writeFileSync(cache, `${JSON.stringify(line)}\n`)
      return run(open(root).diff(commitId, "@"))
    }
    expect(await pretend(1)).toContain("+six")
    // The control: a file read long after its last change is believed without another look.
    expect(await pretend(10_000)).toContain("+two")
  })

  it("refuses a name it cannot record instead of leaving the file out", async () => {
    const root = fresh("name")
    fs.writeFileSync(Buffer.concat([Buffer.from(`${root}/bad-`), Buffer.from([0xff])]), "x")
    expect(await refusal(open(root).snapshot())).toMatchObject({ code: "snapshot_refused" })
    expect(fs.existsSync(join(root, ".flows/snapshots/operations.jsonl"))).toBe(false)
  })

  it("leaves ignored files, nested repositories and its own state alone", async () => {
    const root = fresh("ignored"), jj = open(root)
    put(root, ".gitignore", "*.log\n/out/\n!keep.log\nnode_modules\n")
    put(root, "keep.log", "kept")
    put(root, "a", "1")
    put(root, "nested/.git/HEAD", "ref: refs/heads/main\n")
    put(root, "nested/file", "theirs")
    put(root, "node_modules/.bin/tool", { link: "../tool/cli.js" })
    const first = await run(jj.snapshot())
    expect(await run(jj.status())).toBe(
      `Working copy changes:\nA .gitignore\nA a\nA keep.log\nWorking copy  (@) : ${first.changeId}\n`
    )
    put(root, "x.log", "ignored")
    put(root, "out/build", "ignored")
    put(root, "nested/file", "theirs, edited")
    put(root, "a", "2")
    put(root, ".flows/engine.db", "the engine's own")
    await run(jj.restore(first.commitId))
    expect(fs.readFileSync(join(root, "a"), "utf8")).toBe("1")
    expect(Object.keys(tree(root, []))).toEqual(expect.arrayContaining([
      ".flows/engine.db",
      "keep.log",
      "nested/.git/HEAD",
      "nested/file",
      "node_modules/.bin/tool",
      "out/build",
      "x.log"
    ]))
    expect(fs.readFileSync(join(root, "nested/file"), "utf8")).toBe("theirs, edited")
  })

  it("keeps a file tracked after a rule starts to ignore it", async () => {
    const root = fresh("tracked"), jj = open(root)
    put(root, "a.log", "1")
    const first = await run(jj.snapshot())
    put(root, ".gitignore", "*.log\n")
    put(root, "a.log", "2")
    expect(await run(jj.diff(first.commitId, "@"))).toContain("a/a.log b/a.log")
    await run(jj.restore(first.commitId))
    expect(tree(root)["a.log"]).toBe("-:356a192b7913b04c54574d18c28d46e6395428ab")
  })
})

describe("what a restore may touch", () => {
  it("refuses, before any change, to destroy an ignored file no snapshot holds", async () => {
    const root = fresh("blocked"), jj = open(root)
    put(root, ".gitignore", "*.log\n")
    put(root, "thing", "a file")
    put(root, "other", "1")
    const first = await run(jj.snapshot())
    fs.unlinkSync(join(root, "thing"))
    put(root, "thing/only-copy.log", "precious")
    put(root, "other", "2")
    const before = tree(root)
    const failure = await refusal(jj.restore(first.commitId))
    expect(failure).toMatchObject({ code: "conflict" })
    expect(failure.message).toContain("only-copy.log")
    expect(tree(root)).toEqual(before)
  })

  it("records an ignored file before it overwrites it", async () => {
    const root = fresh("hidden"), jj = open(root)
    put(root, "a.log", "old")
    const first = await run(jj.snapshot())
    fs.unlinkSync(join(root, "a.log"))
    put(root, ".gitignore", "*.log\n")
    await run(jj.snapshot())
    put(root, "a.log", "written since, and ignored")
    await run(jj.restore(first.commitId))
    expect(fs.readFileSync(join(root, "a.log"), "utf8")).toBe("old")
    const log = fs.readFileSync(join(root, ".flows/snapshots/operations.jsonl"), "utf8").trim().split("\n")
    await run(jj.restore(JSON.parse(log.at(-2)!).commit))
    expect(fs.readFileSync(join(root, "a.log"), "utf8")).toBe("written since, and ignored")
  })

  it("never follows a directory that became a link out of the checkout", async () => {
    const root = fresh("escape"), outside = fresh("outside"), jj = open(root)
    put(root, "d/a", "inside")
    put(root, "d/b", "inside")
    const first = await run(jj.snapshot())
    fs.unlinkSync(join(root, "d/a"))
    fs.unlinkSync(join(root, "d/b"))
    fs.rmdirSync(join(root, "d"))
    put(outside, "a", "outside")
    put(root, "d", { link: outside })
    const linked = await run(jj.snapshot())
    await run(jj.restore(first.commitId))
    expect(tree(root)).toMatchObject({ "d/a": expect.any(String), "d/b": expect.any(String) })
    await run(jj.restore(linked.commitId))
    expect(tree(root)).toEqual({ d: `link:${outside}` })
    expect(fs.readdirSync(outside)).toEqual(["a"])
    expect(fs.readFileSync(join(outside, "a"), "utf8")).toBe("outside")
  })

  it.each(["..", ".", "", ".git", ".GIT", ".jj", "a/b"])("does not take a tree entry named %j", (name) => {
    const body = Buffer.concat([Buffer.from(`100644 ${name}\0`), Buffer.alloc(20)])
    expect(() => parseTree(body)).toThrow("has an entry named")
  })

  it("neither writes nor removes through a parent that became a link after the plan was made", () => {
    const root = fresh("race"), outside = fresh("race-outside"), body = Buffer.from("restored")
    const entry = { mode: "100644" as const, oid: objectId("blob", body) }
    for (const to of [new Map(), new Map([["d/a", entry]])]) {
      put(outside, "a", "outside")
      const plan = { removals: to.size === 0 ? ["d/a"] : [], writes: [...to.keys()] }
      if (!fs.existsSync(join(root, "d"))) put(root, "d", { link: outside })
      const steps = apply(root, plan, to, () => body, "token")
      const finish = () => { while (!steps.next().done); }
      if (to.size === 0) finish()
      else expect(finish).toThrow("stopped being a directory")
      expect(tree(outside)).toEqual({ a: expect.any(String) })
      expect(fs.readFileSync(join(outside, "a"), "utf8")).toBe("outside")
    }
  })

  it("puts everything back when the disk fails halfway", async () => {
    const root = fresh("enospc"), jj = open(root)
    for (let n = 0; n < 40; n++) put(root, `f${n}`, `${n}`)
    const first = await run(jj.snapshot())
    for (let n = 0; n < 40; n++) put(root, `f${n}`, `edited ${n}`)
    put(root, "new", "new")
    const before = tree(root), rename = fsDefault.renameSync
    let left = 20
    fsDefault.renameSync = (from, to) => {
      if (String(from).includes(".smithers-restore-") && --left === 0) {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" })
      }
      rename(from, to)
    }
    syncBuiltinESMExports()
    try {
      expect((await refusal(jj.restore(first.commitId))).message).toContain("ENOSPC")
    } finally {
      fsDefault.renameSync = rename
      syncBuiltinESMExports()
    }
    expect(left).toBeLessThan(0)
    expect(tree(root)).toEqual(before)
    await run(jj.restore(first.commitId))
    expect(Object.keys(tree(root))).toHaveLength(40)
  })

  it("finishes a restore that is interrupted once it has begun to write", async () => {
    const root = fresh("interrupt"), jj = open(root)
    for (let n = 0; n < 600; n++) put(root, `d${n % 30}/f${n}`, `${n}`)
    const clean = tree(root), first = await run(jj.snapshot())
    for (const started of [false, true]) {
      for (let n = 0; n < 600; n++) fs.writeFileSync(join(root, `d${n % 30}/f${n}`), `edited ${n} ${started}`)
      const dirty = tree(root)
      const fiber = Effect.runFork(jj.restore(first.commitId))
      if (started) await begun(root)
      // The control: the interruption lands with work left to do.
      expect(differing(tree(root), clean)).not.toEqual([])
      await Effect.runPromise(Fiber.interrupt(fiber))
      expect(differing(tree(root), started ? clean : dirty)).toEqual([])
    }
  }, 60_000)
})

describe("a host that dies", () => {
  it("is SIGKILLed during a restore; the next operation finishes it and keeps later edits", async () => {
    let caught = 0
    for (const delay of [0, 10, 40]) {
      const root = fresh("sigkill"), jj = open(root)
      for (let n = 0; n < 1000; n++) put(root, `d${n % 50}/f${n}`, `${n}`)
      put(root, "mine", "1")
      const clean = tree(root), first = await run(jj.snapshot())
      for (let n = 0; n < 1000; n++) fs.writeFileSync(join(root, `d${n % 50}/f${n}`), `edited ${n}`)
      put(root, "extra", "x")
      const host = child("restore-child.ts", [root, first.commitId])
      await begun(root)
      await new Promise((resolve) => setTimeout(resolve, delay))
      host.kill("SIGKILL")
      await new Promise((resolve) => host.once("exit", resolve))
      const left = tree(root), restored = Object.keys(clean).filter((path) => left[path] === clean[path]).length
      if (pending(root) && restored > 1 && restored < 1001) caught++
      // One path the restore had reached, one it may not have, and one it had no business with.
      const edited = ["d0/f0", "d9/f959", "mine"]
      for (const path of edited) put(root, path, "edited after the crash")
      await run(open(root).snapshot())
      const now = tree(root)
      for (const path of edited) {
        expect(fs.readFileSync(join(root, path), "utf8")).toBe("edited after the crash")
        delete now[path]
        delete clean[path]
      }
      expect(differing(now, clean)).toEqual([])
    }
    // The control: some kill landed with the checkout half restored.
    expect(caught).toBeGreaterThan(0)
  }, 120_000)

  it("leaves the wasm engine refusing every later operation, the same restore included (the control)", async () => {
    const root = fresh("sigkill-wasm")
    for (let n = 0; n < 1000; n++) put(root, `d${n % 50}/f${n}`, `${n}`)
    const { commitId } = await run(WasmOnNode.make(root).snapshot())
    for (let n = 0; n < 1000; n++) fs.writeFileSync(join(root, `d${n % 50}/f${n}`), `edited ${n}`)
    const host = child("restore-child.ts", [root, commitId, "wasm"])
    // jj removes a file before it writes it again.
    const file = join(root, "d0/f0"), { ctimeMs } = fs.statSync(file)
    while (fs.statSync(file, { throwIfNoEntry: false })?.ctimeMs === ctimeMs) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    host.kill("SIGKILL")
    await new Promise((resolve) => host.once("exit", resolve))
    const next = WasmOnNode.make(root)
    for (const attempt of [next.snapshot(), next.restore(commitId), next.diff(commitId, "@")]) {
      expect(await refusal(attempt)).toMatchObject({ code: "unknown", message: expect.stringContaining("is stale") })
    }
  }, 60_000)

  it("drops a torn last record, and refuses a log damaged anywhere else", async () => {
    const root = fresh("torn"), log = join(root, ".flows/snapshots/operations.jsonl")
    put(root, "a", "1")
    const first = await run(open(root).snapshot())
    put(root, "a", "2")
    await run(open(root).snapshot())
    const whole = fs.readFileSync(log, "utf8")
    fs.writeFileSync(log, whole.slice(0, -40))
    expect((await run(open(root).snapshot())).changeId).toBe(first.changeId)
    await run(open(root).restore(first.commitId))
    fs.writeFileSync(log, whole.replace("snapshot", "snapshut"))
    expect((await refusal(open(root).snapshot())).message).toContain("damaged")
  })

  it("refuses to restore from a damaged or misplaced object, before any change", async () => {
    const root = fresh("damage"), jj = open(root)
    put(root, "a", "precious".repeat(100))
    put(root, "b", "other".repeat(100))
    const first = await run(jj.snapshot())
    const packs = join(root, ".flows/snapshots/objects/pack")
    const [name] = fs.readdirSync(packs).filter((entry) => entry.endsWith(".idx"))
    const index = fs.readFileSync(join(packs, name!))
    const offsets = 1032 + index.readUInt32BE(1028) * 24
    put(root, "a", "2")
    put(root, "b", "2")
    await run(jj.snapshot())
    // An index that names the wrong place: whole objects, but not the ones asked for.
    const [one, two] = ["precious", "other"].map((word) => {
      const body = word.repeat(100), oid = createHash("sha1").update(`blob ${body.length}\0${body}`).digest()
      return offsets + (index.indexOf(oid, 1032) - 1032) / 20 * 4
    }) as [number, number]
    const swapped = Buffer.from(index)
    index.copy(swapped, one, two, two + 4)
    index.copy(swapped, two, one, one + 4)
    put(packs, name!, swapped)
    expect((await refusal(open(root).restore(first.commitId))).message).toContain("is damaged")
    put(packs, name!, index)
    for (const pack of fs.readdirSync(packs).filter((entry) => entry.endsWith(".pack"))) {
      const bytes = fs.readFileSync(join(packs, pack))
      for (let at = 14; at < bytes.length - 20; at++) bytes[at]! ^= 0x55
      put(packs, pack, bytes)
    }
    await refusal(open(root).restore(first.commitId))
    expect([fs.readFileSync(join(root, "a"), "utf8"), fs.readFileSync(join(root, "b"), "utf8")]).toEqual(["2", "2"])
  })

  it("serialises hosts in other processes into one history", async () => {
    const root = fresh("hosts")
    put(root, "a", "0")
    await run(open(root).snapshot())
    const codes = await Promise.all([1, 2, 3].map((n) =>
      new Promise((resolve) => child("snapshot-child.ts", [root, `${n}`, "12"]).once("exit", resolve))
    ))
    expect(codes).toEqual([0, 0, 0])
    const jj = open(root)
    await run(jj.snapshot())
    const log = fs.readFileSync(join(root, ".flows/snapshots/operations.jsonl"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line))
    expect(log.length).toBeGreaterThan(12)
    log.slice(1).forEach((operation, at) => expect(operation.parent).toBe(log[at].id))
    for (const { commit } of log) await run(jj.diff(commit, "@"))
  }, 60_000)
})

describe("the optional operations", () => {
  it("reverts one snapshot's change around later edits, or refuses without writing", async () => {
    const root = fresh("revert"), jj = open(root), numbers = (edit: Record<number, string>) =>
      Array.from({ length: 20 }, (_, n) => edit[n] ?? `${n}`).join("\n") + "\n"
    put(root, "n", numbers({ 2: "two" }))
    put(root, "added", "x")
    const step = await run(jj.snapshot())
    put(root, "later", "y")
    expect(await run(jj.revert(step.commitId))).toEqual({ reverted: ["added", "n"] })
    expect(Object.keys(tree(root))).toEqual(["later"])
    put(root, "added", "changed since")
    const before = tree(root)
    expect(await refusal(jj.revert(step.commitId))).toMatchObject({ code: "conflict" })
    expect(tree(root)).toEqual(before)
  })

  it("runs a lane in its own directory and forgets it", async () => {
    const root = fresh("lanes"), jj = open(root), path = join(root, ".flows/forks/one")
    put(root, "a", "1")
    put(root, "bin/x", "x", 0o755)
    const first = await run(jj.snapshot())
    put(root, "a", "2")
    await run(jj.workspaceAdd("one", ".flows/forks/one", first.commitId))
    const lane = open(path)
    expect(tree(path)).toEqual({ a: expect.stringContaining("356a192b"), "bin/x": expect.stringMatching(/^x:/) })
    put(path, "a", "lane")
    const moved = await run(lane.snapshot())
    expect(moved.changeId).not.toBe(first.changeId)
    expect(await run(jj.diff(moved.commitId, "@"))).toContain("-lane\n")
    expect(await run(lane.root(join(path, "bin")))).toBe(path)
    expect(await run(jj.root(join(root, "bin/x")))).toBe(root)
    expect(await refusal(jj.opRestore(first.operationId!))).toMatchObject({ code: "conflict" })
    await run(jj.restore(moved.commitId))
    expect(fs.readFileSync(join(root, "a"), "utf8")).toBe("lane")
    await run(jj.workspaceForget("one"))
    await refusal(jj.workspaceForget("one"))
    await refusal(jj.workspaceForget("default"))
    await refusal(jj.workspaceAdd("two", "bin"))
  })
})
