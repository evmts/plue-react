/** Read-only Linux process data, from a live mount or a captured tree.
 * @since 1.0.0
 */

import { readdirSync, readFileSync, readlinkSync } from "node:fs"
import * as Fs from "node:fs/promises"
import type { Left } from "../JobKeeper.ts"

const textOf = (path: string, encoding: BufferEncoding = "latin1"): string | undefined => {
  try {
    return readFileSync(path, encoding)
  } catch {
    return undefined
  }
}

const entriesOf = (path: string): ReadonlyArray<string> => {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

/**
 * Bind process queries to one procfs tree. No operation sends signals.
 * @category constructors
 * @since 1.0.0
 */
export const procfs = (procRoot: string) => {
  const cwds = async (pids: ReadonlyArray<number>) => {
    const found = new Map<number, string>()
    for (const pid of pids) {
      const cwd = await Fs.readlink(`${procRoot}/${pid}/cwd`).catch(() => undefined)
      if (cwd !== undefined) found.set(pid, cwd)
    }
    return found
  }

  const running = (pid: number): boolean => {
    // A process holds its files, a listening socket among them, until its last thread has ended: its first thread
    // can be a zombie while another still runs.
    const tasks = `${procRoot}/${pid}/task`
    return entriesOf(tasks).some((thread) => {
      const stat = textOf(`${tasks}/${thread}/stat`)
      const state = stat?.slice(stat.lastIndexOf(")") + 2)[0]
      return state !== undefined && state !== "Z" && state !== "X"
    })
  }

  const childrenOf = (pid: number): ReadonlyArray<number> => {
    try {
      return readFileSync(`${procRoot}/${pid}/task/${pid}/children`, "utf8").split(" ").filter((each) =>
        each.trim() !== ""
      )
        .map(Number)
    } catch {
      return []
    }
  }

  const namespaceOf = (pid: number): string | undefined => {
    try {
      return readlinkSync(`${procRoot}/${pid}/ns/pid`)
    } catch {
      return undefined
    }
  }

  const commandLineOf = (pid: number): string =>
    (textOf(`${procRoot}/${pid}/cmdline`, "utf8") ?? "").split("\0").filter((word) => word !== "").join(" ").slice(
      0,
      200
    )

  const stillIn = (
    first: ReadonlyArray<number>,
    spaceOf = namespaceOf
  ): ReadonlyArray<Left> => {
    const own = spaceOf(process.pid)
    if (own === undefined) return []
    const spaces = new Set(first.map(spaceOf).filter((space) => space !== undefined && space !== own))
    const pids = first.filter((pid) => spaceOf(pid) === own)
    if (spaces.size > 0) {
      for (const entry of entriesOf(procRoot)) {
        if (/^[0-9]+$/.test(entry) && spaces.has(spaceOf(Number(entry)))) pids.push(Number(entry))
      }
    }
    return pids.map((pid) => ({ pid, command: commandLineOf(pid) }))
  }

  return { cwds, running, childrenOf, commandLineOf, stillIn }
}
