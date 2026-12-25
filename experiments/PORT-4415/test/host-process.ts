/** A host in its own process, so a test can kill it: `bun test/host-process.ts HOST SCRIPT DIRECTORY`. */
import { Effect } from "effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { type HostName, onHost } from "./support.ts"

const [host, script, directory] = process.argv.slice(2) as [HostName, string, string]
await onHost(host, () =>
  Effect.gen(function*() {
    const child = yield* (yield* ChildProcessSpawner).spawn(
      ChildProcess.make("/bin/sh", ["-c", script, "sh", directory], { stdout: "ignore", stderr: "ignore" })
    )
    console.log(`owner ${child.pid}`)
    yield* Effect.never
  }))
