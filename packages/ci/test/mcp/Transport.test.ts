import * as QuickJSSandbox from "@smthrs/harness/QuickJSSandbox"
import * as Sandbox from "@smthrs/harness/Sandbox"
import * as Effect from "effect/Effect"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough, Readable } from "node:stream"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { argumentsFor, handle, serve } from "../../src/mcp/Server.vibe"

const host = { state: undefined, strict: false }
const rpc = (method: string, params?: unknown) => JSON.stringify({ jsonrpc: "2.0", id: "a", method, params })
const cell = (code: string) => rpc("tools/call", { name: "smithers_ci", arguments: { code } })
const request = (frame: string, run = false) => handle(frame, process.cwd(), "unused.mjs", run, host)
const answer = (text: string, isError = false) => ({
  jsonrpc: "2.0",
  id: "a",
  result: { content: [{ type: "text", text }], isError }
})

// Use real Node streams for the duration of one stdio server, restoring all
// three descriptors before an assertion can report to the test runner.
const session = async (args: Array<string>, chunks: Array<string>) => {
  const saved = Object.fromEntries(
    ["stdin", "stdout", "stderr"].map((key) => [key, Object.getOwnPropertyDescriptor(process, key)!])
  )
  const stdin = Readable.from(chunks.map((s) => Buffer.from(s)))
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  let output = ""
  let errors = ""
  stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk
  })
  stderr.setEncoding("utf8").on("data", (chunk) => {
    errors += chunk
  })
  try {
    Object.defineProperties(process, { stdin: { value: stdin }, stdout: { value: stdout }, stderr: { value: stderr } })
    const code = await serve(args, process.cwd(), "unused.mjs", host)
    return { code, output, errors }
  } finally {
    Object.defineProperties(process, saved)
    stdin.destroy()
    stdout.destroy()
    stderr.destroy()
  }
}

// Point the command runner at a local Node entry so we can inspect its argv
// and environment and send exact byte counts through the real child pipes.
const command = () => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-mcp-stream-"))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const entry = join(cwd, "emit.mjs")
  const frame = cell("ctx.done(JSON.stringify(await ctx.call('worktrees', {})))")
  return (source: string, strict = true) => {
    writeFileSync(entry, source)
    return handle(frame, cwd, entry, false, { state: cwd, strict })
  }
}

describe("MCP transport", () => {
  it("returns usage on stderr without accepting any frames for invalid options", async () => {
    const errors = "Usage: smithers-ci mcp [--allow-run]\n"
    expect(await session(["--help"], [])).toEqual({ code: 0, output: "", errors })
    expect(await session(["--bad"], [rpc("ping") + "\n"])).toEqual({ code: 2, output: "", errors })
    expect(await session(["--allow-run", "--help"], [])).toEqual({ code: 2, output: "", errors })
  })

  it("reassembles split frames, ignores notifications and recovers after one oversized line", async () => {
    const ping = rpc("ping")
    const reply = JSON.stringify({ jsonrpc: "2.0", id: "a", result: {} }) + "\n"
    const bad = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n"
    const sessionResult = await session([], [
      ping.slice(0, 7),
      ping.slice(7) + "\n",
      JSON.stringify({ jsonrpc: "2.0", method: "ping" }) + "\n",
      ping.padEnd(65536) + "\n",
      ping.padEnd(64000),
      " ".repeat(1537),
      "\n" + ping + "\n"
    ])
    expect(sessionResult).toEqual({ code: 0, output: reply + reply + bad + reply, errors: "" })
    expect(await session(["--allow-run"], [ping + "\n"])).toEqual({ code: 0, output: reply, errors: "" })
  })

  it("distinguishes malformed messages, unknown methods, notifications and bad tool inputs", async () => {
    expect(await request("{")).toMatchObject({ id: null, error: { code: -32700 } })
    for (const frame of [null, [], {}, { jsonrpc: "2.0" }, { jsonrpc: "2.0", id: false, method: "ping" }]) {
      expect(await request(JSON.stringify(frame))).toMatchObject({ id: null, error: { code: -32600 } })
    }
    expect(await request(JSON.stringify({ jsonrpc: "2.0", method: "ping" }))).toBeUndefined()
    expect(await request(rpc("unknown"))).toMatchObject({ id: "a", error: { code: -32601 } })
    for (const params of [undefined, { name: "unknown" }, { name: "smithers_ci", arguments: [] }]) {
      expect(await request(rpc("tools/call", params))).toMatchObject({
        id: "a",
        error: { code: -32602, message: "Invalid tool call" }
      })
    }
    for (
      const args of [{}, { code: 1 }, { code: " " }, { code: "x".repeat(16385) }, { code: "ctx.done('x')", extra: 1 }]
    ) {
      expect(await request(rpc("tools/call", { name: "smithers_ci", arguments: args }))).toMatchObject({
        id: "a",
        error: { code: -32602, message: "Expected one JavaScript cell" }
      })
    }
    expect(argumentsFor("check", { fast: "yes" }, true)).toBeUndefined()
    expect(argumentsFor("check", { other: true }, true)).toBeUndefined()
    expect(argumentsFor("worktrees", {}, false)).toEqual(["worktree", "list"])
  })

  it("advertises the same permissions in the protocol and the cell without invoking a command", async () => {
    expect(await request(rpc("initialize"))).toMatchObject({
      result: { capabilities: { tools: {} }, serverInfo: { name: "smithers-ci" } }
    })
    for (const run of [false, true]) {
      expect(await request(rpc("tools/list"), run)).toMatchObject({
        result: { tools: [{ name: "smithers_ci", annotations: { readOnlyHint: !run, destructiveHint: run } }] }
      })
      const code =
        "const {result} = await ctx.call('capabilities', {}); ctx.done(result.mode + ':' + result.operations.includes('bench'))"
      expect(await request(cell(code), run)).toEqual(answer(run ? "allow-run:true" : "read-only:false"))
    }
  })

  it("keeps refusals and incomplete cells distinct from bounded successful output", async () => {
    expect(await request(cell("await ctx.call('worktrees', {extra: 1}); ctx.done('ignored')")))
      .toEqual(answer("Unsupported operation or arguments", true))
    expect(await request(cell("throw new Error('not for the caller')")))
      .toEqual(answer("Cell failed or reached a limit. Finish with ctx.done(text).", true))
    expect(await request(cell("ctx.done('x'.repeat(262144))"))).toEqual(answer("x".repeat(262144)))
    expect(await request(cell("ctx.done('x'.repeat(262145))")))
      .toEqual(answer("Result too large. Return a smaller projection.", true))
    expect(await request(cell("ctx.done('ok')".padEnd(16384)))).toEqual(answer("ok"))
  })

  it("fails closed if the sandbox binding has no realm and recovers on the next call", async () => {
    // Cell obtains the binding directly from QuickJS. Supply the harness's
    // unavailable binding once, without replacing the evaluator or dispatcher.
    const binding = vi.spyOn(QuickJSSandbox, "make", "get").mockReturnValueOnce(Effect.succeed(Sandbox.makeNoop()))
    const code = cell("ctx.done('ok')")
    try {
      expect(await request(code)).toEqual(answer("Cell failed or reached a limit. Finish with ctx.done(text).", true))
      expect(await request(code)).toEqual(answer("ok"))
    } finally {
      binding.mockRestore()
    }
  })

  it("passes the host confinement policy and the validated arguments to the child", async () => {
    const run = command()
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!
    const hosts = [
      ["linux", false, "1"],
      ["darwin", false, null],
      ["darwin", true, "1"]
    ] as const
    try {
      for (const [platform, strict, jail] of hosts) {
        Object.defineProperty(process, "platform", { ...descriptor, value: platform })
        const output = await run(
          "console.log(JSON.stringify([process.argv.slice(2), process.env.SMITHERS_CI_REQUIRE_JAIL]))",
          strict
        )
        expect(output).toEqual(answer(JSON.stringify({ ok: true, exitCode: 0, result: [["worktree", "list"], jail] })))
      }
    } finally {
      Object.defineProperty(process, "platform", descriptor)
    }
  })

  it("decodes text and empty output and enforces the byte limit separately on both streams", async () => {
    const run = command()
    expect(await run("console.log('plain text'); process.exitCode = 4"))
      .toEqual(answer(JSON.stringify({ ok: false, exitCode: 4, result: "plain text" })))
    expect(await run("console.error('not returned')")).toEqual(
      answer(JSON.stringify({ ok: true, exitCode: 0, result: null }))
    )
    expect(await run("process.stderr.write('é'.repeat(524288)); console.log('true')"))
      .toEqual(answer(JSON.stringify({ ok: true, exitCode: 0, result: true })))
    for (const stream of ["stdout", "stderr"]) {
      expect(await run("process." + stream + ".write('é'.repeat(524289))"))
        .toEqual(answer(JSON.stringify({ ok: false, reason: "CI invocation unavailable, timed out or too large" })))
    }
  })
})
