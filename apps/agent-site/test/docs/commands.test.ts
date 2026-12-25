import * as NodeWS from "@effect/platform-node/NodeWS"
import { type ChildProcess, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, readFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"
import * as Agent from "../../bridge/Agent.ts"
import * as Bridge from "../../bridge/Bridge.ts"
import * as Pairing from "../../bridge/Pairing.ts"
import type { RunEvent } from "../../src/contract.ts"
import * as Wire from "../../src/bridge/Wire.ts"
import { app, code, fences, GUIDE, read, root, section, table } from "./markdown.ts"

const guide = read(GUIDE)
const SITE = "https://agent.smithers.sh"
const FIXTURE = join(root, "packages/smithers/agent/test/fixtures/acp-test-agent.mjs")
const manifest = JSON.parse(read("apps/agent-site/package.json")) as { readonly scripts: { readonly bridge: string } }

/** The one documented bridge command that has `flag`, or the plain one. */
const documented = (flag?: string): ReadonlyArray<string> => {
  const prefix = "pnpm --filter @smthrs/agent-site bridge "
  const found = fences(guide).filter(({ language }) => language === "bash").flatMap(({ body }) => body.split("\n"))
    .filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length).split(" "))
    .filter((words) => flag === undefined ? !words.includes("--origin") && !words.includes("--allow-permissions") : words.includes(flag))
  expect(found, `commands with ${flag ?? "no optional flag"}`).toHaveLength(1)
  return found[0]!
}

const freePort = async (): Promise<number> => {
  for (let port = 24_000; port < 24_100; port++) {
    const server = createServer()
    const free = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false))
      server.listen(port, "127.0.0.1", () => resolve(true))
    })
    if (!free) continue
    await new Promise((resolve) => server.close(resolve))
    return port
  }
  throw new Error("no free port")
}

const running = new Set<ChildProcess>()
afterEach(() => {
  for (const child of running) child.kill("SIGKILL")
  running.clear()
})

const until = async <A>(what: string, read: () => A | undefined): Promise<A> => {
  for (let waited = 0; waited < 20_000; waited += 25) {
    const value = read()
    if (value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${what}`)
}

/**
 * Runs a documented command as its package script does. Only what the page tells the reader to replace is replaced: the
 * folder, and `my-agent` by this repository's test agent. The port is a free one, so a bridge already running is left alone.
 */
const start = async (words: ReadonlyArray<string>, options: { readonly env?: Record<string, string>; readonly recordTo?: string } = {}) => {
  const folder = mkdtempSync(join(tmpdir(), "agent-site-docs-"))
  const port = await freePort()
  const agent = [...options.recordTo === undefined ? [] : [process.execPath, join(app, "test/docs/recorder.mjs"), options.recordTo], process.execPath, FIXTURE]
  const args = words.flatMap((word) =>
    word === "/path/to/project" ? [folder] : word === "my-agent" ? agent : word === "--" ? ["--port", String(port), "--"] : [word]
  )
  const [node, ...script] = manifest.scripts.bridge.split(" ")
  expect(node).toBe("node")
  const child = spawn(process.execPath, [...script, ...args], {
    cwd: app,
    env: { PATH: process.env.PATH, HOME: folder, TMPDIR: folder, ...options.env },
    stdio: ["pipe", "pipe", "pipe"]
  })
  running.add(child)
  child.stdin.end()
  let output = ""
  let log = ""
  child.stdout.on("data", (text) => output += text)
  child.stderr.on("data", (text) => log += text)
  const pairing = await until("a pairing code", () => {
    if (child.exitCode !== null) throw new Error(`the bridge exited with ${child.exitCode}: ${output}${log}`)
    return /^Pairing code: (\S+)/m.exec(output)?.[1]
  })
  return { child, port, pairing, code: pairing.split(".")[1]!, output: () => output, log: () => log }
}

/** A page: a socket with an origin, as a browser opens it. */
const open = async (port: number, origin = SITE) => {
  const socket = new NodeWS.WebSocket(`ws://127.0.0.1:${port}${Wire.PATH}`, [Wire.SUBPROTOCOL], { headers: { origin } })
  const frames: Array<Wire.ToPage> = []
  socket.on("message", (data) => frames.push(JSON.parse(String(data)) as Wire.ToPage))
  await once(socket, "open")
  const events = (id: string) => frames.flatMap((frame) => frame.type === "event" && frame.event.id === id ? [frame.event] : [])
  return {
    socket,
    frames,
    send: (frame: Wire.ToBridge) => socket.send(JSON.stringify(frame)),
    pair: async (code: string) => {
      socket.send(JSON.stringify({ type: "pair", code }))
      return until("an answer to the code", () => frames.find(({ type }) => type === "paired" || type === "refused"))
    },
    run: async (id: string, prompt: string): Promise<ReadonlyArray<RunEvent>> => {
      socket.send(JSON.stringify({ type: "run", request: { id, prompt } }))
      await until("the run's end", () => events(id).find(({ type }) => type === "done" || type === "failed" || type === "cancelled"))
      return events(id)
    },
    events
  }
}
const text = (events: ReadonlyArray<RunEvent>) => events.flatMap((event) => event.type === "text" ? [event.text] : []).join("")

test("the documented command prints what the guide shows, and its agent answers the page", async () => {
  const bridge = await start(documented())
  const shown = fences(guide).find(({ language }) => language === "text")!.body
  const plain = (line: string) => line.replace(/\d+\.[a-z0-9]{12}/, "<port>.<code>")
  expect(bridge.output().split("\n").map(plain)).toContain(plain(shown))
  expect(bridge.output()).toContain(`${SITE}/#connect=${bridge.pairing}`)

  const page = await open(bridge.port)
  expect(await page.pair(bridge.code)).toMatchObject({ type: "paired" })
  const events = await page.run("run-1", "leak hello")
  expect(events[0]).toEqual({ type: "started", id: "run-1", source: "local" })
  expect(text(events)).toContain("hello")
  expect(events.at(-1)!.type).toBe("done")

  // A field the protocol doesn't have ends the connection.
  const closed = once(page.socket, "close")
  page.socket.send(JSON.stringify({ type: "cancel", id: "run-1", folder: "/" }))
  await closed
  expect(page.frames.at(-1)).toEqual({ type: "refused", code: "protocol" })

  // A new code once the page is gone, and the old one stays spent.
  const next = await until("a new code", () => [...bridge.output().matchAll(/^Pairing code: \S+\.(\S+)/gm)][1]?.[1])
  expect(next).not.toBe(bridge.code)
  expect(await (await open(bridge.port)).pair(bridge.code)).toEqual({ type: "refused", code: "bridge_refused" })
}, 60_000)

test("a permission request is refused unless the command approves, and then granted once and never for the session", async () => {
  const chosen = async (words: ReadonlyArray<string>, prompts: ReadonlyArray<string>) => {
    const bridge = await start(words)
    const page = await open(bridge.port)
    await page.pair(bridge.code)
    const answers: Array<string> = []
    for (const [index, prompt] of prompts.entries()) answers.push(text(await page.run(`run-${index}`, prompt)))
    return answers
  }
  const [refused] = await chosen(documented(), ["ask permission"])
  expect(refused).toContain("reject_once")
  const [once, sessionWide] = await chosen(documented("--allow-permissions"), ["ask permission", "ask permission allow_always"])
  expect(once).toContain("allow_once")
  expect(sessionWide).toContain("cancelled")
  // The agent echoes its prompt, which names the kind it offers.
  expect(sessionWide!.replaceAll("ask permission allow_always", "")).not.toContain("allow_always")
}, 60_000)

test("the documented --origin lets that page in, and no other", async () => {
  const words = documented("--origin")
  const origin = words[words.indexOf("--origin") + 1]!
  const bridge = await start(words)
  expect(bridge.output()).toContain(`${origin}/#connect=${bridge.pairing}`)
  await expect(open(bridge.port, "http://localhost:5174")).rejects.toThrow("403")
  expect(await (await open(bridge.port, origin)).pair(bridge.code)).toMatchObject({ type: "paired" })
}, 60_000)

test("Ctrl-C stops the bridge and the agent", async () => {
  const bridge = await start(documented())
  const page = await open(bridge.port)
  await page.pair(bridge.code)
  page.send({ type: "run", request: { id: "run-1", prompt: "run `sleep 60`" } })
  await until("the call", () => page.events("run-1").find(({ type }) => type === "call"))
  const closed = once(page.socket, "close")
  bridge.child.kill("SIGINT")
  expect(await once(bridge.child, "exit")).toEqual([0, null])
  await closed
}, 60_000)

test("the flags are the ones the bridge takes", async () => {
  const child = spawn(process.execPath, [...manifest.scripts.bridge.split(" ").slice(1), "--help"], { cwd: app, stdio: ["pipe", "pipe", "pipe"] })
  running.add(child)
  child.stdin.end()
  let help = ""
  child.stdout.on("data", (text) => help += text)
  await once(child, "close")
  const own = help.slice(help.indexOf("FLAGS"), help.indexOf("GLOBAL FLAGS"))
  const taken = [...own.matchAll(/^\s+(--[a-z-]+)/gm)].map((match) => match[1]!)
  expect(taken.length).toBeGreaterThan(0)
  const written = table(section(guide, "Flags")).map(([flag]) => code(flag!).split(" ")[0]!)
  expect([...written].sort()).toEqual([...taken].sort())
}, 60_000)

test("the agent gets the documented variables and no other", async () => {
  const sentence = /gives your agent ([\s\S]*?) from your terminal/.exec(guide)![1]!
  const names = [...sentence.matchAll(/`([^`]+)`/g)].map((match) => match[1]!.replace("*", "ALL"))
  const env = Object.fromEntries(names.filter((name) => !["PATH", "HOME", "TMPDIR"].includes(name)).map((name) => [name, "C"]))
  const bridge = await start(documented(), { env: { ...env, NOT_NAMED: "1" } })
  const printed = /^ *Variables +(.+)$/m.exec(bridge.output())![1]!.split(", ")
  expect(printed.sort()).toEqual([...names].sort())
}, 60_000)

test("the documented ACP methods are the ones that pass between the bridge and an agent", async () => {
  const recordTo = join(mkdtempSync(join(tmpdir(), "agent-site-docs-")), "acp.jsonl")
  const bridge = await start(documented(), { recordTo })
  const page = await open(bridge.port)
  await page.pair(bridge.code)
  await page.run("run-1", "ask permission\nread a file")
  page.send({ type: "run", request: { id: "run-2", prompt: "run `sleep 60`" } })
  await until("the call", () => page.events("run-2").find(({ type }) => type === "call"))
  page.send({ type: "cancel", id: "run-2" })
  await until("the end", () => page.events("run-2").find(({ type }) => type === "cancelled"))

  const passed = readFileSync(recordTo, "utf8").trim().split("\n").map((line) =>
    JSON.parse(line) as { readonly from: string; readonly message: { readonly id?: unknown; readonly method?: string; readonly error?: { readonly code: number } } })
  const methods = [...new Set(passed.flatMap(({ from, message }) => message.method === undefined ? [] : [`${from} ${message.method}`]))]
  const refused = "Agent fs/read_text_file"
  expect(methods).toContain(refused)
  const written = table(section(guide, "The bridge and your agent")).map(([method, from]) => `${from} ${code(method!)}`)
  expect(written.sort()).toEqual(methods.filter((method) => method !== refused).sort())
  const error = passed.find(({ from, message }) => from === "Bridge" && message.error !== undefined)
  expect(section(guide, "The bridge and your agent")).toContain(`\`${error?.message.error?.code}\``)
}, 60_000)

test("the times and counts the guide gives are the bridge's", () => {
  const words = guide.replace(/\s+/g, " ")
  expect(Pairing.RULES).toEqual({ lifetimeMs: 5 * 60_000, attempts: 5 })
  expect(words).toContain("(one page, 5 minutes)")
  expect(words).toContain("After five wrong codes in a row it stops")
  expect(words).toContain("older than five minutes")
  expect(Agent.STOP_GRACE_MS).toBe(2_000)
  expect(words).toContain("doesn't leave by itself in two seconds")
  expect(Bridge.TIMES.startMs).toBe(60_000)
  expect(words).toContain("took over a minute to be ready")
})
