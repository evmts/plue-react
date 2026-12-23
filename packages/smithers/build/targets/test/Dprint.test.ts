import { describe, expect, it } from "vitest"
import { Dprint, pluginPath } from "../src/Dprint.ts"
import * as Exec from "../src/Exec.ts"
import * as Input from "../src/Input.ts"
import * as Target from "../src/Target.ts"
import { plannedArgv, plannedCalls } from "./plan.ts"
import { packageManager } from "./toolchain.ts"

describe("Dprint", () => {
  it.each([false, true])("renders a workspace-rooted config with fix %s", (fix) => {
    const config = Input.file("//dprint.json")
    const target = Dprint({
      packageManager,
      sources: [Input.glob("src/**/*.ts")],
      config,
      fix,
      cwd: "packages/foo"
    })
    expect(plannedArgv(target)).toEqual([
      "pnpm",
      "exec",
      "dprint",
      fix ? "fmt" : "check",
      "--config",
      "../../dprint.json"
    ])
    expect(Target.metadata(target).inputs).toContainEqual(config)
  })

  it("declares a lint-kind, non-cacheable formatting check", () => {
    const target = Dprint({
      packageManager,
      sources: [Input.glob("src/**/*.ts")],
      config: Input.file("dprint.json"),
      fix: false,
      cwd: "packages/example"
    })
    const metadata = Target.metadata(target)
    expect(metadata.target).toBe("Dprint")
    expect(metadata.kinds).toEqual(["lint"])
    expect(metadata.cacheable).toBe(false)
    expect(metadata.inputs).toHaveLength(2)
  })

  it("shares compiled plugins only for checks with verified plugin paths", () => {
    const plugin = { url: "https://plugins.dprint.dev/typescript-0.93.4.wasm", sha256: "c".repeat(64) }
    const cache = (cwd: string, fix: boolean, plugins?: Array<typeof plugin>) => {
      const target = Dprint({
        packageManager,
        cwd,
        fix,
        sources: [Input.glob("src/**/*.ts")],
        config: Input.file("dprint.json"),
        ...(plugins === undefined ? {} : { plugins })
      })
      const env = plannedCalls(target)[0]!.payload["env"] as Record<string, string> | undefined
      return env?.["DPRINT_CACHE_DIR"]
    }
    const directory = `${Exec.cacheDirectoryToken}/tmp/tools/dprint`
    expect(cache("packages/a", false, [plugin])).toBe(directory)
    expect(cache("packages/b", false, [plugin])).toBe(directory)
    expect(cache("packages/a", true, [plugin])).toBeUndefined()
    expect(cache("packages/a", false, [])).toBeUndefined()
    expect(cache("packages/a", false)).toBeUndefined()
  })

  it("loads each pinned plugin from its verified file, so dprint opens no connection", () => {
    const typescript = { url: "https://plugins.dprint.dev/typescript-0.93.4.wasm", sha256: "c".repeat(64) }
    const json = { url: "https://plugins.dprint.dev/json-0.21.1.wasm", sha256: "d".repeat(64) }
    const target = Dprint({
      packageManager,
      sources: [Input.glob("src/**/*.ts")],
      config: Input.file("dprint.json"),
      fix: false,
      plugins: [typescript, json],
      cwd: "packages/foo"
    })
    expect(pluginPath(typescript)).toBe(`${Exec.cacheDirectoryToken}/dprint-plugins/${"c".repeat(64)}.wasm`)
    expect(plannedArgv(target)).toEqual([
      "pnpm",
      "exec",
      "dprint",
      "check",
      "--config",
      "dprint.json",
      "--plugins",
      pluginPath(typescript),
      pluginPath(json)
    ])
  })

  it("refuses a plugin that is not an https .wasm pinned by a sha256", () => {
    const declare = (plugin: { readonly url: string; readonly sha256: string }) =>
      Dprint({
        packageManager,
        sources: [],
        config: Input.file("dprint.json"),
        fix: false,
        plugins: [plugin],
        cwd: "packages/foo"
      })
    expect(() => declare({ url: "http://plugins.dprint.dev/json.wasm", sha256: "d".repeat(64) })).toThrow()
    expect(() => declare({ url: "https://plugins.dprint.dev/json.wasm", sha256: "D".repeat(64) })).toThrow()
    expect(() => declare({ url: "https://plugins.dprint.dev/json.js", sha256: "d".repeat(64) })).toThrow()
  })
})
