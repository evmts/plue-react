import * as Effect from "effect/Effect"
import { chmodSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { parts } from "../../src/cli/parts.vibe"
import { nodeHost as host, startWorker, workerLayout } from "../../src/cli/Saved.ts"
import { execute } from "../../src/cli/SavedFlow.vibe"
import { deaf } from "../../src/cli/Signals.ts"
import { writtenFiles } from "../../src/contract/Parts.vibe"
import { generated } from "./inProcess.vibe"
import { commit, git, head, remove, temporary } from "./repo.ts"

const scratch: Array<string> = []
const directory = () => {
  const dir = temporary("saved-host")
  scratch.push(dir)
  return dir
}
afterEach(() => scratch.splice(0).forEach(remove))

describe("the saved worker's private files", () => {
  it("keeps each run outside its checkout even when the state root is its parent", () => {
    const home = directory()
    const root = directory()
    expect(() => host.store(root, { XDG_STATE_HOME: "relative" }, false)).toThrow("Use an absolute state directory.")
    const expected = join(home, ".local", "state", "smithers-ci", "runs", host.digest(root))
    expect(host.store(root, { HOME: home }, true)).toBe(expected)
    const original = process.env["HOME"]
    try {
      process.env["HOME"] = home
      expect(host.store(root, {}, false)).toBe(expected)
    } finally {
      if (original === undefined) delete process.env["HOME"]
      else process.env["HOME"] = original
    }
    const nested = join(home, "smithers-ci")
    host.mkdir(nested)
    expect(() => host.store(nested, { XDG_STATE_HOME: home }, true)).toThrow("Keep saved runs outside the repository.")
    expect(host.list(nested)).toEqual([])
  })

  it("publishes whole private records, rejects shared files and limits progress to the final 4 KiB", () => {
    const dir = directory()
    const file = join(dir, "pulse")
    host.save(file, "old")
    const value = "a".repeat(4096) + "new"
    host.save(file, value)
    expect(host.list(dir)).toEqual(["pulse"])
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(host.read(file)).toBe(JSON.stringify(value))
    expect(host.read(file, true)).toBe(JSON.stringify(value).slice(-4096))
    const alias = join(dir, "alias")
    linkSync(file, alias)
    expect(() => host.read(file)).toThrow("Saved file is not private.")
    remove(alias)
    chmodSync(file, 0o644)
    expect(() => host.read(file, true)).toThrow("Saved file is not private.")
    expect(() => host.read(dir)).toThrow("Saved file is not private.")
  })

  it("allows only one lease holder and releases the transaction without deleting the lease", () => {
    const dir = directory()
    const lease = join(dir, "lease.sqlite")
    const release = host.acquire(dir)
    try {
      expect(statSync(lease).mode & 0o777).toBe(0o600)
      expect(() => host.acquire(dir)).toThrow("Benchmark is already running.")
    } finally {
      release()
    }
    const inode = statSync(lease).ino
    host.acquire(dir)()
    expect(statSync(lease).ino).toBe(inode)
  })

  it("refuses links and shared leases, and preserves filesystem and database errors", () => {
    const dir = directory()
    const lease = join(dir, "lease.sqlite")
    const file = join(dir, "other")
    expect(() => host.acquire(join(dir, "missing"))).toThrow(expect.objectContaining({ code: "ENOENT" }))
    symlinkSync(file, lease)
    expect(() => host.acquire(dir)).toThrow("Saved lease is not private.")
    expect(host.exists(file)).toBe(false)
    remove(lease)
    writeFileSync(lease, "not a database".repeat(32), { mode: 0o600 })
    linkSync(lease, file)
    expect(() => host.acquire(dir)).toThrow("Saved lease is not private.")
    remove(file)
    chmodSync(lease, 0o644)
    expect(() => host.acquire(dir)).toThrow("Saved lease is not private.")
    chmodSync(lease, 0o600)
    expect(() => host.acquire(dir)).toThrow(expect.objectContaining({ errcode: 26 }))
  })
})

describe("the saved replay", () => {
  it.skipIf(process.platform === "win32")("stops an unresponsive Git identity probe", () => {
    const root = directory()
    const probe = join(root, "git")
    writeFileSync(probe, "#!/bin/sh\ntrap '' TERM\nexec /bin/sleep 30\n", { mode: 0o700 })
    expect(() => host.revision(root, { PATH: root })).toThrow(expect.objectContaining({ code: "ETIMEDOUT" }))
  }, 15000)

  it("checkpoints the measured revision exactly once", async () => {
    const home = directory()
    const root = directory()
    git(root, "init", "--quiet", "--initial-branch=main")
    const env = {
      PATH: process.env["PATH"],
      HOME: home,
      TMPDIR: process.env["TMPDIR"],
      // Our local fixture only invokes true.
      SMITHERS_CI_ALLOW_UNCONFINED: "1"
    }
    // Commit the real generated files up front. This measures baseline and normal once,
    // without starting another build to check the effect of adding those files.
    commit(root, "measured", { justfile: "ci:\n    true\n" })
    for (const file of writtenFiles(await generated(root, parts, env))) {
      mkdirSync(join(root, dirname(file.path)), { recursive: true })
      writeFileSync(join(root, file.path), file.content)
    }
    git(root, "add", "--all")
    git(root, "commit", "--quiet", "--amend", "--no-edit")
    expect(host.revision(root, env)).toBe(head(root))
    const checkpoints: Array<string> = []
    const code = await Effect.runPromise(execute(1, root, env, deaf, (pair) => checkpoints.push(pair.commit)))
    expect(code).toBe(0)
    expect(checkpoints).toEqual([head(root)])
  })

  it("turns a rejected signal registration into a replay failure", async () => {
    let attempted = false
    const unavailable = (): never => {
      attempted = true
      throw new Error("signals unavailable")
    }
    const result = await Effect.runPromise(Effect.flip(execute(1, directory(), {}, unavailable, () => {})))
    expect(attempted).toBe(true)
    expect(result._tag).toBe("ReplayFailed")
  })
})

describe("the Node worker", () => {
  const entry = new URL("../../src/cli/Saved.ts", import.meta.url)
  const argv = [process.execPath, fileURLToPath(entry), "--worker"]
  const missingRun = ["a".repeat(32), "1", "b".repeat(64)]

  it("distinguishes the live worker from an invalid or absent owner", () => {
    expect(host.live(process.pid)).toBe(true)
    expect(host.live(1)).toBe(false)
    // Above both Linux and macOS PID limits, still valid for kill(pid, 0).
    expect(host.live(0x7fffffff)).toBe(false)
  })

  it("pins the exact files it will execute and preloads the compiler only for a checkout", () => {
    const source = workerLayout(entry.href)
    const packed = workerLayout("file:///package/dist/esm/cli/Saved.js")
    expect(source.preload()).toEqual(["--import", import.meta.resolve("vibelang/register")])
    expect(packed.preload()).toEqual([])
    const files = ["Saved", "SavedProgram", "SavedFlow", "Cli", "../replay/Replay", "../native/Replay"]
    for (const name of files) {
      expect(packed.file(name)).toEqual(new URL(name + ".js", "file:///package/dist/esm/cli/"))
    }
    expect(host.runtime()).toEqual([
      process.version,
      process.platform,
      process.arch,
      ...files.map((name) =>
        host.digest(readFileSync(new URL(name + (name === "Saved" ? ".ts" : ".vibe"), entry), "utf8"))
      )
    ])
    expect(host.id()).toMatch(/^[0-9a-f]{32}$/)
  })

  it("ignores normal imports, sets a private worker mask and distinguishes invalid arguments from missing state", async () => {
    // The default Vitest forks pool gives this process its own mutable umask.
    const mask = process.umask()
    const code = process.exitCode
    const env = { XDG_STATE_HOME: directory() }
    try {
      await startWorker(argv.slice(0, 2), env)
      expect(process.exitCode).toBe(code)
      expect(process.umask()).toBe(mask)
      await startWorker(argv, env)
      expect(process.umask()).toBe(0o077)
      expect(process.exitCode).toBe(2)
      await startWorker([...argv, ...missingRun], env)
      expect(process.exitCode).toBe(4)
    } finally {
      process.umask(mask)
      process.exitCode = code
    }
  })

  it("sends a detached worker failure only to its private error file", async () => {
    const home = directory()
    const output = join(home, "out")
    const error = join(home, "err")
    const out = host.output(output)
    const err = host.output(error)
    try {
      expect(() => host.output(output)).toThrow(expect.objectContaining({ code: "EEXIST" }))
      await host.detach(home, { HOME: home }, ["--worker", ...missingRun], out, err)
    } finally {
      host.close(out)
      host.close(err)
    }
    await expect.poll(() => host.read(error), { timeout: 60_000 }).toContain("smithers-ci: saved benchmark failed.")
    expect(host.read(output)).toBe("")
    expect(host.read(error)).not.toContain(home)
  })

  it("polls the stop file for termination only and unregisters both signal handlers", async () => {
    const stop = join(directory(), "stop")
    const before = ["SIGINT", "SIGTERM"].map((name) => process.listenerCount(name))
    const listen = host.listen(stop)
    const signals: Array<string> = []
    const interrupt = listen("SIGINT", () => signals.push("SIGINT"))
    const terminate = listen("SIGTERM", () => signals.push("SIGTERM"))
    try {
      await wait(300)
      expect(signals).toEqual([])
      host.save(stop, true)
      await expect.poll(() => signals.length, { timeout: 5000 }).toBeGreaterThan(0)
      expect(new Set(signals)).toEqual(new Set(["SIGTERM"]))
    } finally {
      interrupt()
      terminate()
    }
    expect(["SIGINT", "SIGTERM"].map((name) => process.listenerCount(name))).toEqual(before)
  })
})
