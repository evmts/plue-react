import { spawnSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { file } from "./Trial.ts"

const script = fileURLToPath(new URL("../demo/process.ts", import.meta.url))

const world = () => {
  const database = file()
  const log = `${database}.log`
  return {
    calls: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [],
    /** Runs one process to its end. A killed one reports its signal. */
    process: (mode: string, version: string, release: number, command: string, dieAt?: string) => {
      const args = [
        script,
        mode,
        version,
        String(release),
        database,
        log,
        command,
        ...(dieAt === undefined ? [] : [dieAt])
      ]
      const { signal, status, stderr, stdout } = spawnSync(process.execPath, ["--no-warnings", ...args], {
        encoding: "utf8"
      })
      if (signal === null && status !== 0 && command !== "check") throw new Error(stderr.slice(0, 2_000))
      return { signal, status, text: stdout.trim() }
    }
  }
}

describe("a process killed in the middle of a deploy", () => {
  it("adopts once: the next process finishes the upgrade and repeats no effect", () => {
    const run = world()
    expect(run.process("upgrade", "v1", 1, "start").text).toBe("cust-1: suspended, waiting for approval")
    // The first call of the new plan comes right after the adoption.
    expect(run.process("upgrade", "v2", 2, "resume", "before:tax").signal).toBe("SIGKILL")
    expect(run.process("upgrade", "v2", 2, "approve").text).toBe("cust-1: completed \"rcpt-cust-1/v2\"")
    expect(run.calls()).toEqual(["v1 lookup cust-1", "v1 charge cust-1 30", "v2 tax cust-1", "v2 mail rcpt-cust-1 v2"])
  })

  it("carries on when the build changes again after the crash", () => {
    const run = world()
    run.process("upgrade", "v1", 1, "start")
    run.process("upgrade", "v2", 2, "resume", "before:tax")
    expect(run.process("upgrade", "v1", 3, "approve").text).toBe("cust-1: completed \"rcpt-cust-1/v1\"")
    expect(run.calls().filter((made) => made.includes("charge"))).toEqual(["v1 charge cust-1 30"])
  })

  it("killed right after a charge: refuses to pay again, as the package does when nothing changed", () => {
    const [changed, unchanged] = [world(), world()]
    expect(changed.process("upgrade", "v1", 1, "start", "after:charge").signal).toBe("SIGKILL")
    expect(unchanged.process("today", "v1", 1, "start", "after:charge").signal).toBe("SIGKILL")
    const refusal = "cust-1: failed irreversible_retry_requires_idempotency_key"
    expect(unchanged.process("today", "v1", 1, "resume").text).toBe(refusal)
    expect(changed.process("upgrade", "v2", 2, "resume").text).toBe(refusal)
    for (const run of [changed, unchanged]) {
      expect(run.calls().filter((made) => made.includes("charge"))).toHaveLength(1)
    }
  })
})
