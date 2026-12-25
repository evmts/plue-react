/**
 * What a process is, for the message of a test that expected it gone: its name, state and parent from
 * `/proc/<pid>/status`, or that the kernel has no entry for it. A zombie (state Z) has ended and waits for its
 * parent or the namespace's first process to reap it; any other state is a process still running.
 */
import { readFileSync } from "node:fs"
import { setTimeout as delay } from "node:timers/promises"
import { expect } from "vitest"

const processSnapshot = (pid: number) => {
  let status: string
  try {
    status = readFileSync(`/proc/${pid}/status`, "utf8")
  } catch {
    return undefined
  }
  const field = (name: string): string => new RegExp(`^${name}:\\s*(.*)$`, "m").exec(status)?.[1] ?? "?"
  const state = field("State")
  return {
    zombie: /^Z(?:\s|$)/.test(state),
    detail: `pid ${pid}: ${field("Name")}, state ${state}, parent ${field("PPid")}`
  }
}

export const processState = (pid: number): string => processSnapshot(pid)?.detail ?? `pid ${pid}: no /proc entry`

export const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ESRCH") throw cause
    return false
  }
}

// A dead orphan can still answer signal 0 until PID 1 reaps it. At the
// handoff, require proof of exit. Never give a live process time to stop.
export const expectExited = (pid: number) => {
  if (!alive(pid)) return
  const snapshot = processSnapshot(pid)
  if (snapshot === undefined) {
    // The process may have disappeared between the signal and /proc reads.
    expect(alive(pid), `pid ${pid}: cannot verify exit`).toBe(false)
    return
  }
  expect(snapshot.zombie, snapshot.detail).toBe(true)
}

export const expectReaped = async (...children: Array<number>) => {
  const deadline = performance.now() + 1_000
  while (children.some(alive) && performance.now() < deadline) {
    for (const pid of children) expectExited(pid)
    await delay(10)
  }
  for (const pid of children) expect(alive(pid), processState(pid)).toBe(false)
}
