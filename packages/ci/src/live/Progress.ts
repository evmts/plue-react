/**
 * Progress is advisory. Only the final receipt can verify a run.
 * @since 1.0.0
 */

import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream, lstatSync, readlinkSync } from "node:fs"
import { join } from "node:path"

/**
 * Git status alone misses a second edit to an already modified file.
 * Read changed files only, in bounded chunks, without following symlinks.
 * @category verification
 * @since 1.0.0
 */
export async function fingerprint(root: string, status: string): Promise<string> {
  const hash = createHash("sha256").update(status)
  for (const entry of status.split("\0")) {
    if (!entry) continue
    const path = join(root, entry.slice(3))
    const info = lstatSync(path, { throwIfNoEntry: false })
    hash.update("\0" + (info?.mode ?? "absent") + "\0")
    if (info?.isSymbolicLink()) hash.update(readlinkSync(path, "buffer"))
    else if (info?.isFile()) {
      const file = createHash("sha256")
      for await (const chunk of createReadStream(path)) file.update(chunk)
      hash.update(file.digest())
    }
  }
  return hash.digest("hex")
}

/**
 * Drain both pipes continuously, including very noisy jobs. Recognize only
 * the bounded prefix of the build reporter's plain status line. No command
 * output, error body, or partial JSON goes to the caller.
 * @category execution
 * @since 1.0.0
 */
export function monitor(
  exe: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: NodeJS.ProcessEnv,
  notify: (label: string) => void
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    let sent = false
    for (const pipe of [child.stdout, child.stderr]) {
      let prefix = ""
      pipe.setEncoding("utf8")
      pipe.on("data", (chunk: string) => {
        if (sent) return
        for (const part of chunk.split(/(?<=\n)/)) {
          prefix += part.slice(0, 512 - prefix.length)
          const match = /^(\/\/[\w./-]*:[\w.+/-]+) {2}failed {2}\d+(?:\.\d+)?m?s(?:\s|$)/.exec(prefix)
          if (match) {
            sent = true
            notify(match[1]!)
            return
          }
          if (part.endsWith("\n")) prefix = ""
        }
      })
    }
    child.once("error", reject)
    child.once("close", (code) => {
      if (code === 0 || code === 1) resolve(code)
      else reject(new Error("Check process stopped before verification. Confirm the workspace and worker settings."))
    })
  })
}
