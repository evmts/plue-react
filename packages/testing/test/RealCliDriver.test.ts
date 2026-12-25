import { NodeHost } from "@smthrs/platform-node"
import { Effect, FileSystem } from "effect"
import { tmpdir } from "node:os"
import { join, posix, win32 } from "node:path"
import { describe, expect, it } from "vitest"
import { cliEnvironment } from "../src/internal/CliEnvironment.ts"
import * as ProcessTable from "../src/ProcessTable.ts"
import * as Driver from "../src/RealCliDriver.ts"

const run = <A, E>(effect: Effect.Effect<A, E, NodeHost.NodeHost>) =>
  Effect.runPromise(effect.pipe(Effect.provide(NodeHost.layer)))
const node = (source: string, options: Partial<Driver.Options> = {}) =>
  Driver.make({ executable: process.execPath, args: ["-e", source], ...options })

describe("isolated real CLI driver", () => {
  it("supports an executable with no arguments or input", async () => {
    expect(await run(Driver.execute({ executable: process.execPath, cwd: tmpdir() })))
      .toEqual({ code: 0, stdout: "", stderr: "" })
  })

  it("uses fresh home and XDG state and removes it after the scope", async () => {
    const root = await run(Effect.scoped(Effect.gen(function*() {
      const first = yield* node("console.log(process.env.HOME); console.error('diagnostic'); process.exitCode=7")
      const second = yield* node("console.log(process.env.HOME)")
      expect(first.root).not.toBe(second.root)
      const result = yield* first.run([])
      expect(result).toEqual({ code: 7, stdout: `${first.home}\n`, stderr: "diagnostic\n" })
      expect(yield* (yield* FileSystem.FileSystem).exists(first.cwd)).toBe(true)
      return first.root
    })))
    expect(
      await run(Effect.gen(function*() {
        return yield* (yield* FileSystem.FileSystem).exists(root)
      }))
    ).toBe(false)
  })

  it("passes literal argv and an explicit environment without inheriting credentials", async () => {
    const previous = process.env.SMTHRS_AMBIENT_MARKER
    process.env.SMTHRS_AMBIENT_MARKER = "parent-only"
    try {
      const value = await run(Effect.scoped(Effect.gen(function*() {
        const driver = yield* node("console.log(JSON.stringify({args:process.argv.slice(1),env:process.env}))", {
          env: { PATH: process.env.PATH ?? "", FIXTURE: "kept", HOME: "/ignored" }
        })
        return { driver, result: yield* driver.run(["a b", "$(false)", "'quoted'"]) }
      })))
      const output = JSON.parse(value.result.stdout)
      expect(output.args).toEqual(["a b", "$(false)", "'quoted'"])
      expect(output.env.HOME).toBe(value.driver.home)
      expect(output.env.FIXTURE).toBe("kept")
      expect(output.env.SMITHERS_AUTH_FILE).toBe(join(value.driver.home, "auth.json"))
      expect(output.env.SMITHERS_DISABLE_SYSTEM_KEYRING).toBe("1")
      expect(Object.hasOwn(output.env, "SMITHERS_TOKEN")).toBe(false)
      expect(Object.hasOwn(output.env, "SMTHRS_AMBIENT_MARKER")).toBe(false)
      expect(output.env.XDG_CONFIG_HOME).toBe(join(value.driver.home, "config"))
      const allowedKeys = new Set(Object.keys(value.driver.env))
      if (process.platform === "win32") {
        expect(output.env.USERPROFILE).toBe(value.driver.home)
        expect(output.env.HOMEDRIVE + output.env.HOMEPATH).toBe(value.driver.home)
        expect(output.env.TEMP).toBe(value.driver.env.TMPDIR)
        expect(output.env.TMP).toBe(value.driver.env.TMPDIR)
        expect(output.env.USERNAME).toBe("smithers-test")
        // libuv supplies system locations when spawning with a custom environment.
        for (const key of Object.keys(output.env)) {
          if (["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR"].includes(key.toUpperCase())) {
            expect(output.env[key]).toBe(process.env[key])
            allowedKeys.add(key)
          }
        }
      }
      // CoreFoundation can add this even when Node starts with an empty environment.
      if (process.platform === "darwin" && Object.hasOwn(output.env, "__CF_USER_TEXT_ENCODING")) {
        expect(output.env.__CF_USER_TEXT_ENCODING).toMatch(/^0x[0-9a-f]+:0x[0-9a-f]+:0x[0-9a-f]+$/i)
        allowedKeys.add("__CF_USER_TEXT_ENCODING")
      }
      expect(Object.keys(output.env).filter((key) => !allowedKeys.has(key))).toEqual([])
    } finally {
      if (previous === undefined) delete process.env.SMTHRS_AMBIENT_MARKER
      else process.env.SMTHRS_AMBIENT_MARKER = previous
    }
  })

  it("keeps Windows profile, identity and temporary paths inside the journey", () => {
    for (const root of ["D:\\scratch\\test", "\\\\server\\share\\test"]) {
      const state = {
        HOME: win32.join(root, "home"),
        TMPDIR: win32.join(root, "tmp"),
        XDG_CONFIG_HOME: win32.join(root, "config"),
        XDG_DATA_HOME: win32.join(root, "data"),
        SMITHERS_AUTH_FILE: win32.join(root, "auth.json")
      }
      const env = cliEnvironment(win32, {
        Path: "explicit",
        Home: "outside",
        UserProfile: "outside",
        Temp: "outside",
        tmp: "outside",
        sMiThErS_Auth_File: "outside",
        FIXTURE: "kept"
      }, state)
      expect(env).toMatchObject({
        ...state,
        USERPROFILE: state.HOME,
        TEMP: state.TMPDIR,
        TMP: state.TMPDIR,
        USERNAME: "smithers-test",
        USERDOMAIN: "",
        LOGONSERVER: "",
        APPDATA: state.XDG_CONFIG_HOME,
        LOCALAPPDATA: state.XDG_DATA_HOME,
        PATH: "explicit",
        FIXTURE: "kept"
      })
      expect(env.HOMEDRIVE! + env.HOMEPATH!).toBe(state.HOME)
      expect(Object.values(env)).not.toContain("outside")
      expect(cliEnvironment(win32, {}, state)).toMatchObject({ PATH: "" })
      const original = { Home: "case-sensitive", HOME: "outside" }
      expect(cliEnvironment(posix, original, state)).toEqual({ Home: "case-sensitive", ...state })
    }
  })

  it("pipes input literally without putting it in argv", async () => {
    const result = await run(Effect.scoped(Effect.gen(function*() {
      const driver = yield* node(
        "let text=''; process.stdin.on('data', b=>text+=b); process.stdin.on('end',()=>console.log(JSON.stringify({text,args:process.argv.slice(1)})))"
      )
      return yield* driver.run([], "input from a pipe\n")
    })))
    expect(JSON.parse(result.stdout)).toEqual({ text: "input from a pipe\n", args: [] })
    expect(result.code).toBe(0)
  })

  it("reaps the owned process group on timeout, including a real descendant", async () => {
    await run(Effect.scoped(Effect.gen(function*() {
      const driver = yield* node(
        "const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); require('node:fs').writeFileSync(process.env.HOME+'/pids.json', JSON.stringify([process.pid,child.pid])); setInterval(()=>{},1000)",
        { timeoutMs: 1000 }
      )
      expect(yield* driver.run([]).pipe(Effect.result)).toMatchObject({
        _tag: "Failure",
        failure: { reason: "timeout" }
      })
      const fs = yield* FileSystem.FileSystem
      const pids = JSON.parse(yield* fs.readFileString(`${driver.home}/pids.json`)) as Array<number>
      expect(pids).toHaveLength(2)
      for (const pid of pids) {
        const state = ProcessTable.query({ pid, columns: ["stat"], timeoutMs: 2000 }).trim()
        expect(state === "" || state.startsWith("Z"), `owned process ${pid} remains live: ${state}`).toBe(true)
      }
    })))
  })

  it("drains both pipes concurrently and decodes split UTF-8", async () => {
    const result = await run(Effect.scoped(Effect.gen(function*() {
      const driver = yield* node(
        "process.stdout.write('x'.repeat(100000)); process.stderr.write('y'.repeat(100000)); const b=Buffer.from('😀'); process.stdout.write(b.subarray(0,2)); setImmediate(()=>process.stdout.write(b.subarray(2)))"
      )
      return yield* driver.run([])
    })))
    expect(result).toEqual({ code: 0, stdout: "x".repeat(100000) + "😀", stderr: "y".repeat(100000) })
  })

  it("keeps every byte of a command that exits as soon as it has written", async () => {
    await run(Effect.scoped(Effect.gen(function*() {
      const driver = yield* node(
        "const fs=require('node:fs'); fs.writeSync(1, JSON.stringify({frames:['a','b']})); fs.writeSync(2, 'done'); process.exit(0)"
      )
      for (let attempt = 0; attempt < 8; attempt++) {
        expect(yield* driver.run([]), `attempt ${attempt}`)
          .toEqual({ code: 0, stdout: "{\"frames\":[\"a\",\"b\"]}", stderr: "done" })
      }
    })))
  })

  it("bounds a stalled command and closes its process scope", async () => {
    const result = await run(Effect.scoped(Effect.gen(function*() {
      const driver = yield* node("setInterval(()=>{},1000)", { timeoutMs: 200 })
      return yield* driver.run([]).pipe(Effect.result)
    })))
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "DriverError", reason: "timeout" } })
  })

  it("fails when combined output exceeds its byte budget", async () => {
    const result = await run(Effect.scoped(Effect.gen(function*() {
      const driver = yield* node("process.stdout.write('😀'.repeat(20)); process.stderr.write('b'.repeat(40))", {
        maxBytes: 100
      })
      return yield* driver.run([]).pipe(Effect.result)
    })))
    expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "output-limit" } })
  })

  it.each([{ timeoutMs: 0 }, { timeoutMs: Infinity }, { maxBytes: -1 }, { maxBytes: 1.5 }])(
    "rejects an invalid process bound %j",
    async (options) => {
      const result = await run(Effect.scoped(node("", options).pipe(Effect.result)))
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "invalid-options" } })
    }
  )

  it("reports a missing executable as a platform failure", async () => {
    const result = await run(Effect.scoped(Effect.gen(function*() {
      const driver = yield* Driver.make({ executable: "/missing/sm-b27" })
      return yield* driver.run([]).pipe(Effect.result)
    })))
    expect(result._tag).toBe("Failure")
  })
})
