import { afterEach, expect, it, vi } from "vitest"
import * as ChildProcesses from "./ChildProcesses.ts"

afterEach(ChildProcesses.reap)

const launch = (script: string) =>
  ChildProcesses.spawn(process.execPath, ["-e", script], {
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR }
  })
const options = { timeoutMs: 5_000, description: "durable frontier" }
const ready = (line: string) => line === "ready-to-kill"
const listeners = (child: ReturnType<typeof launch>) => [
  child.stdout.listenerCount("data"),
  child.stderr.listenerCount("data"),
  child.listenerCount("error"),
  child.listenerCount("exit")
]

it("distinguishes a forced tree exit from clean completion and unrelated signals", () => {
  const killed = { code: null, signal: "SIGKILL" } as const
  const terminated = { code: 1, signal: null }
  expect(ChildProcesses.matchesForcedExit(killed, "linux")).toBe(true)
  expect(ChildProcesses.matchesForcedExit(killed, "darwin")).toBe(true)
  expect(ChildProcesses.matchesForcedExit(terminated, "linux")).toBe(false)
  expect(ChildProcesses.matchesForcedExit(terminated, "win32")).toBe(true)
  expect(ChildProcesses.matchesForcedExit(killed, "win32")).toBe(false)
  for (const platform of ["win32", "linux", "darwin"] as const) {
    expect(ChildProcesses.matchesForcedExit({ code: 0, signal: null }, platform)).toBe(false)
    expect(ChildProcesses.matchesForcedExit({ code: null, signal: null }, platform)).toBe(false)
    expect(ChildProcesses.matchesForcedExit({ code: null, signal: "SIGTERM" }, platform)).toBe(false)
  }
})

it("waits for a complete marker split across chunks, ignoring telemetry and removing its listeners", async () => {
  const child = launch(String.raw`
    process.stdout.write("telemetry\nready-to-");
    setTimeout(() => process.stdout.write("kill\n"), 10);
    setInterval(() => {}, 1000);
  `)
  const before = listeners(child)
  expect(await ChildProcesses.waitForLine(child, ready, options)).toBe("ready-to-kill")
  expect(listeners(child)).toEqual(before)
})

it("reports an early exit with stderr and stdout instead of waiting for the deadline", async () => {
  const child = launch(
    String.raw`process.stdout.write("last message\n"); process.stderr.write("storage failed"); process.exitCode = 7`
  )
  const before = listeners(child)
  await expect(ChildProcesses.waitForLine(child, ready, options)).rejects.toThrow(
    /child exited before durable frontier with 7\nstorage failed\nlast message/
  )
  expect(listeners(child)).toEqual(before)
})

it("times out a live child and removes its listeners so teardown can reap it", async () => {
  const child = launch("setInterval(() => {}, 1000)")
  const before = listeners(child)
  await expect(ChildProcesses.waitForLine(child, ready, { ...options, timeoutMs: 20 })).rejects.toThrow(
    "child did not reach durable frontier"
  )
  expect(listeners(child)).toEqual(before)
})

it("propagates a spawn error and removes its listeners", async () => {
  const child = ChildProcesses.spawn("missing-child-process-test-executable", [], { env: {} })
  const before = listeners(child)
  await expect(ChildProcesses.waitForLine(child, ready, options)).rejects.toMatchObject({ code: "ENOENT" })
  expect(listeners(child)).toEqual(before)
})

it("refuses an already exited child without waiting for the deadline", async () => {
  const child = launch("process.exit(0)")
  await new Promise<void>((resolve) => child.once("exit", () => resolve()))
  await expect(ChildProcesses.waitForLine(child, ready, options)).rejects.toThrow(
    "child exited before durable frontier with 0"
  )
})

it("reaps a live child and reports its group gone afterwards", async () => {
  const child = launch("setInterval(() => {}, 1000)")
  expect(ChildProcesses.pids()).toEqual([child.pid])
  await ChildProcesses.reap()
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
  expect(ChildProcesses.pids()).toEqual([])
  expect(ChildProcesses.killGroup(child)).toBe(false)
})

it("kills a grandchild along with the child that started it", async () => {
  // The grandchild inherits stdout, so the pipe closes only once both processes are gone. On Windows it is detached
  // to leave the leader's libuv job object, so only a tree kill reaches it. Its own timer bounds a leak in a red run.
  const child = launch(String.raw`
    require("node:child_process").spawn(process.execPath, [
      "-e", "console.log('ready-to-kill'); setTimeout(() => {}, 90000)"
    ], { stdio: ["ignore", "inherit", "inherit"], detached: process.platform === "win32" });
    setInterval(() => {}, 1000);
  `)
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()))
  await ChildProcesses.waitForLine(child, ready, options)
  await ChildProcesses.kill(child)
  await closed
})

it.runIf(process.platform === "darwin")("requires proof a denied group disappeared", async () => {
  const child = launch("process.exit(0)")
  await new Promise<void>((resolve) => child.once("exit", () => resolve()))
  const denied = Object.assign(new Error("denied"), { code: "EPERM" })
  const gone = Object.assign(new Error("gone"), { code: "ESRCH" })
  const deny = () => {
    throw denied
  }
  const kill = vi.spyOn(process, "kill").mockImplementation(deny)
  try {
    // A successful zero-signal probe means the group still exists.
    kill.mockImplementationOnce(deny).mockReturnValueOnce(true)
    await expect(ChildProcesses.kill(child)).rejects.toBe(denied)
    kill.mockClear()
    kill.mockImplementationOnce(deny).mockImplementationOnce(deny).mockImplementationOnce(() => {
      throw gone
    })
    await ChildProcesses.kill(child)
    expect(kill.mock.calls).toEqual([[-child.pid!, "SIGKILL"], [-child.pid!, 0], [-child.pid!, 0]])
  } finally {
    kill.mockRestore()
  }
})

it.runIf(process.platform === "win32")(
  "never signals the pid of an exited child, which Windows may reuse",
  async () => {
    const child = launch("process.exit(0)")
    await new Promise<void>((resolve) => child.once("exit", () => resolve()))
    const bystander = launch("setInterval(() => {}, 1000)")
    // Stands in for reuse: the exited child's pid now names another live process.
    Object.assign(child, { pid: bystander.pid })
    expect(ChildProcesses.killGroup(child)).toBe(false)
    // True only if the bystander was still running.
    expect(ChildProcesses.killGroup(bystander)).toBe(true)
  }
)
