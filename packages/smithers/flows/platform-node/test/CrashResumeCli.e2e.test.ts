/**
 * Real multi-process OS `SIGKILL` crash-resume E2E over SQLite + `NodeRuntime.layerHost`:
 * 1. Process 1 executes Step 1 (`tier: "sealed"`, explicit `idempotencyKey`), persists its
 *    side effect and journal entry, enters Step 2, and is terminated mid-step via `SIGKILL`.
 * 2. Process 2 boots with a fresh OS PID against the same SQLite database and hostId,
 *    takes ownership immediately via `same-host-pid-dead`, replays Step 1 from journal
 *    without re-executing its side-effect action, re-runs Step 2, and completes cleanly.
 */
import { afterAll, describe, expect, it } from "@effect/vitest"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"

const platformNodeDir = dirname(dirname(fileURLToPath(import.meta.url)))
const fixture = join(platformNodeDir, "test", "fixtures", "crash-resume-host.ts")
const vibelangRegister = import.meta.resolve("vibelang/register")
const dir = mkdtempSync(join(tmpdir(), "flows-crash-resume-e2e-"))

const spawnChild = (args: ReadonlyArray<string>) =>
  spawn(
    process.execPath,
    [
      "--no-warnings",
      "--conditions",
      "node",
      "--conditions",
      "development",
      "--conditions",
      "vibelang-source",
      "--import",
      vibelangRegister,
      fixture,
      ...args
    ],
    {
      cwd: platformNodeDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, VIBELANG_PROJECT: "tsconfig.test.json" }
    }
  )

afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

const readLines = (file: string): Array<{ readonly step: number; readonly pid: number }> =>
  existsSync(file)
    ? readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { readonly step: number; readonly pid: number })
    : []

describe("Real OS SIGKILL crash-resume E2E", () => {
  it("reclaims dead PID run on SQLite, skips sealed Step 1 replay, and completes Step 2 in Process 2", async () => {
    const dbFile = join(dir, "crash-resume.sqlite")
    const step1Log = join(dir, "step1-effects.jsonl")
    const step2Log = join(dir, "step2-effects.jsonl")
    const executionId = "crash-resume-e2e-run-1"

    // 1. Spawn Process 1, wait until Step 1 persisted & Step 2 started, then SIGKILL Process 1.
    const crashResult = await new Promise<{
      readonly pid: number
      readonly signal: NodeJS.Signals | null
      readonly stderr: string
    }>((resolve, reject) => {
      const child = spawnChild([dbFile, executionId, "crash", step1Log, step2Log])
      if (child.pid === undefined) {
        reject(new Error("missing child1 pid"))
        return
      }
      const childPid = child.pid
      let stdout = ""
      let stderr = ""
      let killed = false
      const timer = setTimeout(() => {
        child.kill("SIGKILL")
        reject(new Error(`Process 1 never reached Step 2.\nstdout=${stdout}\nstderr=${stderr}`))
      }, 60_000)

      child.stdout.setEncoding("utf8")
      child.stderr.setEncoding("utf8")
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk
        if (!killed && /^STATUS=step2-started\r?$/m.test(stdout)) {
          killed = true
          child.kill("SIGKILL")
        }
      })
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk
      })
      child.on("error", (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on("exit", (_code, signal) => {
        clearTimeout(timer)
        resolve({ pid: childPid, signal, stderr })
      })
    })

    expect(crashResult.signal, crashResult.stderr).toBe("SIGKILL")
    const afterCrashStep1 = readLines(step1Log)
    const afterCrashStep2 = readLines(step2Log)
    expect(afterCrashStep1).toEqual([{ step: 1, pid: crashResult.pid }])
    expect(afterCrashStep2).toEqual([{ step: 2, pid: crashResult.pid }])

    // Verify SQLite still holds the running row owned by the dead PID before Process 2 starts.
    const dbMid = new DatabaseSync(dbFile, { readOnly: true })
    try {
      const row = dbMid
        .prepare("SELECT status, owner_pid FROM flows_runs WHERE run_id = ?")
        .get(executionId) as { readonly status: string; readonly owner_pid: number | null } | undefined
      expect(row?.status).toBe("running")
      expect(row?.owner_pid).toBe(crashResult.pid)
    } finally {
      dbMid.close()
    }

    // 2. Spawn fresh OS Process 2 against the exact same SQLite database.
    const resumeResult = await new Promise<{
      readonly pid: number
      readonly code: number | null
      readonly stdout: string
      readonly stderr: string
    }>((resolve, reject) => {
      const child = spawnChild([dbFile, executionId, "resume", step1Log, step2Log])
      if (child.pid === undefined) {
        reject(new Error("missing child2 pid"))
        return
      }
      const childPid = child.pid
      let stdout = ""
      let stderr = ""
      const timer = setTimeout(() => {
        child.kill("SIGKILL")
        reject(new Error(`Process 2 timed out.\nstdout=${stdout}\nstderr=${stderr}`))
      }, 60_000)

      child.stdout.setEncoding("utf8")
      child.stderr.setEncoding("utf8")
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk
      })
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk
      })
      child.on("error", (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on("exit", (code) => {
        clearTimeout(timer)
        resolve({ pid: childPid, code, stdout, stderr })
      })
    })

    expect(resumeResult.code, resumeResult.stderr).toBe(0)
    expect(resumeResult.pid).not.toBe(crashResult.pid)
    const resultMatch = /^RESULT=(.+)$/m.exec(resumeResult.stdout)
    expect(resultMatch?.[1]?.trim()).toBe(`sealed-from-${crashResult.pid}+resumed-by-${resumeResult.pid}`)

    // 3. Step 1 executed ONCE across both OS processes; Step 2 ran in Process 1 then resumed in Process 2.
    expect(readLines(step1Log)).toEqual([{ step: 1, pid: crashResult.pid }])
    expect(readLines(step2Log)).toEqual([
      { step: 2, pid: crashResult.pid },
      { step: 2, pid: resumeResult.pid }
    ])

    // 4. Confirm completed state and same-host-pid-dead takeover in the durable journal.
    const dbFinal = new DatabaseSync(dbFile, { readOnly: true })
    try {
      const row = dbFinal
        .prepare("SELECT status FROM flows_runs WHERE run_id = ?")
        .get(executionId) as { readonly status: string } | undefined
      expect(row?.status).toBe("completed")
      const events = dbFinal
        .prepare("SELECT * FROM flows_journal_events WHERE run_id = ? ORDER BY seq")
        .all(executionId) as Array<Record<string, unknown>>
      expect(events.some((e) => JSON.stringify(e).includes("same-host-pid-dead"))).toBe(true)
    } finally {
      dbFinal.close()
    }
  }, 90_000)
})
