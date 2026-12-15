/**
 * The `ci --remote` coordinator's pieces: merging results, packing the tree a
 * machine unpacks with its own `tar`, quoting, and a part's run against a
 * real machine (this host), with faults injected through its provider.
 */
import * as HttpSandbox from "@smthrs/sandbox/HttpSandbox"
import { ProviderError } from "@smthrs/sandbox/RemoteChildProcessSpawner"
import type * as Sandbox from "@smthrs/sandbox/Sandbox"
import type { ResourceLimits } from "@smthrs/sandbox/Sandbox"
import { Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as NodeChildProcess from "node:child_process"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { layerNonInteractiveNodeServices } from "../src/engine.ts"
import * as RemoteCi from "../src/internal/RemoteCi.ts"
import { directoryMachines } from "./helpers/DirectoryMachines.ts"

const temporaryDirectories: Array<string> = []
afterAll(async () => {
  await Promise.all(temporaryDirectories.map((directory) => Fs.rm(directory, { recursive: true, force: true })))
})

const temporary = async (prefix = NodePath.join(Os.tmpdir(), "smthrs-remote-ci-")): Promise<string> => {
  const directory = await Fs.realpath(await Fs.mkdtemp(prefix))
  temporaryDirectories.push(directory)
  return directory
}

const row = (
  label: string,
  status: RemoteCi.Row["status"],
  durationMs: number,
  key = `key-${label}`
): RemoteCi.Row => ({
  label,
  status,
  key,
  durationMs
})

describe("merge", () => {
  const order = [{ label: "//:shared", target: "Shell.Test" }, { label: "//:a", target: "Shell.Test" }]
  const run = { pattern: "//...", jobs: 4, durationMs: 50 }

  it.each(
    [
      ["hit", "ran", "ran"],
      ["ran", "skipped", "skipped"],
      ["skipped", "cancelled", "cancelled"],
      ["cancelled", "failed", "failed"],
      ["failed", "hit", "failed"]
    ] as const
  )("keeps the worse of %s and %s: %s", (first, second, worst) => {
    const summary = RemoteCi.merge(
      order,
      [[row("//:shared", first, 10, "one")], [row("//:shared", second, 30, "two")]],
      run
    )
    expect(summary.results).toEqual([
      expect.objectContaining({ label: "//:shared", status: worst, durationMs: 30, target: "Shell.Test" })
    ])
  })

  it("keeps the longest duration even when the worse status was faster", () => {
    const summary = RemoteCi.merge(order, [[row("//:shared", "failed", 5)], [row("//:shared", "ran", 40)]], run)
    expect(summary.results[0]).toMatchObject({ status: "failed", durationMs: 40 })
  })

  it("orders rows by the local plan, then appends labels the plan lacks, and recounts", () => {
    const summary = RemoteCi.merge(
      order,
      [[row("//:a", "ran", 1), row("//:extra", "cancelled", 2)], [row("//:shared", "hit", 3)]],
      run
    )
    expect(summary).toEqual({
      verb: "ci",
      pattern: "//...",
      jobs: 4,
      durationMs: 50,
      counts: { hit: 1, ran: 1, failed: 0, skipped: 0, cancelled: 1 },
      ok: false,
      results: [
        { ...row("//:shared", "hit", 3), target: "Shell.Test" },
        { ...row("//:a", "ran", 1), target: "Shell.Test" },
        { ...row("//:extra", "cancelled", 2), target: "" }
      ]
    })
  })

  it("is red when any merged row failed, and omits cancelled from the counts when none was", () => {
    const summary = RemoteCi.merge(order, [RemoteCi.failedRoots(["//:a"], "machine 1 was lost: gone")], run)
    expect(summary.ok).toBe(false)
    expect(summary.counts).toEqual({ hit: 0, ran: 0, failed: 1, skipped: 0 })
    expect(summary.results).toEqual([
      {
        label: "//:a",
        status: "failed",
        key: "",
        durationMs: 0,
        error: "machine 1 was lost: gone",
        target: "Shell.Test"
      }
    ])
  })
})

describe("parseResults", () => {
  it("reads the rows a results file holds, advisory fields included", () => {
    const content = JSON.stringify({
      ok: false,
      counts: {},
      results: [{ ...row("//:a", "failed", 2), blocking: false, failureDigest: "sha256:x" }],
      version: 1
    })
    expect(RemoteCi.parseResults(content)).toEqual([{
      ...row("//:a", "failed", 2),
      blocking: false,
      failureDigest: "sha256:x"
    }])
  })

  it.each([
    "not json",
    JSON.stringify({ version: 1 }),
    JSON.stringify({ results: [{ label: "//:a", status: "odd" }] })
  ])(
    "refuses %s",
    (content) => {
      expect(() => RemoteCi.parseResults(content)).toThrow()
    }
  )
})

describe("quote", () => {
  it.each(["//:a", "--results-file", "/tmp/x y", "it's", "", "$(false)"])(
    "delivers %j to a shell unchanged",
    (word) => {
      const echoed = NodeChildProcess.execFileSync("/bin/sh", ["-c", `printf %s ${RemoteCi.quote(word)}`], {
        encoding: "utf8"
      })
      expect(echoed).toBe(word)
    }
  )

  it("leaves a safe word bare", () => {
    expect(RemoteCi.quote("//packages/a:lint")).toBe("//packages/a:lint")
  })
})

describe("pack", () => {
  it("packs bytes, permission bits and long paths that the system tar extracts exactly", async () => {
    // Darwin limits the entire absolute path to 1023 bytes. Preserve the
    // 990-byte PAX boundary case even with a long per-user TMPDIR.
    const directory = await temporary(process.platform === "darwin" ? "/private/tmp/st-" : undefined)
    const binary = Uint8Array.from({ length: 256 }, (_, index) => index)
    // A 990-byte path makes its extended-header record cross from three length digits to four.
    const deep = Array.from({ length: 4 }, (_, index) => `${index}`.repeat(200)).join("/") + `/${"f".repeat(186)}`
    const files: ReadonlyArray<RemoteCi.TreeFile> = [
      {
        path: "bin/run.sh",
        mode: 0o100755,
        mtimeMs: 1_700_000_000_000,
        content: new TextEncoder().encode("echo hi\n")
      },
      { path: "data/bytes.bin", mode: 0o100644, mtimeMs: 0, content: binary },
      { path: `${"long/".repeat(30)}file.txt`, mode: 0o100600, mtimeMs: 0, content: new TextEncoder().encode("long") },
      { path: deep, mode: 0o100644, mtimeMs: 0, content: new Uint8Array() }
    ]
    expect(deep.length).toBe(990)
    await Fs.writeFile(NodePath.join(directory, "tree.tar"), RemoteCi.pack(files))
    await Fs.mkdir(NodePath.join(directory, "tree"))
    NodeChildProcess.execFileSync("tar", ["-xf", "tree.tar", "-C", "tree"], { cwd: directory })
    for (const file of files) {
      const extracted = NodePath.join(directory, "tree", file.path)
      expect(new Uint8Array(await Fs.readFile(extracted))).toEqual(file.content)
      expect((await Fs.stat(extracted)).mode & 0o777).toBe(file.mode & 0o777)
    }
    expect(Math.round((await Fs.stat(NodePath.join(directory, "tree", "bin/run.sh"))).mtimeMs)).toBe(1_700_000_000_000)
  })

  it("packs an empty tree as an empty archive", () => {
    expect(RemoteCi.pack([])).toEqual(new Uint8Array(1024))
  })
})

describe("run", () => {
  const remote = (cli: ReadonlyArray<string>, workdir: string) => ({
    _tag: "RemoteCommand" as const,
    machines: [[]],
    workdir,
    setup: [],
    cli
  })
  const tree = RemoteCi.pack([{
    path: "README.md",
    mode: 0o100644,
    mtimeMs: 0,
    content: new TextEncoder().encode("hi")
  }])

  const runWith = (
    options: Pick<RemoteCi.RunOptions<never>, "remote"> & {
      readonly parts?: ReadonlyArray<RemoteCi.Part>
      readonly fault?: (session: Sandbox.Session) => Sandbox.Session
    }
  ) => {
    const lines: Array<string> = []
    let acquired = 0
    const outcome = Effect.runPromise(
      RemoteCi.run({
        remote: options.remote,
        runId: "run",
        tree,
        parts: options.parts ?? [{ machine: 1, roots: ["//:a"] }],
        flags: [],
        output: (line) => lines.push(line),
        provider: (machine, workdir) =>
          Effect.map(RemoteCi.providers(options.remote, {})(machine, workdir), (provider) => ({
            acquire: (session: string) =>
              Effect.map(provider.acquire(session), (held) => {
                acquired += 1
                return options.fault === undefined ? held : options.fault(held)
              })
          }))
      }).pipe(Effect.provide(Layer.mergeAll(layerNonInteractiveNodeServices, FetchHttpClient.layer)))
    )
    return { outcome, lines, acquired: () => acquired }
  }

  it("runs no part that has no roots", async () => {
    const workdir = await temporary()
    const ran = runWith({ remote: remote(["true"], workdir), parts: [{ machine: 1, roots: [] }] })
    expect(await ran.outcome).toEqual([])
    expect(ran.acquired()).toBe(0)
  })

  it("loses a machine that wrote no results file, twice, on two fresh sessions", async () => {
    const workdir = await temporary()
    const ran = runWith({ remote: remote(["echo", "no results from"], workdir) })
    expect(await ran.outcome).toEqual([
      RemoteCi.failedRoots(["//:a"], "machine 1 was lost: `ci` exited 0 and wrote no results file")
    ])
    expect(ran.acquired()).toBe(2)
    expect(ran.lines).toContain(
      "machine 1: no results from ci //:a --results-file " + `${workdir}/run/machine-1-2/results.json`
    )
    expect(await Fs.readdir(workdir)).toEqual([])
  })

  it("loses a machine whose results file is not one", async () => {
    const workdir = await temporary()
    const ran = runWith({
      remote: remote(["true"], workdir),
      fault: (session) => ({ ...session, readFile: () => Effect.succeed(new TextEncoder().encode("{}")) })
    })
    expect(await ran.outcome).toEqual([
      RemoteCi.failedRoots(["//:a"], "machine 1 was lost: `ci` exited 0 and its results file is not readable")
    ])
  })

  it("loses a machine whose results file leaves out a root it was given", async () => {
    const workdir = await temporary()
    const ran = runWith({
      remote: remote(["true"], workdir),
      parts: [{ machine: 1, roots: ["//:a", "//:b"] }],
      fault: (session) => ({
        ...session,
        readFile: () => Effect.succeed(new TextEncoder().encode(JSON.stringify({ results: [row("//:a", "ran", 1)] })))
      })
    })
    expect(await ran.outcome).toEqual([
      RemoteCi.failedRoots(
        ["//:a", "//:b"],
        "machine 1 was lost: `ci` exited 0 and its results file does not report //:b"
      )
    ])
  })

  it("loses a machine that cannot unpack the tree", async () => {
    const workdir = await temporary()
    const ran = runWith({
      remote: remote(["true"], workdir),
      fault: (session) => ({
        ...session,
        spawn: (command, options) => session.spawn(command.includes("tar -xf") ? "exit 3" : command, options)
      })
    })
    expect(await ran.outcome).toEqual([
      RemoteCi.failedRoots(["//:a"], "machine 1 was lost: the tree could not be unpacked (tar exited 3)")
    ])
  })
})

describe("HTTP remotes", () => {
  const secret = { _tag: "Secret" as const, env: "SMITHERS_MACHINES_TOKEN" }
  const http = (
    workdir: string,
    cli: ReadonlyArray<string>,
    token: typeof secret & { fallback?: string } = secret
  ) => ({
    _tag: "RemoteHttp" as const,
    url: "http://machines.test",
    token,
    machines: 3,
    limits: { cpus: 2, memoryMib: 4096 },
    workdir,
    setup: [],
    cli
  })

  /** A CLI stand-in that writes a results file reporting `//:a` ran, where `ci` would. */
  const reporting = async (): Promise<ReadonlyArray<string>> => {
    const script = NodePath.join(await temporary(), "cli.sh")
    const results = JSON.stringify({ results: [row("//:a", "ran", 7)] })
    await Fs.writeFile(script, `cat > "$4" <<'JSON'\n${results}\nJSON\n`)
    return ["sh", script]
  }

  /**
   * Runs one part through `HttpSandbox.serve` over sticky directory machines,
   * the network an in-process client; records each request's bearer token and
   * the limits each session asked for.
   */
  const serveAndRun = (remote: ReturnType<typeof http>, environment: Readonly<Record<string, string>>) =>
    Effect.gen(function*() {
      const machines = yield* Effect.promise(async () => directoryMachines(await temporary()))
      const asked: Array<ResourceLimits | undefined> = []
      const tokens = new Set<string | null>()
      const handler = HttpSandbox.serve({
        provider: (limits) => {
          asked.push(limits)
          return machines
        },
        token: "service-token"
      })
      const client = HttpClient.make((request) =>
        Effect.gen(function*() {
          const web = yield* Effect.orDie(HttpClientRequest.toWeb(request))
          tokens.add(web.headers.get("authorization"))
          return HttpClientResponse.fromWeb(request, yield* handler(web))
        })
      )
      const rows = yield* RemoteCi.run({
        remote,
        runId: "run",
        tree: RemoteCi.pack([{ path: "README.md", mode: 0o100644, mtimeMs: 0, content: new Uint8Array() }]),
        parts: [{ machine: 1, roots: ["//:a"] }],
        flags: [],
        output: () => undefined,
        provider: RemoteCi.providers(remote, environment)
      }).pipe(Effect.provideService(HttpClient.HttpClient, client))
      return { rows, asked, tokens }
    }).pipe(Effect.provide(layerNonInteractiveNodeServices))

  it("counts one machine per argv prefix, or the machines an HTTP remote declares", async () => {
    expect(RemoteCi.machineCount(http("/w", ["true"]))).toBe(3)
    expect(RemoteCi.machineCount({ _tag: "RemoteCommand", machines: [[], []], workdir: "/w", setup: [], cli: [] }))
      .toBe(2)
  })

  it("runs a part on a machine the service holds, with the token from the environment and the declared limits", async () => {
    const workdir = await temporary()
    const ran = await Effect.runPromise(
      serveAndRun(http(workdir, await reporting()), { SMITHERS_MACHINES_TOKEN: "service-token" })
    )
    expect(ran.rows).toEqual([[row("//:a", "ran", 7)]])
    expect(ran.tokens).toEqual(new Set(["Bearer service-token"]))
    expect(ran.asked.length).toBeGreaterThan(0)
    expect(new Set(ran.asked.map((limits) => JSON.stringify(limits)))).toEqual(
      new Set([JSON.stringify({ cpus: 2, memoryMib: 4096 })])
    )
    expect(await Fs.readdir(workdir)).toEqual([])
  })

  it("reads the secret's fallback when the environment leaves the token unset or empty", async () => {
    const workdir = await temporary()
    const remote = http(workdir, await reporting(), { ...secret, fallback: "service-token" })
    const ran = await Effect.runPromise(serveAndRun(remote, { SMITHERS_MACHINES_TOKEN: "" }))
    expect(ran.rows).toEqual([[row("//:a", "ran", 7)]])
    expect(ran.tokens).toEqual(new Set(["Bearer service-token"]))
  })

  it("refuses a remote whose token is unset before any machine is contacted", () => {
    expect(() => RemoteCi.providers(http("/w", ["true"]), {})).toThrow(
      "the remote's token is not set: export SMITHERS_MACHINES_TOKEN"
    )
  })

  it("refuses a remote whose token contains control characters before any machine is contacted", () => {
    expect(() => RemoteCi.providers(http("/w", ["true"]), { SMITHERS_MACHINES_TOKEN: "bad\ntoken" })).toThrow(
      "SMITHERS_MACHINES_TOKEN"
    )
  })
})

describe("dynamic work sharing", () => {
  const commandRemote = (count: number, setup: ReadonlyArray<string> = []) => ({
    _tag: "RemoteCommand" as const,
    machines: Array.from({ length: count }, () => []),
    workdir: "/remote/ci",
    setup,
    cli: ["fake-smthrs"]
  })

  const httpRemote = (count: number) => ({
    _tag: "RemoteHttp" as const,
    url: "https://machines.test",
    token: { _tag: "Secret" as const, env: "SMITHERS_MACHINES_TOKEN" },
    machines: count,
    workdir: "/remote/ci",
    setup: [],
    cli: ["fake-smthrs"]
  })

  const emptyTree = RemoteCi.pack([{
    path: "README.md",
    mode: 0o100644,
    mtimeMs: 0,
    content: new TextEncoder().encode("hi")
  }])

  interface FakeCiCall {
    readonly machine: number
    readonly sessionId: string
    readonly roots: ReadonlyArray<string>
    readonly resultsFile: string
    readonly flags: ReadonlyArray<string>
  }

  interface FakeBatchResult {
    readonly exitCode?: number
    readonly rows?: ReadonlyArray<RemoteCi.Row>
    readonly rawResults?: string
    readonly omitResultsFile?: boolean
    readonly stdout?: string
  }

  /**
   * Builds an in-memory Effect `Sandbox.Provider` pool that exercises the full
   * session lifecycle (acquire, upload tar, unpack, setup, repeated `ci`
   * batches, cleanup, interruption) with programmable per-machine delays and
   * faults.
   */
  const makeFakePool = (handlers?: {
    readonly onAcquire?: (machine: number, sessionId: string) => Effect.Effect<void, ProviderError>
    readonly onTar?: (machine: number, sessionId: string) => Effect.Effect<number, ProviderError>
    readonly onSetup?: (machine: number, step: string, sessionId: string) => Effect.Effect<number, ProviderError>
    readonly onCi?: (call: FakeCiCall) => Effect.Effect<FakeBatchResult, ProviderError>
  }) => {
    const encoder = new TextEncoder()
    const stats = {
      acquires: new Map<number, number>(),
      closes: new Map<number, number>(),
      tarUploads: new Map<number, number>(),
      tarUnpacks: new Map<number, number>(),
      setups: new Map<number, number>(),
      cleanups: new Map<number, number>(),
      ciCalls: [] as Array<FakeCiCall>,
      interruptedCalls: [] as Array<FakeCiCall>,
      activeSessions: 0,
      maxActiveSessions: 0,
      activeCi: 0,
      maxActiveCi: 0
    }
    const bump = (map: Map<number, number>, key: number) => {
      map.set(key, (map.get(key) ?? 0) + 1)
    }

    const parseCi = (script: string): Omit<FakeCiCall, "machine" | "sessionId"> | undefined => {
      const tokens = script.split(" ").filter((token) => token !== "")
      if (tokens[0] !== "fake-smthrs" || tokens[1] !== "ci") return undefined
      const resultsIndex = tokens.indexOf("--results-file")
      if (resultsIndex < 0 || resultsIndex + 1 >= tokens.length) return undefined
      return {
        roots: tokens.slice(2, resultsIndex),
        resultsFile: tokens[resultsIndex + 1]!,
        flags: tokens.slice(resultsIndex + 2)
      }
    }

    const provider = (machine: number, workdir: string): Effect.Effect<Sandbox.Provider> =>
      Effect.succeed({
        acquire: (sessionId: string) =>
          Effect.gen(function*() {
            if (handlers?.onAcquire !== undefined) yield* handlers.onAcquire(machine, sessionId)
            const files = new Map<string, Uint8Array>()
            bump(stats.acquires, machine)
            stats.activeSessions += 1
            stats.maxActiveSessions = Math.max(stats.maxActiveSessions, stats.activeSessions)
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                stats.activeSessions -= 1
                bump(stats.closes, machine)
              })
            )
            const session: Sandbox.Session = {
              id: sessionId,
              remoteId: `remote-${sessionId}`,
              workdir,
              writeFile: (path, content) =>
                Effect.sync(() => {
                  files.set(path, content)
                  if (path.endsWith("/tree.tar")) bump(stats.tarUploads, machine)
                }),
              readFile: (path) =>
                Effect.suspend(() => {
                  const content = files.get(path)
                  if (content === undefined) {
                    return Effect.fail(new ProviderError({ code: "not_found", message: `not found: ${path}` }))
                  }
                  return Effect.succeed(content)
                }),
              spawn: (script) =>
                Effect.gen(function*() {
                  if (script.includes("tar -xf tree.tar")) {
                    bump(stats.tarUnpacks, machine)
                    const code = handlers?.onTar === undefined ? 0 : yield* handlers.onTar(machine, sessionId)
                    return { stdout: Stream.empty, stderr: Stream.empty, exitCode: Effect.succeed(code) }
                  }
                  if (script.startsWith("rm -rf ")) {
                    bump(stats.cleanups, machine)
                    return { stdout: Stream.empty, stderr: Stream.empty, exitCode: Effect.succeed(0) }
                  }
                  const parsed = parseCi(script)
                  if (parsed !== undefined) {
                    const call: FakeCiCall = { machine, sessionId, ...parsed }
                    stats.ciCalls.push(call)
                    const completion = yield* Deferred.make<FakeBatchResult, ProviderError>()
                    stats.activeCi += 1
                    stats.maxActiveCi = Math.max(stats.maxActiveCi, stats.activeCi)
                    let finished = false
                    yield* Effect.addFinalizer(() =>
                      Effect.sync(() => {
                        if (!finished) {
                          finished = true
                          stats.activeCi -= 1
                          stats.interruptedCalls.push(call)
                        }
                      })
                    )
                    yield* Effect.forkScoped(
                      Effect.gen(function*() {
                        const outcome = handlers?.onCi === undefined
                          ? {
                            exitCode: 0,
                            rows: call.roots.map((label) => row(label, "ran", 10))
                          }
                          : yield* handlers.onCi(call)
                        if (!outcome.omitResultsFile) {
                          const text = outcome.rawResults ?? JSON.stringify({
                            results: outcome.rows ?? call.roots.map((label) => row(label, "ran", 10))
                          })
                          files.set(call.resultsFile, encoder.encode(text))
                        }
                        if (!finished) {
                          finished = true
                          stats.activeCi -= 1
                        }
                        yield* Deferred.succeed(completion, outcome)
                      }).pipe(
                        Effect.catch((error) => Deferred.fail(completion, error))
                      )
                    )
                    const stdout = Stream.fromEffect(
                      Effect.map(Deferred.await(completion), (outcome) => encoder.encode(outcome.stdout ?? ""))
                    )
                    const exitCode = Effect.map(Deferred.await(completion), (outcome) => outcome.exitCode ?? 0)
                    return { stdout, stderr: Stream.empty, exitCode }
                  }
                  bump(stats.setups, machine)
                  const code = handlers?.onSetup === undefined
                    ? 0
                    : yield* handlers.onSetup(machine, script, sessionId)
                  return { stdout: Stream.empty, stderr: Stream.empty, exitCode: Effect.succeed(code) }
                })
            }
            return session
          })
      })

    return { provider, stats }
  }

  describe("planDynamic, rootMetadata, and batchSize", () => {
    it("computes closure sizes and marks direct or transitive exclusive roots", () => {
      const meta = RemoteCi.rootMetadata({
        roots: ["//:app", "//:plain", "//:ex"],
        targets: [
          { label: "//:base", dependencies: [], attrs: {} },
          { label: "//:exDep", dependencies: ["//:base"], attrs: { exclusive: true } },
          { label: "//:app", dependencies: ["//:exDep"], attrs: {} },
          { label: "//:plain", dependencies: ["//:base"], attrs: {} },
          { label: "//:ex", dependencies: [], attrs: { exclusive: true } }
        ]
      })
      expect(meta.estimates).toEqual(new Map([["//:app", 3], ["//:plain", 2], ["//:ex", 1]]))
      expect(meta.exclusiveRoots).toEqual(new Set(["//:app", "//:ex"]))
    })

    it("tapers dynamic batch size to saturate per-worker jobs while leaving waves for stealing", () => {
      expect(RemoteCi.batchSize(6, 2, undefined)).toBe(1)
      expect(RemoteCi.batchSize(6, 2, 1)).toBe(1)
      expect(RemoteCi.batchSize(20, 2, 4)).toBe(4)
      expect(RemoteCi.batchSize(12, 2, 4)).toBe(3)
      expect(RemoteCi.batchSize(8, 2, 4)).toBe(2)
      expect(RemoteCi.batchSize(6, 2, 4)).toBe(1)
      expect(RemoteCi.batchSize(10, 1, 4)).toBe(4)
      expect(RemoteCi.batchSize(2, 1, 4)).toBe(2)
    })

    it("enforces strict worker and job bounds and caps active workers to unique roots", () => {
      const two = commandRemote(2)
      expect(() => RemoteCi.planDynamic({ remote: two, roots: ["//:a"], workers: 0 })).toThrow(
        `--workers must be a whole number from 1 to ${RemoteCi.maximumWorkers}`
      )
      expect(() => RemoteCi.planDynamic({ remote: two, roots: ["//:a"], workers: -1 })).toThrow(
        `--workers must be a whole number from 1 to ${RemoteCi.maximumWorkers}`
      )
      expect(() => RemoteCi.planDynamic({ remote: two, roots: ["//:a"], workers: 1.5 })).toThrow(
        `--workers must be a whole number from 1 to ${RemoteCi.maximumWorkers}`
      )
      expect(() =>
        RemoteCi.planDynamic({ remote: httpRemote(1024), roots: ["//:a"], workers: RemoteCi.maximumWorkers + 1 })
      ).toThrow(`--workers must be a whole number from 1 to ${RemoteCi.maximumWorkers}`)
      expect(() => RemoteCi.planDynamic({ remote: two, roots: ["//:a"], workers: 3 })).toThrow(
        "--workers 3 exceeds the remote's 2 declared machines"
      )
      expect(() => RemoteCi.planDynamic({ remote: commandRemote(1), roots: ["//:a"], workers: 2 })).toThrow(
        "--workers 2 exceeds the remote's 1 declared machine"
      )
      expect(() => RemoteCi.planDynamic({ remote: httpRemote(4), roots: ["//:a"], workers: 5 })).toThrow(
        "--workers 5 exceeds the remote's 4 declared machines"
      )
      expect(() => RemoteCi.planDynamic({ remote: two, roots: ["//:a"], workers: 1, jobs: 0 })).toThrow(
        "--jobs must be a positive integer"
      )

      const planned = RemoteCi.planDynamic({
        remote: httpRemote(8),
        roots: ["//:short", "//:long", "//:ex", "//:short"],
        workers: 8,
        measured: new Map([["//:short", 10], ["//:long", 500], ["//:ex", 100]]),
        exclusiveRoots: new Set(["//:ex"])
      })
      expect(planned).toEqual({
        workers: 3,
        maxWorkers: 8,
        queue: ["//:long", "//:short"],
        exclusive: ["//:ex"]
      })
    })
  })

  it("acquires no workers when there are no roots", async () => {
    const fake = makeFakePool()
    const result = await Effect.runPromise(
      RemoteCi.runDynamic({
        remote: commandRemote(4),
        runId: "empty",
        tree: emptyTree,
        roots: [],
        workers: 4,
        flags: [],
        output: () => undefined,
        provider: fake.provider
      })
    )
    expect(result).toEqual({ rows: [], batches: [], workers: 0 })
    expect(fake.stats.acquires.size).toBe(0)
  })

  it("sets up the tree once per worker session, processes multiple batches longest-first, and leaves no duplicates or omissions", async () => {
    const roots = ["//:r1", "//:r2", "//:r3", "//:r4", "//:r5", "//:r6"]
    const measured = new Map([
      ["//:r1", 50],
      ["//:r2", 900],
      ["//:r3", 400],
      ["//:r4", 10],
      ["//:r5", 700],
      ["//:r6", 200]
    ])
    const fake = makeFakePool()
    const result = await Effect.runPromise(
      RemoteCi.runDynamic({
        remote: commandRemote(4, ["pnpm install --frozen-lockfile"]),
        runId: "multi",
        tree: emptyTree,
        roots: [...roots, "//:r2"],
        workers: 2,
        jobs: 1,
        measured,
        flags: ["--jobs", "1"],
        output: () => undefined,
        provider: fake.provider
      })
    )
    expect(result.workers).toBe(2)
    // Setup and tree unpack happen once per worker session despite 6 batches total.
    expect(fake.stats.acquires.get(1)).toBe(1)
    expect(fake.stats.acquires.get(2)).toBe(1)
    expect(fake.stats.tarUploads.get(1)).toBe(1)
    expect(fake.stats.tarUploads.get(2)).toBe(1)
    expect(fake.stats.tarUnpacks.get(1)).toBe(1)
    expect(fake.stats.tarUnpacks.get(2)).toBe(1)
    expect(fake.stats.setups.get(1)).toBe(1)
    expect(fake.stats.setups.get(2)).toBe(1)
    expect(fake.stats.activeSessions).toBe(0)
    expect(fake.stats.cleanups.get(1)).toBe(1)
    expect(fake.stats.cleanups.get(2)).toBe(1)
    // Longest estimate first across batch dispatch order.
    expect(result.batches.map((batch) => batch.roots)).toEqual([
      ["//:r2"],
      ["//:r5"],
      ["//:r3"],
      ["//:r6"],
      ["//:r1"],
      ["//:r4"]
    ])
    // Every root executed once, with unique results files per batch on each worker.
    const seen = result.batches.flatMap((batch) => batch.roots)
    expect(seen).toHaveLength(6)
    expect([...seen].sort()).toEqual(roots)
    expect(new Set(fake.stats.ciCalls.map((call) => call.resultsFile)).size).toBe(6)
    expect(fake.stats.ciCalls.every((call) => call.flags.join(" ") === "--jobs 1")).toBe(true)
  })

  it("proves a fast worker picks up more work than a delayed worker and keeps reports deterministic", async () => {
    const roots = ["//:t1", "//:t2", "//:t3", "//:t4", "//:t5", "//:t6", "//:t7", "//:t8"]
    const order = roots.map((label) => ({ label, target: "Shell.Test" }))
    const measured = new Map(roots.map((label, index) => [label, (index + 1) * 100]))

    // Deterministic gate trial: slow worker stalls on its first batch until fast worker drains at least 5 batches.
    const runTrial = async (slowMachine: 1 | 2) => {
      const fastMachine: 1 | 2 = slowMachine === 1 ? 2 : 1
      const releaseSlow = await Effect.runPromise(Deferred.make<void>())
      let fastCompleted = 0
      const fake = makeFakePool({
        onCi: (call) =>
          Effect.gen(function*() {
            if (call.machine === slowMachine) {
              yield* Deferred.await(releaseSlow)
            } else {
              fastCompleted += 1
              if (fastCompleted >= 5) {
                yield* Deferred.succeed(releaseSlow, undefined)
              }
            }
            return {
              exitCode: 0,
              rows: [
                row("//:shared", "ran", 5),
                ...call.roots.map((label) => row(label, "ran", measured.get(label)!))
              ]
            }
          })
      })
      const result = await Effect.runPromise(
        RemoteCi.runDynamic({
          remote: commandRemote(4, ["setup-once"]),
          runId: `trial-${slowMachine}`,
          tree: emptyTree,
          roots,
          workers: 2,
          jobs: 1,
          measured,
          flags: ["--jobs", "4"],
          output: () => undefined,
          provider: fake.provider
        })
      )
      const byMachine = new Map<number, number>()
      for (const batch of result.batches) {
        byMachine.set(batch.machine, (byMachine.get(batch.machine) ?? 0) + batch.roots.length)
      }
      expect(byMachine.get(fastMachine)!).toBeGreaterThanOrEqual(5)
      expect(byMachine.get(fastMachine)!).toBeGreaterThan(byMachine.get(slowMachine)!)
      expect(result.batches.flatMap((batch) => batch.roots).sort()).toEqual(roots)
      expect(fake.stats.setups.get(1)).toBe(1)
      expect(fake.stats.setups.get(2)).toBe(1)
      return RemoteCi.merge(
        [{ label: "//:shared", target: "Shell.Test" }, ...order],
        result.rows,
        { pattern: "//...", jobs: 4, durationMs: 100 }
      )
    }

    const slowTwo = await runTrial(2)
    const slowOne = await runTrial(1)
    // Regardless of which machine was fast or slow, the merged report is identical.
    expect(slowTwo).toEqual(slowOne)
  })

  it("also shifts load dynamically under real timed provider delays", async () => {
    const roots = Array.from({ length: 10 }, (_, index) => `//:u${index}`)
    const fake = makeFakePool({
      onCi: (call) =>
        Effect.gen(function*() {
          yield* Effect.sleep(call.machine === 1 ? "2 millis" : "45 millis")
          return { exitCode: 0, rows: call.roots.map((label) => row(label, "ran", 10)) }
        })
    })
    const result = await Effect.runPromise(
      RemoteCi.runDynamic({
        remote: commandRemote(2),
        runId: "timed-trial",
        tree: emptyTree,
        roots,
        workers: 2,
        jobs: 1,
        flags: [],
        output: () => undefined,
        provider: fake.provider
      })
    )
    const fastCount = result.batches.filter((batch) => batch.machine === 1).length
    const slowCount = result.batches.filter((batch) => batch.machine === 2).length
    expect(fastCount).toBeGreaterThan(slowCount)
    expect(result.batches.flatMap((batch) => batch.roots).sort()).toEqual([...roots].sort())
    expect(fake.stats.acquires.get(1)).toBe(1)
    expect(fake.stats.acquires.get(2)).toBe(1)
  })

  it("isolates exclusive roots in singleton batches after ready ordinary work drains", async () => {
    const roots = ["//:ord1", "//:ord2", "//:ord3", "//:ex1", "//:ex2"]
    const exclusiveSet = new Set(["//:ex1", "//:ex2"])
    const ordinaryStarted = await Effect.runPromise(Deferred.make<void>())
    let ordinaryInFlight = 0
    let maxOrdinaryConcurrency = 0
    let maxConcurrencyDuringExclusive = 0
    const dispatchLog: Array<{ readonly roots: ReadonlyArray<string>; readonly active: number }> = []

    const fake = makeFakePool({
      onCi: (call) =>
        Effect.gen(function*() {
          const isEx = call.roots.some((root) => exclusiveSet.has(root))
          dispatchLog.push({ roots: call.roots, active: fake.stats.activeCi })
          if (isEx) {
            maxConcurrencyDuringExclusive = Math.max(maxConcurrencyDuringExclusive, fake.stats.activeCi)
            yield* Effect.sleep("10 millis")
          } else {
            ordinaryInFlight += 1
            maxOrdinaryConcurrency = Math.max(maxOrdinaryConcurrency, ordinaryInFlight)
            if (ordinaryInFlight >= 2) {
              yield* Deferred.succeed(ordinaryStarted, undefined)
            } else {
              yield* Effect.raceFirst(Deferred.await(ordinaryStarted), Effect.sleep("30 millis"))
            }
            ordinaryInFlight -= 1
          }
          return { exitCode: 0, rows: call.roots.map((label) => row(label, "ran", 10)) }
        })
    })

    const result = await Effect.runPromise(
      RemoteCi.runDynamic({
        remote: commandRemote(3),
        runId: "exclusive",
        tree: emptyTree,
        roots,
        workers: 2,
        jobs: 2,
        exclusiveRoots: exclusiveSet,
        flags: [],
        output: () => undefined,
        provider: fake.provider
      })
    )

    expect(maxOrdinaryConcurrency).toBe(2)
    expect(maxConcurrencyDuringExclusive).toBe(1)
    // Exclusive batches never mix with any other root and always run after all ordinary roots.
    const ordinaryIndices = result.batches
      .filter((batch) => batch.roots.every((root) => !exclusiveSet.has(root)))
      .map((batch) => batch.batch)
    const exclusiveBatches = result.batches.filter((batch) => batch.roots.some((root) => exclusiveSet.has(root)))
    expect(exclusiveBatches.map((batch) => batch.roots)).toEqual([["//:ex1"], ["//:ex2"]])
    expect(Math.min(...exclusiveBatches.map((batch) => batch.batch))).toBeGreaterThan(Math.max(...ordinaryIndices))
    expect(
      dispatchLog.filter((entry) => entry.roots.some((root) => exclusiveSet.has(root))).every((entry) =>
        entry.active === 1
      )
    ).toBe(true)
  })

  it("keeps running remaining batches on ordinary target failure when --fail-fast is off", async () => {
    const fake = makeFakePool({
      onCi: (call) =>
        Effect.succeed({
          exitCode: call.roots.includes("//:bad") ? 1 : 0,
          rows: call.roots.map((label) => row(label, label === "//:bad" ? "failed" : "ran", 12))
        })
    })
    const result = await Effect.runPromise(
      RemoteCi.runDynamic({
        remote: commandRemote(2),
        runId: "ordinary-fail",
        tree: emptyTree,
        roots: ["//:a", "//:bad", "//:c", "//:d"],
        workers: 2,
        jobs: 1,
        failFast: false,
        flags: [],
        output: () => undefined,
        provider: fake.provider
      })
    )
    const summary = RemoteCi.merge(
      ["//:a", "//:bad", "//:c", "//:d"].map((label) => ({ label, target: "Shell.Test" })),
      result.rows,
      { pattern: "//...", jobs: 1, durationMs: 20 }
    )
    expect(summary.ok).toBe(false)
    expect(summary.results.map((entry) => [entry.label, entry.status])).toEqual([
      ["//:a", "ran"],
      ["//:bad", "failed"],
      ["//:c", "ran"],
      ["//:d", "ran"]
    ])
    // Target failure did not tear down or retry the session.
    expect(fake.stats.acquires.get(1)).toBe(1)
    expect(fake.stats.acquires.get(2)).toBe(1)
  })

  it("cancels in-flight and queued roots under --fail-fast on the first blocking failure", async () => {
    const slowStarted = await Effect.runPromise(Deferred.make<void>())
    const fake = makeFakePool({
      onCi: (call) =>
        Effect.gen(function*() {
          if (call.roots.includes("//:slow")) {
            yield* Deferred.succeed(slowStarted, undefined)
            return yield* Effect.never
          }
          yield* Deferred.await(slowStarted)
          return {
            exitCode: 1,
            rows: call.roots.map((label) => row(label, "failed", 5))
          }
        })
    })
    const result = await Effect.runPromise(
      RemoteCi.runDynamic({
        remote: commandRemote(2),
        runId: "fail-fast",
        tree: emptyTree,
        roots: ["//:slow", "//:bad", "//:queued1", "//:queued2"],
        workers: 2,
        jobs: 1,
        measured: new Map([["//:slow", 900], ["//:bad", 800], ["//:queued1", 100], ["//:queued2", 50]]),
        failFast: true,
        flags: ["--fail-fast"],
        output: () => undefined,
        provider: fake.provider
      })
    )
    expect(fake.stats.activeSessions).toBe(0)
    expect(fake.stats.interruptedCalls.some((call) => call.roots.includes("//:slow"))).toBe(true)
    const summary = RemoteCi.merge(
      ["//:slow", "//:bad", "//:queued1", "//:queued2"].map((label) => ({ label, target: "Shell.Test" })),
      result.rows,
      { pattern: "//...", jobs: 1, durationMs: 20 }
    )
    expect(summary.ok).toBe(false)
    expect(summary.results.map((entry) => [entry.label, entry.status])).toEqual([
      ["//:slow", "cancelled"],
      ["//:bad", "failed"],
      ["//:queued1", "cancelled"],
      ["//:queued2", "cancelled"]
    ])
    expect(result.batches.flatMap((batch) => batch.roots).sort()).toEqual([
      "//:bad",
      "//:queued1",
      "//:queued2",
      "//:slow"
    ])
  })

  it("retries a transient lost batch once on a fresh session and bounds persistent loss to two attempts", async () => {
    let attempts = 0
    const transient = makeFakePool({
      onCi: (call) =>
        Effect.sync(() => {
          attempts += 1
          if (attempts === 1) return { exitCode: 3, omitResultsFile: true }
          return { exitCode: 0, rows: call.roots.map((label) => row(label, "ran", 9)) }
        })
    })
    const recovered = await Effect.runPromise(
      RemoteCi.runDynamic({
        remote: commandRemote(1, ["install-deps"]),
        runId: "transient",
        tree: emptyTree,
        roots: ["//:a", "//:b"],
        workers: 1,
        jobs: 1,
        flags: [],
        output: () => undefined,
        provider: transient.provider
      })
    )
    expect(attempts).toBe(3)
    expect(transient.stats.acquires.get(1)).toBe(2)
    expect(transient.stats.setups.get(1)).toBe(2)
    expect(transient.stats.activeSessions).toBe(0)
    expect(recovered.rows.flat().map((entry) => [entry.label, entry.status])).toEqual([
      ["//:a", "ran"],
      ["//:b", "ran"]
    ])

    let persistentCalls = 0
    const persistent = makeFakePool({
      onCi: () =>
        Effect.sync(() => {
          persistentCalls += 1
          return { exitCode: 3, omitResultsFile: true }
        })
    })
    const lost = await Effect.runPromise(
      RemoteCi.runDynamic({
        remote: commandRemote(1),
        runId: "persistent",
        tree: emptyTree,
        roots: ["//:a"],
        workers: 1,
        jobs: 1,
        flags: [],
        output: () => undefined,
        provider: persistent.provider
      })
    )
    expect(persistentCalls).toBe(2)
    expect(persistent.stats.acquires.get(1)).toBe(2)
    expect(lost.rows).toEqual([
      RemoteCi.failedRoots(["//:a"], "machine 1 was lost: `ci` exited 3 and wrote no results file")
    ])
  })

  it("propagates a worker defect instead of waiting forever for a retired worker", async () => {
    const fake = makeFakePool({ onAcquire: () => Effect.die(new Error("unexpected provider defect")) })
    const exit = await Effect.runPromiseExit(
      RemoteCi.runDynamic({
        remote: commandRemote(1),
        runId: "provider-defect",
        tree: emptyTree,
        roots: ["//:a"],
        workers: 1,
        jobs: 1,
        flags: [],
        output: () => undefined,
        provider: fake.provider
      })
    )
    expect(Exit.isFailure(exit)).toBe(true)
    expect(fake.stats.activeSessions).toBe(0)
  }, 5_000)

  it("fails over to healthy workers when another worker dies during startup", async () => {
    const partial = makeFakePool({
      onAcquire: (machine) =>
        machine === 2
          ? Effect.fail(new ProviderError({ code: "spawn_error", message: "ssh refused" }))
          : Effect.void
    })
    const recovered = await Effect.runPromise(
      RemoteCi.runDynamic({
        remote: commandRemote(2),
        runId: "failover",
        tree: emptyTree,
        roots: ["//:a", "//:b", "//:c"],
        workers: 2,
        jobs: 1,
        flags: [],
        output: () => undefined,
        provider: partial.provider
      })
    )
    expect(recovered.batches.every((batch) => batch.machine === 1)).toBe(true)
    expect(recovered.batches.flatMap((batch) => batch.roots).sort()).toEqual(["//:a", "//:b", "//:c"])
    expect(recovered.rows.flat().every((entry) => entry.status === "ran")).toBe(true)
  })

  it("fails deterministically with bounded retries when all workers die during startup", async () => {
    let acquireAttempts = 0
    const allDead = makeFakePool({
      onAcquire: () =>
        Effect.suspend(() => {
          acquireAttempts += 1
          return Effect.fail(new ProviderError({ code: "spawn_error", message: "unreachable" }))
        })
    })
    const failed = await Effect.runPromise(
      RemoteCi.runDynamic({
        remote: commandRemote(2),
        runId: "all-dead",
        tree: emptyTree,
        roots: ["//:a", "//:b"],
        workers: 2,
        jobs: 1,
        flags: [],
        output: () => undefined,
        provider: allDead.provider
      })
    )
    // Two workers, two bounded attempts each.
    expect(acquireAttempts).toBe(4)
    expect(failed.rows).toEqual([
      RemoteCi.failedRoots(["//:a", "//:b"], "machine 1 was lost: unreachable")
    ])
  })

  it("does not retry a setup failure and reports every root failed when no worker can set up", async () => {
    const fake = makeFakePool({
      onSetup: () => Effect.succeed(4)
    })
    const result = await Effect.runPromise(
      RemoteCi.runDynamic({
        remote: commandRemote(2, ["exit 4"]),
        runId: "bad-setup",
        tree: emptyTree,
        roots: ["//:a", "//:b"],
        workers: 2,
        jobs: 1,
        flags: [],
        output: () => undefined,
        provider: fake.provider
      })
    )
    expect(fake.stats.acquires.get(1)).toBe(1)
    expect(fake.stats.acquires.get(2)).toBe(1)
    expect(fake.stats.activeSessions).toBe(0)
    expect(result.rows).toEqual([
      RemoteCi.failedRoots(["//:a", "//:b"], "setup `exit 4` exited 4 on machine 1")
    ])
  })

  it("interrupts every running worker command and closes every session on external cancellation", async () => {
    const started = new Set<number>()
    const bothRunning = await Effect.runPromise(Deferred.make<void>())
    const fake = makeFakePool({
      onCi: (call) =>
        Effect.gen(function*() {
          started.add(call.machine)
          if (started.size === 2) yield* Deferred.succeed(bothRunning, undefined)
          return yield* Effect.never
        })
    })

    const exit = await Effect.runPromise(
      Effect.gen(function*() {
        const fiber = yield* Effect.forkChild(
          RemoteCi.runDynamic({
            remote: commandRemote(2),
            runId: "cancelled",
            tree: emptyTree,
            roots: ["//:a", "//:b", "//:c"],
            workers: 2,
            jobs: 1,
            flags: [],
            output: () => undefined,
            provider: fake.provider
          })
        )
        yield* Deferred.await(bothRunning)
        yield* Fiber.interrupt(fiber)
        return yield* Fiber.await(fiber)
      })
    )

    expect(Exit.isFailure(exit)).toBe(true)
    expect(fake.stats.activeSessions).toBe(0)
    expect(fake.stats.activeCi).toBe(0)
    expect(fake.stats.interruptedCalls).toHaveLength(2)
    expect(fake.stats.cleanups.get(1)).toBe(1)
    expect(fake.stats.cleanups.get(2)).toBe(1)
  })

  it("batches up to per-worker --jobs when deep and tapers down for load sharing across workers", async () => {
    const roots = Array.from({ length: 16 }, (_, index) => `//:pkg${String(index).padStart(2, "0")}`)
    const measured = new Map(roots.map((label, index) => [label, (16 - index) * 100]))
    const fake = makeFakePool()
    const result = await Effect.runPromise(
      RemoteCi.runDynamic({
        remote: commandRemote(4, ["setup-once"]),
        runId: "batched-jobs",
        tree: emptyTree,
        roots,
        workers: 2,
        jobs: 4,
        measured,
        flags: ["--jobs", "4"],
        output: () => undefined,
        provider: fake.provider
      })
    )
    expect(result.workers).toBe(2)
    expect(result.batches[0]!.roots).toHaveLength(4)
    expect(result.batches[0]!.roots[0]).toBe("//:pkg00")
    expect(result.batches.every((batch) => batch.roots.length >= 1 && batch.roots.length <= 4)).toBe(true)
    expect(result.batches.length).toBeGreaterThan(4)
    expect(result.batches.flatMap((batch) => batch.roots).sort()).toEqual(roots)
    expect(fake.stats.setups.get(1)).toBe(1)
    expect(fake.stats.setups.get(2)).toBe(1)
    expect(fake.stats.ciCalls.every((call) => call.flags.join(" ") === "--jobs 4")).toBe(true)
  })
})
