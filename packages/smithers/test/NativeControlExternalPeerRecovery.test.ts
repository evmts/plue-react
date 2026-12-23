import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { childEnvironment } from "./support/node-child.ts"

const execute = promisify(execFile)
const fixture = fileURLToPath(new URL("./fixtures/external-peer-scenario.ts", import.meta.url))
// Each scenario owns its directory, database, processes and real lease clock.
// Overlap two waits at a time. Separate sequential suites prevent Vitest from
// launching all eight host trees together with the other CLI workers.
const pair = (name: string, scenarios: ReadonlyArray<readonly [string, string]>) => {
  describe(name, () => {
    for (const [mode, behavior] of scenarios) {
      const timeout = mode === "recover-released" || mode === "recover-running" ? 300_000 : 180_000
      it.concurrent(`public native flow ${behavior}`, async () => {
        const { stdout, stderr } = await execute(process.execPath, [
          "--experimental-strip-types",
          fixture,
          mode,
          String(Date.now() + timeout - 10_000)
        ], {
          env: childEnvironment(),
          timeout,
          maxBuffer: 1024 * 1024
        })
        process.stdout.write(stdout)
        process.stdout.write(stderr)
        const receipt = stdout.trim().split("\n").findLast((line) => line.startsWith("{\"mode\":"))
        expect(receipt).toBeDefined()
        expect(JSON.parse(receipt!)).toEqual({ mode, passed: true })
      }, timeout + 5_000)
    }
  })
}

pair("lease observations", [
  ["observe", "keeps one external worker through peer registration and observation"],
  ["stall", "reconfirms a live owner after a 25-second stall without restarting external work"]
])

pair("worker termination", [
  ["cancel", "cancels the external worker from another host"],
  ["stolen", "stops external work when a cross-host peer steals the paused owner’s lease"]
])

pair("owner exit", [
  ["recover", "recovers a genuinely dead owner and settles the parent"],
  ["recover-released", "recovers a gracefully released worker after the owner exits"]
])

pair("running and detached work", [
  ["recover-running", "releases a still-running root on graceful shutdown for peer recovery"],
  ["detached-stall", "reconfirms a detached worker of a completed root after a 25-second stall"]
])
