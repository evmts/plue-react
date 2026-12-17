/**
 * `smthrs tui`: choosing the process that runs the TUI.
 *
 * A fake machine pins each branch of the choice: `SMITHERS_TUI_BIN`, a
 * compiled platform package, Bun, Node >= 26.4 with FFI, and the refusal. A
 * fake executable records the argument vector it received and exits with a
 * chosen status, so the spawning cases pin what the TUI is started with and
 * that its status becomes the command's, without starting a renderer.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import * as CliError from "../src/CliError.ts"
import * as Tui from "../src/commands/Tui.ts"

const staged: Array<string> = []

afterEach(() => {
  for (const root of staged.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** An installed `@smthrs/cli` under `<root>/node_modules`, with its bundle. */
const stage = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "smithers-tui-")))
  staged.push(root)
  const packageRoot = join(root, "node_modules/@smthrs/cli")
  const bundle = join(packageRoot, "dist/tui/main.js")
  mkdirSync(dirname(bundle), { recursive: true })
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ version: "1.0.0", name: "@smthrs/cli" }))
  writeFileSync(bundle, "")
  const log = join(root, "argv.json")
  return { root, packageRoot: pathToFileURL(`${packageRoot}/`), bundle, log }
}

/** An executable that records its arguments and exits with `FAKE_STATUS`. */
const fake = (path: string, log: string): string => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(
    path,
    `#!${process.execPath}\nrequire("node:fs").writeFileSync(${
      JSON.stringify(log)
    }, JSON.stringify(process.argv.slice(2)))\nif (process.env.FAKE_SIGNAL) process.kill(process.pid, process.env.FAKE_SIGNAL)\nelse process.exit(Number(process.env.FAKE_STATUS ?? 0))\n`
  )
  chmodSync(path, 0o755)
  return path
}

/** A compiled platform package `name` installed beside the CLI. */
const platformPackage = (root: string, name: string, log: string): string => {
  const directory = join(root, "node_modules", name)
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, "package.json"), JSON.stringify({ version: "1.0.0", name }))
  return fake(join(directory, "bin", "smithers-tui"), log)
}

const machine = (overrides: Partial<Tui.Host> = {}): Tui.Host => ({
  ...Tui.host,
  platform: "darwin",
  arch: "arm64",
  execPath: "/opt/node/bin/node",
  versions: { node: "26.4.0" },
  musl: () => false,
  avx2: () => true,
  ...overrides
})

describe("smthrs tui runtime choice", () => {
  it("runs this Node >= 26.4 on the bundle with FFI enabled and its warning silenced", () => {
    const { packageRoot, bundle } = stage()
    for (const node of ["26.4.0", "26.10.0", "27.0.0"]) {
      expect(Tui.launch({}, packageRoot, machine({ versions: { node } }))).toEqual({
        command: "/opt/node/bin/node",
        args: ["--experimental-ffi", "--disable-warning=ExperimentalWarning", bundle],
        runtime: "node"
      })
    }
  })

  it("refuses a Node older than 26.4 with a typed error naming Node, Bun, and the platform package", () => {
    const { packageRoot } = stage()
    for (const node of ["26.3.9", "24.18.0"]) {
      const refused = Tui.launch({}, packageRoot, machine({ versions: { node } }))
      expect(refused).toBeInstanceOf(CliError.UnsupportedError)
      expect((refused as CliError.UnsupportedError).message).toBe(
        `smthrs tui needs Node >= 26.4 or Bun; this is Node ${node}. Upgrade Node, or set SMITHERS_BUN to a Bun ` +
          `executable, or install "@smthrs/tui-darwin-arm64".`
      )
    }
  })

  it("prefers Bun named by SMITHERS_BUN, or the Bun this CLI already runs on, over Node", () => {
    const { packageRoot, bundle } = stage()
    expect(Tui.launch({ SMITHERS_BUN: "/opt/bun" }, packageRoot, machine({ versions: { node: "20.0.0" } })))
      .toEqual({ command: "/opt/bun", args: [bundle], runtime: "bun" })
    expect(
      Tui.launch({}, packageRoot, machine({ execPath: "/opt/bun/bin/bun", versions: { node: "24.3.0", bun: "1.4.0" } }))
    ).toEqual({ command: "/opt/bun/bin/bun", args: [bundle], runtime: "bun" })
  })

  it("prefers an installed compiled platform package over Bun and Node, and SMITHERS_TUI_BIN over both", () => {
    const { root, packageRoot, log } = stage()
    const binary = platformPackage(root, "@smthrs/tui-darwin-arm64", log)
    const here = machine({ versions: { node: "26.10.0", bun: "1.4.0" } })
    expect(Tui.launch({ SMITHERS_BUN: "/opt/bun" }, packageRoot, here)).toEqual({
      command: binary,
      args: [],
      runtime: "binary"
    })
    expect(Tui.launch({ SMITHERS_TUI_BIN: "/opt/tui" }, packageRoot, here)).toEqual({
      command: "/opt/tui",
      args: [],
      runtime: "binary"
    })
  })

  it("falls back across libc and CPU-baseline builds in opencode's order", () => {
    const linux = (arch: string, musl: boolean, avx2: boolean) =>
      Tui.binaryPackages(machine({ platform: "linux", arch, musl: () => musl, avx2: () => avx2 }))
    expect(linux("x64", false, true)).toEqual([
      "@smthrs/tui-linux-x64",
      "@smthrs/tui-linux-x64-baseline",
      "@smthrs/tui-linux-x64-musl",
      "@smthrs/tui-linux-x64-baseline-musl"
    ])
    expect(linux("x64", true, false)).toEqual([
      "@smthrs/tui-linux-x64-baseline-musl",
      "@smthrs/tui-linux-x64-musl",
      "@smthrs/tui-linux-x64-baseline",
      "@smthrs/tui-linux-x64"
    ])
    expect(linux("arm64", true, false)).toEqual(["@smthrs/tui-linux-arm64-musl", "@smthrs/tui-linux-arm64"])
    expect(Tui.binaryPackages(machine({ arch: "x64", avx2: () => false }))).toEqual([
      "@smthrs/tui-darwin-x64-baseline",
      "@smthrs/tui-darwin-x64"
    ])
    expect(Tui.binaryPackages(machine({ platform: "win32", arch: "x64" }))).toEqual([])
  })

  it("picks the first installed candidate: a musl machine runs the glibc build when only it is installed", () => {
    const { root, packageRoot, log } = stage()
    const binary = platformPackage(root, "@smthrs/tui-linux-arm64", log)
    const musl = machine({ platform: "linux", arch: "arm64", musl: () => true })
    expect(Tui.launch({}, packageRoot, musl)).toMatchObject({ command: binary, runtime: "binary" })
  })

  it("in a checkout, skips compiled binaries; Bun runs the source and Node the bundle", () => {
    const workspace = new URL("../", import.meta.url)
    const here = machine({ packageDirectory: () => "/installed/tui", exists: () => true })
    expect(Tui.checkout(workspace)).toBe(true)
    // Bun reads apps/tui/bunfig.toml only when started there, so the launch
    // preloads VibeLang's Bun plugin itself, as apps/tui resolves it.
    expect(Tui.launch({ SMITHERS_BUN: "/opt/bun" }, workspace, here)).toMatchObject({
      runtime: "bun",
      args: [
        "--preload",
        createRequire(new URL("../../../apps/tui/package.json", import.meta.url)).resolve("vibelang/bun"),
        expect.stringMatching(/apps\/tui\/src\/main\.tsx$/)
      ]
    })
    expect(Tui.launch({}, workspace, here)).toMatchObject({
      runtime: "node",
      args: [
        "--experimental-ffi",
        "--disable-warning=ExperimentalWarning",
        expect.stringMatching(/dist\/tui\/main\.js$/)
      ]
    })
  })

  it("ignores a binary built for a different release", () => {
    const { root, packageRoot, log } = stage()
    const name = "@smthrs/tui-darwin-arm64"
    platformPackage(root, name, log)
    writeFileSync(join(root, "node_modules", name, "package.json"), JSON.stringify({ name, version: "0.9.0" }))
    expect(Tui.launch({}, packageRoot, machine())).toMatchObject({ runtime: "node" })
  })

  it("skips non-executable or directory compiled binaries and orders fallbacks safely", () => {
    const { root, packageRoot, bundle, log } = stage()
    const nonExecDir = join(root, "node_modules", "@smthrs/tui-linux-x64")
    mkdirSync(join(nonExecDir, "bin"), { recursive: true })
    writeFileSync(join(nonExecDir, "package.json"), JSON.stringify({ version: "1.0.0", name: "@smthrs/tui-linux-x64" }))
    writeFileSync(join(nonExecDir, "bin", "smithers-tui"), "#!/bin/sh\n")
    chmodSync(join(nonExecDir, "bin", "smithers-tui"), 0o644)

    const dirEntry = join(root, "node_modules", "@smthrs/tui-linux-x64-baseline")
    mkdirSync(join(dirEntry, "bin", "smithers-tui"), { recursive: true })
    writeFileSync(
      join(dirEntry, "package.json"),
      JSON.stringify({ version: "1.0.0", name: "@smthrs/tui-linux-x64-baseline" })
    )

    const usable = platformPackage(root, "@smthrs/tui-linux-x64-musl", log)
    const linux = machine({ platform: "linux", arch: "x64", musl: () => false, avx2: () => true })
    expect(Tui.host.executable?.(join(root, "does-not-exist"))).toBe(false)
    expect(Tui.candidates({}, packageRoot, linux)).toEqual([
      { command: usable, args: [], runtime: "binary" },
      {
        command: "/opt/node/bin/node",
        args: ["--experimental-ffi", "--disable-warning=ExperimentalWarning", bundle],
        runtime: "node"
      }
    ])
    expect(Tui.candidates({ SMITHERS_TUI_BIN: "/opt/custom-tui" }, packageRoot, linux)).toEqual([
      { command: "/opt/custom-tui", args: [], runtime: "binary" }
    ])
    expect(Tui.candidates({ SMITHERS_BUN: "/opt/bun" }, packageRoot, linux)).toEqual([
      { command: usable, args: [], runtime: "binary" },
      { command: "/opt/bun", args: [bundle], runtime: "bun" }
    ])
  })

  it("respects custom Host doubles with omitted executable or overridden exists", () => {
    const { packageRoot } = stage()
    const { executable: _omitted, ...withoutExecutable } = machine({
      packageDirectory: (name) => name === "@smthrs/tui-darwin-arm64" ? "/virtual/pkg" : undefined,
      exists: (path) => path === "/virtual/pkg/bin/smithers-tui"
    })
    expect(Tui.launch({}, packageRoot, withoutExecutable)).toEqual({
      command: "/virtual/pkg/bin/smithers-tui",
      args: [],
      runtime: "binary"
    })
    const overriddenExists = machine({
      packageDirectory: (name) => name === "@smthrs/tui-darwin-arm64" ? "/virtual/pkg2" : undefined,
      exists: (path) => path === "/virtual/pkg2/bin/smithers-tui"
    })
    expect(Tui.launch({}, packageRoot, overriddenExists)).toEqual({
      command: "/virtual/pkg2/bin/smithers-tui",
      args: [],
      runtime: "binary"
    })
  })
})

describe("smthrs tui", () => {
  it("starts the compiled binary with the TUI's own flags and returns its status", async () => {
    const { root, packageRoot, log } = stage()
    platformPackage(root, "@smthrs/tui-darwin-arm64", log)
    const status = await Tui.run(
      {
        directory: "repo",
        model: "openai:gpt-6-sol",
        continue: true,
        resume: false,
        print: "hi",
        approve: "deny",
        budgetTokens: "5000"
      },
      { ...process.env, FAKE_STATUS: "7" },
      packageRoot,
      machine()
    )
    expect(status).toBe(7)
    expect(JSON.parse(readFileSync(log, "utf8"))).toEqual([
      "--model",
      "openai:gpt-6-sol",
      "--continue",
      "--print",
      "hi",
      "--approve",
      "deny",
      "--budget-tokens",
      "5000",
      "repo"
    ])
  })

  it("starts Bun on the bundle", async () => {
    const { root, packageRoot, bundle, log } = stage()
    const bun = fake(join(root, "bun"), log)
    expect(await Tui.run({ print: "hi" }, { SMITHERS_BUN: bun }, packageRoot, machine())).toBe(0)
    expect(JSON.parse(readFileSync(log, "utf8"))).toEqual([bundle, "--print", "hi"])
  })

  it("reports a TUI killed by a signal as 128 plus the signal number", async () => {
    const { root, packageRoot, log } = stage()
    const bun = fake(join(root, "bun"), log)
    expect(await Tui.run({}, { SMITHERS_BUN: bun, FAKE_SIGNAL: "SIGTERM" }, packageRoot, machine())).toBe(143)
  })

  it("names Bun when SMITHERS_BUN does not exist", async () => {
    const { root, packageRoot } = stage()
    await expect(Tui.run({}, { SMITHERS_BUN: join(root, "missing-bun") }, packageRoot, machine())).rejects
      .toMatchObject({
        _tag: "/cli/UnsupportedError",
        message: expect.stringContaining("could not start Bun")
      })
  })

  it("refuses an installation without the TUI bundle", async () => {
    const { root, packageRoot, bundle } = stage()
    rmSync(bundle)
    await expect(Tui.run({}, { SMITHERS_BUN: fake(join(root, "bun"), join(root, "log")) }, packageRoot, machine()))
      .rejects.toMatchObject({ _tag: "/cli/UnsupportedError", message: expect.stringContaining(bundle) })
    await expect(Tui.run({}, {}, packageRoot, machine())).rejects.toBeInstanceOf(CliError.UnsupportedError)
  })

  it("refuses a too-old Node before starting anything", async () => {
    const { packageRoot } = stage()
    await expect(Tui.run({}, {}, packageRoot, machine({ versions: { node: "24.18.0" } }))).rejects.toMatchObject({
      _tag: "/cli/UnsupportedError",
      message: expect.stringContaining("Node >= 26.4 or Bun")
    })
  })

  it("falls back from an unexecutable optional binary to the next compatible binary", async () => {
    const { root, packageRoot, log } = stage()
    const broken = join(root, "node_modules/@smthrs/tui-linux-x64/bin/smithers-tui")
    mkdirSync(dirname(broken), { recursive: true })
    writeFileSync(
      join(root, "node_modules/@smthrs/tui-linux-x64/package.json"),
      JSON.stringify({ version: "1.0.0", name: "@smthrs/tui-linux-x64" })
    )
    // A missing interpreter gives a pre-launch error even on systems that run unknown formats with sh.
    writeFileSync(broken, "#!/nonexistent/smithers-missing-interpreter\n")
    chmodSync(broken, 0o755)
    platformPackage(root, "@smthrs/tui-linux-x64-baseline", log)

    const linux = machine({ platform: "linux", arch: "x64", musl: () => false, avx2: () => true })
    const status = await Tui.run({ print: "hi" }, { ...process.env, FAKE_STATUS: "3" }, packageRoot, linux)
    expect(status).toBe(3)
    expect(JSON.parse(readFileSync(log, "utf8"))).toEqual(["--print", "hi"])
  })

  it("falls back to Node >= 26.4 when an optional binary hits ENOENT or disappears", async () => {
    const { root, packageRoot, bundle, log } = stage()
    const missingInterp = join(root, "node_modules/@smthrs/tui-darwin-arm64/bin/smithers-tui")
    mkdirSync(dirname(missingInterp), { recursive: true })
    writeFileSync(
      join(root, "node_modules/@smthrs/tui-darwin-arm64/package.json"),
      JSON.stringify({ version: "1.0.0", name: "@smthrs/tui-darwin-arm64" })
    )
    // Missing shebang interpreter triggers kernel ENOENT (same code Linux returns for a missing ELF dynamic linker).
    writeFileSync(missingInterp, "#!/nonexistent/smithers-missing-interpreter\n")
    chmodSync(missingInterp, 0o755)
    const fakeNode = fake(join(root, "node"), log)

    const status = await Tui.run(
      { print: "pong" },
      { ...process.env },
      packageRoot,
      machine({ execPath: fakeNode, versions: { node: "26.4.0" } })
    )
    expect(status).toBe(0)
    expect(JSON.parse(readFileSync(log, "utf8"))).toEqual([
      "--experimental-ffi",
      "--disable-warning=ExperimentalWarning",
      bundle,
      "--print",
      "pong"
    ])

    // Also fall back when an optional binary vanishes between candidate discovery and launch.
    let checks = 0
    const racingHost = machine({
      execPath: fakeNode,
      versions: { node: "26.4.0" },
      exists: (path) => {
        if (path === missingInterp) return ++checks === 1
        return Tui.host.exists(path)
      }
    })
    expect(await Tui.run({ print: "race" }, { ...process.env }, packageRoot, racingHost)).toBe(0)
    expect(JSON.parse(readFileSync(log, "utf8"))).toEqual([
      "--experimental-ffi",
      "--disable-warning=ExperimentalWarning",
      bundle,
      "--print",
      "race"
    ])
  })

  it("falls back to Bun when an optional binary cannot execute", async () => {
    const { root, packageRoot, bundle, log } = stage()
    const broken = join(root, "node_modules/@smthrs/tui-darwin-arm64/bin/smithers-tui")
    mkdirSync(dirname(broken), { recursive: true })
    writeFileSync(
      join(root, "node_modules/@smthrs/tui-darwin-arm64/package.json"),
      JSON.stringify({ version: "1.0.0", name: "@smthrs/tui-darwin-arm64" })
    )
    writeFileSync(broken, "#!/nonexistent/smithers-missing-interpreter\n")
    chmodSync(broken, 0o755)
    const bun = fake(join(root, "bun"), log)

    expect(await Tui.run({ print: "bun" }, { ...process.env, SMITHERS_BUN: bun }, packageRoot, machine())).toBe(0)
    expect(JSON.parse(readFileSync(log, "utf8"))).toEqual([bundle, "--print", "bun"])
  })

  it("reports UnsupportedError when the only optional binary fails and no fallback exists", async () => {
    const { root, packageRoot } = stage()
    const broken = join(root, "node_modules/@smthrs/tui-darwin-arm64/bin/smithers-tui")
    mkdirSync(dirname(broken), { recursive: true })
    writeFileSync(
      join(root, "node_modules/@smthrs/tui-darwin-arm64/package.json"),
      JSON.stringify({ version: "1.0.0", name: "@smthrs/tui-darwin-arm64" })
    )
    writeFileSync(broken, "#!/nonexistent/smithers-missing-interpreter\n")
    chmodSync(broken, 0o755)

    await expect(Tui.run({}, {}, packageRoot, machine({ versions: { node: "24.18.0" } }))).rejects.toMatchObject({
      _tag: "/cli/UnsupportedError",
      message: expect.stringMatching(/could not start .*ENOENT.*Node >= 26\.4 or Bun/)
    })
  })

  it("does not silently fall back when an explicit SMITHERS_TUI_BIN override fails to start", async () => {
    const { root, packageRoot, log } = stage()
    const fakeNode = fake(join(root, "node"), log)
    const missingInterp = join(root, "explicit-missing-interp")
    writeFileSync(missingInterp, "#!/nonexistent/smithers-missing-interpreter\n")
    chmodSync(missingInterp, 0o755)

    const missingRun = Tui.run({}, { SMITHERS_TUI_BIN: missingInterp }, packageRoot, machine({ execPath: fakeNode }))
    await expect(missingRun).rejects.toMatchObject({
      _tag: "/cli/UnsupportedError",
      message: `smthrs tui could not start ${missingInterp}: it was not found.`
    })

    const noPermission = fake(join(root, "no-permission"), log)
    chmodSync(noPermission, 0o644)
    await expect(Tui.run({}, { SMITHERS_TUI_BIN: noPermission }, packageRoot, machine())).rejects.toMatchObject({
      code: "EACCES"
    })
  })

  it("propagates a real exit 127 without retrying the command", async () => {
    const { root, packageRoot, log } = stage()
    platformPackage(root, "@smthrs/tui-darwin-arm64", log)
    const retry = join(root, "retry.json")
    const bun = fake(join(root, "bun"), retry)
    const env = { ...process.env, SMITHERS_BUN: bun, FAKE_STATUS: "127" }
    expect(await Tui.run({}, env, packageRoot, machine())).toBe(127)
    expect(JSON.parse(readFileSync(log, "utf8"))).toEqual([])
    expect(existsSync(retry)).toBe(false)
  })
})
