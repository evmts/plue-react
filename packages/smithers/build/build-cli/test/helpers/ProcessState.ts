/**
 * What a process is, for the message of a test that expected it gone: its name, state and parent from
 * `/proc/<pid>/status`, or that the kernel has no entry for it. A zombie (state Z) has ended and waits for its
 * parent or the namespace's first process to reap it; any other state is a process still running.
 */
import { readFileSync } from "node:fs"

export const processSnapshot = (pid: number) => {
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
