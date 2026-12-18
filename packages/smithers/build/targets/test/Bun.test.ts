import { describe, expect, it } from "vitest"
import * as Bun from "../src/Bun.ts"
import { Smithers } from "../src/index.ts"
import * as Input from "../src/Input.ts"
import * as Install from "../src/Install.ts"
import * as PackageManager from "../src/PackageManager.ts"
import * as Target from "../src/Target.ts"

describe("Smithers.Bun", () => {
  it("exposes Install, Build, Test, and Pack through the Smithers namespace", () => {
    expect(Smithers.Bun.Install).toBe(Bun.Install)
    expect(Smithers.Bun.Build).toBe(Bun.Build)
    expect(Smithers.Bun.Test).toBe(Bun.Test)
    expect(Smithers.Bun.Pack).toBe(Bun.Pack)
  })

  it("keys Bun.Install on root workspace files even when declared inside .smithers/PACKAGE.ts", () => {
    const install = Bun.Install()
    const metadata = Target.metadata(install)
    expect(metadata.target).toBe("Install")
    expect(metadata.inputs).toEqual([
      Input.file("//bun.lock"),
      Input.file("//.npmrc"),
      Input.file("//package.json"),
      Input.file("//bunfig.toml"),
      Input.glob("//**/*.patch", { exclude: ["//**/node_modules/**"] })
    ])
    expect(
      metadata.inputs.slice(0, 4).map((input) => Input.resolvePath(".smithers", (input as Input.File).path))
    ).toEqual(["bun.lock", ".npmrc", "package.json", "bunfig.toml"])
    expect(Target.metadata(Install.Install({ lockfilePath: "//pnpm-lock.yaml" })).inputs).toEqual([
      Input.file("//pnpm-lock.yaml"),
      Input.file("//.npmrc"),
      Input.file("//package.json"),
      Input.file("//.pnpmfile.mjs")
    ])
  })

  it("constructs Bun.Build targets for root and workspace packages", () => {
    const install = Bun.Install()
    const rootBuild = Bun.Build({
      script: "build",
      cwd: ".",
      data: [install, Input.glob("//src/**/*.ts")],
      outDirs: ["dist"]
    })
    const rootMeta = Target.metadata(rootBuild)
    expect(rootMeta.target).toBe("Shell.Build")
    expect(rootMeta.attrs).toMatchObject({
      bin: PackageManager.bin,
      args: ["run", "build"],
      outDirs: ["dist"]
    })

    const pkgBuild = Bun.Build({
      script: "build",
      cwd: "packages/web-sdk/",
      data: [install, Input.glob("//packages/web-sdk/src/**/*.ts")],
      outDirs: ["packages/web-sdk/dist"],
      env: { NODE_OPTIONS: "--max-old-space-size=6144" },
      inheritEnv: ["CI"],
      sandbox: "none"
    })
    const pkgMeta = Target.metadata(pkgBuild)
    expect(pkgMeta.attrs).toMatchObject({
      bin: PackageManager.bin,
      args: ["run", "--cwd", "packages/web-sdk", "build"],
      outDirs: ["packages/web-sdk/dist"],
      env: { NODE_OPTIONS: "--max-old-space-size=6144" },
      inheritEnv: ["CI"],
      sandbox: "none"
    })
    expect((pkgMeta.attrs as { readonly data: ReadonlyArray<unknown> }).data).toEqual(
      expect.arrayContaining([
        Input.nodeModules("//."),
        Input.file("//package.json"),
        Input.file("//packages/web-sdk/package.json"),
        Input.glob("//bunfig.toml")
      ])
    )
  })

  it("constructs Bun.Test targets with optional cwd, args, and file filters", () => {
    const install = Bun.Install()
    const rootSuite = Bun.Test({
      data: [install, Input.glob("//test/**/*.test.ts")]
    })
    expect(Target.metadata(rootSuite).attrs).toMatchObject({
      bin: PackageManager.bin,
      args: ["test"]
    })

    const suite = Bun.Test({
      cwd: "packages/web-sdk",
      args: ["--bail"],
      files: ["tests/unit.test.ts"],
      data: [install, Input.glob("//packages/web-sdk/tests/**/*.test.ts")],
      env: { BUN_JSC_useConcurrentJIT: "0" },
      inheritEnv: ["CI"],
      sandbox: "none"
    })
    const metadata = Target.metadata(suite)
    expect(metadata.target).toBe("Shell.Test")
    expect(metadata.attrs).toMatchObject({
      bin: PackageManager.bin,
      args: ["test", "--cwd", "packages/web-sdk", "--bail", "tests/unit.test.ts"],
      env: { BUN_JSC_useConcurrentJIT: "0" },
      inheritEnv: ["CI"],
      sandbox: "none"
    })
  })

  it("constructs Bun.Pack targets for root and workspace packages", () => {
    const rootPack = Bun.Pack({ data: [Input.glob("//src/**/*.ts")] })
    expect(Target.metadata(rootPack).attrs).toMatchObject({
      bin: PackageManager.bin,
      args: ["pm", "pack", "--destination", "pack"],
      outDirs: ["pack"]
    })

    const pkgPack = Bun.Pack({ cwd: "packages/web-sdk", data: [Input.glob("//packages/web-sdk/dist/**")] })
    expect(Target.metadata(pkgPack).attrs).toMatchObject({
      bin: PackageManager.bin,
      args: ["pm", "pack", "--cwd", "packages/web-sdk", "--destination", "pack"],
      outDirs: ["packages/web-sdk/pack"]
    })
  })

  it("rejects empty or escaping cwd paths", () => {
    expect(() => Bun.Build({ script: "build", cwd: "", data: [], outDirs: ["dist"] })).toThrow()
    expect(() => Bun.Build({ script: "build", cwd: "../escape", data: [], outDirs: ["dist"] })).toThrow()
    expect(() => Bun.Test({ cwd: "/abs", data: [] })).toThrow()
  })
})
