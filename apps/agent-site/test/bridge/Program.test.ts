/** The bridge as a visitor runs it: its own process, started from a terminal. */
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import { existsSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"
import { isOrigin } from "../../bridge/Command.ts"
import { AGENT, alive, collect, connect, freePort, gone, MAIN, pidOf, program, run, serve, terminal, texts } from "./harness.ts"

const REPO = fileURLToPath(new URL("../../../../", import.meta.url))
/** The pnpm that runs these tests, which need not be on the path. */
const PNPM = process.env.npm_execpath === undefined ? ["pnpm"] : [process.execPath, process.env.npm_execpath]

describe("the command line", () => {
  test("--help says how to start it", () =>
    run(Effect.gen(function*() {
      const help = yield* terminal(process.execPath, [MAIN, "--help"])
      expect(yield* help.exit).toBe(0)
      for (const flag of ["--dir", "--port", "--origin", "--env", "--name", "--allow-permissions"]) {
        expect(help.stdout()).toContain(flag)
      }
    })))

  test.each<[string, ReadonlyArray<string>, string]>([
    ["no folder", ["--", "agent"], "Missing required flag: --dir"],
    ["a folder that isn't there", ["--dir", "/no/such/folder", "--", "agent"], "--dir /no/such/folder is not a folder."],
    ["a file as the folder", ["--dir", AGENT, "--", "agent"], "is not a folder."],
    ["no command", ["--dir", "."], "Missing required argument: command"],
    ["a port out of range", ["--dir", ".", "--port", "70000", "--", "agent"], "a port from 1 to 65535"],
    ["an origin with a path", ["--dir", ".", "--origin", "https://a.example/x", "--", "agent"], "with nothing after it"],
    ["any origin", ["--dir", ".", "--origin", "*", "--", "agent"], "with nothing after it"],
    ["a variable that isn't set", ["--dir", ".", "--env", "NOT_SET_HERE", "--", "agent"], "--env NOT_SET_HERE is not set"],
    ["a variable with its value", ["--dir", ".", "--env", "KEY=hunter2hunter2", "--", "agent"], "not its value"],
    ["a flag it doesn't have", ["--dir", ".", "--host", "0.0.0.0", "--", "agent"], "--host"]
  ])("%s is a clear error, and nothing is served", (_, args, message) =>
    run(Effect.gen(function*() {
      const cli = yield* terminal(process.execPath, [MAIN, ...args])
      expect(yield* cli.exit).toBe(1)
      const said = cli.stdout() + cli.stderr()
      expect(said).toContain(message)
      expect(said).not.toContain("Pairing code")
      expect(said).not.toContain("hunter2hunter2")
    })))

  test("an origin is https, or http on this machine, written as a browser sends it", () => {
    const good = ["https://a.example", "https://a.example:8443", "http://localhost:5173", "http://127.0.0.1:4000"]
    const bad = ["http://a.example", "https://A.example", "https://a.example/", "https://a.example:443", "null", "", "file://"]
    expect([...good, ...bad].filter(isOrigin)).toEqual(good)
  })

  test("says what is shared before a page can pair, and starts nothing", () =>
    run(Effect.gen(function*() {
      const bridge = yield* program({ flags: ["--origin", "http://localhost:5173"] })
      const code = yield* bridge.code
      const shared = bridge.stdout().slice(0, bridge.stdout().indexOf("Pairing code"))
      expect(shared).toContain(`Folder       ${bridge.folder}`)
      expect(shared).toContain(`Command      ${process.execPath} ${AGENT}`)
      expect(shared).toContain(`Address      127.0.0.1:${bridge.port}, this machine only`)
      expect(shared).toContain("Pages        https://agent.smithers.sh, http://localhost:5173")
      expect(shared).toContain("Permissions  rejected")
      expect(shared).toContain("Stop with Ctrl-C.")
      const link = `#connect=${bridge.port}\\.${code}`
      yield* bridge.says(new RegExp(`https://agent\\.smithers\\.sh/${link}\nhttp://localhost:5173/${link}`))
      expect(existsSync(join(bridge.folder, "agent.pid"))).toBe(false)
    })))

  test("through pnpm, a relative folder is the visitor's, not the package's, and Ctrl-C stops it", () =>
    run(Effect.gen(function*() {
      const port = yield* freePort
      const [pnpm = "", ...first] = PNPM
      const script = [...first, "--filter", "@smthrs/agent-site", "bridge"]
      const args = ["--dir", "apps", "--port", String(port), "--", "agent", "--dir", "x"]
      const cli = yield* terminal(pnpm, [...script, ...args], { cwd: REPO })
      yield* cli.code
      expect(cli.stdout()).toContain(`Folder       ${realpathSync(join(REPO, "apps"))}\n`)
      expect(cli.stdout()).toContain("Command      agent --dir x\n")
      cli.ctrlC()
      yield* cli.exit
      expect(yield* Effect.flip(connect(port, yield* cli.code))).toMatchObject({ code: "bridge_unreachable" })
    })))
})

describe("stopping it", () => {
  test.each<[NodeJS.Signals, number | null, string]>([
    ["SIGINT", 0, "child"],
    ["SIGINT", 0, "detached"],
    ["SIGTERM", 0, "child"],
    ["SIGHUP", null, "child"],
    ["SIGKILL", null, "child"],
    ["SIGKILL", null, "detached"]
  ])(
    "%s (exit %s) in the middle of a run leaves no agent and no %s process",
    (signal, code, prompt) =>
      run(Effect.gen(function*() {
        const bridge = yield* program()
        const { lost, runner } = yield* connect(bridge.port, yield* bridge.code)
        const said = yield* Effect.forkScoped(collect(runner, prompt))
        const agent = yield* pidOf(bridge.folder, "agent")
        const child = yield* pidOf(bridge.folder, "child")
        expect([alive(agent), alive(child)]).toEqual([true, true])
        bridge.signal(signal)
        expect(yield* bridge.exit).toBe(code)
        expect([yield* gone(agent), yield* gone(child)]).toEqual([true, true])
        yield* lost
        expect((yield* Fiber.join(said)).at(-1)).toMatchObject({ type: "failed", code: "bridge_lost" })
      }))
  )
})

test("a port in use is a clear error", () =>
  run(Effect.gen(function*() {
    const first = yield* serve()
    const cli = yield* terminal(process.execPath, [MAIN, "--dir", ".", "--port", String(first.port), "--", "agent"])
    expect(yield* cli.exit).toBe(1)
    expect(cli.stdout() + cli.stderr()).toContain(`Port ${first.port} is in use. Pick another with --port.`)
    expect(cli.stdout()).not.toContain("Pairing code")
    expect(texts(yield* collect((yield* connect(first.port, yield* first.code)).runner, "mine"))).toBe("You said: mine.")
  })))

test("five wrong codes end it", () =>
  run(Effect.gen(function*() {
    const bridge = yield* program()
    yield* bridge.code
    for (let n = 0; n < 5; n++) yield* Effect.flip(connect(bridge.port, "a".repeat(12)))
    expect(yield* bridge.exit).toBe(1)
    expect(bridge.stdout() + bridge.stderr()).toContain("Too many wrong pairing codes. Start the bridge again.")
  })))
