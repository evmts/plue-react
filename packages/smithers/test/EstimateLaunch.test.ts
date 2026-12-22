import { Effect, Stream } from "effect"
import { Cli } from "incur"
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type * as Agent from "../agent/src/Agent.ts"
import * as Estimate from "../agent/src/Estimate.ts"
import { appendEstimates } from "../src/cli/EstimateCommand.ts"
import * as Files from "../src/EstimateFiles.ts"

describe("EstimateLaunch integration", () => {
  let dir: string
  let scheduleFile: string
  afterEach(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  })

  const report = async (...args: Array<string>) => {
    let output = "", code = 0
    await appendEstimates(Cli.create("runs"), {}).serve(["estimates", ...args, "--json"], {
      env: {},
      stdout: (text) => {
        output += text
      },
      exit: (value) => {
        code = value
      }
    })
    return { output, code }
  }

  it("identifies the two sources and exits with a usage error when neither is supplied", async () => {
    const { code, output } = await report()
    expect(code).toBe(2)
    expect(output).toContain("missing_estimate_source")
    expect(output).toContain("--directory")
    expect(output).toContain("--schedule")
  })

  it("keeps private paths and schedule contents out of read errors", async () => {
    dir = mkdtempSync(join(tmpdir(), "est-launch-"))
    const path = join(dir, "private-project")
    const missing = await report("--directory", path)
    expect(missing.code).toBe(1)
    expect(missing.output).toContain("unreadable_estimate_store")
    expect(missing.output).not.toContain(path)
    for (const raw of ["private-project", "[{\"id\":\"private-project\",\"expectedAt\":1,\"graceMs\":-1}]"]) {
      writeFileSync(path, raw)
      const { code, output } = await report("--schedule", path)
      expect(code).toBe(1)
      expect(output).toContain("invalid_estimate_schedule")
      expect(output).not.toContain("private-project")
    }
  })

  it.skipIf(!process.getuid)("refuses unsafe local files and explains how to repair damaged records", async () => {
    dir = mkdtempSync(join(tmpdir(), "est-launch-"))
    const read = () => report("--directory", dir)
    chmodSync(dir, 0o755)
    const open = await read()
    expect(open.code).toBe(1)
    expect(open.output).toContain("unsafe_estimate_store")
    expect(open.output).toContain("0700")
    chmodSync(dir, 0o700)
    const record = join(dir, "a".repeat(64) + ".claim.json")
    symlinkSync(dir, record)
    expect((await read()).output).toContain("unsafe_estimate_store")
    rmSync(record)
    writeFileSync(record, "private-project")
    chmodSync(record, 0o644)
    expect((await read()).output).toContain("unsafe_estimate_store")
    chmodSync(record, 0o600)
    for (
      const raw of [
        "private-project",
        "{}",
        "{\"key\":{\"runId\":\"private-project\",\"launchId\":\"l\",\"attempt\":1}}"
      ]
    ) {
      writeFileSync(record, raw)
      const { code, output } = await read()
      expect(code).toBe(1)
      expect(output).toContain("invalid_estimate_record")
      expect(output).not.toContain("private-project")
    }
  })

  it("full lifecycle: estimate, CLI projection, outcome", async () => {
    dir = mkdtempSync(join(tmpdir(), "est-launch-"))
    scheduleFile = join(dir, "schedule.json")

    const store = Files.make(dir)

    let startedResolve!: () => void
    const started = new Promise<void>((r) => {
      startedResolve = r
    })
    let gateResolve!: () => void
    const gate = new Promise<void>((r) => {
      gateResolve = r
    })

    const agent: Agent.Service = {
      run: (_opts: Agent.Options) =>
        Stream.concat(
          Stream.fromIterable([{ _tag: "turn-opened" }, { _tag: "turn-opened" }]),
          Stream.fromEffect(Effect.promise(async () => {
            startedResolve()
            await gate
          }))
        ) as unknown as ReturnType<Agent.Service["run"]>
    } as unknown as Agent.Service

    const adapter: Estimate.EstimateOptions["adapter"] = {
      provider: "test",
      modelId: "model",
      countTokens: () => 10,
      ask: () =>
        Promise.resolve({
          provider: "test",
          modelId: "model",
          answer: JSON.stringify([{ strategy: "s1", unit: "turns", expected: 1, low: 0, high: 2 }])
        })
    }

    const opts: Agent.Options = {
      seat: { id: "test:model", modelId: "model", contextWindowTokens: 100000 },
      system: ["sys"],
      prompt: "do something"
    } as unknown as Agent.Options

    const estOpts: Estimate.EstimateOptions = {
      identity: () => ({ runId: "run1", launchId: "l1", attempt: 0 }),
      adapter,
      strategies: [{ name: "s1", unit: "turns" }],
      version: "1.0",
      instruction: "estimate",
      timeoutMs: 5000,
      store,
      now: () => 1000
    }

    const wrapped = Estimate.withEstimate(agent, estOpts)

    const runPromise = Effect.runPromise(
      Stream.runDrain(wrapped.run(opts) as unknown as Stream.Stream<unknown, unknown, never>)
    )

    await started
    await store.drain?.()

    // Write schedule file
    writeFileSync(scheduleFile, JSON.stringify([{ id: "audit", expectedAt: 1, graceMs: 2 }]))

    // Run CLI
    let out = ""
    const cli = Cli.create("runs")
    const cmd = appendEstimates(cli, {})
    await cmd.serve(["estimates", "--directory", dir, "--schedule", scheduleFile, "--json"], {
      stdout: (s: string) => {
        out += s
      },
      exit: () => {}
    })

    expect(out).toContain("missed_unclaimed")
    expect(out).toContain("overrun")
    // Must not leak prompt text
    expect(out).not.toContain("do something")

    // Release the gate
    gateResolve()
    await runPromise

    const entries = Files.readAll(dir)
    expect(entries[0]?.outcome?.status).toBe("completed")
  })
})
