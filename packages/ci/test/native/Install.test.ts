import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as PlatformError from "effect/PlatformError"
import { ChildProcessSpawner, make as makeSpawner } from "effect/process/ChildProcessSpawner"
import type { Redacted } from "effect/Redacted"
import * as Schema from "effect/Schema"
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import {
  commandFailed,
  commandStopped,
  inputsOf,
  install,
  installDirectories,
  installEach,
  installLabel,
  managerFor,
  managers,
  noSmthrs,
  PlannedInputs,
  readInstalls,
  smthrsBin
} from "../../src/native/index.vibe"
import { targetCommand } from "../../src/native/Replay.vibe"
import { confine, held } from "../../src/replay/Confine.vibe"
import { makePlace } from "../replay/place.ts"
import { brokenInstall, ownFiles } from "./own.ts"
import { temporary } from "./repo.ts"
import { cannotStart, noExists } from "./support.vibe"

const made: Array<string> = []
afterAll(() => made.forEach((root) => rmSync(root, { recursive: true, force: true })))

/** A directory holding `files`, as a checkout does before its install. */
const checkout = (files: Readonly<Record<string, string>>): string => {
  const root = temporary("checkout")
  made.push(root)
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), content)
  }
  return root
}

/** The home and temporary directory an install runs with. */
const place = () => {
  const made_ = makePlace()
  made.push(join(made_.home, ".."))
  return made_
}

const onNode = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.runPromise(Effect.provide(work, NodeServices.layer) as Effect.Effect<A, E>)

describe("the install rules", () => {
  it("picks the package manager from the lockfile", () => {
    expect(managerFor(["package.json", "pnpm-lock.yaml"])?.command).toEqual([
      "pnpm",
      "install",
      "--frozen-lockfile",
      "--prefer-offline"
    ])
    expect(managerFor(["bun.lock"])?.command).toEqual(["bun", "install", "--frozen-lockfile"])
    expect(managerFor(["bun.lockb"])?.command).toEqual(["bun", "install", "--frozen-lockfile"])
    expect(managerFor(["package-lock.json"])?.command).toEqual(["npm", "ci", "--no-audit", "--no-fund"])
    expect(managerFor(["package.json", "yarn.lock"])).toBeUndefined()
    expect(managers.map((manager) => manager.command[0])).toEqual(["pnpm", "bun", "npm"])
  })

  it("installs where the workspace file is, then at the root", () => {
    expect(installDirectories("WORKSPACE.ts")).toEqual([""])
    expect(installDirectories(".smithers/WORKSPACE.ts")).toEqual([".smithers", ""])
  })

  it("also installs each directory whose lockfile a target reads, once, and none already installed", () => {
    const inputs = [
      "packages/runtime/bun.lock",
      "packages/runtime/package.json",
      "packages/runtime/bun.lock",
      "site/package-lock.json",
      "docs/tools/pnpm-lock.yaml",
      "old/bun.lockb",
      "bun.lock",
      ".smithers/bun.lock",
      "packages/yarn.lock",
      "notes/bun.lock.md",
      "../bun.lock",
      "/site/bun.lock",
      "C:/bun.lock",
      "site\\\\tool/bun.lock"
    ]
    expect(readInstalls(inputs, [".smithers", ""])).toEqual(["docs/tools", "old", "packages/runtime", "site"])
    expect(readInstalls(inputs, [])).toEqual(["", ".smithers", "docs/tools", "old", "packages/runtime", "site"])
    expect(readInstalls([], [""])).toEqual([])
  })

  it("reads the files each target of a printed plan names one by one, and none a glob matches", () => {
    const printed = JSON.stringify({
      verb: "ci",
      targets: [
        {
          label: "//packages:test",
          declaredInputs: [
            { declaration: { _tag: "File", path: "runtime/bun.lock" }, files: [{ path: "packages/runtime/bun.lock" }] },
            { declaration: { _tag: "File", path: "a.ts" }, files: [{ path: "packages/a.ts", digest: "x" }] },
            {
              declaration: { _tag: "Glob", pattern: "test/**" },
              files: [{ path: "packages/test/fixture/pnpm-lock.yaml" }, { path: "packages/test/b.ts" }]
            }
          ]
        },
        { label: "//packages:old" }
      ]
    })
    expect(inputsOf(Schema.decodeUnknownSync(Schema.fromJsonString(PlannedInputs))(printed))).toEqual([
      "packages/runtime/bun.lock",
      "packages/a.ts"
    ])
  })

  it("words a failed install without its output", () => {
    expect(commandStopped(["bun", "install"], "", "timed out")).toBe("bun install in the repository root: timed out")
    expect(commandFailed(["npm", "ci"], "", 1)).toBe("npm ci exited 1 in the repository root")
    expect(commandFailed(["bun", "install"], ".smithers", 127)).toBe("bun install exited 127 in .smithers")
    expect(noSmthrs([".smithers", ""])).toBe(
      "no node_modules/.bin/smthrs in .smithers or the repository root after the install; the repository must depend on @smthrs/cli"
    )
    expect(installLabel).toBe("(install)")
    expect(smthrsBin).toBe("node_modules/.bin/smthrs")
  })
})

describe("install", { timeout: 300_000 }, () => {
  it("runs the lockfile's package manager and finds the checkout's own smthrs", async () => {
    const root = checkout(ownFiles())
    expect(await onNode(install(root, "WORKSPACE.ts", place()))).toEqual({ ok: true, smthrs: join(root, smthrsBin) })
    expect(existsSync(join(root, "node_modules/@smthrs/targets/package.json"))).toBe(true)
  })

  it("isolates supervisor directories from other runs and leaves planner paths out of target execution", async () => {
    const base = place()
    const mac = { ...base, mac: ["/fixture/tool"], macPlanner: { tmp: "/planner/tmp", paths: ["/planner/modules"] } }
    const argv = ["/checkout/node_modules/.bin/smthrs", "ci", "//:a"] as const
    const fixture = ["/checkout", "/records"] as const
    const sockets = await onNode(Effect.scoped(Effect.gen(function*() {
      expect(yield* targetCommand(base, ...fixture, argv)).toEqual(held(base, fixture, argv))
      const paths: Array<string> = []
      for (let i = 0; i < 2; i++) {
        const command = yield* targetCommand(mac, ...fixture, argv)
        const tmp = command.find((arg) => arg.startsWith("SOCKET="))!.slice("SOCKET=".length)
        expect(existsSync(tmp)).toBe(true)
        // A replay checkout can use another volume. ProcessSupervisor only recognizes
        // the fixed, short macOS prefix for its private sockets.
        if (process.platform === "darwin") expect(tmp).toMatch(/^\/private\/tmp\/smithers-ci-[A-Za-z0-9]{6}$/)
        expect(command).toContain("TMPDIR=" + tmp)
        expect(command.some((arg) => arg.includes("/planner/"))).toBe(false)
        expect(command.slice(-3)).toEqual(argv)
        paths.push(tmp)
      }
      return paths
    })))
    expect(new Set(sockets).size).toBe(2)
    for (const path of sockets) expect(existsSync(path)).toBe(false)
  })

  it("uses the guard's npmrc only for npm installs under the macOS profile", async () => {
    const work = place()
    const mac = { ...work, mac: [] }
    const configs: Array<string | Redacted<string> | undefined> = []
    const denied = PlatformError.systemError({ _tag: "PermissionDenied", module: "test", method: "spawn" })
    const capture = makeSpawner((command) => {
      if (command._tag === "StandardCommand") configs.push(command.options.env?.["npm_config_userconfig"])
      return Effect.fail(denied)
    })
    const attempt = (lock: string, profile: typeof work) => {
      const root = checkout({ "package.json": "{}", [lock]: "" })
      return onNode(Effect.provideService(installEach(root, [""], profile), ChildProcessSpawner, capture))
    }
    await attempt("package-lock.json", mac)
    await attempt("package-lock.json", work)
    await attempt("pnpm-lock.yaml", mac)
    expect(configs).toEqual([join(work.guard, "npmrc"), undefined, undefined])
  })

  it.runIf(process.platform === "darwin")("resolves an aliased temporary root before confinement", () => {
    const parent = checkout({})
    const alias = join(parent, "alias")
    const physical = join(parent, "physical")
    mkdirSync(physical)
    symlinkSync(physical, alias)
    const previous = process.env.TMPDIR
    try {
      process.env.TMPDIR = alias
      expect(dirname(checkout({}))).toBe(physical)
    } finally {
      if (previous === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previous
    }
  })

  it.runIf(process.platform === "darwin")("installs the locked workspace with the macOS replay profile", async () => {
    const root = checkout(ownFiles())
    const work = checkout({})
    expect(root).toBe(realpathSync(root))
    expect(work).toBe(realpathSync(work))
    const result = await onNode(Effect.scoped(Effect.gen(function*() {
      const places = yield* confine(work, () => ({ refusal: "macOS", mac: true }), () => Effect.void, [], false, {
        PATH: process.env["PATH"]
      }, root)
      const installed = yield* install(root, "WORKSPACE.ts", places.baseline)
      // A project can still select its own shell. A shell that always fails must fail this install.
      const shell = join(root, "project-shell")
      writeFileSync(shell, "#!/bin/sh\n: > used-project-shell\nexit 17\n", { mode: 0o755 })
      writeFileSync(join(root, ".npmrc"), `script-shell=${shell}\n`)
      const overridden = yield* install(root, "WORKSPACE.ts", places.baseline)
      return { installed, overridden }
    })))
    expect(result.installed).toEqual({ ok: true, smthrs: join(root, smthrsBin) })
    expect(existsSync(join(root, "used-project-shell"))).toBe(true)
    expect(result.overridden).toEqual({
      ok: false,
      reason: "npm ci --no-audit --no-fund exited 17 in the repository root"
    })
  })

  it("installs under .smithers when the workspace file is there, and finds smthrs there first", async () => {
    const files = Object.fromEntries(
      Object.entries(ownFiles()).map((
        [name, content]
      ) => [name.startsWith(".git") ? name : `.smithers/${name}`, content])
    )
    const root = checkout(files)
    expect(await onNode(install(root, ".smithers/WORKSPACE.ts", place()))).toEqual({
      ok: true,
      smthrs: join(root, ".smithers", smthrsBin)
    })
  })

  it("checks the resolved install directory before reading its manifests", async () => {
    const root = checkout({})
    const other = checkout({})
    symlinkSync(other, join(root, "linked"))
    expect(await onNode(installEach(root, ["linked"], place()))).toBe("install directory outside checkout: linked")
    writeFileSync(join(root, "ordinary-file"), "fixture")
    expect(await onNode(installEach(root, ["ordinary-file"], place()))).toBeUndefined()
    const unresolved = Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      return yield* Effect.provideService(installEach(root, ["linked"], place()), FileSystem.FileSystem, {
        ...fs,
        realPath: (path) => fs.realPath(path === root ? join(root, "missing") : path)
      })
    })
    expect(await onNode(unresolved)).toBe("install directory outside checkout: linked")
  })

  it("reports the command that failed, and where", async () => {
    const root = checkout({ ...ownFiles(), "tools/install.mjs": brokenInstall })
    expect(await onNode(install(root, "WORKSPACE.ts", place()))).toEqual({
      ok: false,
      reason: "npm ci --no-audit --no-fund exited 1 in the repository root"
    })
  })

  it("reports a package manager that cannot be started", async () => {
    const root = checkout(ownFiles())
    expect(await onNode(Effect.provide(install(root, "WORKSPACE.ts", place()), cannotStart("npm")))).toEqual({
      ok: false,
      reason: "npm ci --no-audit --no-fund exited 127 in the repository root"
    })
  })

  it("installs nothing without a manifest and a lockfile it knows, and then finds no smthrs", async () => {
    const { "package-lock.json": _lockfile, ...unlocked } = ownFiles()
    for (const files of [unlocked, { "package-lock.json": "{}" }, { "README.md": "empty\n" }]) {
      const root = checkout(files)
      expect(await onNode(install(root, ".smithers/WORKSPACE.ts", place()))).toEqual({
        ok: false,
        reason: noSmthrs([".smithers", ""])
      })
      expect(existsSync(join(root, "node_modules"))).toBe(false)
    }
  })

  it("finds no smthrs when the file system cannot say it is there", async () => {
    const root = checkout(ownFiles())
    expect(await onNode(Effect.provide(install(root, "WORKSPACE.ts", place()), noExists))).toEqual({
      ok: false,
      reason: noSmthrs([""])
    })
  })
})
