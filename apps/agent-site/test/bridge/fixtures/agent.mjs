#!/usr/bin/env node
// A small agent for tests that speaks the Agent Client Protocol on stdio, one JSON-RPC message a line. No model, no
// network, no dependencies. It does what the first word of the prompt says and answers anything else with an echo.
//
//   node agent.mjs [--pids <folder>] [--deaf] [--broken-start | --silent-start | --exit-start]
//
//   (anything)   streams an answer in four chunks around one finished tool call
//   slow         streams a chunk every 50 ms until it is cancelled
//   stubborn     the same, and ignores the cancel; with --deaf it ignores SIGTERM too
//   child        starts a process of its own, then does nothing until it is cancelled
//   detached     the same, in a new process group, which lets go of the agent's
//   permission   asks for permission and says which option the client chose
//   files        asks the client for a file and a terminal, and says the error codes it got
//   late         names a tool call first and says its input later
//   fails        a tool call that fails, with a reason in its output
//   crash        writes to stderr and exits with code 3 in the middle of the turn
//   error        answers the prompt with a JSON-RPC error that quotes a path
//   garbage      writes lines that are not the protocol, then answers as usual
//   nonsense     answers the prompt with a stop reason the protocol doesn't have
//   refuse       ends the turn with the stop reason `refusal`
//   flood [N]    sends N KiB of text, or text without end
//   line         writes one endless line
//   steps N      makes N tool calls
//   leak         says its folder, home and whole environment: in text split across chunks, and in a tool call
//
// With --pids it writes `agent.pid` and `child.pid` there, so a test can check that neither is left.
import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"

const flags = process.argv.slice(2)
const pids = flags.includes("--pids") ? flags[flags.indexOf("--pids") + 1] : undefined
const pid = (name, value) => pids === undefined ? undefined : writeFileSync(join(pids, `${name}.pid`), String(value))
pid("agent", process.pid)
if (flags.includes("--exit-start")) process.exit(4)
if (flags.includes("--deaf")) process.on("SIGTERM", () => {})

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
const pause = (ms) => new Promise((done) => setTimeout(done, ms))
const session = "session-1"
const update = (value) => send({ method: "session/update", params: { sessionId: session, update: value } })
const say = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
const text = (value) => [{ type: "content", content: { type: "text", text: value } }]

let folder = ""
let cancelled = false
let requests = 0
const answers = new Map()
const ask = (method, params) =>
  new Promise((answer) => {
    const id = `agent-${++requests}`
    answers.set(id, answer)
    send({ id, method, params })
  })

const tool = async (id, output) => {
  const rawInput = { path: join(folder, "README.md") }
  update({ sessionUpdate: "tool_call", toolCallId: id, title: "Read a file", kind: "read", status: "in_progress", rawInput })
  await pause(5)
  update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: text(output) })
}

const turns = {
  slow: async () => {
    for (let n = 0; !cancelled; n++) {
      say(`${n} `)
      await pause(50)
    }
    return "cancelled"
  },
  stubborn: async () => {
    for (let n = 0;; n++) {
      say(`${n} `)
      await pause(50)
    }
  },
  detached: () => turns.child(true),
  child: async (detached) => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "pipe", detached: detached === true })
    child.stdin.end()
    pid("child", child.pid)
    say("started")
    while (!cancelled) await pause(20)
    return "cancelled"
  },
  permission: async () => {
    const answer = await ask("session/request_permission", {
      sessionId: session,
      toolCall: { toolCallId: "write", title: "Write a file" },
      options: ["allow_always", "allow_once", "reject_once"].map((kind) => ({ optionId: kind, name: kind, kind }))
    })
    say(`chose ${answer.result?.outcome?.optionId ?? answer.result?.outcome?.outcome}`)
  },
  files: async () => {
    const file = await ask("fs/read_text_file", { sessionId: session, path: join(folder, "README.md") })
    const terminal = await ask("terminal/create", { sessionId: session, command: "true" })
    say(`file ${file.error?.code} terminal ${terminal.error?.code}`)
  },
  late: async () => {
    update({ sessionUpdate: "tool_call", toolCallId: "late", title: "Tool", kind: "execute", status: "pending", rawInput: {} })
    await pause(30)
    update({ sessionUpdate: "tool_call_update", toolCallId: "late", title: "Run tests", rawInput: { command: "pnpm test" } })
    update({ sessionUpdate: "tool_call_update", toolCallId: "late", status: "completed", rawOutput: { exit: 0 } })
  },
  fails: async () => {
    update({ sessionUpdate: "tool_call", toolCallId: "bad", title: "Run tests", kind: "execute", status: "in_progress" })
    update({ sessionUpdate: "tool_call_update", toolCallId: "bad", status: "failed", content: text(`ENOENT ${folder}/secret`) })
    say("It failed.")
  },
  crash: async () => {
    say("about to stop")
    process.stderr.write(`fatal: ${folder} ${JSON.stringify(process.env)}\n`)
    await pause(20)
    process.exit(3)
  },
  garbage: async () => {
    process.stdout.write("this is not JSON\n\n{\"jsonrpc\":\"1.0\"}\n")
    send({ method: "session/update", params: { sessionId: session, update: "no" } })
    send({ id: 999, result: {} })
    say("still here")
  },
  nonsense: async () => "nonsense",
  refuse: async () => "refusal",
  flood: async (n = Infinity) => {
    for (let sent = 0; sent < Number(n) && !cancelled; sent += 64) {
      say("x".repeat(64 * 1024))
      await pause(0)
    }
  },
  line: async () => {
    while (!cancelled) {
      process.stdout.write("y".repeat(256 * 1024))
      await pause(1)
    }
  },
  steps: async (n) => {
    for (let step = 0; step < Number(n) && !cancelled; step++) await tool(`step-${step}`, "ok")
  },
  leak: async () => {
    const everything = [folder, process.env.HOME, process.cwd(), ...Object.values(process.env)].join(" | ")
    for (let at = 0; at < everything.length; at += 7) say(everything.slice(at, at + 7))
    const toolCallId = `call ${folder}`
    const rawInput = { everything, [everything]: 1 }
    update({ sessionUpdate: "tool_call", toolCallId, title: `Read ${folder}/a`, kind: "read", status: "in_progress", rawInput })
    update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: everything })
  }
}

const echo = async (prompt) => {
  say("You ")
  say("said: ")
  await tool("read", "2 lines")
  say(prompt)
  say(".")
}

const prompt = async (id, params) => {
  cancelled = false
  const said = params.prompt.map((block) => block.text ?? "").join("")
  const [word = "", argument] = said.trim().split(/\s+/)
  if (word === "error") return send({ id, error: { code: -32000, message: `Not signed in: ${folder}/login` } })
  const reason = Object.hasOwn(turns, word) ? await turns[word](argument) : await echo(said)
  send({ id, result: { stopReason: reason ?? (cancelled ? "cancelled" : "end_turn") } })
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, ...rest } = JSON.parse(line)
  if (method === undefined) return void answers.get(id)?.(rest)
  if (method === "initialize") {
    if (flags.includes("--silent-start")) return
    return send({ id, result: flags.includes("--broken-start") ? {} : { protocolVersion: 1, agentCapabilities: {} } })
  }
  if (method === "session/new") {
    folder = params.cwd
    return send({ id, result: { sessionId: session } })
  }
  if (method === "session/prompt") return void prompt(id, params)
  if (method === "session/cancel") return void (cancelled = true)
  send({ id, error: { code: -32601, message: "Method not found" } })
})
