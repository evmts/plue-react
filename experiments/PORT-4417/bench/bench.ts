/**
 * `node bench/bench.ts <section> <output.json>`: one section per run, so that a
 * shared machine is never held for long. Every section interleaves the hosts,
 * rotates which goes first, and checks every answer.
 */
import * as KernelFileSystem from "@smthrs/kernel/FileSystem"
import * as KernelPath from "@smthrs/kernel/Path"
import * as Workspace from "@smthrs/kernel/Workspace"
import { NodeHost } from "@smthrs/platform-node"
import { PortableSearch, Search } from "@smthrs/std"
import { Effect, Layer, Path, Result, Stream } from "effect"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import * as nodefs from "node:fs"
import { loadavg } from "node:os"
import { join } from "node:path"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { directory, FileSystem, type Session } from "../test/support.ts"
import { hosts, sessions } from "./hosts.ts"

const [section, output] = process.argv.slice(2) as [string, string]
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")
const round = (value: number) => Math.round(value * 1000) / 1000

const summary = (samples: ReadonlyArray<number>) => {
  const sorted = [...samples].sort((a, b) => a - b)
  const at = (p: number) => round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!)
  return { n: sorted.length, min: at(0), p25: at(0.25), p50: at(0.5), p75: at(0.75), p95: at(0.95), max: at(1) }
}

type Case = (session: Session, name: string, round: number) => Promise<unknown>

/** Runs `cases` on every host `rounds` times; a case returns nothing or extra facts to record. */
const compare = async (
  root: string,
  cases: Record<string, Case>,
  rounds: number,
  withFloor = true
) => {
  const opened = await sessions(root, withFloor)
  const names = [...opened.keys()]
  const results: Record<string, Record<string, object>> = {}
  for (const [label, run] of Object.entries(cases)) {
    const taken = new Map<string, Array<number>>()
    const facts = new Map<string, unknown>()
    for (let index = 0; index < rounds + 1; index++) {
      for (let turn = 0; turn < names.length; turn++) {
        const name = names[(index + turn) % names.length]!
        const spawns = NodeHost.AtomicFileSystem.helperSpawns()
        const start = performance.now()
        const fact = await run(opened.get(name)!, name, index)
        const ms = performance.now() - start
        // The first round warms caches and the persistent helpers; it is not reported.
        if (index === 0) continue
        taken.set(name, [...(taken.get(name) ?? []), ms])
        facts.set(name, { processes: NodeHost.AtomicFileSystem.helperSpawns() - spawns, ...(fact as object) })
      }
    }
    results[label] = Object.fromEntries(
      [...taken].map(([name, samples]) => [name, { ms: summary(samples), ...(facts.get(name) as object) }])
    )
    console.log(label, JSON.stringify(results[label]))
  }
  for (const own of opened.values()) await own.close()
  return results
}

const text = "0123456789abcdef".repeat(256)

const operations = async (rounds: number) => {
  const root = directory("bench-ops")
  nodefs.mkdirSync(join(root, "a/b/c"), { recursive: true })
  nodefs.writeFileSync(join(root, "a/b/c/x.txt"), text)
  for (let index = 0; index < 20; index++) nodefs.writeFileSync(join(root, `a/b/f${index}`), "")
  const [file, folder, written, none] = ["a/b/c/x.txt", "a/b", "a/written", "a/none"].map((name) => join(root, name)) as [
    string,
    string,
    string,
    string
  ]
  const listed = nodefs.readdirSync(folder).sort()
  return compare(root, {
    "read 4 KiB": async ({ fs, run }) => assert.equal(await run(fs.readFileString(file)), text),
    "stat": async ({ fs, run }) => assert.equal((await run(fs.stat(file))).type, "File"),
    "list 21 entries": async ({ fs, run }) => assert.deepEqual([...await run(fs.readDirectory(folder))].sort(), listed),
    "write 4 KiB": async ({ fs, run }, name, index) => {
      const content = `${name} ${index} ${text}`
      await run(fs.writeFileString(written, content))
      assert.equal(nodefs.readFileSync(written, "utf8"), content)
    },
    "refuse a missing file": async ({ fs, outcome }) => assert.equal(await outcome(fs.readFile(none)), "!NotFound")
  }, rounds)
}

const grep = async (logLine: string | undefined, rounds: number) => {
  const root = directory("bench-grep")
  const hits: Array<string> = []
  for (let index = 0; index < 120; index++) {
    const folder = join(root, `pkg${index % 10}/src`)
    nodefs.mkdirSync(folder, { recursive: true })
    const hit = index % 37 === 0
    if (hit) hits.push(join(folder, `m${index}.ts`))
    nodefs.writeFileSync(
      join(folder, `m${index}.ts`),
      `export const v${index} = ${index}\n// filler\n`.repeat(20) + (hit ? "needle_here()\n" : "")
    )
  }
  const log = join(root, "app.log")
  if (logLine !== undefined) {
    nodefs.writeFileSync(log, logLine.repeat(Math.ceil(18_700_000 / logLine.length)) + "needle_here at the end\n")
  }
  const expected = logLine === undefined ? hits : [...hits, log]
  const input = {
    pattern: "needle_here",
    root,
    fixedStrings: true,
    ignoreCase: false,
    smartCase: false,
    globs: [],
    beforeContext: 0,
    afterContext: 0,
    filesWithMatches: true,
    hidden: false,
    symbols: false,
    limit: 1000
  } as unknown as Search.GrepInput
  const path = KernelPath.layer.pipe(Layer.provide(Path.layer), Layer.provide(Workspace.layer(root)))
  return compare(root, {
    [`grep ${logLine === undefined ? "120 files" : "120 files and a log"}`]: async ({ fs, run }) => {
      const found = await run(
        Effect.gen(function*() {
          return yield* (yield* Search.Search).grep(input)
        }).pipe(
          Effect.provide(PortableSearch.layer),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provide(path)
        )
      )
      const files = found.files.map((name) => name.startsWith("/") ? name : join(root, name))
      // Nobody may invent a match or lose one in the ordinary files.
      assert.ok(files.every((name) => expected.includes(name)))
      assert.ok(hits.every((name) => files.includes(name)))
      return {
        expected: expected.length,
        found: files.length,
        missed: expected.filter((name) => !files.includes(name)).map((name) => name.slice(root.length + 1)),
        toldTheCaller: found.skippedBinary > 0 || found.truncated || found.notice !== undefined
      }
    }
  }, rounds)
}

const sections: Record<string, () => Promise<unknown>> = {
  operations: () => operations(60),

  /** The same operations when the host process is the size a busy one gets to. */
  "large-host": async () => {
    const ballast = Array.from({ length: 36 }, () => Buffer.alloc(25 * 1024 * 1024, 1))
    const results = await operations(20)
    return { rssMB: Math.round(process.memoryUsage().rss / 1e6), ballast: ballast.length, results }
  },

  /** 32 reads at once: the published host admits a fixed number of helpers. */
  concurrent: async () => {
    const root = directory("bench-many")
    for (let index = 0; index < 32; index++) nodefs.writeFileSync(join(root, `f${index}`), `${index}${text}`)
    return compare(root, {
      "32 concurrent reads": async ({ fs, run }) => {
        const read = await run(Effect.all(
          Array.from({ length: 32 }, (_, index) => fs.readFileString(join(root, `f${index}`))),
          { concurrency: "unbounded" }
        ))
        read.forEach((content, index) => assert.equal(content, `${index}${text}`))
      }
    }, 12)
  },

  /** The std library's own content search, unmodified, on ordinary source files. */
  grep: () => grep(undefined, 5),
  /** The same files beside one 19 MB log of 110-byte lines, over the published 16 MiB read ceiling. */
  "grep-log": () => grep(`${"2026-01-01T00:00:00Z info request served ".padEnd(109, "x")}\n`, 3),
  /** Adverse to every host that finds the log: 1.1 million lines of 17 bytes. */
  "grep-short-lines": () => grep("line of log text\n", 3),

  /** The batched read API, today's fastest path for many files. */
  batch: async () => {
    const root = directory("bench-batch")
    const digests = Array.from({ length: 1280 }, (_, index) => {
      const content = randomBytes(2000 + index)
      nodefs.writeFileSync(join(root, `f${index}`), content)
      return sha(content)
    })
    return compare(root, {
      "digest 1280 files in batches of 128": async ({ fs, run }) => {
        for (let offset = 0; offset < digests.length; offset += 128) {
          const answer = await run(KernelFileSystem.batch(fs)!.execute(
            Array.from({ length: 128 }, (_, index) => ({ operation: "digest" as const, path: `f${offset + index}` }))
          ))
          for (const entry of answer.entries) {
            assert.equal((Result.getOrThrow(entry.result) as { digest: string }).digest, digests[offset + entry.index])
          }
        }
      }
    }, 10, false)
  },

  /** Large content, where the frame costs more than the process. */
  large: async () => {
    const root = directory("bench-large")
    const body = randomBytes(12 * 1024 * 1024)
    nodefs.writeFileSync(join(root, "body"), body)
    const digest = sha(body)
    const huge = join(root, "huge")
    const hash = createHash("sha256")
    const fd = nodefs.openSync(huge, "w")
    for (let index = 0; index < 256; index++) {
      const chunk = randomBytes(1024 * 1024)
      hash.update(chunk)
      nodefs.writeSync(fd, chunk)
    }
    nodefs.closeSync(fd)
    const hugeDigest = hash.digest("hex")
    let worstGrowth = 0
    return compare(root, {
      "read 12 MiB": async ({ fs, run }) => {
        assert.equal(sha(await run(fs.readFile(join(root, "body")))), digest)
      },
      "write 12 MiB": async ({ fs, run }) => {
        await run(fs.writeFile(join(root, "copy"), body))
        assert.equal(nodefs.statSync(join(root, "copy")).size, body.length)
      },
      "stream 256 MiB": async ({ fs, outcome }) => {
        const start = process.memoryUsage().rss
        let peak = start
        const answer = await outcome(Effect.gen(function*() {
          const seen = createHash("sha256")
          yield* Stream.runForEach(fs.stream(huge, { chunkSize: 256 * 1024 }), (chunk) =>
            Effect.sync(() => {
              seen.update(chunk)
              peak = Math.max(peak, process.memoryUsage.rss())
            }))
          return seen.digest("hex")
        }))
        if (answer.startsWith("!")) return { answer }
        assert.equal(answer, hugeDigest)
        worstGrowth = Math.max(worstGrowth, peak - start)
        return { answer: "whole file, digest matches", worstRssGrowthMB: Math.round(worstGrowth / 1e6) }
      }
    }, 5)
  },

  /**
   * Adverse to C: its system calls run on the event loop, the helpers' do not.
   * Reports the longest pause other work in the host sees during each operation.
   */
  stalls: async () => {
    const root = directory("bench-stall")
    nodefs.mkdirSync(join(root, "wide"))
    nodefs.mkdirSync(join(root, "tree"))
    for (let index = 0; index < 50_000; index++) nodefs.writeFileSync(join(root, `wide/entry-${index}`), "")
    for (let index = 0; index < 20_000; index++) {
      const folder = join(root, `tree/${index % 100}/${index % 7}`)
      if (index < 700) nodefs.mkdirSync(folder, { recursive: true })
      nodefs.writeFileSync(join(folder, `f${index}`), "")
    }
    nodefs.writeFileSync(join(root, "ten"), randomBytes(10 * 1024 * 1024))
    const pauses = new Map<string, Array<number>>()
    const paused = (label: string, work: Case): Case => async (own, name, index) => {
      const delay = monitorEventLoopDelay({ resolution: 1 })
      delay.enable()
      await new Promise((resume) => setTimeout(resume, 5))
      await work(own, name, index)
      await new Promise((resume) => setTimeout(resume, 5))
      delay.disable()
      const key = `${label} ${name}`
      if (index > 0) pauses.set(key, [...(pauses.get(key) ?? []), delay.max / 1e6])
      return { longestPauseMs: pauses.has(key) ? summary(pauses.get(key)!) : undefined }
    }
    const cases: Record<string, Case> = {
      "idle 50 ms (control)": async () => {
        await new Promise((resume) => setTimeout(resume, 50))
      },
      "list 50000 entries": async ({ fs, run }) =>
        assert.equal((await run(fs.readDirectory(join(root, "wide")))).length, 50_000),
      "list tree of 20800 entries": async ({ fs, run }) =>
        assert.equal((await run(fs.readDirectory(join(root, "tree"), { recursive: true }))).length, 20_800),
      "read 10 MiB": async ({ fs, run }) => assert.equal((await run(fs.readFile(join(root, "ten")))).length, 10 * 1024 * 1024),
      "100 reads in sequence": async ({ fs, run }) => {
        for (let index = 0; index < 100; index++) await run(fs.stat(join(root, "ten")))
      }
    }
    return compare(root, Object.fromEntries(Object.entries(cases).map(([label, work]) => [label, paused(label, work)])), 7)
  },

  /** Fresh processes: first answer after start, and CPU per read with helpers counted. */
  process: async () => {
    const root = directory("bench-process")
    nodefs.writeFileSync(join(root, "x.txt"), text)
    const script = fileURLToPath(new URL("./one.ts", import.meta.url))
    const samples: Record<string, { first: Array<number>; cpu: Array<number> }> = {}
    const names = Object.keys(hosts(root))
    for (let index = 0; index < 5; index++) {
      for (let turn = 0; turn < names.length; turn++) {
        const name = names[(index + turn) % names.length]!
        const line = execFileSync(process.execPath, ["--no-warnings", script, name, root, join(root, "x.txt"), "150"], {
          encoding: "utf8"
        })
        const { cpuMsPerRead, firstMs } = JSON.parse(line)
        const own = samples[name] ??= { first: [], cpu: [] }
        own.first.push(firstMs)
        own.cpu.push(cpuMsPerRead)
      }
    }
    return Object.fromEntries(
      Object.entries(samples).map(([name, { cpu, first }]) => [name, {
        "first answer ms": summary(first),
        "cpu ms per read": summary(cpu)
      }])
    )
  }
}

const loadBefore = loadavg()
const results = await sections[section]!()
const report = {
  section,
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  sharedMachine: true,
  load1m: { before: round(loadBefore[0]!), after: round(loadavg()[0]!) },
  results
}
nodefs.writeFileSync(output, `${JSON.stringify(report)}\n`)
if (section === "process") console.log(JSON.stringify(results))
process.exit(0)
