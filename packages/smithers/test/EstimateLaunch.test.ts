import { Effect, Stream } from "effect"
import { Cli } from "incur"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
