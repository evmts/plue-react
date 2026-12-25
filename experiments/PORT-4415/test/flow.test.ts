/** The user's whole job from source: a durable run with contained, confined steps, and jj over the same owner. */
import { Jj } from "@smthrs/jj"
import * as ProcessLedger from "@smthrs/kernel/ProcessLedger"
import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as OneFileHost from "../src/OneFileHost.ts"
import { fresh } from "./support.ts"

const app = join(import.meta.dir, "../demo/app.ts")
const drive = async (verb: string, directory: string) => {
  const child = Bun.spawn([process.execPath, app, verb, directory], {
    env: { ...process.env, FLOW_HOST: "native" },
    stdout: "pipe",
    stderr: "inherit"
  })
  const line = (await new Response(child.stdout).text()).trim().split("\n").at(-1)!
  return { code: await child.exited, ...JSON.parse(line) }
}

test("a run parks, survives its process, and finishes without repeating a step", async () => {
  const directory = realpathSync(fresh("flow"))
  expect(await drive("start", directory)).toMatchObject({ code: 0, status: "suspended", executions: ["build"] })
  expect(await drive("status", directory)).toMatchObject({ status: "suspended", executions: ["build"] })
  expect(await drive("approve", directory)).toMatchObject({
    code: 0,
    status: "completed",
    result: "build done | approved by a person | publish done",
    executions: ["build", "publish"]
  })
  expect(await drive("start", directory)).toMatchObject({ status: "completed", executions: ["build", "publish"] })
}, 120_000)

test("jj runs under the same owner and is retired", async () => {
  const directory = realpathSync(fresh("jj"))
  const bin = join(directory, "bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "jj"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "jj 0.39.0"; else pwd; fi\n`, { mode: 0o700 })
  const previous = process.env.PATH
  process.env.PATH = `${bin}:${previous}`
  try {
    const recorded: Array<string> = []
    const [status, live] = await Effect.runPromise(Effect.gen(function*() {
      const ledger = yield* ProcessLedger.makeMemory({ hostId: "jj", ownerPid: process.pid })
      const watched = { ...ledger, record: (row: Parameters<typeof ledger.record>[0]) => Effect.tap(ledger.record(row), (kept) => Effect.sync(() => recorded.push(kept.commandDigest))) }
      const out = yield* Effect.flatMap(Jj, (jj) => jj.status()).pipe(
        Effect.provide(OneFileHost.layerContainedAt(directory).pipe(Layer.provide(Layer.succeed(ProcessLedger.ProcessLedger)(watched)))),
        Effect.scoped
      )
      return [out, yield* ledger.live] as const
    }))
    expect(status.trim()).toBe(directory)
    expect(recorded.length).toBeGreaterThan(0)
    expect(live).toEqual([])
  } finally {
    process.env.PATH = previous
  }
}, 60_000)
