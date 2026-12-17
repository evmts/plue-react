import { describe, expect, it } from "vitest"
import { Dprint, pluginPath } from "../src/Dprint.ts"
import * as Exec from "../src/Exec.ts"
import * as Input from "../src/Input.ts"
import * as Target from "../src/Target.ts"
import { plannedArgv } from "./plan.ts"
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
