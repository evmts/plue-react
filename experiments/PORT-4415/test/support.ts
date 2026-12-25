import * as ProcessLedger from "@smthrs/kernel/ProcessLedger"
import { BunHost } from "@smthrs/platform-bun"
import { Effect, Layer, Logger, type Scope } from "effect"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as OneFileHost from "../src/OneFileHost.ts"

/** `today` is the published package, not a model of it. */
export const hosts = { today: BunHost.layerContained, native: OneFileHost.layerContained } as const
export type HostName = keyof typeof hosts

/** Fresh directories are kept: nothing in this experiment deletes files. */
export const fresh = (label: string): string => {
  const base = join(process.env.FLOW_TEST_DIR ?? tmpdir(), "flow-experiment")
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${label}-`))
}

export const onHost = <A, E>(
  host: HostName,
  body: (ledger: ProcessLedger.Service) => Effect.Effect<A, E, ChildProcessSpawner | Scope.Scope>,
  graceMs = 300
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function*() {
      const ledger = yield* ProcessLedger.makeMemory({ hostId: `test-${host}`, ownerPid: process.pid })
      return yield* body(ledger).pipe(
        Effect.scoped,
        Effect.provide(hosts[host]({ graceMs }).pipe(Layer.provide(Layer.succeed(ProcessLedger.ProcessLedger)(ledger))))
      )
    }).pipe(Effect.provide(Logger.layer([])))
  )

/** Alive and not a zombie. */
export const alive = (pid: number): boolean => {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8")
    return !["Z", "X"].includes(text.slice(text.lastIndexOf(")") + 2)[0]!)
  } catch {
    return false
  }
}

export const childrenOf = (pid: number): ReadonlyArray<number> => {
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(" ").filter(Boolean).map(Number)
  } catch {
    return []
  }
}

export const until = async <A>(read: () => A | undefined | false, budgetMs = 10_000): Promise<A> => {
  const deadline = Date.now() + budgetMs
  for (;;) {
    const value = read()
    if (value !== undefined && value !== false) return value as A
    if (Date.now() > deadline) throw new Error("the condition was not met in time")
    await Bun.sleep(5)
  }
}

export const pidIn = (path: string): Promise<number> =>
  until(() => {
    try {
      return Number(readFileSync(path, "utf8")) || undefined
    } catch {
      return undefined
    }
  })
