/**
 * One side of the bench as its own process, so it can be killed: prints a JSON
 * line when it is ready, then takes one command per line on stdin.
 *
 *   node src/process.ts holder <file> <port>
 *   node src/process.ts caller <file> <design> <url> <courier options JSON>
 */
import { Effect } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import * as Lab from "./lab.ts"
import * as World from "./world.ts"

type Command =
  | { readonly do: "start"; readonly flow: keyof typeof flows; readonly payload: object; readonly id: string }
  | { readonly do: "release"; readonly flow: keyof typeof flows; readonly id: string }
  | { readonly do: "rows" | "stats" }
const flows = { Parent: World.Parent, Gated: World.Gated, Remote: World.Remote, Pair: World.Pair }

const main = Effect.gen(function*() {
  const [role, file, third, url, options] = process.argv.slice(2) as [string, string, string, string, string]
  const say = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)
  const side: World.Side = role === "holder"
    ? yield* World.holder(file, { port: Number(third) })
    : yield* World.caller(file, third as World.Design, url, JSON.parse(options))
  say({ ready: role, port: "port" in side ? side.port : undefined })
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  while (true) {
    const line = yield* Effect.promise(() => lines.next())
    if (line.done) return
    const command = JSON.parse(line.value) as Command
    if (command.do === "start") {
      yield* World.start(side, flows[command.flow], command.payload, command.id)
      say({ ok: true })
    } else if (command.do === "release") {
      yield* World.release(side, flows[command.flow], command.id)
      say({ ok: true })
    } else if (command.do === "rows") say(yield* World.rows(side))
    else {
      globalThis.gc?.()
      const { heapUsed, rss } = process.memoryUsage()
      const cpu = process.cpuUsage()
      const [row] = yield* World.on(side)(Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql<{ n: number }>`SELECT total_changes() AS n`))
      say({ rss, heapUsed, cpuMs: (cpu.user + cpu.system) / 1_000, rowsWritten: row!.n })
    }
  }
})

/** A running side and the one question at a time it answers. */
export interface Remote {
  readonly port: number
  readonly ask: (command: Command) => Promise<any>
  /** SIGKILL: no finalizer runs. */
  readonly kill: () => Promise<void>
}

export const launch = async (...args: ReadonlyArray<string>): Promise<Remote> => {
  const child: ChildProcessWithoutNullStreams = spawn(
    process.execPath,
    ["--expose-gc", "--no-warnings", fileURLToPath(import.meta.url), ...args]
  )
  let errors = ""
  child.stderr.on("data", (chunk) => errors += chunk)
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const read = async () => {
    const line = await lines.next()
    if (line.done) throw new Error(`${args[0]} stopped: ${errors.slice(0, 2_000)}`)
    return JSON.parse(line.value)
  }
  const { port } = await read()
  return {
    port,
    ask: (command) => {
      child.stdin.write(`${JSON.stringify(command)}\n`)
      return read()
    },
    kill: () =>
      new Promise((resolve) => {
        child.on("exit", () => resolve())
        child.kill("SIGKILL")
      })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await Effect.runPromise(main.pipe(Effect.provide(Lab.quiet)))
  process.exit(0)
}
