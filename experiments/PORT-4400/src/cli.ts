/**
 * Command line for the store timeline. `follow` is also the process
 * `StoreTimeline.layer` starts: it answers `sync <id>` lines on stdin once
 * everything committed before the line arrived is on the archive's disk.
 */
import { existsSync } from "node:fs"
import { Follower } from "./Follower.ts"
import { Timeline } from "./Timeline.ts"

const usage = `usage: node src/cli.ts <command>
  follow <database> <archive> [poll-ms]     archive every commit until stopped
  log <archive>                             list commits, newest first
  query <archive> <moment> <sql>            read the store as it was
  restore <archive> <moment> <file>         write that state to a new file
  backup <archive> <moment> <directory>     write it as a DisasterRecovery backup
  verify <archive>                          rebuild the newest state from every record
A moment is a commit number, an ISO time, latest, or before-schema-change.`

const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)

const follow = (database: string, directory: string, pollMillis: number) => {
  const follower = new Follower({ database, directory })
  print({ ready: follower.poll(), gaps: follower.counters.gaps })
  const tick = () => {
    follower.poll()
    follower.maintain()
  }
  const timer = setInterval(tick, pollMillis)
  const stop = () => {
    clearInterval(timer)
    follower.close()
    print({ stopped: follower.archive.head!.seq, ...follower.counters })
    process.exit(0)
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
  let pending = ""
  process.stdin.on("data", (chunk: Buffer) => {
    const lines = (pending + chunk.toString("utf8")).split("\n")
    pending = lines.pop()!
    const waiting = lines.filter((line) => line.startsWith("sync ")).map((line) => Number(line.slice(5)))
    if (waiting.length === 0) return
    const seq = follower.poll()
    print({ synced: waiting, seq })
  })
  // The host that started this process is gone, so its writes are too.
  if (!process.stdin.isTTY) process.stdin.on("end", stop)
}

const main = ([command, first, second, third]: ReadonlyArray<string>) => {
  if (command === "follow" && first !== undefined && second !== undefined && existsSync(first)) {
    return follow(first, second, Number(third ?? 10))
  }
  if (first === undefined) throw new Error(usage)
  const timeline = new Timeline(first)
  if (command === "log") {
    for (const commit of timeline.commits.toReversed()) {
      const notes = [commit.schema ? "schema change" : "", commit.gap ? "gap: commits before this one were not followed" : ""]
      print([commit.seq, new Date(commit.at).toISOString(), `${commit.changedPages} pages`, `${commit.bytes} bytes`,
        ...notes.filter((note) => note !== "")].join("  "))
    }
  } else if (command === "query" && second !== undefined && third !== undefined) {
    const view = timeline.open(second)
    try {
      for (const row of view.database.prepare(third).all()) print(row)
    } finally {
      view.close()
    }
  } else if (command === "restore" && second !== undefined && third !== undefined) {
    print(timeline.restore(second, third))
  } else if (command === "backup" && second !== undefined && third !== undefined) {
    print(timeline.backup(second, third))
  } else if (command === "verify") {
    const head = timeline.archive.head!.seq
    timeline.archive.materialize(head).close()
    print({ verified: head, commits: timeline.commits.length, bases: timeline.archive.bases.length })
  } else throw new Error(usage)
}

try {
  main(process.argv.slice(2))
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
