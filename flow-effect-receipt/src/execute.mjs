// Runs a previewed flow, observes the result and compares it with the receipt.
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { digest, localChanges, settle, snapshot, watchTree } from "./observe.mjs"
import { compare, movedSince } from "./receipt.mjs"

const runner = fileURLToPath(new URL("./runner.mjs", import.meta.url))

export const execute = async (receipt, world, { flowUrl, seedUrl, seed, settleMs = 5000 } = {}) => {
  const moved = movedSince(receipt, world)
  if (moved.length > 0) return { verdict: "stale", moved, effects: [] }

  const before = snapshot(world.root)
  const watcher = watchTree(world.root, before)
  await sleep(20) // the next write must land on a later kernel clock tick than the snapshot
  const marker = randomUUID()
  const job = {
    flowUrl, seedUrl, seed, root: world.root,
    remotes: Object.fromEntries(Object.entries(world.remotes).map(([name, remote]) => [name, remote.url]))
  }
  const child = spawn(process.execPath, [runner], {
    cwd: join(world.root, "workspace"),
    stdio: "ignore",
    env: {
      PATH: process.env.PATH,
      HOME: join(world.root, "home"),
      TMPDIR: join(world.root, "tmp"),
      FLOW_PILOT_RUN: marker,
      FLOW_PILOT_JOB: JSON.stringify(job)
    }
  })
  const code = await new Promise((resolve, reject) => child.on("error", reject).on("close", resolve))
  const late = await settle(marker, settleMs)
  const watched = await watcher.stop()
  const after = snapshot(world.root)

  const remote = Object.values(world.remotes).flatMap(({ journal }) =>
    journal.map(({ content, ...entry }) => ({ ...entry, ...(content === undefined ? {} : { digest: digest(content) }) })))
  const effects = [...localChanges(before, after, watched.touched), ...remote]
  const problems = [...before.problems, ...after.problems, ...watched.problems, ...late]
  return { ...compare(receipt, { effects, problems, failed: code !== 0 }), effects, exitCode: code }
}
