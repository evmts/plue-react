/** An approved, self-contained module executes its measured closure in a real CLI host. */
import { Redaction } from "@smthrs/journal"
import { execFile, spawn } from "node:child_process"
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { childEnvironment } from "./support/node-child.ts"

const run = promisify(execFile)
const bin = fileURLToPath(new URL("../src/bin.ts", import.meta.url))
const preload = fileURLToPath(new URL("./fixtures/scripted-native-host.ts", import.meta.url))
const exitObserver = fileURLToPath(new URL("./fixtures/cli-exit-observer.ts", import.meta.url))
const fixture = fileURLToPath(new URL("./fixtures/module-snapshot/flows", import.meta.url))
const nodeModules = fileURLToPath(new URL("../node_modules", import.meta.url))

type Result = {
  readonly stdout: string
  readonly stderr: string
  readonly code: number
  readonly elapsedMs?: number
  readonly killed?: boolean | undefined
  readonly signal?: string | null | undefined
  readonly exit?: ReadonlyArray<unknown>
}
type Command = (args: ReadonlyArray<string>) => Promise<Result>
const document = (result: Result): { code?: string } => {
  try {
    return JSON.parse(result.stdout)
  } catch (cause) {
    throw new Error(
      `CLI response was not JSON: ${
        JSON.stringify({
          code: result.code,
          elapsedMs: result.elapsedMs,
          killed: result.killed,
          signal: result.signal,
          exit: result.exit,
          stdout: Redaction.redactDiagnostic(result.stdout),
          stderr: Redaction.redactDiagnostic(result.stderr)
        })
      }`,
      { cause }
    )
  }
}
const withHost = async (test: (root: string, command: Command) => Promise<void>) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "smithers-cli-module-snapshot-")))
  try {
    await cp(fixture, join(root, ".smithers", "flows"), { recursive: true })
    await mkdir(join(root, ".flows"))
    await symlink(nodeModules, join(root, "node_modules"), "dir")
    const command: Command = async (args) => {
      const exitDirectory = join(root, ".flows", "test-cli-exit")
      const started = Date.now()
      const running = run(process.execPath, [
        "--no-warnings",
        ...(process.env.SMITHERS_TEST_CLI_EXIT_TRACE === "1" ? ["--trace-exit"] : []),
        "--import",
        exitObserver,
        "--import",
        preload,
        bin,
        ...args
      ], {
        cwd: root,
        env: {
          ...childEnvironment(),
          XDG_CONFIG_HOME: join(root, "config"),
          AI_GATEWAY_API_KEY: "",
          SMITHERS_REMOTE: "",
          NODE_OPTIONS: "",
          SMITHERS_TEST_CLI_EXIT_DIR: exitDirectory,
          ...(process.env.SMITHERS_TEST_CLI_EXIT_TRACE === "1" ? { VIBELANG_REGISTER_DEBUG: "1" } : {})
        },
        timeout: 120_000,
        maxBuffer: 4 * 1024 * 1024
      })
      const result = await running.then(({ stdout, stderr }) => ({ stdout, stderr, code: 0 })).catch(
        (cause: unknown) => {
          const failure = cause as {
            code?: unknown
            stdout?: string
            stderr?: string
            killed?: boolean
            signal?: string | null
          }
          if (typeof failure.code !== "number") throw cause
          return {
            stdout: failure.stdout ?? "",
            stderr: failure.stderr ?? "",
            code: failure.code,
            killed: failure.killed,
            signal: failure.signal,
            elapsedMs: Date.now() - started
          }
        }
      )
      if (result.code === 0 || result.stdout !== "") {
        if (process.env.SMITHERS_TEST_CLI_EXIT_TRACE === "1") {
          const stages = await readFile(join(exitDirectory, `${running.child.pid}.jsonl`), "utf8")
            .then(
              (text) =>
                text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) =>
                  "elapsedMs" in row
                ),
              () => []
            )
          console.error(
            "Snapshot CLI command progress",
            JSON.stringify({ command: args.slice(0, 2), code: result.code, elapsedMs: Date.now() - started, stages })
          )
        }
        return result
      }
      const exit = await readFile(join(exitDirectory, `${running.child.pid}.jsonl`), "utf8")
        .then((text) => text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)), () => [])
      const pending = new Map<string, { stage: string; elapsedMs: number; threadId: number }>()
      const slow: Array<{ stage: string; durationMs: number; threadId: number }> = []
      for (const event of exit) {
        if (typeof event.spanId !== "string") continue
        if (event.stage.endsWith(".entered")) pending.set(event.spanId, event)
        else {
          const began = pending.get(event.spanId)
          if (began !== undefined && event.elapsedMs - began.elapsedMs >= 10_000) {
            slow.push({ stage: began.stage, durationMs: event.elapsedMs - began.elapsedMs, threadId: began.threadId })
          }
          pending.delete(event.spanId)
        }
      }
      return {
        ...result,
        exit: [...exit.filter((event) => event.spanId === undefined), {
          stage: "span summary",
          pending: [...pending.values()],
          slow
        }]
      }
    }
    await test(root, command)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const controlRows = (root: string) => {
  const database = new DatabaseSync(join(root, ".flows", "control.db"), { readOnly: true })
  try {
    return database.prepare(
      "SELECT runs.run_id, runs.status, runs.state_json FROM control_runs AS indexed JOIN flows_runs AS runs ON indexed.run_id = runs.run_id ORDER BY runs.run_id"
    ).all()
  } finally {
    database.close()
  }
}

describe("the approved module source snapshot", () => {
  it("reports the child exit when a failed resume returns no JSON", () => {
    const failed = { code: 1, stdout: "", stderr: "", exit: [{ stage: "beforeExit" }] }
    expect(() => document(failed)).toThrow(/CLI response was not JSON: .*"code":1.*beforeExit/)
  })

  it.each([
    { edit: false, early: false, concurrent: false },
    { edit: true, early: false, concurrent: false },
    { edit: false, early: true, concurrent: false },
    { edit: false, early: true, concurrent: true }
  ])(
    "retains entry, helper, and implementation-layer bytes ($edit/$early/$concurrent)",
    async ({ edit, early, concurrent }) => {
      await withHost(async (root, command) => {
        const started = await command([
          "flow",
          "start",
          "snapshot",
          "--data",
          JSON.stringify({ root, edit, early, concurrent, park: false }),
          "--wait",
          "--json"
        ])
        expect(started, JSON.stringify(started)).toMatchObject({ code: 0 })
        expect(started.stderr).not.toContain("body_unavailable")
        expect(await readFile(join(root, "root-started"), "utf8")).toBe("approved-root")
        for (const index of [1, 2, 3]) {
          expect(await readFile(join(root, `observed-${index}`), "utf8"))
            .toBe(`approved-entry/approved-helper/approved-layer/${index}`)
        }
        for (const file of ["flow.ts", "helper.ts", "layer.ts"]) {
          expect(await readFile(join(root, ".smithers", "flows", "snapshot", file), "utf8"))
            .toContain(edit || early ? "unapproved-" : "approved-")
        }
        const listed = JSON.parse((await command(["runs", "list", "--flow", "snapshot", "--json"])).stdout) as {
          items: ReadonlyArray<{ runId: string; status: string }>
        }
        expect(listed.items).toHaveLength(1)
        expect(listed.items[0]!.status).toBe("completed")
        expect(controlRows(root)).toEqual([{
          run_id: listed.items[0]!.runId,
          status: "completed",
          state_json: expect.any(String)
        }])
        const logs = await command(["runs", "logs", listed.items[0]!.runId, "--format", "jsonl"])
        expect(logs.stdout).toContain("control.run.completed")
        expect(logs.stdout).not.toContain("control.run.failed")
        expect(logs.stdout).not.toContain("unapproved-entry/unapproved-helper/unapproved-layer")
      })
    },
    240_000
  )

  it("starts edited helper code while an older snapshot is parked", async () => {
    await withHost(async (root, command) => {
      const directory = join(root, ".smithers", "flows", "probe")
      await mkdir(directory, { recursive: true })
      await mkdir(join(root, ".smithers", "lib"))
      await writeFile(
        join(directory, "flow.ts"),
        `
import { Action, DurableDeferred, Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Schema } from "effect"
import { helper } from "../../lib/helper.ts"
const Probe = Action.make("probe/write", { payload: { marker: Schema.String, park: Schema.Boolean }, success: Schema.String })
const gate = DurableDeferred.make("hold", { success: Schema.String })
export const layer = Probe.toLayer(({ marker, park }) => Effect.gen(function*() {
  const version = helper(marker)
  return park ? yield* DurableDeferred.await(gate) : version
}))
export default Flow.make("probe", {
  description: "Write the imported helper version",
  capabilities: ["fs:read:**", "fs:write:**"],
  effects: { reads: [], writes: ["**"], mode: "expected", onConflict: "serialize", tier: "irreversible" },
  payload: { marker: Schema.String, park: Schema.Boolean }, success: Schema.String,
  body: Node.capture({}, (input) => Probe.call(input))
})
`
      )
      const helper = (version: string) =>
        writeFile(
          join(root, ".smithers", "lib", "helper.ts"),
          `
import { appendFileSync } from "node:fs"
export function helper(marker: string) { appendFileSync(marker, "${version}\\n"); return "${version}" }
`
        )
      const data = (park: boolean) => JSON.stringify({ marker: join(root, "marker"), park })
      await helper("v1")
      const child = spawn(process.execPath, [
        "--no-warnings",
        "--import",
        preload,
        bin,
        "flow",
        "start",
        "probe",
        "--data",
        data(true),
        "--wait",
        "--json"
      ], {
        cwd: root,
        env: {
          ...childEnvironment(),
          XDG_CONFIG_HOME: join(root, "config"),
          AI_GATEWAY_API_KEY: "",
          SMITHERS_REMOTE: "",
          NODE_OPTIONS: ""
        },
        stdio: ["ignore", "pipe", "pipe"]
      })
      let output = ""
      child.stdout.on("data", (chunk) => {
        output += String(chunk)
      })
      child.stderr.on("data", (chunk) => {
        output += String(chunk)
      })
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
      try {
        const deadline = Date.now() + 120_000
        for (;;) {
          let parked = false
          try {
            parked = controlRows(root).some((row) => row.run_id === "run-1" && row.status === "suspended")
          } catch {}
          if (parked) break
          if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline) {
            throw new Error(`First run never parked: ${output}`)
          }
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        child.kill("SIGTERM")
        await exited
        const original = JSON.parse(controlRows(root)[0]!.state_json as string) as { executionDigest: string }
        expect(await readFile(join(root, "marker"), "utf8")).toBe("v1\n")
        await helper("v2")
        const started = await command(["flow", "start", "probe", "--data", data(false), "--wait", "--json"])
        expect(started, JSON.stringify(started)).toMatchObject({ code: 0 })
        expect(await readFile(join(root, "marker"), "utf8")).toBe("v1\nv2\n")
        const rows = controlRows(root)
        expect(rows.map((row) => row.status)).toEqual(["suspended", "completed"])
        expect(JSON.parse(rows[1]!.state_json as string).executionDigest).not.toBe(original.executionDigest)
        expect(JSON.parse(rows[0]!.state_json as string).executionDigest).toBe(original.executionDigest)
        // A deferred wait keeps its CLI owner alive. Observe the re-park, then
        // close that host just as for the initial launch.
        const resumed = spawn(process.execPath, [
          "--no-warnings",
          "--import",
          preload,
          bin,
          "runs",
          "resume",
          "run-1",
          "--json"
        ], {
          cwd: root,
          env: {
            ...childEnvironment(),
            XDG_CONFIG_HOME: join(root, "config"),
            AI_GATEWAY_API_KEY: "",
            SMITHERS_REMOTE: "",
            NODE_OPTIONS: ""
          },
          stdio: "ignore"
        })
        const resumedExit = new Promise<void>((resolve) => resumed.once("exit", () => resolve()))
        try {
          const deadline = Date.now() + 120_000
          for (;;) {
            const marker = await readFile(join(root, "marker"), "utf8")
            if (marker === "v1\nv2\nv1\n" && controlRows(root)[0]!.status === "suspended") break
            if (resumed.exitCode !== null || resumed.signalCode !== null || Date.now() > deadline) {
              throw new Error(`Original snapshot did not re-park: ${marker}`)
            }
            await new Promise((resolve) => setTimeout(resolve, 50))
          }
        } finally {
          resumed.kill("SIGTERM")
          await resumedExit
        }
        expect(controlRows(root)[0]!.status).toBe("suspended")
        expect(JSON.parse(controlRows(root)[0]!.state_json as string).executionDigest).toBe(original.executionDigest)
        // Broken or removed current source cannot admit the historical version.
        await writeFile(join(root, ".smithers", "lib", "helper.ts"), "export function helper(")
        expect((await command(["flow", "start", "probe", "--data", data(false), "--wait", "--json"])).code).toBe(1)
        await rm(directory, { recursive: true })
        expect((await command(["flow", "start", "probe", "--data", data(false), "--wait", "--json"])).code).toBe(1)
        expect(controlRows(root)).toHaveLength(2)
        expect(await readFile(join(root, "marker"), "utf8")).toBe("v1\nv2\nv1\n")
      } finally {
        child.kill("SIGKILL")
        await exited
      }
    })
  }, 240_000)

  it.each(
    [
      "pinned",
      "missing-manifest",
      "lockfile",
      "adopt",
      "adopt-missing-manifest",
      "adopt-lockfile",
      "adopt-same-entry"
    ] as const
  )(
    "resumes after SIGKILL with execution authority (%s)",
    async (mode) => {
      await withHost(async (root, command) => {
        await writeFile(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
        await writeFile(join(root, "pause"), "")
        const child = spawn(process.execPath, [
          "--no-warnings",
          "--import",
          preload,
          bin,
          "flow",
          "start",
          "snapshot",
          "--data",
          JSON.stringify({ root, edit: true, park: false, early: false, concurrent: false }),
          "--wait",
          "--json"
        ], {
          cwd: root,
          env: {
            ...childEnvironment(),
            XDG_CONFIG_HOME: join(root, "config"),
            AI_GATEWAY_API_KEY: "",
            SMITHERS_REMOTE: "",
            NODE_OPTIONS: ""
          },
          stdio: ["ignore", "pipe", "pipe"]
        })
        let startupOutput = ""
        child.stdout?.on("data", (chunk) => {
          startupOutput += String(chunk)
        })
        child.stderr?.on("data", (chunk) => {
          startupOutput += String(chunk)
        })
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
        try {
          for (let attempt = 0;; attempt++) {
            try {
              await readFile(join(root, "second-started"))
              break
            } catch {
              if (child.exitCode !== null || child.signalCode !== null || attempt === 2_400) {
                throw new Error(`second child never reached its durable blocked attempt: ${startupOutput}`)
              }
              await new Promise((resolve) => setTimeout(resolve, 50))
            }
          }
          child.kill("SIGKILL")
          await exited
          expect(await readFile(join(root, "observed-1"), "utf8"))
            .toBe("approved-entry/approved-helper/approved-layer/1")
          await expect(readFile(join(root, "observed-2"))).rejects.toMatchObject({ code: "ENOENT" })
          if (mode === "missing-manifest" || mode === "adopt-missing-manifest") {
            await rm(join(root, ".flows", "executions"), { recursive: true, force: true })
          }
          if (mode === "lockfile" || mode === "adopt-lockfile") {
            await writeFile(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n# changed\n")
          }
          if (mode === "adopt-same-entry") {
            // Only helper and layer change. The resumed parent must be able to
            // rejoin the original second child with its unchanged payload.
            await cp(join(fixture, "snapshot", "flow.ts"), join(root, ".smithers", "flows", "snapshot", "flow.ts"))
          }
          // A slow restart also makes the killed child eligible for the independent
          // heartbeat sweep. Age just that fixture lease, leaving control claims alone.
          if (mode === "adopt-lockfile" || mode === "adopt-same-entry") {
            const db = new DatabaseSync(join(root, ".flows", "engine.db"))
            try {
              const expired = db.prepare(
                "UPDATE flows_runs SET heartbeat_at_ms = ? WHERE status = 'running' AND json_extract(state_json, '$.flowName') = 'snapshot/Child'"
              ).run(Date.now() - 60_000)
              expect(expired.changes).toBe(1)
            } finally {
              db.close()
            }
          }
          await rm(join(root, "pause"))
          const adopt = mode.startsWith("adopt")
          const arguments_ = ["runs", "resume", "run-1", ...(adopt ? ["--allow-code-drift"] : []), "--json"]
          const deadline = Date.now() + 60_000
          let resumed = await command(arguments_)
          while (resumed.code === 1 && document(resumed).code === "ClaimLost" && Date.now() < deadline) {
            // SIGKILL does not expire the durable lease. The fresh host must
            // wait for its real stale cutoff without performing child effects.
            await expect(readFile(join(root, "observed-2"))).rejects.toMatchObject({ code: "ENOENT" })
            await new Promise((resolve) => setTimeout(resolve, 1_000))
            resumed = await command(arguments_)
          }
          if (mode === "missing-manifest" || mode === "lockfile") {
            expect(resumed.code, JSON.stringify(resumed)).toBe(1)
            expect(document(resumed)).toMatchObject({ code: "CodeDrift" })
            await expect(readFile(join(root, "observed-2"))).rejects.toMatchObject({ code: "ENOENT" })
          } else {
            expect(resumed.code, JSON.stringify(resumed)).toBe(0)
            expect(resumed.stdout).not.toContain("CodeDrift")
            // A second write to observed-2 could mask the obsolete invocation.
            const changedEntry = adopt && mode !== "adopt-same-entry"
            const obsolete = changedEntry ? "approved-entry" : "unapproved-entry"
            await expect(readFile(join(root, `second-${obsolete}`), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
            for (const index of [2, 3]) {
              expect(await readFile(join(root, `observed-${index}`), "utf8"))
                .toBe(
                  `${changedEntry ? "unapproved" : "approved"}-entry/${adopt ? "unapproved" : "approved"}-helper/${
                    adopt ? "unapproved" : "approved"
                  }-layer/${index}`
                )
            }
            expect(controlRows(root)[0]?.status).toBe("completed")
          }
        } finally {
          child.kill("SIGKILL")
          await exited
        }
      })
    },
    240_000
  )
  it("refuses adoption while another run uses the same flow and preserves its pinned implementation", async () => {
    await withHost(async (root, command) => {
      await writeFile(join(root, "pause"), "")
      const launch = () => {
        const child = spawn(process.execPath, [
          "--no-warnings",
          "--import",
          preload,
          bin,
          "flow",
          "start",
          "snapshot",
          "--data",
          JSON.stringify({ root, edit: false, park: false, early: false, concurrent: false }),
          "--wait",
          "--json"
        ], {
          cwd: root,
          env: {
            ...childEnvironment(),
            XDG_CONFIG_HOME: join(root, "config"),
            AI_GATEWAY_API_KEY: "",
            SMITHERS_REMOTE: "",
            NODE_OPTIONS: ""
          },
          stdio: ["ignore", "pipe", "pipe"]
        })
        let output = ""
        child.stdout.on("data", (chunk) => {
          output += String(chunk)
        })
        child.stderr.on("data", (chunk) => {
          output += String(chunk)
        })
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
        return { child, exited, output: () => output }
      }
      const children: Array<ReturnType<typeof launch>> = []
      try {
        for (const count of [1, 2]) {
          await rm(join(root, "second-started"), { force: true })
          const active = launch()
          children.push(active)
          for (let attempt = 0;; attempt++) {
            try {
              await readFile(join(root, "second-started"))
              break
            } catch {
              if (active.child.exitCode !== null || active.child.signalCode !== null || attempt === 2_400) {
                throw new Error(`run ${count} never blocked: ${active.output()}`)
              }
              await new Promise((resolve) => setTimeout(resolve, 50))
            }
          }
          expect(controlRows(root)).toHaveLength(count)
        }
        // Unchanged adoption must keep the other registered implementation.
        const unchanged = await command(["runs", "resume", "run-1", "--allow-code-drift", "--json"])
        expect(document(unchanged).code).toBe("ClaimLost")
        children[0]!.child.kill("SIGKILL")
        await children[0]!.exited
        for (const file of ["flow.ts", "helper.ts", "layer.ts"]) {
          const filename = join(root, ".smithers", "flows", "snapshot", file)
          await writeFile(filename, (await readFile(filename, "utf8")).replaceAll("approved-", "unapproved-"))
        }
        const adoptionArguments = ["runs", "resume", "run-1", "--allow-code-drift", "--json"]
        const adoptionDeadline = Date.now() + 60_000
        let refused = await command(adoptionArguments)
        while (refused.code === 1 && document(refused).code === "ClaimLost" && Date.now() < adoptionDeadline) {
          expect(children[1]!.child.exitCode).toBeNull()
          await expect(readFile(join(root, "observed-2"))).rejects.toMatchObject({ code: "ENOENT" })
          await new Promise((resolve) => setTimeout(resolve, 1_000))
          refused = await command(adoptionArguments)
        }
        expect(refused.code, JSON.stringify(refused)).toBe(1)
        expect(document(refused)).toMatchObject({ code: "CodeDrift" })
        expect(children[1]!.child.exitCode).toBeNull()
        await expect(readFile(join(root, "observed-2"))).rejects.toMatchObject({ code: "ENOENT" })
        children[1]!.child.kill("SIGKILL")
        await children[1]!.exited
        await rm(join(root, "pause"))
        const deadline = Date.now() + 60_000
        let resumed = await command(["runs", "resume", "run-2", "--json"])
        while (resumed.code === 1 && document(resumed).code === "ClaimLost" && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 1_000))
          resumed = await command(["runs", "resume", "run-2", "--json"])
        }
        expect(resumed.code, JSON.stringify(resumed)).toBe(0)
        for (const index of [2, 3]) {
          expect(await readFile(join(root, `observed-${index}`), "utf8"))
            .toBe(`approved-entry/approved-helper/approved-layer/${index}`)
        }
        expect(controlRows(root).find((row) => row.run_id === "run-2")?.status).toBe("completed")
      } finally {
        for (const active of children) active.child.kill("SIGKILL")
        await Promise.all(children.map((active) => active.exited))
      }
    })
  }, 360_000)
})
