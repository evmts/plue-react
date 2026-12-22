/**
 * Unit and boundary regression tests for the warm coordinator trust verifier,
 * framed wire protocol, incremental CPU session metering, inode-preserving
 * confinement renewal, and scoped pipe coordinator.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as PlatformError from "effect/PlatformError"
import * as ChildProcess from "effect/process/ChildProcess"
import {
  ChildProcessSpawner,
  ExitCode,
  make as makeSpawner,
  makeHandle,
  ProcessId
} from "effect/process/ChildProcessSpawner"
import * as Ref from "effect/Ref"
import * as Sink from "effect/Sink"
import * as Stream from "effect/Stream"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { type Confined, held, renew } from "../../src/replay/Confine.vibe"
import { openCoordinator, planViaCoordinator } from "../../src/replay/Coordinator.vibe"
import {
  createLineSplitter,
  encodeFrame,
  enrichWarmParts,
  extractCacheCredentials,
  maxFrameBytes,
  parseCoordinatorEvent
} from "../../src/replay/CoordinatorProtocol.ts"
import {
  disableCoordinatorVariable,
  hasRepositoryDeclarations,
  isDeclarationFile,
  isTrustedGeneratedDeclaration,
  maxDeclarationBytes,
  resolveCoordinatorEntry,
  selectReplayCoordinatorEntry
} from "../../src/replay/CoordinatorTrust.ts"
import { coordinatorArgv } from "../../src/replay/CoordinatorWorker.ts"
import { cpuWatch } from "../../src/replay/CpuWatch.vibe"
import type { ProcessEntry } from "../../src/replay/ProcessTable.ts"
import { type Table, watchFor } from "../../src/replay/Stall.vibe"
import { plannerEnvironment } from "./fixture.ts"

const created: Array<string> = []
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  created.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})

const realSmithersMjs = fileURLToPath(new URL("../../../smithers/bin/smithers.mjs", import.meta.url))
const realWithTokenMjs = fileURLToPath(new URL("../../bin/smthrs-with-token.mjs", import.meta.url))

const validDeclaration = [
  `// generated`,
  `/* multi-line comment */`,
  `import { Smithers as S } from "@smthrs/targets"`,
  `export const Workspace = S.Workspace("demo", {`,
  `  repository: "git+https://example.invalid/demo.git",`,
  `  cache: S.Cache({ directory: ".flows", outside: true, goBuild: false })`,
  `})`,
  `const step0 = S.Shell.Test({`,
  `  shell: "node -e \\"console.log(process.version)\\" && eval true",`,
  `  sandbox: { network: false },`,
  `  timeout: '1h',`,
  `  data: [S.glob("//**")]`,
  `})`,
  `const step1 = S.ToolBuild({ tool: "bash", command: "bash", args: ["-c", "true"], inputs: [S.file("//a.sh")], outputs: [], env: {}, cache: true }).provide(step0)`,
  `export const Package = S.Package({ targets: { "lint": step0, step1 } })`,
  ""
].join("\n")

const scoped = <A, E>(work: Effect.Effect<A, E, unknown>) =>
  Effect.runPromise(Effect.scoped(work).pipe(Effect.provide(NodeServices.layer)) as Effect.Effect<A, E>)

describe("CoordinatorTrust", () => {
  const fakeManifests = (overrides: Readonly<Record<string, string>> = {}) => {
    const files: Record<string, string> = {
      "/opt/cli/package.json": JSON.stringify({ name: "@smthrs/cli" }),
      "/opt/ci/package.json": JSON.stringify({ name: "smithers-ci" }),
      "/opt/other/package.json": JSON.stringify({ name: "other-pkg" }),
      "/opt/noname/package.json": JSON.stringify({ version: "1.0.0" }),
      "/opt/badname/package.json": JSON.stringify({ name: 42 }),
      "/opt/null/package.json": "null",
      ...overrides
    }
    return {
      realPath: (file: string): string => {
        if (file.includes("missing")) throw new Error("ENOENT")
        if (file === "/usr/bin/smthrs") return "/opt/cli/bin/smithers.mjs"
        return file
      },
      readFile: (file: string): string => {
        const text = files[file]
        if (text === undefined) throw new Error("ENOENT")
        return text
      }
    }
  }

  it("resolves only verified @smthrs/cli entries and fails closed on wrappers, Bun, and opt-out", () => {
    const probes = fakeManifests()
    expect(resolveCoordinatorEntry(["/usr/bin/node", "/opt/cli/bin/smithers.mjs"], probes)).toEqual({
      node: "/usr/bin/node",
      cliEntry: "/opt/cli/bin/smithers.mjs",
      rawCliEntry: "/opt/cli/bin/smithers.mjs",
      withToken: false
    })
    expect(
      resolveCoordinatorEntry(
        ["/usr/bin/node", "/opt/ci/bin/smthrs-with-token.mjs", "/opt/cli/bin/smithers.mjs"],
        probes
      )
    ).toEqual({
      node: "/usr/bin/node",
      cliEntry: "/opt/cli/bin/smithers.mjs",
      rawCliEntry: "/opt/cli/bin/smithers.mjs",
      withToken: true
    })
    expect(resolveCoordinatorEntry(["/usr/bin/smthrs"], { ...probes, node: "/usr/bin/node" })).toEqual({
      node: "/usr/bin/node",
      cliEntry: "/opt/cli/bin/smithers.mjs",
      rawCliEntry: "/usr/bin/smthrs",
      withToken: false
    })
    // Opt-out env var
    expect(
      resolveCoordinatorEntry(["/usr/bin/node", "/opt/cli/bin/smithers.mjs"], {
        ...probes,
        environment: { [disableCoordinatorVariable]: "1" }
      })
    ).toBeUndefined()
    // Reject Bun, blank program, wrong entry path, wrong manifest, missing files, extra args
    expect(resolveCoordinatorEntry(["/usr/bin/bun", "/opt/cli/bin/smithers.mjs"], probes)).toBeUndefined()
    expect(resolveCoordinatorEntry(["   ", "/opt/cli/bin/smithers.mjs"], probes)).toBeUndefined()
    expect(resolveCoordinatorEntry(["/usr/bin/node", "/opt/cli/bin/custom.mjs"], probes)).toBeUndefined()
    expect(resolveCoordinatorEntry(["/usr/bin/node", "/opt/missing/bin/smithers.mjs"], probes)).toBeUndefined()
    expect(resolveCoordinatorEntry(["/usr/bin/node", "/opt/other/bin/smithers.mjs"], probes)).toBeUndefined()
    expect(resolveCoordinatorEntry(["/usr/bin/node", "/opt/noname/bin/smithers.mjs"], probes)).toBeUndefined()
    expect(resolveCoordinatorEntry(["/usr/bin/node", "/opt/badname/bin/smithers.mjs"], probes)).toBeUndefined()
    expect(resolveCoordinatorEntry(["/usr/bin/node", "/opt/null/bin/smithers.mjs"], probes)).toBeUndefined()
    expect(resolveCoordinatorEntry(["/usr/bin/node", "/opt/unreadable/bin/smithers.mjs"], probes)).toBeUndefined()
    expect(
      resolveCoordinatorEntry(
        ["/usr/bin/bun", "/opt/ci/bin/smthrs-with-token.mjs", "/opt/cli/bin/smithers.mjs"],
        probes
      )
    ).toBeUndefined()
    expect(
      resolveCoordinatorEntry(
        ["/usr/bin/node", "/opt/missing/bin/smthrs-with-token.mjs", "/opt/cli/bin/smithers.mjs"],
        probes
      )
    ).toBeUndefined()
    expect(
      resolveCoordinatorEntry(
        ["/usr/bin/node", "/opt/ci/bin/custom-token.mjs", "/opt/cli/bin/smithers.mjs"],
        probes
      )
    ).toBeUndefined()
    expect(
      resolveCoordinatorEntry(
        ["/usr/bin/node", "/opt/other/bin/smthrs-with-token.mjs", "/opt/cli/bin/smithers.mjs"],
        probes
      )
    ).toBeUndefined()
    expect(
      resolveCoordinatorEntry(
        ["/usr/bin/node", "/opt/ci/bin/smthrs-with-token.mjs", "/opt/other/bin/smithers.mjs"],
        probes
      )
    ).toBeUndefined()
    expect(resolveCoordinatorEntry(["/usr/bin/smthrs"], probes)).toBeUndefined()
    expect(resolveCoordinatorEntry(["/usr/bin/smthrs"], { ...probes, node: "bun.exe" })).toBeUndefined()
    expect(resolveCoordinatorEntry(["/opt/other/bin/smithers.mjs"], { ...probes, node: "/usr/bin/node" }))
      .toBeUndefined()
    expect(resolveCoordinatorEntry(["/usr/bin/node", "a", "b", "c"], probes)).toBeUndefined()
    // Default filesystem probes work against the real workspace files
    expect(resolveCoordinatorEntry([process.execPath, realSmithersMjs])?.cliEntry).toBe(realSmithersMjs)
    expect(resolveCoordinatorEntry([process.execPath, realWithTokenMjs, realSmithersMjs])?.withToken).toBe(true)
  })

  it("enforces all replay coordinator eligibility and token isolation gates", () => {
    const probes = fakeManifests()
    const base = {
      smthrs: ["/usr/bin/node", "/opt/cli/bin/smithers.mjs"] as const,
      smthrsWithToken: ["/usr/bin/node", "/opt/ci/bin/smthrs-with-token.mjs", "/opt/cli/bin/smithers.mjs"] as const,
      hasToken: false,
      jailed: true,
      host: "linux",
      node: "/usr/bin/node",
      environment: {},
      declarationContent: validDeclaration,
      hasRepoDeclarations: false,
      options: probes
    }
    expect(selectReplayCoordinatorEntry(base)?.withToken).toBe(false)
    expect(selectReplayCoordinatorEntry({ ...base, jailed: false })).toBeUndefined()
    expect(selectReplayCoordinatorEntry({ ...base, hasRepoDeclarations: true })).toBeUndefined()
    expect(selectReplayCoordinatorEntry({ ...base, declarationContent: "eval('x')" })).toBeUndefined()
    // Unjailed Linux with token fails closed to preserve apart.mjs isolation
    expect(selectReplayCoordinatorEntry({ ...base, hasToken: true, jailed: false, host: "linux" })).toBeUndefined()
    expect(selectReplayCoordinatorEntry({ ...base, hasToken: true, jailed: true, host: "linux" })).toBeUndefined()
    expect(selectReplayCoordinatorEntry({ ...base, hasToken: true, jailed: false, host: "darwin" })).toBeUndefined()
  })

  it("statically accepts valid declarative targets and rejects arbitrary repository code", () => {
    expect(isTrustedGeneratedDeclaration(validDeclaration)).toBe(true)
    expect(
      isTrustedGeneratedDeclaration(
        `import * as S from "@smthrs/targets"\nimport { Smithers, ToolBuild as TB, } from "@smthrs/targets"\nexport const Package = S.Package({ targets: { n: 1.5 } })\n`
      )
    ).toBe(true)
    const rejected: ReadonlyArray<string> = [
      "",
      "   \n  ",
      "/* only comments */",
      "/* unterminated comment",
      `import { Smithers as S } from "@smthrs/targets"\nconst x = "unterminated`,
      `import { Smithers as S } from "@smthrs/targets"\nconst x = "bad\\`,
      `import { Smithers as S } from "@smthrs/targets"\nconst x = "line\nbreak"`,
      `import { Smithers as S } from "@smthrs/targets"\nconst x = \`template\``,
      `import { Smithers as S } from "@smthrs/targets"\nconst x = () => 1`,
      `import { Smithers as S } from "@smthrs/targets"\nconst x = 1 + 2`,
      `import "./evil.ts"\nexport const Package = S.Package({})`,
      `import * from "@smthrs/targets"`,
      `import * as 123 from "@smthrs/targets"`,
      `import {} from "@smthrs/targets"`,
      `import { 123 } from "@smthrs/targets"`,
      `import { Smithers as 123 } from "@smthrs/targets"`,
      `import { Smithers foo } from "@smthrs/targets"`,
      `import { Smithers } "@smthrs/targets"`,
      `import { Smithers } from "./local.ts"`,
      `import { Smithers as S } from "@smthrs/targets"\nexport default S.Package({})`,
      `import { Smithers as S } from "@smthrs/targets"\nexport const x;`,
      `import { Smithers as S } from "@smthrs/targets"\nconst x = process.env`,
      `import { Smithers as S } from "@smthrs/targets"\nconst x = S.constructor`,
      `import { Smithers as S } from "@smthrs/targets"\nconst x = S["constructor"]`,
      `import { Smithers as S } from "@smthrs/targets"\nconst x = "a"[0]`,
      `import { Smithers as S } from "@smthrs/targets"\nconst x = 1[0]`,
      `import { Smithers as S } from "@smthrs/targets"\nconst x = S.Package({})["a"]`,
      `import { Smithers as S } from "@smthrs/targets"\nconst x = [1][0]`,
      `import { Smithers as S } from "@smthrs/targets"\nconst x = {}["a"]`,
      `import { Smithers as S } from "@smthrs/targets"\nconst x = bareCall()`,
      `const x = 1`,
      "a".repeat(maxDeclarationBytes + 1)
    ]
    for (const sample of rejected) {
      expect(isTrustedGeneratedDeclaration(sample), sample.slice(0, 60)).toBe(false)
    }
  })

  it("detects repository declaration files outside .git and node_modules", () => {
    expect(hasRepositoryDeclarations(["src/index.ts", "node_modules/pkg/PACKAGE.ts", ".git/PACKAGE.vibe"])).toBe(false)
    expect(hasRepositoryDeclarations(["packages/app/PACKAGE.ts"])).toBe(true)
    expect(hasRepositoryDeclarations(["packages/app/package.vibe"])).toBe(true)
    expect(hasRepositoryDeclarations(["sub\\FACTORY.ts"])).toBe(true)
    expect(hasRepositoryDeclarations([".smithers/config.ts"])).toBe(true)
    expect(hasRepositoryDeclarations(["sub/.smithers/config.mts"])).toBe(true)
    expect(hasRepositoryDeclarations([".smithers/config.vibe"])).toBe(true)
    expect(hasRepositoryDeclarations([".smithers/config.smithers"])).toBe(true)
    expect(hasRepositoryDeclarations(["packages/app/BUILD.ts"])).toBe(true)
    expect(hasRepositoryDeclarations(["packages/app/PACKAGE.smithers"])).toBe(true)
    expect(hasRepositoryDeclarations(["node_modules/pkg/.smithers/config.ts", ".git/.smithers/config.ts"])).toBe(false)
    expect(isDeclarationFile("WORKSPACE.ts")).toBe(true)
    expect(isDeclarationFile(".smithers/WORKSPACE.smithers")).toBe(true)
    expect(isDeclarationFile("node_modules/x/WORKSPACE.ts")).toBe(false)
    expect(isDeclarationFile("src/app.ts")).toBe(false)
  })
})

describe("CoordinatorProtocol and CoordinatorWorker", () => {
  it("encodes and validates framed events and line splitting bounds", () => {
    const tag = "0123456789abcdef0123456789abcdef"
    expect(encodeFrame({ type: "hello", tag })).toBe(`${JSON.stringify({ type: "hello", tag })}\n`)
    expect(parseCoordinatorEvent(JSON.stringify({ tag, type: "ready", pid: 42 }), tag)).toEqual({
      tag,
      type: "ready",
      pid: 42
    })
    expect(
      parseCoordinatorEvent(JSON.stringify({ tag, type: "chunk", id: "1", stream: "stdout", data: "hi" }), tag)
    ).toEqual({ tag, type: "chunk", id: "1", stream: "stdout", data: "hi" })
    expect(
      parseCoordinatorEvent(JSON.stringify({ tag, type: "chunk", id: "1", stream: "stderr", data: "err" }), tag)
    ).toEqual({ tag, type: "chunk", id: "1", stream: "stderr", data: "err" })
    expect(
      parseCoordinatorEvent(
        JSON.stringify({ tag, type: "done", id: "1", exitCode: 0, dispatchMs: 0.5, durationMs: 12 }),
        tag
      )
    ).toEqual({ tag, type: "done", id: "1", exitCode: 0, dispatchMs: 0.5, durationMs: 12 })
    expect(parseCoordinatorEvent(JSON.stringify({ tag, type: "error", message: "boom" }), tag)).toEqual({
      tag,
      type: "error",
      message: "boom"
    })
    expect(parseCoordinatorEvent(JSON.stringify({ tag, type: "error", id: "2", message: "bad" }), tag)).toEqual({
      tag,
      type: "error",
      id: "2",
      message: "bad"
    })
    for (
      const invalid of [
        "",
        "not-json",
        "null",
        JSON.stringify({ tag: "wrong", type: "ready", pid: 1 }),
        JSON.stringify({ tag, type: "ready", pid: 0 }),
        JSON.stringify({ tag, type: "chunk", id: "1", stream: "other", data: "x" }),
        JSON.stringify({ tag, type: "done", id: "1", exitCode: 1.5, dispatchMs: 0, durationMs: 0 }),
        JSON.stringify({ tag, type: "error", id: 9, message: "bad" }),
        JSON.stringify({ tag, type: "unknown" }),
        "x".repeat(maxFrameBytes + 1)
      ]
    ) {
      expect(parseCoordinatorEvent(invalid, tag)).toBeUndefined()
    }

    const lines: Array<string> = []
    const splitter = createLineSplitter((line) => lines.push(line), 8)
    expect(splitter.push("ab")).toBe(true)
    expect(splitter.push("cd\r\nef\ngh")).toBe(true)
    splitter.flush()
    splitter.flush()
    expect(lines).toEqual(["abcd", "ef", "gh"])
    const crLines: Array<string> = []
    const crSplitter = createLineSplitter((line) => crLines.push(line), 8)
    expect(crSplitter.push("tail\r")).toBe(true)
    crSplitter.flush()
    expect(crLines).toEqual(["tail"])
    const overflow = createLineSplitter(() => undefined, 4)
    expect(overflow.push("12345")).toBe(false)
    const overflowNewline = createLineSplitter(() => undefined, 4)
    expect(overflowNewline.push("12345\n")).toBe(false)
  })

  it("enriches warm parts, strips credentials and builds the worker arguments", () => {
    const existing = { ms: { start: 120, plan: 10 } }
    expect(enrichWarmParts(existing, [], 1, 50)).toBe(existing)
    expect(
      enrichWarmParts(
        undefined,
        [
          { label: "//:a", status: "ran", key: "k", durationMs: 20, parts: { ms: { answer: 20 } } },
          { label: "//:b", status: "hit", key: "k", durationMs: 1 }
        ],
        0.01,
        50
      )
    ).toEqual({ ms: { start: 0.1, plan: 29.9 } })
    expect(enrichWarmParts({ ms: { extra: 100 } }, [], 2, 50)).toEqual({
      ms: { extra: 100, start: 2, plan: 0 }
    })

    expect(
      extractCacheCredentials({
        PATH: "/usr/bin",
        EMPTY: undefined,
        SMITHERS_CACHE_URL: "https://cache.invalid",
        SMITHERS_CACHE_TOKEN: "env-secret"
      })
    ).toEqual({ env: { PATH: "/usr/bin" }, cacheUrl: "https://cache.invalid", cacheToken: "env-secret" })
    expect(
      extractCacheCredentials({ SMITHERS_CACHE_TOKEN: "env-secret" }, "override-secret")
    ).toEqual({ env: {}, cacheUrl: undefined, cacheToken: "override-secret" })

    const argv = coordinatorArgv({
      node: "/usr/bin/node",
      cliEntry: "/cli/bin/smithers.mjs",
      rawCliEntry: "/cli/bin/smithers.mjs",
      withToken: false
    })
    expect(argv[0]).toBe("/usr/bin/node")
    expect(argv[1]).toBe("--input-type=module")
    expect(argv[5]).toBe("/cli/bin/smithers.mjs")
    expect(argv[6]).toBe("pipe")
  })
})

describe("Confine and CpuWatch coordinator adaptations", () => {
  it("preserves home and tmp directory inodes on renew and recreates missing directories", async () => {
    const work = tempDir("confine-renew-")
    const home = join(work, "home")
    const tmp = join(work, "tmp")
    const hooks = join(work, "hooks")
    const guard = join(work, "guard")
    mkdirSync(home)
    mkdirSync(tmp)
    mkdirSync(hooks)
    mkdirSync(guard)
    const homeIno = statSync(home).ino
    const tmpIno = statSync(tmp).ino
    writeFileSync(join(home, "stale.txt"), "leftover")
    writeFileSync(join(tmp, "junk.txt"), "leftover")
    const place: Confined = {
      jail: undefined,
      home,
      tmp,
      guard,
      hooks,
      template: home,
      links: [{ path: ".rustup", target: hooks }],
      daemon: {}
    }
    symlinkSync(hooks, join(home, ".rustup"))
    symlinkSync(hooks, join(tmp, "old-link"))
    writeFileSync(join(hooks, "sentinel"), "untouched")
    await scoped(renew(place))
    expect(existsSync(join(hooks, "sentinel"))).toBe(true)
    expect(statSync(home).ino).toBe(homeIno)
    expect(statSync(tmp).ino).toBe(tmpIno)
    expect(readdirSync(tmp)).toEqual([])
    expect(readdirSync(home).sort()).toEqual([".gitconfig", ".rustup"])

    rmSync(tmp, { recursive: true, force: true })
    await scoped(renew(place))
    expect(existsSync(tmp)).toBe(true)
    expect(readdirSync(tmp)).toEqual([])
  })

  it("keeps the worker's nested bind mounts reachable while clearing the previous run", async () => {
    const work = tempDir("confine-mounted-")
    const home = join(work, "home")
    const tmp = join(work, "tmp")
    const hooks = join(work, "hooks")
    const place: Confined = {
      home,
      tmp,
      hooks,
      guard: join(work, "guard"),
      template: home,
      links: [],
      daemon: {},
      jail: {
        tmp,
        temporary: ["/tmp", "/tmp/install/tmp"],
        visible: ["/tmp/install/tools", "/tmp/install/tmp/replay", "/tmp/install/link", "/opt/node"],
        bwrap: "bwrap",
        filter: join(work, "filter"),
        masks: []
      }
    }
    // /tmp and /tmp/install/tmp both bind the same directory. The replay
    // is mounted directly below the latter, alongside the install's tools.
    const directories = ["install", "install/tmp", "install/tools", "replay"]
    for (const name of directories) {
      mkdirSync(join(tmp, name), { recursive: true })
      writeFileSync(join(tmp, name, "stale"), "previous run")
    }
    mkdirSync(join(tmp, "install/tmp/replay"))
    mkdirSync(join(tmp, "install/old"))
    mkdirSync(hooks)
    writeFileSync(join(hooks, "sentinel"), "outside")
    symlinkSync(hooks, join(tmp, "install/link"))
    const inodes = () => directories.map((name) => statSync(join(tmp, name)).ino)
    const before = inodes()
    await scoped(renew(place))
    expect(inodes()).toEqual(before)
    expect(readdirSync(tmp).sort()).toEqual(["install", "replay"])
    expect(readdirSync(join(tmp, "install")).sort()).toEqual(["tmp", "tools"])
    for (const name of directories.slice(1)) expect(readdirSync(join(tmp, name))).toEqual([])
    expect(existsSync(join(hooks, "sentinel"))).toBe(true)
  })

  it("recognizes both smithers.mjs and coordinator invocations in macOS held confinement", () => {
    const place: Confined = {
      jail: undefined,
      home: "/work/home",
      tmp: "/work/tmp",
      guard: "/work/guard",
      hooks: "/work/hooks",
      template: "/work/home",
      links: [],
      daemon: {},
      mac: ["/work/declared"],
      macPlanner: { paths: ["/opt/cli"], tmp: "/work/planner-tmp" }
    }
    const direct = held(place, ["/work/copy"], ["/usr/bin/node", "/opt/cli/bin/smithers.mjs", "ci"])
    const viaCoord = held(
      place,
      ["/work/copy"],
      coordinatorArgv({
        node: "/usr/bin/node",
        cliEntry: "/opt/cli/bin/smithers.mjs",
        rawCliEntry: "/opt/cli/bin/smithers.mjs",
        withToken: false
      })
    )
    const step = held(place, ["/work/copy"], ["/bin/sh", "-c", "true"])
    const nonPlannerNode = held(place, ["/work/copy"], ["/usr/bin/node", "--input-type=module", "-e", "1"])
    expect(direct.join(" ")).toContain("/opt/cli")
    expect(viaCoord.join(" ")).toContain("/opt/cli")
    expect(step.join(" ")).not.toContain("/opt/cli")
    expect(nonPlannerNode.join(" ")).not.toContain("/opt/cli")
  })

  it("reports incremental per-request CPU deltas on persistent sessions without double-counting", async () => {
    const readings: Array<ReadonlyArray<ProcessEntry> | undefined> = [
      [{ pid: 100, parent: 1, cpuMs: 50, ownMs: 50, waitedMs: 0, started: 1 }],
      [{ pid: 100, parent: 1, cpuMs: 75, ownMs: 60, waitedMs: 15, started: 1 }],
      undefined
    ]
    let sample = 0
    const table: Table = {
      read: Effect.sync(() => readings[sample]),
      stop: () => Effect.void
    }
    const [first, second, unreadable] = await scoped(
      Effect.gen(function*() {
        const watch = yield* cpuWatch(table, "20 millis")
        const begin = watch.session(100)
        const end1 = begin()
        yield* Effect.sleep("45 millis")
        const r1 = end1()
        sample = 1
        const end2 = begin()
        yield* Effect.sleep("45 millis")
        const r2 = end2()
        sample = 2
        const end3 = begin()
        yield* Effect.sleep("45 millis")
        const r3 = end3()
        return [r1, r2, r3] as const
      })
    )
    expect(first).toBe(50)
    expect(second).toBe(25)
    expect(unreadable).toBeUndefined()
  })
})

describe("Coordinator.vibe edge branches", () => {
  const mockWorkerScript = `
    let tag = null
    let buf = ""
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (chunk) => {
      buf += chunk
      while (buf.includes("\\n")) {
        const nl = buf.indexOf("\\n")
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line)
        if (msg.type === "hello") {
          tag = msg.tag
          const mode = process.argv[1] || "ok"
          if (mode === "boot-error") {
            process.stdout.write(JSON.stringify({ tag, type: "error", message: "boot failed" }) + "\\n")
            process.exit(1)
          }
          if (mode === "boot-hang") return
          process.stdout.write("stray-non-json\\n" + JSON.stringify({ tag, type: "ready", pid: process.pid }) + "\\n")
        } else if (msg.type === "run") {
          const action = msg.args[0]
          if (action === "ok") {
            // Also send stale-id chunk and done to exercise id filtering
            process.stdout.write(JSON.stringify({ tag, type: "chunk", id: "other", stream: "stdout", data: "ignored" }) + "\\n")
            process.stdout.write(JSON.stringify({ tag, type: "done", id: "other", exitCode: 9, dispatchMs: 0, durationMs: 0 }) + "\\n")
            process.stdout.write(JSON.stringify({ tag, type: "chunk", id: msg.id, stream: "stdout", data: "1234567890" }) + "\\n")
            process.stdout.write(JSON.stringify({ tag, type: "chunk", id: msg.id, stream: "stderr", data: "abcdefghij" }) + "\\n")
            process.stdout.write(JSON.stringify({ tag, type: "done", id: msg.id, exitCode: 0, dispatchMs: 1, durationMs: 5 }) + "\\n")
          } else if (action === "exit2" || action === "exit126" || action === "exit127") {
            for (const stream of ["stdout", "stderr"]) {
              process.stdout.write(JSON.stringify({ tag, type: "chunk", id: msg.id, stream, data: "private" }) + "\\n")
            }
            process.stdout.write(JSON.stringify({ tag, type: "done", id: msg.id, exitCode: Number(action.slice(4)), dispatchMs: 1, durationMs: 2 }) + "\\n")
          } else if (action === "huge") {
            process.stdout.write(JSON.stringify({ tag, type: "chunk", id: msg.id, stream: "stdout", data: "a".repeat(200) }) + "\\n")
            process.stdout.write(JSON.stringify({ tag, type: "chunk", id: msg.id, stream: "stdout", data: "b".repeat(200) }) + "\\n")
            process.stdout.write(JSON.stringify({ tag, type: "done", id: msg.id, exitCode: 0, dispatchMs: 1, durationMs: 2 }) + "\\n")
          } else if (action === "req-error") {
            process.stdout.write(JSON.stringify({ tag, type: "error", id: msg.id, message: "bad request" }) + "\\n")
          } else if (action === "worker-error") {
            process.stdout.write(JSON.stringify({ tag, type: "error", message: "fatal worker error" }) + "\\n")
          } else if (action === "oversized-frame") {
            process.stdout.write("x".repeat(${maxFrameBytes + 16}) + "\\n")
          } else if (action === "hang") {
            // Wait until cancelled or killed
          }
        } else if (msg.type === "shutdown") {
          process.exit(0)
        }
      }
    })
  `

  it("settles the active request when close interrupts its output callback", async () => {
    const cwd = tempDir("coord-close-")
    const command = coordinatorArgv({
      node: process.execPath,
      cliEntry: realSmithersMjs,
      rawCliEntry: realSmithersMjs,
      withToken: false
    })
    await scoped(
      Effect.gen(function*() {
        const client = yield* openCoordinator(command, cwd, plannerEnvironment({ HOME: cwd }))
        if (!client) throw new Error("Coordinator did not start")
        const entered = yield* Deferred.make<void>()
        const blocked = yield* Deferred.make<void>()
        // The reader cannot consume done or EOF until close interrupts it.
        const request = yield* Effect.forkScoped(client.execute({
          args: ["--help"],
          cwd,
          env: {},
          outputMode: "stdout",
          limit: 65536,
          retain: "head",
          heard: () => Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(blocked))
        }))
        yield* Effect.timeout(Deferred.await(entered), "30 seconds")
        yield* client.close
        expect(client.isAlive()).toBe(false)
        expect(yield* Effect.timeout(Fiber.join(request), "2 seconds")).toBeUndefined()
      })
    )
  })

  it("handles spawn failure, startup error, startup timeout, stream error, and oversized frames", async () => {
    const dir = tempDir("coord-edges-")
    // Spawn failure
    const failingSpawner = Layer.succeed(
      ChildProcessSpawner,
      makeSpawner(() => Effect.fail(PlatformError.systemError({ _tag: "NotFound", module: "test", method: "spawn" })))
    )
    expect(
      await Effect.runPromise(
        Effect.scoped(openCoordinator(["/nope"], dir, {})).pipe(Effect.provide(failingSpawner))
      )
    ).toBeUndefined()

    // Broken stdout stream
    const brokenStreamSpawner = Layer.succeed(
      ChildProcessSpawner,
      makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            pid: ProcessId(12345),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.fail(PlatformError.systemError({ _tag: "Unknown", module: "test", method: "stdout" })),
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Effect.succeed(ExitCode(1)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void
          })
        )
      )
    )
    expect(
      await Effect.runPromise(
        Effect.scoped(openCoordinator(["/fake"], dir, {}, "500 millis")).pipe(Effect.provide(brokenStreamSpawner))
      )
    ).toBeUndefined()

    // Boot error and boot timeout
    expect(
      await scoped(openCoordinator([process.execPath, "-e", mockWorkerScript, "boot-error"], dir, {}))
    ).toBeUndefined()
    expect(
      await scoped(openCoordinator([process.execPath, "-e", mockWorkerScript, "boot-hang"], dir, {}, "100 millis"))
    ).toBeUndefined()

    // Oversized frame kills coordinator cleanly
    const oversized = await scoped(
      Effect.gen(function*() {
        const coord = yield* openCoordinator([process.execPath, "-e", mockWorkerScript, "ok"], dir, {})
        expect(coord).toBeDefined()
        const result = yield* coord!.execute({
          cwd: dir,
          args: ["oversized-frame"],
          env: {},
          limit: 100,
          retain: "tail",
          outputMode: "all"
        })
        return { result, alive: coord!.isAlive() }
      })
    )
    expect(oversized).toEqual({ result: undefined, alive: false })
  })

  it("handles tail compaction, head limits, timeouts, stalls, request/worker errors, and planViaCoordinator", async () => {
    const dir = tempDir("coord-exec-")
    // Tail compaction, zero limit, count, heard, cache credentials, double close, dead execute
    await scoped(
      Effect.gen(function*() {
        const coord = yield* openCoordinator([process.execPath, "-e", mockWorkerScript, "ok"], dir, {})
        expect(coord).toBeDefined()
        const seen: Array<string> = []
        let countEnded = 0
        const first = yield* coord!.execute({
          cwd: dir,
          args: ["ok"],
          env: { SMITHERS_CACHE_URL: "https://cache.invalid", SMITHERS_CACHE_TOKEN: "tok" },
          cacheToken: "tok",
          limit: 8,
          retain: "tail",
          outputMode: "all",
          strictGenerated: true,
          heard: (chunk) => Effect.sync(() => void seen.push(chunk)),
          count: () => () => {
            countEnded += 1
          }
        })
        expect(first?.exitCode).toBe(0)
        expect(first?.text).toBe("cdefghij")
        expect(seen).toEqual(["1234567890", "abcdefghij"])
        expect(countEnded).toBe(1)

        const zero = yield* coord!.execute({
          cwd: dir,
          args: ["ok"],
          env: {},
          limit: 0,
          retain: "tail",
          outputMode: "all"
        })
        expect(zero?.text).toBe("")

        const headExceeded = yield* coord!.execute({
          cwd: dir,
          args: ["huge"],
          env: {},
          limit: 50,
          retain: "head",
          outputMode: "stdout"
        })
        expect(headExceeded?.exceededLimit).toBe(true)

        yield* coord!.close
        yield* coord!.close
        expect(coord!.isAlive()).toBe(false)
        expect(
          yield* coord!.execute({ cwd: dir, args: ["ok"], env: {}, limit: 10, retain: "tail", outputMode: "all" })
        ).toBeUndefined()
      })
    )

    // Timeout and stall handling (both exitOrStall and exitStoppingStalled)
    const staticTable: Table = {
      read: Effect.succeed([{ pid: 1, parent: 0, cpuMs: 0, started: 1 }]),
      stop: () => Effect.void
    }
    await scoped(
      Effect.gen(function*() {
        const c1 = yield* openCoordinator([process.execPath, "-e", mockWorkerScript, "ok"], dir, {})
        const timed = yield* c1!.execute({
          cwd: dir,
          args: ["hang"],
          env: {},
          limit: 100,
          retain: "tail",
          outputMode: "all",
          timeout: "80 millis"
        })
        expect(timed?.timedOut).toBe(true)
        expect(timed?.exitCode).toBe(124)

        const c2 = yield* openCoordinator([process.execPath, "-e", mockWorkerScript, "ok"], dir, {})
        const pidTable: Table = {
          read: Effect.succeed([{ pid: c2!.pid, parent: 1, cpuMs: 0, started: 1 }]),
          stop: () => Effect.void
        }
        const watch2 = yield* watchFor(0.002, pidTable)
        const stalledOr = yield* c2!.execute({
          cwd: dir,
          args: ["hang"],
          env: {},
          limit: 100,
          retain: "head",
          outputMode: "stdout",
          watch: watch2,
          stopLeaves: false
        })
        expect(stalledOr?.exitCode).toBe(124)

        const c3 = yield* openCoordinator([process.execPath, "-e", mockWorkerScript, "ok"], dir, {})
        const pidTable3: Table = {
          read: Effect.succeed([{ pid: c3!.pid, parent: 1, cpuMs: 0, started: 1 }]),
          stop: () => Effect.void
        }
        const watch3 = yield* watchFor(0.001, pidTable3)
        const stalledLeaves = yield* c3!.execute({
          cwd: dir,
          args: ["hang"],
          env: {},
          limit: 100,
          retain: "tail",
          outputMode: "all",
          watch: watch3,
          stopLeaves: true
        })
        expect(stalledLeaves?.exitCode).toBe(124)

        // Request-scoped error and worker-level error both fail closed cleanly
        const c4 = yield* openCoordinator([process.execPath, "-e", mockWorkerScript, "ok"], dir, {})
        expect(
          yield* c4!.execute({ cwd: dir, args: ["req-error"], env: {}, limit: 100, retain: "tail", outputMode: "all" })
        ).toBeUndefined()
        const c5 = yield* openCoordinator([process.execPath, "-e", mockWorkerScript, "ok"], dir, {})
        expect(
          yield* c5!.execute({
            cwd: dir,
            args: ["worker-error"],
            env: {},
            limit: 100,
            retain: "tail",
            outputMode: "all"
          })
        ).toBeUndefined()

        // planViaCoordinator covers success, non-zero exit, exceeded limit, timeout, stall, and dead worker
        const c6 = yield* openCoordinator([process.execPath, "-e", mockWorkerScript, "ok"], dir, {})
        expect(yield* planViaCoordinator(c6!, dir, ["ok"], {}, "5 seconds")).toBe("1234567890")
        const exitFail = yield* Effect.flip(planViaCoordinator(c6!, dir, ["exit2"], {}, "5 seconds"))
        expect(exitFail.message).toBe("smthrs ci --plan exited 2")
        const denied = yield* Effect.flip(planViaCoordinator(c6!, dir, ["exit126"], {}, "5 seconds"))
        expect(denied.message).toBe(
          "smthrs ci --plan exited 126. Check execute permissions and keep the launcher and its dependencies inside the replay checkout."
        )
        const absent = yield* Effect.flip(planViaCoordinator(c6!, dir, ["exit127"], {}, "5 seconds"))
        expect(absent.message).toBe(
          "smthrs ci --plan exited 127. Check that the launcher and its interpreter are installed and on the replay PATH."
        )
        const timeoutFail = yield* Effect.flip(
          planViaCoordinator(c6!, dir, ["hang"], {}, "80 millis", { minutes: 10, table: staticTable })
        )
        expect(timeoutFail.message).toContain("ran past the limit")
        expect(yield* planViaCoordinator(c6!, dir, ["ok"], {}, "5 seconds")).toBeUndefined()

        // Synthetic coordinator for planViaCoordinator exceededLimit + stalled
        const syntheticExceeded = {
          pid: 1,
          workerPid: 1,
          isAlive: () => true,
          close: Effect.void,
          execute: () =>
            Effect.succeed({
              exitCode: 0,
              text: "",
              dispatchMs: 0,
              durationMs: 0,
              workerPid: 1,
              exceededLimit: true,
              timedOut: false
            })
        }
        const limitFail = yield* Effect.flip(planViaCoordinator(syntheticExceeded, dir, ["plan"], {}, "5 seconds"))
        expect(limitFail.message).toContain("plan size limit")

        const syntheticStalled = {
          pid: 1,
          workerPid: 1,
          isAlive: () => true,
          close: Effect.void,
          execute: (req: { readonly watch?: { readonly stalled: Ref.Ref<boolean> } | undefined }) =>
            Effect.gen(function*() {
              if (req.watch !== undefined) yield* Ref.set(req.watch.stalled, true)
              return {
                exitCode: 124,
                text: "",
                dispatchMs: 0,
                durationMs: 0,
                workerPid: 1,
                exceededLimit: false,
                timedOut: false
              }
            })
        }
        const stallFail = yield* Effect.flip(
          planViaCoordinator(syntheticStalled as never, dir, ["plan"], {}, "5 seconds")
        )
        expect(stallFail.message).toContain("made no progress")
      })
    )
  })
})
