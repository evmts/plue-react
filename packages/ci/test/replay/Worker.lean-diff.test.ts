import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import {
  type CoordinatorEvent,
  encodeFrame,
  parseCoordinatorEvent,
  workerTag
} from "../../src/replay/CoordinatorProtocol.ts"
import { resolveCoordinatorEntry } from "../../src/replay/CoordinatorTrust.ts"
import { coordinatorArgv } from "../../src/replay/CoordinatorWorker.ts"
import fixture from "../fixtures/lifecycle.ts"
import { plannerEnvironment } from "./fixture.ts"

const cli = fileURLToPath(new URL("../../../smithers/bin/smithers.mjs", import.meta.url))
const tag = workerTag()
const hello = encodeFrame({ type: "hello", tag })
const shutdown = encodeFrame({ type: "shutdown" })
const cancel = (id: string) => encodeFrame({ type: "cancel", id })
const run = (id: string, strictGenerated = false) =>
  encodeFrame({
    type: "run",
    id,
    cwd: process.cwd(),
    args: ["--version"],
    env: {},
    strictGenerated,
    outputMode: "all"
  })

// One pipe write. The worker must handle control frames that arrive before its first import resolves.
const pipe = (input: string) => {
  const entry = resolveCoordinatorEntry([process.execPath, cli])
  if (!entry) throw new Error("Missing Smithers CLI")
  const [node, ...args] = coordinatorArgv(entry)
  const child = spawnSync(node, args, { input, encoding: "utf8", timeout: 90000, env: plannerEnvironment() })
  if (child.error) throw child.error
  return child
}

const refused = ["null\n", run("1"), cancel("1"), shutdown, hello + hello]
it.each(refused.map((input, index) => ({ input, index })))(
  "rejects invalid handshakes without dispatch (%#)",
  ({ input, index }) => {
    const child = pipe(input)
    expect(child.status, child.stderr).toBe(fixture.worker[index])
    expect(child.stdout).toBe("")
  }
)

it("rejects invalid JSON values after the handshake instead of leaving the session open", () => {
  const child = pipe(hello + "null\n")
  expect(child.status, child.stderr).toBe(fixture.worker[refused.length])
  expect(parseCoordinatorEvent(child.stdout.trim(), tag)).toMatchObject({
    type: "error",
    message: "invalid request frame"
  })
})

it("drains admitted jobs in order, applies cancellation only to queued IDs and ignores late frames", () => {
  const child = pipe(
    hello + run("1") + cancel("1") + cancel("2") + run("2") + run("3", true) + run("1") + shutdown + hello + run("4")
  )
  expect(child.status, child.stderr).toBe(0)
  const events: CoordinatorEvent[] = child.stdout.trimEnd().split("\n").map((line) => {
    const event = parseCoordinatorEvent(line, tag)
    if (!event) throw new Error("Invalid or untagged worker output")
    return event
  })
  expect(events[0]).toEqual({ type: "ready", tag, pid: child.pid })
  expect(events[1]).toMatchObject({ type: "done", id: "1", exitCode: 143, dispatchMs: 0, durationMs: 0 })
  const output: string[] = []
  let observed = 1
  for (const event of events.slice(1)) {
    if (event.type === "ready") throw new Error("Duplicate ready")
    if (event.type === "chunk") {
      expect(event.stream).toBe("stdout")
      expect(event.data.trim()).toMatch(/^\d+\.\d+\.\d+/)
      output.push(event.id)
      continue
    }
    if (event.type === "error") expect(event).toMatchObject({ id: "3", message: "missing --workspace-file" })
    else if (event !== events[1]) expect(event.exitCode).toBe(0)
    observed = observed * 10 + Number(event.id) + (event.type === "done" && event.exitCode === 143 ? 5 : 0)
  }
  expect(output).toEqual(["2", "1"])
  expect(fixture.worker).toHaveLength(refused.length + 2)
  expect(observed).toBe(fixture.worker[refused.length + 1])
})
