/** Native cancellation converges the actual CLI's separate durable stores. */
import * as ScriptedJudge from "@smthrs/agent/ScriptedJudge"
import { Control } from "@smthrs/control"
import { Ownership } from "@smthrs/run-store"
import { Duration, Effect } from "effect"
import { type ChildProcess, spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest"
import * as NodeControl from "../src/NodeControl.ts"
import { commitCancelBeforeCleanup } from "./fixtures/cancel-before-cleanup.ts"
import { settleNativeCancellation } from "./fixtures/settle-native-cancellation.ts"
import { childEnvironment } from "./support/node-child.ts"

const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url))
const preload = fileURLToPath(new URL("./fixtures/scripted-native-host.ts", import.meta.url))
const nodeModules = fileURLToPath(new URL("../node_modules", import.meta.url))
const source = `import { Action, Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, FileSystem, Schema } from "effect"
const Hold = Action.make("hold/Wait", { payload: { marker: Schema.String }, success: Schema.String, error: Schema.Unknown, implementationVersion: "3412/cli/v1", nondeterministic: true, tier: "irreversible" })
export const layer = Hold.toLayer(({ marker }) => Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFileString(marker, String(process.pid) + "\\n", { flag: "a" })
  return yield* Effect.never
}), { implementationVersion: "3412/cli/v1" })
export default Flow.make("hold", {
  description: "Wait for cancellation.",
  capabilities: ["fs:write:**"],
  effects: { reads: [], writes: ["**"], mode: "expected", onConflict: "serialize", tier: "irreversible" },
  payload: { marker: Schema.String }, success: Schema.String, error: Schema.Unknown,
  body: Node.capture({}, ({ marker }) => Hold.call({ marker }))
})`

type Result = { code: number | null; stdout: string; stderr: string }
const command = (root: string, args: ReadonlyArray<string>) => {
  const environment = { ...process.env }
  delete environment.SMITHERS_POSTGRES_TEST_BIN
  delete environment.SMITHERS_TEST_PG_URL
  const child = spawn(
    process.execPath,
    ["--no-warnings", "--import", preload, bin, ...args, "--root", root, "--json"],
    {
      cwd: root,
      env: childEnvironment({
        ...environment,
        SMITHERS_REMOTE: "",
        SMITHERS_BACKEND: "sqlite",
        XDG_CONFIG_HOME: join(root, "config")
      })
    }
  )
  const finished = new Promise<Result>((resolve, reject) => {
    let stdout = "", stderr = ""
    child.stdout.on("data", (chunk) => stdout += chunk)
    child.stderr.on("data", (chunk) => stderr += chunk)
    child.once("error", reject)
    child.once("close", (code) => resolve({ code, stdout, stderr }))
  })
  return { child, finished }
}
const rows = (root: string, kind: "control" | "engine") => {
  const db = new DatabaseSync(join(root, ".flows", `${kind}.db`), { readOnly: true, timeout: 1_000 })
  try {
    return db.prepare(
      "SELECT run_id, status, state_json, heartbeat_at_ms, cancel_requested_at_ms FROM (SELECT * FROM flows_runs WHERE COALESCE(json_extract(state_json, '$.flowName'), '') NOT IN ('smithers/health/Discovery', 'smithers/memory/TtlGc') AND COALESCE(json_extract(state_json, '$.flowName'), '') NOT LIKE 'smithers/health/Discovery/%') ORDER BY run_id"
    ).all() as Array<{
      run_id: string
      status: string
      state_json: string
      heartbeat_at_ms: number | null
      cancel_requested_at_ms: number | null
    }>
  } finally {
    db.close()
  }
}
const until = async <A>(read: () => A | undefined, timeoutMs = 10_000, starting?: ChildProcess): Promise<A> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    // The hold action cannot complete on its own. Once the host has exited
    // there is no reason to wait out the remaining startup budget.
    const exit = starting?.exitCode ?? starting?.signalCode
    if (exit != null) throw new Error(`Host exited before startup (${exit})`)
    const result = read()
    if (result !== undefined) return result
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error("Native cancellation did not converge")
}

describe("native CLI cancellation", { timeout: 120_000 }, () => {
  beforeEach(() => vi.stubEnv("SMITHERS_BACKEND", "sqlite"))
  afterEach(() => vi.unstubAllEnvs())
  it("reports an exited host instead of waiting for its startup marker", async () => {
    const child = spawn(process.execPath, ["-e", "process.exit(23)"], { env: childEnvironment() })
    await once(child, "close")
    await expect(until(() => undefined, 500, child)).rejects.toThrow("Host exited before startup (23)")
  })
  it.each(["driving", "external", "released", "released committed request"] as const)(
    "converges after a %s cancellation",
    async (mode) => {
      const started = performance.now()
      const progress: Array<[string, number]> = []
      const mark = (stage: string) => {
        progress.push([stage, Math.round(performance.now() - started)])
      }
      // A test deadline can fire before finally runs. Attach fixed stage names
      // and elapsed times to the failure itself, without querying a busy store.
      onTestFailed(({ task }) => {
        const detail = "Native cancellation stages (ms) " + JSON.stringify({ mode, progress })
        for (const error of task.result?.errors ?? []) error.message += "\n" + detail
        console.error(detail)
      })
      mark("prepare")
      const root = await realpath(await mkdtemp(join(tmpdir(), "smithers-native-cancel-")))
      let runner: ReturnType<typeof command> | undefined
      let qualified = false
      let heartbeatAtRelease: number | undefined
      try {
        await mkdir(join(root, ".smithers", "flows", "hold"), { recursive: true })
        await symlink(nodeModules, join(root, "node_modules"), "dir")
        await writeFile(join(root, ".smithers", "flows", "hold", "flow.ts"), source)
        const marker = join(root, "executing")
        mark("start host")
        runner = command(root, ["flow", "start", "hold", "--data", JSON.stringify({ marker }), "--wait"])
        const runId = await until(
          () => {
            if (!existsSync(marker)) return undefined
            const control = rows(root, "control")[0]
            return control?.status === "running" ? control.run_id : undefined
          },
          60_000,
          runner.child
        )
        expect(rows(root, "engine").some((row) => row.status === "running")).toBe(true)
        const entered = readFileSync(marker, "utf8")
        if (mode.startsWith("released")) {
          mark("release host")
          runner.child.kill("SIGTERM")
          const released = await runner.finished
          expect(released.code, released.stdout + released.stderr).toBe(143)
          expect(rows(root, "engine").every((row) => row.status === "suspended")).toBe(true)
          expect(() => process.kill(runner!.child.pid!, 0)).toThrow()
          heartbeatAtRelease = rows(root, "control")[0]!.heartbeat_at_ms!
          if (mode === "released committed request") {
            // The exited host's control lease is still fresh; its gone pid
            // lets the cancel take the run over without waiting it out.
            mark("commit cancellation")
            await commitCancelBeforeCleanup(root, runId, mark)
            expect(rows(root, "control")[0]?.status).toBe("cancelled")
            expect(rows(root, "engine").every((row) => row.status === "suspended")).toBe(true)
            expect(rows(root, "engine").find((row) => row.run_id === runId)?.cancel_requested_at_ms).not.toBeNull()
          }
        }
        if (mode === "driving") {
          mark("cancel in process")
          await Effect.runPromise(
            Effect.gen(function*() {
              const control = yield* Control.Control
              yield* control.cancel({ runId, idempotencyKey: "driving-cancel" })
            }).pipe(
              Effect.provide(NodeControl.layer({ root, startsRuns: true, evaluator: ScriptedJudge.layer })),
              Effect.scoped
            )
          )
        } else {
          mark("cancel via CLI")
          const cancelled = await command(root, ["runs", "cancel", runId]).finished
          // The receipt controls the exit (RC4 #3071, retained by a17c0ca10679).
          // A live external cancellation can settle before its caller returns,
          // so it can legitimately answer Terminal rather than Accepted.
          const receipt = JSON.parse(cancelled.stdout)
          expect(["Accepted", "Terminal"]).toContain(receipt._tag)
          expect(cancelled.code, cancelled.stdout + cancelled.stderr).toBe(receipt._tag === "Terminal" ? 130 : 0)
          if (receipt._tag === "Terminal") expect(receipt.status).toBe("cancelled")
          if (mode.startsWith("released")) expect(receipt).toMatchObject({ _tag: "Terminal", status: "cancelled" })
          expect(cancelled.stderr).toBe("")
          if (mode === "released") {
            // The exited host's control lease is still fresh, but its pid is
            // gone from this host, which the cancel's own probe proves. The
            // first public cancel takes the run over and settles it (#3897).
            expect(Date.now()).toBeLessThan(
              heartbeatAtRelease! + Duration.toMillis(Ownership.heartbeatStaleAfter)
            )
            expect(JSON.parse(cancelled.stdout)).toMatchObject({ _tag: "Terminal", status: "cancelled" })
          }
          if (mode.startsWith("released")) {
            process.stdout.write(
              JSON.stringify({
                mode,
                receipt: JSON.parse(cancelled.stdout),
                control: rows(root, "control"),
                native: rows(root, "engine")
              }) + "\n"
            )
          }
        }
        mark("observe cancelled control")
        await until(() => rows(root, "control")[0]?.status === "cancelled" ? true : undefined)
        mark("wait for host exit")
        const exit = await runner.finished
        expect(exit.code, exit.stdout + exit.stderr).toBe(mode.startsWith("released") ? 143 : 130)
        const control = rows(root, "control")
        expect(control).toHaveLength(1)
        expect(control[0]?.status).toBe("cancelled")
        expect(JSON.parse(control[0]!.state_json).status).toBe("cancelled")
        if (mode.startsWith("released")) {
          // ba5cfef17811 leaves observing cancellation cleanup to a driving host.
          expect(rows(root, "engine").find((row) => row.run_id === runId)?.cancel_requested_at_ms).toEqual(
            expect.any(Number)
          )
          mark("settle native cancellation")
          await settleNativeCancellation(root, () => rows(root, "engine").every((row) => row.status === "cancelled"))
        }
        const engine = rows(root, "engine")
        expect(engine.length).toBeGreaterThanOrEqual(2)
        expect(engine.every((row) => row.status === "cancelled")).toBe(true)
        expect(readFileSync(marker, "utf8")).toBe(entered)
        mark("status")
        const shown = await command(root, ["status", runId]).finished
        expect(shown.code, shown.stdout + shown.stderr).toBe(0)
        expect(JSON.parse(shown.stdout)).toMatchObject({
          _tag: "runs",
          items: [{ runId, status: "cancelled" }]
        })
        expect(JSON.parse(shown.stdout).items).toHaveLength(1)
        mark("ps")
        const listed = await command(root, ["ps"]).finished
        expect(listed.code, listed.stdout + listed.stderr).toBe(0)
        expect(JSON.parse(listed.stdout).items).toMatchObject([{ runId, status: "cancelled" }])
        mark("replay cancel")
        const replay = await command(root, ["runs", "cancel", runId]).finished
        // The stable request can replay Accepted; the durable state stays terminal.
        // Its exit follows the receipt it replays, like any cancel: a Terminal
        // cancelled receipt is an interruption (130), an Accepted one is 0 (#3071 RC4).
        const replayed = JSON.parse(replay.stdout)
        expect(replay.code, replay.stdout + replay.stderr).toBe(replayed._tag === "Terminal" ? 130 : 0)
        if (replayed._tag === "Terminal") expect(replayed.status).toBe("cancelled")
        expect(replayed.runId).toBe(runId)
        expect(rows(root, "control")).toEqual(control)
        expect(rows(root, "engine")).toEqual(engine)
        expect(readFileSync(marker, "utf8")).toBe(entered)
        expect(() => process.kill(runner!.child.pid!, 0)).toThrow()
        qualified = true
      } finally {
        mark("cleanup")
        runner?.child.kill("SIGKILL")
        const last = await runner?.finished
        if (!qualified) process.stdout.write(JSON.stringify({ mode, phase: "failed host", last }) + "\n")
        await rm(root, { recursive: true, force: true })
      }
    }
  )
})
