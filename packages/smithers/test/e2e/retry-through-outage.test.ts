/**
 * A registry outage recovered from the command line.
 *
 * Every step crosses real boundaries: the CLI executable in its own process,
 * the project's SQLite stores, and a loopback HTTP registry that answers 503
 * until the outage ends. The run fails, a retry during the outage fails too,
 * and a retry of that failed retry completes. The artifact the first run built
 * must reach the registry each time, though no later process builds one.
 */
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { childEnvironment } from "../support/node-child.ts"

const execute = promisify(execFile)
const bin = fileURLToPath(new URL("../../src/bin.ts", import.meta.url))
const preload = fileURLToPath(new URL("../fixtures/scripted-native-host.ts", import.meta.url))
const modules = fileURLToPath(new URL("../../node_modules", import.meta.url))

const flow = (registry: string, calls: string) => `
import { Action, Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Layer, Schema } from "effect"
import { randomUUID } from "node:crypto"
import { appendFileSync } from "node:fs"
const call = (name: string) => appendFileSync(${JSON.stringify(calls)}, name + "\\n")
const Build = Action.make("publish/Build", { implementationVersion: "v1", payload: {}, success: Schema.String })
const Upload = Action.make("publish/Upload", {
  implementationVersion: "v1", payload: { artifact: Schema.String }, success: Schema.String
})
const Announce = Action.make("publish/Announce", {
  implementationVersion: "v1", payload: { receipt: Schema.String }, success: Schema.String
})
export const layer = Layer.mergeAll(
  Build.toLayer(() => Effect.sync(() => { call("build"); return "artifact-" + randomUUID() }), {
    implementationVersion: "v1"
  }),
  Upload.toLayer(({ artifact }) => Effect.promise(async () => {
    const response = await fetch(${JSON.stringify(registry)}, { method: "POST", body: artifact })
    if (!response.ok) throw new Error("registry answered " + response.status)
    return await response.text()
  }), { implementationVersion: "v1" }),
  Announce.toLayer(({ receipt }) => Effect.sync(() => { call("announce " + receipt); return receipt }), {
    implementationVersion: "v1"
  })
)
export default Flow.make("publish", {
  description: "Build an artifact, upload it to the registry, announce the receipt", capabilities: ["fs:write:**"],
  effects: { reads: [], writes: ["calls.log"], mode: "expected", onConflict: "serialize", tier: "irreversible" },
  payload: {}, success: Schema.String,
  body: () => Build.call({}).pipe(
    Node.bindPlanned(Node.capture({ step: "upload" }, (artifact) => Upload.call({ artifact }))),
    Node.bindPlanned(Node.capture({ step: "announce" }, (receipt) => Announce.call({ receipt })))
  )
})
`

describe("a run whose registry is down", () => {
  /** Every upload the registry received, in order. */
  const uploads: Array<{ readonly artifact: string; readonly status: number }> = []
  let available = false
  let root: string

  const registry = createServer((request, response) => {
    let artifact = ""
    request.setEncoding("utf8")
    request.on("data", (chunk: string) => {
      artifact += chunk
    })
    request.on("end", () => {
      const status = available ? 200 : 503
      uploads.push({ artifact, status })
      response.statusCode = status
      response.end(available ? `receipt for ${artifact}` : "down for maintenance")
    })
  })

  const command = async (...args: ReadonlyArray<string>) => {
    const result = await execute(
      process.execPath,
      ["--no-warnings", "--import", preload, bin, ...args, "--root", root, "--json"],
      {
        cwd: root,
        env: childEnvironment({
          PATH: process.env["PATH"],
          HOME: join(root, "home"),
          XDG_CONFIG_HOME: join(root, "config"),
          SMITHERS_DISABLE_SYSTEM_KEYRING: "1",
          SMITHERS_WORKSPACE_JJ_EXPORT_BINARY: process.env["SMITHERS_WORKSPACE_JJ_EXPORT_BINARY"],
          SMITHERS_FFI_LIBRARY_PATH: process.env["SMITHERS_FFI_LIBRARY_PATH"],
          SMITHERS_BACKEND: "sqlite"
        }),
        // Generous: a shared host under load makes one CLI process slow, never wrong.
        timeout: 120_000
      }
    ).then(
      (done) => ({ ...done, code: 0 }),
      (error) => ({ stdout: String(error.stdout), stderr: String(error.stderr), code: error.code as number })
    )
    const shown = result.stdout + result.stderr
    return { code: result.code, shown, json: result.stdout.trim() === "" ? undefined : JSON.parse(result.stdout) }
  }

  /** The local side effects every process so far left behind, in order. */
  const calls = async () => (await readFile(join(root, "calls.log"), "utf8")).trim().split("\n")

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "smithers-retry-outage-")))
    await new Promise<void>((listening) => registry.listen(0, "127.0.0.1", listening))
    const { port } = registry.address() as AddressInfo
    await mkdir(join(root, ".smithers", "flows", "publish"), { recursive: true })
    await symlink(modules, join(root, "node_modules"), "dir")
    await writeFile(
      join(root, ".smithers", "flows", "publish", "flow.ts"),
      flow(`http://127.0.0.1:${port}/artifacts`, join(root, "calls.log"))
    )
  })

  afterAll(async () => {
    registry.closeAllConnections()
    await new Promise((closed) => registry.close(closed))
    await rm(root, { recursive: true, force: true })
  })

  it("carries the built artifact through two retries and uploads it once the registry is back", async () => {
    const first = await command("flow", "start", "publish", "--data", "{}", "--wait")
    expect(first.code, first.shown).not.toBe(0)
    expect(first.json, first.shown).toMatchObject({ status: "failed", cause: "registry answered 503" })
    expect(await calls()).toEqual(["build"])
    expect(uploads).toEqual([{ artifact: expect.stringMatching(/^artifact-[0-9a-f-]{36}$/), status: 503 }])
    const { artifact } = uploads[0]!

    // Still down: the retry reports its own failure and builds nothing.
    const second = await command("runs", "retry", first.json.runId, "--wait")
    expect(second.code, second.shown).not.toBe(0)
    expect(second.json, second.shown).toMatchObject({ status: "failed" })
    expect(second.json.runId).not.toBe(first.json.runId)
    expect(uploads).toEqual([{ artifact, status: 503 }, { artifact, status: 503 }])
    expect(await calls()).toEqual(["build"])

    // Back up: the failed retry is itself retried, from the record it carried.
    available = true
    const third = await command("runs", "retry", second.json.runId, "--wait")
    expect(third.code, third.shown).toBe(0)
    expect(third.json, third.shown).toMatchObject({ _tag: "Accepted", status: "completed" })
    expect([first.json.runId, second.json.runId]).not.toContain(third.json.runId)
    expect(uploads.slice(2)).toEqual([{ artifact, status: 200 }])
    expect(await calls()).toEqual(["build", `announce receipt for ${artifact}`])

    // Replaying the recovered run reads its record: nothing is uploaded or announced twice.
    const replayed = await command("runs", "replay", third.json.runId)
    expect(replayed.code, replayed.shown).toBe(0)
    expect(uploads).toHaveLength(3)
    expect(await calls()).toHaveLength(2)

    // Recovery leaves both failures in the history as they were.
    for (const run of [first, second]) {
      const kept = await command("runs", "show", run.json.runId)
      expect(kept.json, kept.shown).toMatchObject({ runId: run.json.runId, status: "failed" })
    }
  }, 600_000)
})
