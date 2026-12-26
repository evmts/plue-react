import * as Effect from "effect/Effect"
import { homedir } from "node:os"
import { describe, expect, test } from "vitest"
import * as Environment from "../../bridge/Environment.ts"
import type * as Wire from "../../src/bridge/Wire.ts"
import { collect, connect, program, raw, run, serve, texts } from "./harness.ts"

const HANDED = "correct-horse-battery-staple"
const KEPT = "9f8e7d6c5b4a-not-for-the-agent"
/** The terminal the bridge is started in: one variable handed to the agent by name, and one that is not. */
const visitor = { ...process.env, HOME: homedir(), MY_LOGIN: HANDED, CLOUD_SECRET_KEY: KEPT, EDITOR: "vi" }

describe("what the agent gets", () => {
  test("is what a program needs to start, and what the visitor named", () => {
    const env = Environment.forAgent(visitor, ["MY_LOGIN"])
    expect(env).toMatchObject({ HOME: homedir(), MY_LOGIN: HANDED })
    expect(env).not.toHaveProperty("CLOUD_SECRET_KEY")
    expect(env).not.toHaveProperty("EDITOR")
    expect(Environment.forAgent({ LC_ALL: "C", LC_TOKEN: "x", LANG: undefined }, [])).toEqual({ LC_ALL: "C" })
  })

  test("short values are not treated as secrets", () => {
    expect(Environment.secrets({ API_KEY: "true", DEBUG: "1" }, ["DEBUG"], ["/work"])).toEqual(["/work"])
  })
})

test("no environment value, folder or home reaches the page or the terminal, even split across chunks", () =>
  run(Effect.gen(function*() {
    const bridge = yield* program({ env: visitor, flags: ["--env", "MY_LOGIN"] })
    const code = yield* bridge.code
    const page = yield* raw(bridge.port)
    const frames: Array<string> = []
    /** Reads until a frame or an event of this type. */
    const until = (type: Wire.ToPage["type"] | "done") =>
      Effect.gen(function*() {
        while (true) {
          const frame = yield* page.next
          frames.push(JSON.stringify(frame))
          if ("closed" in frame || frame.type === type || frame.type === "event" && frame.event.type === type) return
        }
      })
    page.send({ type: "pair", code })
    yield* until("paired")
    page.send({ type: "run", request: { id: "run-1", prompt: "leak" } })
    yield* until("done")
    // The agent never got this one. Were it to find it somewhere, it would still not pass.
    page.send({ type: "run", request: { id: "run-2", prompt: `found ${KEPT}` } })
    yield* until("done")
    const sent = frames.join("\n")
    expect(sent).toContain("found [redacted]")
    for (const secret of [HANDED, KEPT, homedir(), bridge.folder]) expect(sent).not.toContain(secret)
    // The folder and the variables' names are printed to the visitor. Their values are not.
    expect(bridge.stdout()).toMatch(/Variables .*\bMY_LOGIN\b/)
    for (const secret of [HANDED, KEPT]) expect(bridge.stdout() + bridge.stderr()).not.toContain(secret)
    expect(bridge.stderr()).not.toContain(bridge.folder)
    expect(bridge.stderr()).toContain("bridge.run")
  })))

test("the same agent does say them when nothing is scrubbed, so the test above can fail", () =>
  run(Effect.gen(function*() {
    const bridge = yield* serve({ env: Environment.forAgent(visitor, ["MY_LOGIN"]), secrets: [] })
    const { runner } = yield* connect(bridge.port, yield* bridge.code)
    const said = texts(yield* collect(runner, "leak"))
    for (const secret of [HANDED, homedir(), bridge.folder]) expect(said).toContain(secret)
  })))
