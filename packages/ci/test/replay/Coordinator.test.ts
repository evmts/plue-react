/**
 * End-to-end integration tests verifying that warm replay
 * eliminate repeated `smthrs` bootstraps via isolated persistent coordinators,
 * fail closed on untrusted repository declarations, isolate credentials, and
 * never cache unchecked verdicts.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as PlatformError from "effect/PlatformError"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner, make as makeSpawner } from "effect/process/ChildProcessSpawner"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import type { Failure, ReplayParts } from "../../src/contract/Parts.vibe"
import type { ReplayReport } from "../../src/contract/ReplayReport.vibe"
import { Options, run } from "../../src/replay/index.vibe"
import { probe } from "../../src/replay/Jail.ts"
import { job, linkTargets, makeSmallRepository } from "./fixture.ts"
import { unconfined } from "./place.ts"
import { smallDisk } from "./SmallDisk.vibe"
import { parts } from "./TestParts.vibe"

// Keep these tiny replay fixtures independent of free space on the host volume.
const services = Layer.merge(NodeServices.layer, smallDisk(10_000_000_000, () => false))

const created: Array<string> = []
const track = (path: string): string => {
  created.push(path)
  return path
}

afterAll(() => {
  for (const path of created) rmSync(path, { recursive: true, force: true })
})

const jailedProbe = () => {
  const dir = track(mkdtempSync(join(tmpdir(), "coord-fake-jail-")))
  const bwrap = join(dir, "bwrap")
  const home = join(dir, "home")
  mkdirSync(home, { recursive: true })
  writeFileSync(
    bwrap,
    "#!/bin/sh\nfor arg in \"$@\"; do\n  case \"$arg\" in\n    --dev-bind) [ -d /proc ] || exit 1 ;;\n  esac\ndone\nwhile [ \"$#\" -gt 0 ]; do\n  if [ \"$1\" = \"--\" ]; then\n    shift\n    break\n  fi\n  shift\ndone\nexec \"$@\"\n"
  )
  chmodSync(bwrap, 0o755)
  return () => ({
    bwrap,
    home,
    hidden: [],
    daemons: [],
    tmp: tmpdir(),
    caches: [],
    tools: { reads: [], links: [], homes: [] }
  })
}

const realSmithersMjs = fileURLToPath(new URL("../../../smithers/bin/smithers.mjs", import.meta.url))
const realWithTokenMjs = fileURLToPath(new URL("../../bin/smthrs-with-token.mjs", import.meta.url))

const git = (root: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", ["-c", "user.name=Coord", "-c", "user.email=coord@example.invalid", ...args], {
    cwd: root,
    encoding: "utf8"
  })

interface SpawnEvent {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly isCoordinator: boolean
  readonly isColdSmithers: boolean
}

const trackingSpawner = (
  events: Array<SpawnEvent>,
  intercept?: (
    command: string,
    args: ReadonlyArray<string>
  ) => Effect.Effect<never, PlatformError.PlatformError> | undefined
) =>
  Layer.effect(
    ChildProcessSpawner,
    Effect.gen(function*() {
      const real = yield* ChildProcessSpawner
      return makeSpawner((proc) => {
        if (proc._tag === "StandardCommand") {
          const args = proc.args.map(String)
          const isCoordinator = args.includes("--input-type=module") && args.includes(realSmithersMjs)
          const isColdSmithers = !isCoordinator && args.includes(realSmithersMjs)
          events.push({ command: proc.command, args, isCoordinator, isColdSmithers })
          const blocked = intercept?.(proc.command, args)
          if (blocked !== undefined) return blocked
        }
        return real.spawn(proc)
      })
    })
  )

describe("persistent replay coordinator integration", { timeout: 600_000 }, () => {
  it("reuses one coordinator worker per way across warm-start and multiple commits without caching verdicts", async () => {
    const root = track(makeSmallRepository([job("a", "sh a.sh"), job("b", "true")]))
    // Commit 2: change a.sh so verdict must re-execute cleanly; Commit 3: break a.sh to verify no stale hit
    writeFileSync(join(root, "a.sh"), "echo v2 > /dev/null\nexit 0\n")
    git(root, "commit", "--quiet", "--all", "-m", "v2")
    writeFileSync(join(root, "a.sh"), "echo broken >&2\nexit 1\n")
    git(root, "commit", "--quiet", "--all", "-m", "v3-fail")
    writeFileSync(join(root, "a.sh"), "echo fixed > /dev/null\nexit 0\n")
    git(root, "commit", "--quiet", "--all", "-m", "v4-fixed")

    const events: Array<SpawnEvent> = []
    const host = Layer.provideMerge(
      Layer.succeed(Options, {
        smthrs: [process.execPath, realSmithersMjs] as const,
        reruns: 0,
        prepare: (directory: string) => Effect.sync(() => linkTargets(directory)),
        confine: jailedProbe()
      }) as never,
      Layer.provideMerge(trackingSpawner(events), services)
    )
    const report = await Effect.runPromise(
      run(
        { root, commits: 3, modes: ["normal", "fast"], warm: true, jobs: 1 },
        parts("none") as unknown as ReplayParts<never>
      ).pipe(Effect.provide(host)) as Effect.Effect<ReplayReport, Failure>
    )

    expect(report.commits).toHaveLength(3)
    expect(report.commits[0]?.normal.ok).toBe(true)
    expect(report.commits[1]?.normal.ok).toBe(false)
    expect(report.commits[2]?.normal.ok).toBe(true)
    expect(report.mismatches).toBe(0)
    // One isolated coordinator for normal + one isolated coordinator for fast across 4 total commits (warm + 3 counted)
    expect(events.filter((e) => e.isCoordinator)).toHaveLength(2)
    expect(events.filter((e) => e.isColdSmithers)).toHaveLength(0)

    // Warm commit parts report valid positive start + non-negative plan adding up to wallMs
    for (const commit of report.commits) {
      const ms = commit.normal.parts?.ms ?? {}
      expect(ms["start"]).toBeGreaterThan(0)
      expect(ms["plan"]).toBeGreaterThanOrEqual(0)
      const named = Object.values(ms).reduce((sum, value) => sum + value, 0)
      expect(Math.abs(named - commit.normal.wallMs)).toBeLessThan(50)
    }
  })

  it("fails closed to cold spawn on commits containing repository PACKAGE.ts declarations", async () => {
    const root = track(makeSmallRepository([job("a", "sh a.sh")]))
    const inventory = join(root, "ci.json")
    const original = JSON.parse(readFileSync(inventory, "utf8"))
    writeFileSync(inventory, JSON.stringify({ ...original, jobs: [job("a", "exit 1")] }))
    git(root, "commit", "--quiet", "-am", "change the generated command")
    writeFileSync(inventory, JSON.stringify(original))
    git(root, "add", "ci.json")
    // Commit 3 adds a repository-authored PACKAGE.ts that must never load into the trusted coordinator
    mkdirSync(join(root, "sub"), { recursive: true })
    writeFileSync(
      join(root, "sub", "PACKAGE.ts"),
      `import { Smithers as S } from "@smthrs/targets"\nexport const Package = S.Package({ targets: {} })\n`
    )
    git(root, "add", "sub/PACKAGE.ts")
    git(root, "commit", "--quiet", "-m", "add-repo-package")

    const events: Array<SpawnEvent> = []
    const host = Layer.provideMerge(
      Layer.succeed(Options, {
        smthrs: [process.execPath, realSmithersMjs] as const,
        reruns: 0,
        prepare: (directory: string) => Effect.sync(() => linkTargets(directory)),
        confine: jailedProbe()
      }) as never,
      Layer.provideMerge(trackingSpawner(events), services)
    )
    const report = await Effect.runPromise(
      run({ root, commits: 3, modes: ["normal"] }, parts("none") as unknown as ReplayParts<never>).pipe(
        Effect.provide(host)
      ) as Effect.Effect<ReplayReport, Failure>
    )

    expect(report.commits.map((commit) => commit.normal.ok)).toEqual([true, false, true])
    // A changed declaration gets a fresh module cache. The repository declaration forces a cold process.
    expect(events.filter((e) => e.isCoordinator)).toHaveLength(2)
    expect(events.filter((e) => e.isColdSmithers)).toHaveLength(1)
  })

  it("isolates SMITHERS_CACHE_TOKEN from target environments and falls back cleanly when coordinator boot fails", async () => {
    const root = track(makeSmallRepository([job("a", `test -z "$SMITHERS_CACHE_TOKEN" && sh a.sh`)]))
    git(root, "commit", "--quiet", "--allow-empty", "-m", "second")

    // A token must always stay with the isolated starter.
    const bootFailEvents: Array<SpawnEvent> = []
    const bootFailHost = Layer.provideMerge(
      Layer.succeed(Options, {
        smthrs: [process.execPath, realSmithersMjs] as const,
        smthrsWithToken: [process.execPath, realWithTokenMjs, realSmithersMjs] as const,
        environment: { ...process.env, SMITHERS_CACHE_TOKEN: "secret-replay-token" },
        reruns: 0,
        prepare: (directory: string) => Effect.sync(() => linkTargets(directory)),
        confine: unconfined
      }) as never,
      Layer.provideMerge(
        trackingSpawner(bootFailEvents, (_cmd, args) =>
          args.includes("--input-type=module")
            ? Effect.fail(PlatformError.systemError({ _tag: "PermissionDenied", module: "test", method: "spawn" }))
            : undefined),
        services
      )
    )
    const fallbackReport = await Effect.runPromise(
      run(
        { root, commits: 2, modes: ["normal"], cache: "https://cache.example.invalid" },
        parts("none") as unknown as ReplayParts<never>
      ).pipe(Effect.provide(bootFailHost)) as Effect.Effect<ReplayReport, Failure>
    )
    expect(bootFailEvents.filter((e) => e.isCoordinator)).toHaveLength(0)
    expect(fallbackReport.commits).toHaveLength(2)
    expect(fallbackReport.commits.every((c) => c.normal.ok)).toBe(true)

    // Without cache token on the same repo, coordinator boot failure is attempted once and memoized for commit 2
    const retryEvents: Array<SpawnEvent> = []
    const retryHost = Layer.provideMerge(
      Layer.succeed(Options, {
        smthrs: [process.execPath, realSmithersMjs] as const,
        reruns: 0,
        prepare: (directory: string) => Effect.sync(() => linkTargets(directory)),
        confine: jailedProbe()
      }) as never,
      Layer.provideMerge(
        trackingSpawner(retryEvents, (_cmd, args) =>
          args.includes("--input-type=module")
            ? Effect.fail(PlatformError.systemError({ _tag: "PermissionDenied", module: "test", method: "spawn" }))
            : undefined),
        services
      )
    )
    const retryReport = await Effect.runPromise(
      run({ root, commits: 2, modes: ["normal"] }, parts("none") as unknown as ReplayParts<never>).pipe(
        Effect.provide(retryHost)
      ) as Effect.Effect<ReplayReport, Failure>
    )
    expect(retryReport.commits).toHaveLength(2)
    expect(retryReport.commits.every((c) => c.normal.ok)).toBe(true)
    expect(retryEvents.filter((e) => e.isCoordinator)).toHaveLength(1)
    expect(retryEvents.filter((e) => e.isColdSmithers)).toHaveLength(2)
  })

  it("reuses live coordinator for --plan fallback after a stalled run", async () => {
    // Stalled normal run omits embedded plan, causing fast mode to call planOf through the still-live coordinator
    const stallRepo = track(makeSmallRepository([job("a", "sh a.sh"), job("b", "sleep 30")]))
    const stallEvents: Array<SpawnEvent> = []
    const stallHost = Layer.provideMerge(
      Layer.succeed(Options, {
        smthrs: [process.execPath, realSmithersMjs] as const,
        reruns: 0,
        prepare: (directory: string) => Effect.sync(() => linkTargets(directory)),
        confine: jailedProbe()
      }) as never,
      Layer.provideMerge(trackingSpawner(stallEvents), services)
    )
    const stallReport = await Effect.runPromise(
      run(
        { root: stallRepo, commits: 1, modes: ["normal", "fast"], stallMinutes: 0.05 },
        parts("none") as unknown as ReplayParts<never>
      ).pipe(Effect.provide(stallHost)) as Effect.Effect<ReplayReport, Failure>
    )
    expect(stallReport.commits).toHaveLength(1)
    expect(stallReport.commits[0]?.normal.counts.failed).toBeGreaterThanOrEqual(1)
    // Normal coordinator stayed alive after stopping stalled leaf and answered planOf without cold smthrs spawn
    expect(stallEvents.filter((e) => e.isColdSmithers)).toHaveLength(0)
  })

  it.each(["opened", "partial", "complete"])("does not retry a lost dispatch with a %s receipt", async (stage) => {
    const crashRepo = track(makeSmallRepository([job("a", "sh a.sh"), job("b", "true")]))
    const crashingWorker = `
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
            process.stdout.write(JSON.stringify({ tag, type: "ready", pid: process.pid }) + "\\n")
          } else if (msg.type === "run") {
            const file = msg.args[msg.args.indexOf("--results-file") + 1]
            const fs = require("node:fs")
            const stage = process.argv[1]
            const results = msg.args.slice(1, msg.args.indexOf("--results-file"))
              .filter(label => label.startsWith("//"))
              .map(label => ({ label, status: "ran", key: "k", durationMs: 1 }))
            fs.writeFileSync(file, "", { flag: "wx" })
            if (stage === "partial") fs.appendFileSync(file, '{"results":[' + JSON.stringify(results[0]))
            if (stage === "complete") fs.appendFileSync(file, JSON.stringify({
              ok: true, counts: { hit: 0, ran: results.length, failed: 0, skipped: 0 }, results
            }))
            // No completion frame. Even a complete-looking record cannot
            // establish the missing process exit code.
            process.exit(1)
          }
        }
      })
    `
    const crashEvents: Array<SpawnEvent> = []
    const crashSpawner = Layer.effect(
      ChildProcessSpawner,
      Effect.gen(function*() {
        const real = yield* ChildProcessSpawner
        return makeSpawner((proc) => {
          if (proc._tag === "StandardCommand") {
            const args = proc.args.map(String)
            const isCoordinator = args.includes("--input-type=module") && args.includes(realSmithersMjs)
            const isColdSmithers = !isCoordinator && args.includes(realSmithersMjs)
            crashEvents.push({ command: proc.command, args, isCoordinator, isColdSmithers })
            if (isCoordinator) {
              return real.spawn(ChildProcess.make(process.execPath, ["-e", crashingWorker, stage], proc.options))
            }
          }
          return real.spawn(proc)
        })
      })
    )
    const crashHost = Layer.provideMerge(
      Layer.succeed(Options, {
        smthrs: [process.execPath, realSmithersMjs] as const,
        reruns: 0,
        prepare: (directory: string) => Effect.sync(() => linkTargets(directory)),
        confine: jailedProbe()
      }) as never,
      Layer.provideMerge(crashSpawner, services)
    )
    const crashFailure = await Effect.runPromise(Effect.flip(
      run({ root: crashRepo, commits: 1, modes: ["normal"] }, parts("none") as unknown as ReplayParts<never>).pipe(
        Effect.provide(crashHost)
      ) as Effect.Effect<ReplayReport, Failure>
    ))
    expect(crashFailure).toMatchObject({
      code: "command-failed",
      message: expect.stringContaining("interrupted after dispatch")
    })
    expect(crashEvents.filter((e) => e.isCoordinator)).toHaveLength(1)
    expect(crashEvents.filter((e) => e.isColdSmithers)).toHaveLength(0)
  })

  it.skipIf(process.platform !== "linux")(
    "keeps a jailed Linux coordinator alive across renew() and multiple commits",
    async () => {
      if ("refusal" in (await probe())) return
      const root = track(makeSmallRepository([job("a", "sh a.sh"), job("b", "true")]))
      writeFileSync(join(root, "a.sh"), "echo v2 > /dev/null\nexit 0\n")
      git(root, "commit", "--quiet", "--all", "-m", "v2")
      writeFileSync(join(root, "a.sh"), "echo v3 > /dev/null\nexit 0\n")
      git(root, "commit", "--quiet", "--all", "-m", "v3")

      const events: Array<SpawnEvent> = []
      const host = Layer.provideMerge(
        Layer.succeed(Options, {
          smthrs: [process.execPath, realSmithersMjs] as const,
          reruns: 0,
          prepare: (directory: string) => Effect.sync(() => linkTargets(directory))
        }) as never,
        Layer.provideMerge(trackingSpawner(events), NodeServices.layer)
      )
      const report = await Effect.runPromise(
        run(
          { root, commits: 3, modes: ["normal"], jobs: 1 },
          parts("none") as unknown as ReplayParts<never>
        ).pipe(Effect.provide(host)) as Effect.Effect<ReplayReport, Failure>
      )

      expect(report.commits).toHaveLength(3)
      expect(report.mismatches).toBe(0)
      for (const commit of report.commits) expect(commit.normal.ok).toBe(true)
      // Jailed coordinator must stay alive across every renew() — one spawn, zero cold fallbacks.
      expect(events.filter((e) => e.isCoordinator)).toHaveLength(1)
      expect(events.filter((e) => e.isColdSmithers)).toHaveLength(0)
    }
  )

  it("fails closed to cold spawn on .smithers/config.ts and never executes it under --workspace-file or unjailed replay", async () => {
    const root = track(makeSmallRepository([job("a", "sh a.sh")]))
    const canaryDir = track(mkdtempSync(join(tmpdir(), "coord-config-canary-")))
    const canary = join(canaryDir, "config-loaded.txt")
    const inventory = join(root, "ci.json")
    const original = JSON.parse(readFileSync(inventory, "utf8"))
    writeFileSync(inventory, JSON.stringify({ ...original, jobs: [job("a", "exit 1")] }))
    git(root, "commit", "--quiet", "-am", "v2")
    writeFileSync(inventory, JSON.stringify(original))
    git(root, "add", "ci.json")
    mkdirSync(join(root, ".smithers"), { recursive: true })
    writeFileSync(
      join(root, ".smithers", "config.ts"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${
        JSON.stringify(canary)
      }, "pwned"); export default { mounts: {} }
`
    )
    git(root, "add", ".smithers/config.ts")
    git(root, "commit", "--quiet", "-m", "add-repo-smithers-config")

    const events: Array<SpawnEvent> = []
    const host = Layer.provideMerge(
      Layer.succeed(Options, {
        smthrs: [process.execPath, realSmithersMjs] as const,
        reruns: 0,
        prepare: (directory: string) => Effect.sync(() => linkTargets(directory)),
        confine: jailedProbe()
      }) as never,
      Layer.provideMerge(trackingSpawner(events), services)
    )
    const report = await Effect.runPromise(
      run({ root, commits: 3, modes: ["normal"] }, parts("none") as unknown as ReplayParts<never>).pipe(
        Effect.provide(host)
      ) as Effect.Effect<ReplayReport, Failure>
    )
    expect(report.commits.map((c) => c.normal.ok)).toEqual([true, false, true])
    expect(events.filter((e) => e.isCoordinator)).toHaveLength(2)
    expect(events.filter((e) => e.isColdSmithers)).toHaveLength(1)
    expect(existsSync(canary)).toBe(false)

    // Unjailed replays never open a persistent coordinator worker.
    const unjailedEvents: Array<SpawnEvent> = []
    const unjailedHost = Layer.provideMerge(
      Layer.succeed(Options, {
        smthrs: [process.execPath, realSmithersMjs] as const,
        reruns: 0,
        prepare: (directory: string) => Effect.sync(() => linkTargets(directory)),
        confine: unconfined
      }) as never,
      Layer.provideMerge(trackingSpawner(unjailedEvents), services)
    )
    const unjailedReport = await Effect.runPromise(
      run({ root, commits: 1, modes: ["normal"] }, parts("none") as unknown as ReplayParts<never>).pipe(
        Effect.provide(unjailedHost)
      ) as Effect.Effect<ReplayReport, Failure>
    )
    expect(unjailedReport.commits[0]?.normal.ok).toBe(true)
    expect(unjailedEvents.filter((e) => e.isCoordinator)).toHaveLength(0)
    expect(unjailedEvents.filter((e) => e.isColdSmithers).length).toBeGreaterThanOrEqual(1)
  })
})
