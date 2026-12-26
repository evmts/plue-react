import { Effect, Fiber } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { chmodSync, existsSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { Environment } from "../../src/cli/Restart.ts"
import { nodeHost, type SavedHost } from "../../src/cli/Saved.ts"
import * as flow from "../../src/cli/SavedFlow.vibe"
import { command, controller, runWorker, worker } from "../../src/cli/SavedProgram.vibe"
import example from "../fixtures/replay-report.example.json" with { type: "json" }
import { commit, head, remove, repository, temporary } from "./repo.ts"

const made: Array<string> = []
afterEach(() => made.splice(0).forEach(remove))

// Pause the handoff at the worker boundary. Use real Git revisions, private files,
// checksums and SQLite leases. Each delivery calls the same worker as a detached process.
const journal = (extra: Environment = {}) => {
  const root = repository(["first", "second"])
  const home = temporary("saved-program")
  made.push(root, home)
  const env: Environment = {
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    PATH: process.env["PATH"],
    PRIVATE_VALUE: "discard",
    ...extra
  }
  const queue: Array<{ args: ReadonlyArray<string>; env: Environment }> = []
  const host: SavedHost = {
    ...nodeHost,
    root: () => root,
    detach: async (cwd, clean, args) => {
      expect(cwd).toBe(root)
      expect(args[0]).toBe("--worker")
      expect(clean["PRIVATE_VALUE"]).toBeUndefined()
      queue.push({ args: args.slice(1), env: clean })
    }
  }
  const run = (args: string[], overrides: Partial<SavedHost> = {}) =>
    Effect.runPromise(
      Effect.gen(function*() {
        const code = yield* controller({ ...host, ...overrides }, args, root, env)
        return { code, out: (yield* TestConsole.logLines).join("\n"), err: (yield* TestConsole.errorLines).join("\n") }
      }).pipe(Effect.provide(TestConsole.layer))
    )
  const base = host.store(root, env, false)
  const start = async (...options: string[]) => {
    const started = await run(["bench", "--background", "--json", ...options])
    expect(started.code, started.err).toBe(0)
    const { args, env: clean } = queue.at(-1)!
    const id = args[0]!
    const dir = join(base, id)
    const folder = join(dir, "1")
    const read = (name: string) => JSON.parse(host.read(join(folder, name)))
    const save = (name: string, value: unknown) => host.save(join(folder, name), value)
    const deliver = (change: Partial<SavedHost> = {}) => worker({ ...host, ...change }, args, clean)
    return { started, args, clean, id, dir, folder, read, save, deliver }
  }
  return { root, env, host, base, run, queue, start }
}

describe("saved benchmark handoff", () => {
  it("stops an unresponsive owner at the polling deadline and accepts its eventual cancellation", async () => {
    const { start, root, env, host, run, queue } = journal({ XDG_STATE_HOME: undefined })
    const { started, id, folder, save, deliver } = await start()
    expect(JSON.parse(started.out)).toMatchObject({ state: "starting", commits: 1, attempt: 1 })
    save("owner", process.pid)
    writeFileSync(join(folder, "progress"), "smithers-ci: 1/10 abc baseline\nprivate diagnostics")
    expect((await run(["status", id])).out).toContain("smithers-ci: 1/10 abc baseline\nCheck back")
    const code = await Effect.runPromise(
      Effect.gen(function*() {
        const stopping = yield* Effect.forkChild(controller(host, ["stop", id], root, env))
        yield* TestClock.adjust(59999)
        expect(existsSync(join(folder, "stop"))).toBe(true)
        expect(stopping.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust(1)
        return yield* Fiber.join(stopping)
      }).pipe(Effect.provide([TestClock.layer(), TestConsole.layer]))
    )
    expect(code).toBe(4)
    remove(join(folder, "owner"))
    expect(await deliver()).toBe(143)
    expect((await run(["resume", id])).out).toContain("Rechecking all pairs")
    expect(queue[1]?.args).toEqual([id, "2", queue[0]!.args[2]])
    expect((await run(["resume", id])).err).toContain("Only stopped or interrupted")
  })

  it("isolates interrupted launches and unreadable neighbors, and reserves generation one on retry", async () => {
    const { run, start, host, root, base, queue } = journal({ SMITHERS_CI_ALLOW_UNCONFINED: "1" })
    expect((await run(["report", "list"])).out).toBe("No saved benchmarks.")
    const { dir, id, clean } = await start("--commits", "100")
    expect(clean["SMITHERS_CI_ALLOW_UNCONFINED"]).toBe("1")
    remove(join(dir, "1"))
    host.mkdir(join(base, "other"))
    const bad = "e".repeat(32)
    const broken = join(base, bad)
    host.mkdir(broken)
    host.save(join(broken, "plan.json"), {})
    const listed = await run(["report", "list", "--json"])
    expect(JSON.parse(listed.err)).toMatchObject({ id: bad })
    expect(JSON.parse(listed.out)).toEqual([expect.objectContaining({ id, state: "interrupted", attempt: 0 })])
    const printed = await run(["report", "list"])
    expect(printed.err).toContain("Could not read saved benchmark " + bad)
    expect(printed.out).toContain("Launch interrupted. Run smithers-ci resume " + id)
    expect((await run(["resume", id, "--json"])).code).toBe(0)
    expect(queue[1]).toEqual(queue[0])
    commit(root, "later", { "new.txt": "changed" })
    expect((await run(["resume", id], { started: () => 0 })).err).toContain("revision or execution plan changed")
    expect(queue).toHaveLength(2)
  })

  it("checks for another reservation or completion while acquiring the retry lease", async () => {
    const { run, start, host, queue } = journal()
    const { id, dir, save } = await start()
    save("owner", 0)
    const retry = (compete: () => void) =>
      run(["resume", id], {
        acquire: (path) => {
          compete()
          return host.acquire(path)
        }
      })
    expect((await retry(() => save("done.json", { state: "complete", code: 0, at: 1 }))).err)
      .toContain("already finished")
    save("done.json", { state: "stopped", code: 143, at: 2 })
    expect((await retry(() => host.mkdir(join(dir, "2")))).err).toContain("Another controller")
    expect(readdirSync(join(dir, "2"))).toEqual([])
    host.mkdir(join(dir, "99999999"))
    host.save(join(dir, "99999999", "owner"), 0)
    expect((await run(["resume", id])).err).toContain("Attempt limit reached")
    expect(queue).toHaveLength(1)
  })

  it("rejects malformed, superseded and already claimed worker deliveries without touching the attempt", async () => {
    const { host, start, run } = journal()
    const { args, clean, id, folder, deliver, save } = await start()
    const plan = args[2]!
    for (
      const invalid of [[], [id], [id, "1"], ["bad", "1", plan], [id, "01", plan], [id, "2", plan], [id, "1", "bad"]]
    ) {
      expect(await worker(host, invalid, clean)).toBe(2)
    }
    expect(readdirSync(folder).sort()).toEqual(["progress", "report.json"])
    save("owner", 0)
    expect(await deliver()).toBe(2)
    expect((await run(["report", id])).err).toContain("No complete report")
    remove(join(folder, "owner"))
    save("stop", true)
    expect(await deliver()).toBe(143)
    expect(await deliver()).toBe(2)
  })

  it("reports a disk stop only on a failed replay without copying the private path", async () => {
    const { start, run } = journal()
    const { folder, id, save } = await start()
    const log = join(folder, "progress")
    const line =
      "smithers-ci: the replay stopped before the disk filled: the disk that holds /private/work has 3.8 GB free"
    writeFileSync(log, line + "\n")
    expect(JSON.parse((await run(["status", id, "--json"])).out).reason).toBeNull()
    save("done.json", { state: "failed", code: 4, at: Date.now() })
    const status = await run(["status", id, "--json"])
    expect(JSON.parse(status.out)).toMatchObject({
      state: "failed",
      code: 4,
      reason: expect.stringContaining("disk space")
    })
    const list = await run(["report", "list"])
    expect(list.out).toContain("disk space")
    expect(status.out + list.out).not.toContain("/private/work")
    writeFileSync(log, "other output: " + line)
    expect((await run(["status", id])).out).toContain("Inspect the private progress log")
  })

  it("honors strict isolation, diagnoses unavailable confinement and rejects a stale handoff", async () => {
    const { start, run, root } = journal({ SMITHERS_CI_REQUIRE_JAIL: "1", SMITHERS_CI_ALLOW_UNCONFINED: "1" })
    const strict = await start()
    expect(strict.clean["SMITHERS_CI_REQUIRE_JAIL"]).toBe("1")
    expect(strict.clean["SMITHERS_CI_ALLOW_UNCONFINED"]).toBeUndefined()
    expect(await strict.deliver({ platform: "darwin" })).toBe(4)
    expect((await run(["status", strict.id])).out).toContain("Replay failed")
    writeFileSync(
      join(strict.folder, "progress"),
      "Strict replay requires Linux namespaces. Run on a supported Linux host.\n"
    )
    expect((await run(["status", strict.id])).out).toContain("Strict replay requires Linux")
    writeFileSync(join(strict.folder, "progress"), "SMITHERS_CI_ALLOW_UNCONFINED")
    expect((await run(["status", strict.id])).out).toContain("Local confinement unavailable")
    const stale = await start()
    commit(root, "later", { "later.txt": "changed" })
    expect(await stale.deliver({ platform: "linux" })).toBe(4)
    expect(stale.read("done.json")).toMatchObject({ state: "stale", code: 4 })
    expect((await run(["status", stale.id])).out).toContain("revision or execution plan changed")
  })

  it("acknowledges a stop and releases the lease while the replay module is still loading", async () => {
    const { start, root, env, host, run } = journal()
    const { id, args, clean, read } = await start()
    let loading = false
    const { promise: pending } = Promise.withResolvers<typeof flow>()
    const generation = runWorker(
      {
        ...host,
        api: () => {
          loading = true
          return pending
        }
      },
      args,
      clean
    )
    await Effect.runPromise(
      Effect.gen(function*() {
        const running = yield* Effect.forkChild(generation)
        yield* TestClock.adjust(1)
        expect(loading).toBe(true)
        const stopping = yield* Effect.forkChild(controller(host, ["stop", id], root, env))
        yield* TestClock.adjust(450)
        expect(running.pollUnsafe()).toBeDefined()
        expect(yield* Fiber.join(running)).toBe(143)
        expect(yield* Fiber.join(stopping)).toBe(0)
      }).pipe(Effect.provide([TestClock.layer(), TestConsole.layer]))
    )
    expect(read("done.json")).toMatchObject({ state: "stopped", code: 143 })
    expect((await run(["resume", id])).code).toBe(0)
  })

  it("honors a stop during loading and leaves a failure receipt if loading fails", async () => {
    const { start } = journal()
    const stopped = await start()
    expect(
      await stopped.deliver({
        api: async () => {
          stopped.save("stop", true)
          return flow
        }
      })
    ).toBe(143)
    expect(stopped.read("done.json")).toMatchObject({ state: "stopped", code: 143 })
    const failed = await start()
    await expect(failed.deliver({
      api: async () => {
        throw new Error("offline")
      }
    })).rejects.toBeDefined()
    expect(failed.read("done.json")).toMatchObject({ state: "failed", code: 4 })
  })

  it("records a replay failure without reading or certifying a missing report", async () => {
    const { start } = journal()
    const { deliver, read } = await start()
    const code = await deliver({ api: async () => ({ ...flow, execute: () => Effect.succeed(4) }) })
    expect(code).toBe(4)
    const receipt = read("done.json")
    expect(receipt).toMatchObject({ state: "failed", code: 4 })
    expect(receipt).not.toHaveProperty("checksum")
  })

  // Replay an existing captured report through the actual worker's checkpoint protocol.
  // Damaged variants must never publish a checksum, even on a successful exit.
  it.each(["mismatch", "incomplete", "wrong head", "malformed"])(
    "verifies a %s recording before publication",
    async (kind) => {
      const { start, run, root, host } = journal()
      const { id, folder, args, clean, read, save } = await start("--commits", "2")
      const commits = example.commits.map((pair, i) =>
        i === 1 && kind !== "wrong head" ? { ...pair, commit: head(root) } : pair
      )
      const bytes = JSON.stringify({ ...example, commits })
      const report = flow.decode(bytes)!
      const generation = runWorker(
        {
          ...host,
          api: async () => ({
            ...flow,
            execute: (count, cwd, _env, _listen, checkpoint) =>
              Effect.gen(function*() {
                if (kind === "mismatch") {
                  const first = read("pulse")
                  yield* TestClock.adjust(4999)
                  expect(read("pulse")).toBe(first)
                  yield* TestClock.adjust(1)
                  expect(read("pulse")).toBe(first + 5000)
                }
                expect(count).toBe(2)
                expect(cwd).toBe(root)
                for (const pair of report.commits.slice(kind === "incomplete" ? 1 : 0)) checkpoint(pair)
                writeFileSync(join(folder, "report.json"), kind === "malformed" ? "{" : bytes)
                return 1
              })
          })
        },
        args,
        clean
      )
      const code = await Effect.runPromise(generation.pipe(Effect.provide(TestClock.layer())))
      if (kind !== "mismatch") {
        expect(code).toBe(4)
        expect(read("done.json")).toEqual({ state: "failed", code: 4, at: expect.any(Number) })
        return
      }
      expect(code).toBe(1)
      expect(read("pair-2.json")).toEqual(report.commits[1])
      const receipt = read("done.json")
      expect(receipt).toMatchObject({ state: "mismatch", code: 1, checksum: host.digest(bytes) })
      expect((await run(["status", id])).out).toContain("smithers-ci report " + id)
      expect(await run(["report", id, "--json"])).toEqual({ code: 1, out: bytes, err: "" })
      expect((await run(["report", id])).out).toContain(flow.render(report))
      writeFileSync(join(folder, "report.json"), "{}")
      expect((await run(["report", id])).err).toContain("Saved report changed")
      save("done.json", { ...receipt, checksum: host.digest("{}") })
      expect((await run(["report", id])).err).toContain("Invalid saved report")
    }
  )

  it("distinguishes invalid invocations, journals, and failed launches", async () => {
    const { host, run, root, env, start, queue } = journal()
    const id = "a".repeat(32)
    expect(await command(host, ["status", id], root, env)).toBe(2)
    for (
      const args of [["bench", "--background", "--background"], ["bench", "--background", "--commits", "0"], [
        "stop",
        "bad"
      ]]
    ) {
      expect((await run(args)).err).toContain("Use bench --background")
    }
    expect((await run(["bench", "--background"], { revision: () => "bad" })).err).toContain(
      "revision or execution plan changed"
    )
    expect(
      (await run(["bench", "--background", "--json"], {
        detach: async () => {
          throw new Error("offline")
        }
      })).code
    ).toBe(4)
    expect(queue).toHaveLength(0)
    const { id: actual, dir, save } = await start()
    expect((await run(["status", actual], { checkout: () => dir })).err).toContain("Run this in a Git checkout.")
    const path = join(dir, "plan.json")
    const plan = JSON.parse(host.read(path))
    for (
      const invalid of [{ ...plan, commits: 0 }, { ...plan, head: "bad" }, { ...plan, plan: "bad" }, {
        ...plan,
        commits: 1.5
      }]
    ) {
      host.save(path, invalid)
      expect((await run(["status", actual])).err).toContain("Invalid saved plan")
    }
    remove(path)
    const missing = await run(["status", actual])
    expect(missing.code).toBe(4)
    expect(missing.err).toContain("Could not access the private benchmark")
    host.save(path, plan)
    chmodSync(path, 0o644)
    const insecure = await run(["status", actual])
    expect(insecure.code).toBe(2)
    expect(insecure.err).toContain("Saved file is not private")
    chmodSync(path, 0o600)
    for (const invalid of [{}, { state: "stopped", code: 1.5, at: 42 }]) {
      save("done.json", invalid)
      expect((await run(["status", actual])).err).toContain("Invalid saved outcome")
    }
  })
})
