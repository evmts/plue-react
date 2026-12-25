/** Real sockets, a real bridge and a real agent process for the bridge's tests. */
import * as NodeWS from "@effect/platform-node/NodeWS"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Queue from "effect/Queue"
import type * as Scope from "effect/Scope"
import * as Socket from "effect/socket/Socket"
import * as Stream from "effect/Stream"
import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Bridge from "../../bridge/Bridge.ts"
import * as Environment from "../../bridge/Environment.ts"
import * as LocalRunner from "../../src/bridge/LocalRunner.ts"
import * as Wire from "../../src/bridge/Wire.ts"
import type { RunEvent } from "../../src/contract.ts"

export const ORIGIN = "https://agent.smithers.sh"
export const AGENT = fileURLToPath(new URL("./fixtures/agent.mjs", import.meta.url))

export type Serve = Partial<Omit<Bridge.Options, "onCode" | "folder" | "command" | "port">> & {
  /** Flags for the fixture agent. */
  readonly agent?: ReadonlyArray<string>
  readonly command?: Bridge.Options["command"]
}

export interface Served {
  readonly folder: string
  readonly port: number
  /** The next code the bridge prints. */
  readonly code: Effect.Effect<string>
  /** Everything the bridge logged so far, as text. */
  readonly logs: ReadonlyArray<string>
  /** Why the bridge stopped itself. */
  readonly stopped: Effect.Effect<Bridge.BridgeStopped>
}

/** Each test worker's own ports, 25 of them in turn, so suites that run side by side don't meet. */
const firstPort = 23_000 + (Number(process.env.VITEST_POOL_ID ?? 1) - 1) % 4 * 25
let ports = 0

/** The next of this worker's ports that nothing listens on. */
export const freePort: Effect.Effect<number> = Effect.gen(function*() {
  while (true) {
    const port = firstPort + ports++ % 25
    const free = yield* Effect.callback<boolean>((resume) => {
      const server = createServer()
      server.on("error", () => resume(Effect.succeed(false)))
      server.listen(port, "127.0.0.1", () => server.close(() => resume(Effect.succeed(true))))
    })
    if (free) return port
  }
})

export const newFolder = (): string => realpathSync(mkdtempSync(join(tmpdir(), "agent-bridge-")))

/** A bridge in this process on a free port, sharing a new folder with the fixture agent. */
export const serve = (options: Serve = {}): Effect.Effect<Served, never, Scope.Scope> =>
  Effect.gen(function*() {
    const folder = newFolder()
    const port = yield* freePort
    const codes = yield* Queue.unbounded<string>()
    const logs: Array<string> = []
    const { agent = [], ...rest } = options
    const fiber = yield* Bridge.serve({
      command: [process.execPath, AGENT, "--pids", folder, ...agent],
      env: Environment.forAgent(process.env, []),
      permission: "reject",
      name: "fixture",
      origins: [ORIGIN],
      port,
      secrets: [folder],
      ...rest,
      folder,
      onCode: (code) => Queue.offer(codes, code)
    }).pipe(
      Effect.provide(Logger.layer([Logger.map(Logger.formatLogFmt, (line) => void logs.push(line))])),
      Effect.forkScoped
    )
    yield* Queue.peek(codes)
    return { folder, port, code: Queue.take(codes), logs, stopped: Effect.flip(Fiber.join(fiber)) }
  })

/** The page's adapter, as a page at `origin` would open it: only a browser may set `Origin` itself. */
export const connect = (port: number, code: string, origin = ORIGIN) =>
  LocalRunner.connectWith({ port, code }).pipe(
    Effect.provide(Layer.succeed(
      Socket.WebSocketConstructor,
      (url, protocols) => {
        const socket = new NodeWS.WebSocket(url, protocols as Array<string>, { headers: { origin } })
        return socket as unknown as globalThis.WebSocket
      }
    ))
  )

export const collect = (runner: LocalRunner.Connection["runner"], prompt: string, id = "run-1") =>
  Stream.runCollect(runner.run({ id, prompt }))

export const texts = (events: ReadonlyArray<RunEvent>) =>
  events.flatMap((event) => event.type === "text" ? [event.text] : []).join("")

export interface Raw {
  readonly send: (frame: unknown) => void
  /** Each frame the bridge sent, decoded, then how the socket closed. */
  readonly next: Effect.Effect<Wire.ToPage | { readonly closed: number }>
  readonly close: () => void
}

/** A socket that says whatever a test wants, for what the page's adapter would never send. */
export const raw = (
  port: number,
  options: { readonly origin?: string; readonly host?: string; readonly path?: string; readonly protocol?: string } = {}
) =>
  Effect.gen(function*() {
    const said = yield* Queue.unbounded<Wire.ToPage | { readonly closed: number }>()
    const socket = yield* Effect.acquireRelease(
      Effect.sync(() =>
        new NodeWS.WebSocket(`ws://127.0.0.1:${port}${options.path ?? Wire.PATH}`, [options.protocol ?? Wire.SUBPROTOCOL], {
          headers: { origin: options.origin ?? ORIGIN, ...(options.host === undefined ? {} : { host: options.host }) }
        })
      ),
      (socket) => Effect.sync(() => socket.terminate())
    )
    const opened = yield* Effect.callback<number>((resume) => {
      socket.on("open", () => resume(Effect.succeed(101)))
      socket.on("unexpected-response", (_request, response) => resume(Effect.succeed(response.statusCode ?? 0)))
      socket.on("error", () => resume(Effect.succeed(0)))
      socket.on("message", (data) => Queue.offerUnsafe(said, JSON.parse(String(data)) as Wire.ToPage))
      socket.on("close", (code) => Queue.offerUnsafe(said, { closed: code }))
    })
    const client: Raw = {
      send: (frame) => socket.send(typeof frame === "string" || frame instanceof Uint8Array ? frame : JSON.stringify(frame)),
      next: Queue.take(said),
      close: () => socket.close()
    }
    return { opened, ...client }
  })

/** The pid the fixture wrote, once it has. */
export const pidOf = (folder: string, name: "agent" | "child") =>
  Effect.gen(function*() {
    const file = join(folder, `${name}.pid`)
    while (!existsSync(file) || readFileSync(file, "utf8") === "") yield* Effect.sleep(10)
    return Number(readFileSync(file, "utf8"))
  })

/** Whether a process still runs. One that has exited and waits for its parent to notice (state `Z`) does not. */
export const alive = (pid: number): boolean => {
  try {
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z")
  } catch {
    return false
  }
}

/** Waits until `pid` is gone; true when it went in time. */
export const gone = (pid: number, withinMs = 8000) =>
  Effect.gen(function*() {
    for (let waited = 0; waited < withinMs; waited += 20) {
      if (!alive(pid)) return true
      yield* Effect.sleep(20)
    }
    return false
  })

const signalGroup = (pid: number | undefined, name: NodeJS.Signals): void => {
  try {
    if (pid !== undefined) process.kill(-pid, name)
  } catch {
    // The group is gone.
  }
}

export interface Cli {
  /** Everything it printed so far: what the visitor reads, and its log. */
  readonly stdout: () => string
  readonly stderr: () => string
  /** Waits until stdout matches. */
  readonly says: (pattern: RegExp) => Effect.Effect<RegExpExecArray>
  readonly code: Effect.Effect<string>
  readonly signal: (name: NodeJS.Signals) => void
  /** What a terminal does for Ctrl-C: signals every process of the program's group. */
  readonly ctrlC: () => void
  readonly exit: Effect.Effect<number | null>
}

/** A program as a visitor's terminal starts it, in a process group of its own, which is killed when the test ends. */
export const terminal = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly env?: NodeJS.ProcessEnv; readonly cwd?: string } = {}
): Effect.Effect<Cli, never, Scope.Scope> =>
  Effect.gen(function*() {
    const child = yield* Effect.acquireRelease(
      Effect.sync(() => spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: "pipe", detached: true })),
      (child) => Effect.sync(() => signalGroup(child.pid, "SIGKILL"))
    )
    const printed = { stdout: "", stderr: "" }
    child.stdin.end()
    child.stdout.on("data", (data) => printed.stdout += data)
    child.stderr.on("data", (data) => printed.stderr += data)
    let ended: number | null | undefined
    child.on("error", (error) => printed.stderr += error.message)
    child.on("close", (code) => ended = code)
    const says = (pattern: RegExp) =>
      Effect.gen(function*() {
        while (true) {
          const match = pattern.exec(printed.stdout)
          if (match !== null) return match
          if (ended !== undefined) throw new Error(`It ended before it said ${pattern}: ${printed.stdout}${printed.stderr}`)
          yield* Effect.sleep(10)
        }
      })
    return {
      stdout: () => printed.stdout,
      stderr: () => printed.stderr,
      says,
      code: Effect.map(says(/Pairing code: \d+\.(\w+)/), (match) => match[1] ?? ""),
      signal: (name) => void child.kill(name),
      ctrlC: () => signalGroup(child.pid, "SIGINT"),
      exit: Effect.gen(function*() {
        while (ended === undefined) yield* Effect.sleep(10)
        return ended
      })
    }
  })

export const MAIN = fileURLToPath(new URL("../../bridge/main.ts", import.meta.url))

/** The bridge's own process, sharing a new folder with the fixture agent. */
export const program = (options: { readonly flags?: ReadonlyArray<string>; readonly env?: NodeJS.ProcessEnv } = {}) =>
  Effect.gen(function*() {
    const folder = newFolder()
    const port = yield* freePort
    const cli = yield* terminal(process.execPath, [
      MAIN,
      ...["--dir", folder, "--port", String(port), "--name", "fixture", ...options.flags ?? []],
      ...["--", process.execPath, AGENT, "--pids", folder]
    ], options.env === undefined ? {} : { env: options.env })
    return { ...cli, folder, port }
  })

/** Runs a test's effect. Its scope closes before Vitest's own time limit, so a test that hangs leaves no process. */
export const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(Effect.scoped(effect).pipe(Effect.timeout("25 seconds")))
