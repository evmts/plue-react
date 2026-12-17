/**
 * `scripts/box-replay.mjs`, the replay of a repository we do not trust in a Cloudflare box, without a box: its dry
 * run prints the cfbox command, it refuses what would carry this machine into the box, and of what a box returns it
 * takes only the named plain files.
 */
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"

const script = join(import.meta.dirname, "..", "scripts", "box-replay.mjs")

interface Taken {
  readonly path: string
  readonly name: string
  readonly bytes: number
}

const box: {
  readonly cfbox: (
    args: ReadonlyArray<string>,
    log: string,
    signal: undefined,
    timeout: number,
    logLimit: number
  ) => Promise<{ code: number }>
  readonly withinBudget: (entries: ReadonlyArray<Taken>) => ReadonlyArray<Taken>
  readonly verifyIdentity: (
    path: string,
    opened: { dev: bigint; ino: bigint },
    named: { dev: bigint; ino: bigint }
  ) => void
  readonly tarballs: (source: string, to?: string, platform?: string) => ReadonlyArray<string>
  readonly main: (argv: ReadonlyArray<string>) => Promise<number>
  readonly collect: (out: string, cpu: string, code: number, receive?: (value: unknown) => void) => number
  readonly sift: (listing: string) => {
    readonly keep: ReadonlyArray<Taken>
    readonly drop: ReadonlyArray<{ readonly path: string; readonly why: string }>
  }
  readonly unpack: (artifact: string, out: string) => ReadonlyArray<Taken>
  readonly parse: (argv: ReadonlyArray<string>) => unknown
  readonly pool: <A>(tasks: ReadonlyArray<() => Promise<A>>, limit: number) => Promise<ReadonlyArray<A>>
  readonly table: (
    rows: ReadonlyArray<{ readonly job: string; readonly exit: number; readonly report?: unknown }>,
    cpu: string
  ) => ReadonlyArray<string>
  readonly reportIn: (out: string) => unknown
} = await import(script)

const made: Array<string> = []
const temporary = (): string => {
  const directory = mkdtempSync(join(tmpdir(), "box-replay-test-"))
  made.push(directory)
  return directory
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  delete process.env["CFBOX"]
  for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** A directory of release tarballs as pack-release.mjs writes it: a manifest and the files it lists. */
const packs = (files: ReadonlyArray<string> = ["smithers-ci-1.0.0.tgz", "smthrs-build-cli-1.0.0.tgz"]): string => {
  const directory = temporary()
  writeFileSync(
    join(directory, "manifest.json"),
    JSON.stringify(files.map((filename) => ({ name: filename.replace(/-1\.0\.0\.tgz$/, ""), filename })))
  )
  for (const file of files) writeFileSync(join(directory, file), "tarball")
  return directory
}

/** Runs the script in this process; its exit code and what it printed. */
const run = async (args: ReadonlyArray<string>) => {
  const printed: Array<string> = []
  const said: Array<string> = []
  vi.spyOn(console, "log").mockImplementation((line: string) => void printed.push(line))
  vi.spyOn(console, "error").mockImplementation((line: string) => void said.push(line))
  const code = await box.main(args)
  vi.restoreAllMocks()
  return { code, stdout: printed.join("\n"), stderr: said.join("\n") }
}

/** An artifact as cfbox collects it: `out/` and the files in it. */
const artifact = (files: Record<string, string>, into: string): string => {
  const root = temporary()
  mkdirSync(join(root, "out"))
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, "out", name), text)
  const file = join(into, "result.tgz")
  expect(spawnSync("tar", ["-czf", file, "-C", root, "out"]).status).toBe(0)
  return file
}

const url = "https://github.com/tj/commander.js"

describe("box-replay dry run", () => {
  it("prints the cfbox command that uploads only the tarballs and the box's script", () => {
    const out = join(temporary(), "result")
    const result = spawnSync(
      process.execPath,
      [
        script,
        url,
        "A5A7DC0",
        "--packs",
        packs(),
        "--out",
        out,
        "--job-id",
        "test-box-1",
        "--dry-run",
        "--",
        "--jobs",
        "2"
      ],
      { encoding: "utf8" }
    )
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe(
      `cfbox run --cpu 4 --image node --job-id test-box-1 --artifact out --output ${out}/result.tgz ${out}/upload -- ` +
        `bash box-replay.sh ${url} a5a7dc0 10 --jobs 2`
    )
    expect(existsSync(out)).toBe(false)
  })

  it("names the program CFBOX names, the box size and the commits asked for", async () => {
    process.env["CFBOX"] = "/opt/cf box"
    const result = await run([url, "a5a7dc0", "--packs", packs(), "--cpu", "2", "--commits", "6", "--dry-run"])
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(/^'\/opt\/cf box' run --cpu 2 --image node --job-id box-replay-a5a7dc0-\d+ /)
    expect(result.stdout).toMatch(/ a5a7dc0 6$/)
  })
})

describe("box-replay refuses", () => {
  const refused = async (args: ReadonlyArray<string>, words: RegExp) => {
    const result = await run([...args, "--dry-run"])
    expect(result.code).toBe(2)
    expect(result.stdout).toBe("")
    expect(result.stderr).toMatch(words)
  }

  it("a variable of this machine, passed or set", async () => {
    await refused([url, "a5a7dc0", "--packs", packs(), "--env-pass", "GH_TOKEN"], /--env-pass is refused: .*credential/)
    await refused([url, "a5a7dc0", "--packs", packs(), "--env", "A=b"], /--env is refused/)
  })

  it("a cache another job shares", async () => {
    await refused([url, "a5a7dc0", "--packs", packs(), "--cache-key", "smithers-1"], /--cache-key is refused: .*shared/)
    await refused([url, "a5a7dc0", "--packs", packs(), "--cache"], /--cache is refused/)
    await refused([url, "a5a7dc0", "--packs", packs(), "--", "--cache=https://cache.example"], /replay flag --cache/)
  })

  it("files of this machine in the upload", async () => {
    await refused([url, "a5a7dc0", "--packs", packs(), "--add", "x"], /--add is refused/)
    await refused([url, "a5a7dc0", "--packs", packs(), "--with-deps"], /--with-deps is refused/)
    const crowded = packs()
    mkdirSync(join(crowded, "repo"))
    await refused([url, "a5a7dc0", "--packs", crowded], /holds repo, which its manifest does not list/)
    await refused([url, "a5a7dc0", "--packs", packs(["smthrs-cli-1.0.0.tgz"])], /holds no smithers-ci/)
    const short = packs()
    rmSync(join(short, "smthrs-build-cli-1.0.0.tgz"))
    await refused([url, "a5a7dc0", "--packs", short], /lacks smthrs-build-cli-1.0.0.tgz/)
  })

  it("a local path as the repository", async () => {
    const checkout = temporary()
    await refused([checkout, "a5a7dc0", "--packs", packs()], /is a path on this machine/)
    await refused(["./repo", "a5a7dc0", "--packs", packs()], /is a path on this machine/)
    await refused(["~/repo", "a5a7dc0", "--packs", packs()], /is a path on this machine/)
    await refused([`file://${checkout}`, "a5a7dc0", "--packs", packs()], /is a path on this machine/)
    await refused(["package.json", "a5a7dc0", "--packs", packs()], /is a path on this machine/)
  })

  it("a repository that is not a public https URL", async () => {
    await refused(["git@github.com:tj/commander.js", "a5a7dc0", "--packs", packs()], /is not a URL/)
    await refused(["ssh://git@github.com/tj/commander.js", "a5a7dc0", "--packs", packs()], /not an https URL/)
    await refused(["https://me:secret@github.com/x/y", "a5a7dc0", "--packs", packs()], /names a user or a password/)
  })

  it("a command line it cannot read", async () => {
    await refused([url, "main", "--packs", packs()], /main is not a commit id/)
    await refused([url, "--packs", packs()], /give a repository URL and a commit/)
    await refused([url, "a5a7dc0"], /--packs names the directory/)
    await refused([url, "a5a7dc0", "--packs"], /--packs needs a value/)
    await refused([url, "a5a7dc0", "--packs", packs(), "--cpu", "3"], /--cpu is 1, 2 or 4/)
    await refused([url, "a5a7dc0", "--packs", packs(), "--commits", "9007199254740992"], /--commits is a whole number/)
    await refused([url, "a5a7dc0", "--packs", packs(), "--commits", "0"], /--commits is a whole number/)
    await refused([url, "a5a7dc0", "--packs", packs(), "--job-id", "a b"], /--job-id is letters/)
    await refused([url, "a5a7dc0", "--packs", packs(), "--frobnicate"], /unknown flag --frobnicate/)
    await refused([url, "a5a7dc0", "--packs", packs(), "--", "--json"], /replay flag --json/)
    await refused([url, "a5a7dc0", "--packs", temporary()], /has no manifest.json/)
  })

  it("refuses an unreadable manifest", async () => {
    const unreadable = temporary()
    writeFileSync(join(unreadable, "manifest.json"), "not json")
    await refused([url, "a5a7dc0", "--packs", unreadable], /manifest is not valid JSON/)
  })
})

describe("box-replay runs", () => {
  it("leaves nothing behind when the box cannot start", async () => {
    const out = join(temporary(), "result")
    process.env["CFBOX"] = join(temporary(), "no-cfbox")
    const result = await run([url, "a5a7dc0", "--packs", packs(), "--out", out, "--job-id", "test-box-2"])
    expect(result.code).toBe(125)
    expect(result.stderr).toMatch(/the box returned no results \(cfbox exit 125\)/)
    expect(readdirSync(out)).toEqual(["box.log"])
  })

  it("will not write over the results of another run", async () => {
    const out = temporary()
    writeFileSync(join(out, "replay.json"), "{}")
    const result = await run([url, "a5a7dc0", "--packs", packs(), "--out", out])
    expect(result.code).toBe(2)
    expect(result.stderr).toMatch(/is not empty/)
  })
})

describe("box-replay with a box for each job", () => {
  it("prints one cfbox command for each job, each with its own job id and results folder", async () => {
    const out = join(temporary(), "result")
    const result = await run([
      url,
      "a5a7dc0",
      "--packs",
      packs(),
      "--out",
      out,
      "--job-id",
      "test-box",
      "--job",
      "tests.yml:test",
      "--job",
      "ci.yml:a b",
      "--dry-run"
    ])
    expect(result.code).toBe(0)
    expect(result.stdout.split("\n")).toEqual([
      `cfbox run --cpu 4 --image node --job-id test-box-1 --artifact out --output ${out}/1/result.tgz ${out}/upload -- ` +
      `bash box-replay.sh ${url} a5a7dc0 10 --job tests.yml:test`,
      `cfbox run --cpu 4 --image node --job-id test-box-2 --artifact out --output ${out}/2/result.tgz ${out}/upload -- ` +
      `bash box-replay.sh ${url} a5a7dc0 10 --job 'ci.yml:a b'`
    ])
  })

  it("refuses --job with no id, and the replay's own --job", async () => {
    for (
      const [args, words] of [
        [["--job"], /--job needs a CI job's id/],
        [["--job", "--dry-run"], /--job needs a CI job's id/],
        [["--", "--job", "x"], /replay flag --job is refused: give it as this script's --job/]
      ] as const
    ) {
      const result = await run([url, "a5a7dc0", "--packs", packs(), ...args])
      expect(result.code).toBe(2)
      expect(result.stderr).toMatch(words)
    }
  })

  it("brings each box's results back to its own folder and lists every job, those with no report too", async () => {
    const out = join(temporary(), "result")
    process.env["CFBOX"] = join(temporary(), "no-cfbox")
    const result = await run([url, "a5a7dc0", "--packs", packs(), "--out", out, "--job", "a", "--job", "b"])
    expect(result.code).toBe(125)
    expect(readdirSync(out).sort()).toEqual(["1", "2", "jobs.txt"])
    expect(readdirSync(join(out, "1"))).toEqual(["box.log"])
    expect(readFileSync(join(out, "jobs.txt"), "utf8")).toBe(
      "job  exit  baseline  normal  reused  mismatches  history\n" +
        "a    125   -         -       -       -           -\n" +
        "b    125   -         -       -       -           -\n" +
        "job seconds, each job alone in a 4 vCPU box: baseline 0 s, normal 0 s\n"
    )
  })

  it("adds the jobs' seconds up beside the table, as job seconds and never as a speedup", () => {
    const report = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "replay-report.example.json"), "utf8"))
    const lines = box.table([{ job: "ci.yml:test", exit: 1, report }, { job: "ci.yml:lint", exit: 3 }], "4")
    expect(lines).toHaveLength(4)
    expect(lines[1]).toMatch(/^ci\.yml:test  1     \d+ s\s+\d+ s\s+\d+ of \d+\s+1\s+2\/10 incomplete$/)
    expect(lines[2]).toMatch(/^ci\.yml:lint  3\s+-\s+-\s+-\s+-\s+-$/)
    expect(lines[3]).toBe(
      `job seconds, each job alone in a 4 vCPU box: baseline ${Math.round(report.baselineWallMs / 1000)} s, normal ${
        Math.round(report.normalWallMs / 1000)
      } s`
    )
    expect(lines.join("\n")).not.toMatch(/speedup|faster/)
  })

  it("runs four boxes at once at most, and gives their results in order", async () => {
    let running = 0
    let most = 0
    const task = (value: number) => async () => {
      running += 1
      most = Math.max(most, running)
      await new Promise((done) => setTimeout(done, 5))
      running -= 1
      return value
    }
    expect(await box.pool([1, 2, 3, 4, 5, 6, 7].map(task), 4)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(most).toBe(4)
    expect(await box.pool([], 4)).toEqual([])
  })

  it("reads a box's report, and nothing where it brought none", () => {
    const out = temporary()
    expect(box.reportIn(out)).toBeUndefined()
    writeFileSync(join(out, "replay.json"), `{"version":1}`)
    expect(box.reportIn(out)).toEqual({ version: 1 })
  })
})

describe("box-replay results", () => {
  it("takes only named plain files from what a box returns", () => {
    const root = temporary()
    mkdirSync(join(root, "out"))
    writeFileSync(join(root, "out", "replay.json"), "{}")
    writeFileSync(join(root, "out", "exit"), "0\n")
    writeFileSync(join(root, "out", "node_modules.tgz"), "built program")
    symlinkSync("/etc/passwd", join(root, "out", "report.html"))
    const file = join(temporary(), "result.tgz")
    expect(spawnSync("tar", ["-czf", file, "-C", root, "out"]).status).toBe(0)
    const { drop, keep } = box.sift(spawnSync("tar", ["-tvzf", file], { encoding: "utf8" }).stdout)
    expect(keep.map((entry) => [entry.name, entry.bytes]).sort()).toEqual([["exit", 2], ["replay.json", 2]])
    expect(drop.map((entry) => [entry.path.split(" ")[0], entry.why]).sort()).toEqual([
      ["out/node_modules.tgz", "not a named result"],
      ["out/report.html", "not a plain file"]
    ])
  })

  it("unpacks the named files beside the run, sums the replay up and gives its exit code", () => {
    const out = temporary()
    const report = readFileSync(join(import.meta.dirname, "fixtures", "replay-report.example.json"), "utf8")
    artifact({ "replay.json": report, "exit": "1\n", "checkout.tgz": "the repository" }, out)
    const printed: Array<string> = []
    vi.spyOn(console, "log").mockImplementation((line: string) => void printed.push(line))
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    expect(box.collect(out, "4", 0)).toBe(1)
    expect(readdirSync(out).sort()).toEqual(["exit", "replay.json"])
    const parsed = JSON.parse(report)
    expect(printed[0]).toBe("box: 4 vCPU")
    expect(printed).toContain(`mismatches: ${parsed.mismatches}`)
    expect(printed.filter((line) => / reused \d+ of \d+, \d+ mismatches$/.test(line))).toHaveLength(
      parsed.commits.length
    )
  })

  it("names the recorder, why it was chosen, and why the replay stopped", () => {
    const out = temporary()
    const report = {
      ...JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "replay-report.example.json"), "utf8")),
      jobs: undefined,
      recorder: { name: "strace", why: "smthrs-observe cannot run here" },
      stopped: "the replay stopped before the disk filled"
    }
    artifact({ "replay.json": JSON.stringify(report), exit: "0" }, out)
    const printed: Array<string> = []
    vi.spyOn(console, "log").mockImplementation((line: string) => void printed.push(line))
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    expect(box.collect(out, "2", 0)).toBe(0)
    expect(printed).toContain("jobs replayed: -")
    expect(printed).toContain("recorder: strace (smthrs-observe cannot run here)")
    expect(printed).toContain("stopped: the replay stopped before the disk filled")
  })

  it.each(["", "\n"])("gives the replay's own reason with line ending %j", (ending) => {
    const out = temporary()
    const refusal = "smithers-ci: replay: 0 of 49 CI jobs can be reproduced on this machine"
    artifact(
      { "replay.json": "", "exit": "3\n", "replay.log": `smithers-ci: fetching 3 objects\n${refusal}${ending}` },
      out
    )
    const said: Array<string> = []
    vi.spyOn(console, "error").mockImplementation((line: string) => void said.push(line))
    expect(box.collect(out, "4", 0)).toBe(3)
    expect(said).toContain(`box-replay: the replay printed no report; it said: ${refusal}`)
  })

  it("says so when the replay printed no report and no reason", () => {
    const out = temporary()
    artifact({ "exit": "4\n" }, out)
    const said: Array<string> = []
    vi.spyOn(console, "error").mockImplementation((line: string) => void said.push(line))
    expect(box.collect(out, "4", 0)).toBe(4)
    expect(said).toContain("box-replay: the replay printed no report")
  })

  it("says so when replay.json is not a report", () => {
    const out = temporary()
    artifact({ "replay.json": "{ cut", "exit": "4\n" }, out)
    const said: Array<string> = []
    vi.spyOn(console, "error").mockImplementation((line: string) => void said.push(line))
    expect(box.collect(out, "4", 0)).toBe(4)
    expect(said.join("\n")).toMatch(/replay.json is not a report/)
  })

  it("gives cfbox's code, or 4, when the box wrote no exit code or no results", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    const out = temporary()
    artifact({ "box.txt": "cpus 4" }, out)
    expect(box.collect(out, "4", 255)).toBe(255)
    expect(box.collect(temporary(), "4", 0)).toBe(4)
  })

  it("unpacks nothing from an artifact that holds no named file", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    const root = temporary()
    writeFileSync(join(root, "binary"), "a built program")
    const out = temporary()
    expect(spawnSync("tar", ["-czf", join(out, "result.tgz"), "-C", root, "binary"]).status).toBe(0)
    expect(box.unpack(join(out, "result.tgz"), out)).toEqual([])
    expect(readdirSync(out)).toEqual([])
  })

  it("says so when an artifact cannot be read", () => {
    const out = temporary()
    writeFileSync(join(out, "result.tgz"), "not gzip")
    expect(() => box.unpack(join(out, "result.tgz"), out)).toThrow(/could not list/)
  })

  it("reads both GNU tar and macOS BSD tar listings", () => {
    const bsd = [
      "drwxr-xr-x  0 runner runner      0 Nov 22 17:30 out/",
      "-rw-r--r--  0 root   root    5269 Nov 22 17:30 out/replay.json",
      "-rw-r--r--  0 runner runner    182 Nov 22 17:24 out/box.txt",
      "-rw-r--r--  0 root   root      12 Nov 22 17:30 out/stray.bin",
      "lrwxr-xr-x  0 root   root       0 Nov 22 17:30 out/replay.log -> /etc/passwd"
    ].join("\n")
    expect(box.sift(bsd)).toEqual({
      keep: [
        { path: "out/replay.json", name: "replay.json", bytes: 5269 },
        { path: "out/box.txt", name: "box.txt", bytes: 182 }
      ],
      drop: [
        { path: "out/stray.bin", why: "not a named result" },
        { path: "out/replay.log -> /etc/passwd", why: "not a plain file" }
      ]
    })
  })

  it("runs when invoked through a symlink to scripts/box-replay.mjs", () => {
    const dir = temporary()
    const link = join(dir, "box-replay-link.mjs")
    symlinkSync(fileURLToPath(new URL("../scripts/box-replay.mjs", import.meta.url)), link)
    const run = spawnSync(process.execPath, [link, "--unknown-flag"], { encoding: "utf8" })
    expect(run.status).toBe(2)
    expect(run.stderr).toContain("unknown flag --unknown-flag")
  })
})

describe("box replay collection boundaries", () => {
  const input = [url, "a5a7dc0"]

  it("uses verified named directories on Darwin and refuses replaced files", () => {
    const directory = packs()
    const staged = temporary()
    expect(box.tarballs(directory, staged, "darwin")).toEqual(
      expect.arrayContaining(["manifest.json", "smithers-ci-1.0.0.tgz"])
    )
    expect(readFileSync(join(staged, "smithers-ci-1.0.0.tgz"), "utf8")).toBe("tarball")
    for (const stale of [{ dev: 0n, ino: 2n }, { dev: 1n, ino: 0n }]) {
      expect(() => box.verifyIdentity(directory, { dev: 1n, ino: 2n }, stale)).toThrow("changed during open")
    }
    expect(() => box.tarballs(join(staged, "manifest.json"))).toThrow("must be a directory")
    rmSync(join(staged, "manifest.json"))
    symlinkSync(join(directory, "manifest.json"), join(staged, "manifest.json"))
    expect(() => box.tarballs(staged)).toThrow("not a regular file")
    for (const invalid of [null, [null], [{ filename: 1 }]]) {
      writeFileSync(join(directory, "manifest.json"), JSON.stringify(invalid))
      expect(() => box.tarballs(directory)).toThrow("must list tarball filenames")
    }
  })

  it("limits job ids including per-job suffixes and refuses URL selectors", async () => {
    const args = [...input, "--packs", packs(), "--dry-run"]
    for (const id of ["1234567", "x".repeat(65)]) expect((await run([...args, "--job-id", id])).code).toBe(2)
    expect((await run([...args, "--job-id", "12345678"])).code).toBe(0)
    const longest = await run([...args, "--job-id", "x".repeat(64), "--job", "ci"])
    expect(longest.stdout).toContain(`--job-id ${"x".repeat(62)}-1 `)
    for (const suffix of ["?ref=one", "#two"]) {
      expect((await run([url + suffix, ...args.slice(1)])).code).toBe(2)
    }
  })

  it("collects a valid report and receipt despite an oversized clone log", () => {
    const out = temporary()
    const root = temporary()
    writeFileSync(join(root, "exit"), "0")
    writeFileSync(join(root, "clone.log"), "")
    truncateSync(join(root, "clone.log"), 64 * 1024 * 1024 + 1)
    const report = readFileSync(join(import.meta.dirname, "fixtures", "replay-report.example.json"))
    writeFileSync(join(root, "replay.json"), report)
    expect(spawnSync("tar", ["-czf", join(out, "result.tgz"), "-C", root, "."]).status).toBe(0)
    expect(box.collect(out, "1", 0)).toBe(0)
    expect(readdirSync(out).sort()).toEqual(["exit", "replay.json"])
    const incomplete = temporary()
    artifact({ "replay.json": report.toString() }, incomplete)
    expect(box.collect(incomplete, "1", 0)).toBe(4)
    const missing = temporary()
    artifact({ exit: "0" }, missing)
    expect(box.collect(missing, "1", 0)).toBe(4)
  })

  it("reserves the artifact budget for results before considering any log", () => {
    const MiB = 1024 * 1024
    const logs = ["setup.log", "install.log", "clone.log", "replay.log"].map((name) => ({
      path: name,
      name,
      bytes: 64 * MiB
    }))
    const results = ["exit", "replay.json", "NOT-REPRODUCED.txt"].map((name) => ({ path: name, name, bytes: 1 }))
    expect(box.withinBudget([...logs, ...results])).toEqual([...results, ...logs.slice(0, 3)])
    const oversized = logs.map((entry) => ({ ...entry, bytes: entry.bytes + 1 }))
    expect(box.withinBudget([...oversized, ...results])).toEqual(results)
    expect(() => box.withinBudget([{ path: "exit", name: "exit", bytes: 4097 }])).toThrow(
      "collection size limit at exit"
    )
  })

  it("rejects incomplete or unknown report versions before printing or delivering the result", () => {
    const fields = { commits: [], baselineWallMs: 0, normalWallMs: 0, mismatches: 0 }
    const valid = { version: 1, repository: "example/empty", speedup: 0, ...fields }
    const receive = vi.fn()
    const printed = vi.spyOn(console, "log").mockImplementation(() => undefined)
    for (
      const invalid of [
        fields,
        { ...valid, version: 2 },
        { ...valid, repository: "" },
        { ...valid, commits: [null] },
        { ...valid, commits: [{ commit: 7 }] },
        { ...valid, speedup: "0" },
        { ...valid, speedupCommits: -1 },
        { ...valid, jobs: { total: 0 } },
        { ...valid, recorder: { name: "unknown" } },
        { ...valid, recorder: { name: "none", why: 0 } },
        { ...valid, stopped: 1 }
      ]
    ) {
      const directory = temporary()
      artifact({ "replay.json": JSON.stringify(invalid), exit: "0" }, directory)
      expect(box.collect(directory, "1", 0, receive)).toBe(4)
    }
    expect(printed).not.toHaveBeenCalled()
    expect(receive).not.toHaveBeenCalled()
    const directory = temporary()
    const partial = { ...valid, stopped: "disk reserve reached" }
    artifact({ "replay.json": JSON.stringify(partial), exit: "0" }, directory)
    expect(box.collect(directory, "1", 0, receive)).toBe(0)
    expect(receive).toHaveBeenCalledWith(partial)
  })

  it("bounds the box-side log without closing the producer's pipe", () => {
    const shell = readFileSync(join(import.meta.dirname, "../scripts/box-replay.sh"), "utf8")
    const append = shell.slice(shell.indexOf("append_log()"), shell.indexOf("install_tools()"))
    const out = temporary()
    const fixture =
      `set -eu -o pipefail\nout=$1\nlog_limit=7\n${append}\nprintf abc | append_log replay.log\nprintf defghijkl | append_log replay.log\nprintf xyz | append_log replay.log`
    expect(spawnSync("bash", ["-c", fixture, "test", out]).status).toBe(0)
    expect(readFileSync(join(out, "replay.log"), "utf8")).toBe("abcdefg")
  })

  it("streams progress to inherited stderr even after the saved log reaches its limit", () => {
    const shell = readFileSync(join(import.meta.dirname, "../scripts/box-replay.sh"), "utf8")
    const functions = shell.slice(shell.indexOf("append_log()"), shell.indexOf("install_tools()"))
    const out = temporary()
    const fixture = `set -eu -o pipefail\nout=$1\nlog_limit=3\n${functions}\nprintf progress | replay_log`
    const result = spawnSync("bash", ["-c", fixture, "test", out], { encoding: "utf8" })
    expect(result.status).toBe(0)
    expect(result.stderr).toBe("progress")
    expect(readFileSync(join(out, "replay.log"), "utf8")).toBe("pro")
  })

  it("maps host faults to collection failures at the executable entry", async () => {
    const missing = join(temporary(), "absent")
    const args = [...input, "--packs", missing]
    expect((await run(args)).code).toBe(4)
    const cli = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" })
    expect(cli.status).toBe(4)
    expect(cli.stderr).toContain("box-replay:")
  })

  it("retains subsequent lines and text after unterminated terminal strings", async () => {
    const dirty =
      "\x01\x7f\x1b[31mone\x1b[0m\x1b]secret\x07\x9b1m\x9dhidden\x9c\x1bPmore\x1b\\\x1bZ\x1b]until newline\ntwo\u202e\x90" +
      "a".repeat(4096) + "three"
    const result = await run([...input, "--packs", packs(), "--dry-run", "--job", dirty])
    expect(result.stdout).toContain("one\ntwothree")
    expect(result.stdout).not.toMatch(/[\p{Cf}\x1b\x90-\x9f]/u)
  })

  it("reports unreadable metadata and waits for the remainder of a failed pool", async () => {
    const directory = temporary()
    writeFileSync(join(directory, "replay.json"), "")
    truncateSync(join(directory, "replay.json"), 32 * 1024 * 1024 + 1)
    expect(box.reportIn(directory)).toBeUndefined()
    const seen: Array<string> = []
    await expect(box.pool([async () => {
      throw new Error("broken")
    }, async () => {
      seen.push("finished")
    }], 2)).rejects.toThrow("broken")
    expect(seen).toEqual(["finished"])
  })
})

it("relays both transport streams and collects each job's report", async () => {
  const directory = temporary()
  const result = temporary()
  const report = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "replay-report.example.json"), "utf8"))
  report.jobs = { replayed: 1, total: 2 }
  const receipt = artifact({ "replay.json": JSON.stringify(report), exit: "0" }, directory)
  const binary = join(directory, "cfbox")
  writeFileSync(
    binary,
    [
      "#!/bin/sh",
      "echo progress",
      "echo status >&2",
      "[ \"$1\" != stop ] || exit 0",
      "while [ \"$1\" != --output ]; do shift; done",
      `cp "${receipt}" "$2"`
    ].join("\n"),
    { mode: 0o755 }
  )
  vi.stubEnv("PATH", `${directory}:${process.env["PATH"]}`)
  vi.stubEnv("CFBOX_OWNER", "fixture")
  let pause = true
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => {
    const writable = !pause
    pause = false
    if (!writable) queueMicrotask(() => process.stdout.emit("drain"))
    return writable
  })
  const outcome = await run([url, "1234567", "--packs", packs(), "--out", result, "--job", "test"])
  stdout.mockRestore()
  expect(outcome.code).toBe(0)
  expect(outcome.stdout).toContain("jobs replayed: 1 of 2")
  expect(outcome.stdout).toContain("measured commits: 2/10 incomplete")
  expect(readFileSync(join(result, "jobs.txt"), "utf8")).toContain("2/10 incomplete")
  expect(readFileSync(join(result, "1", "box.log"), "utf8")).toContain("progress")
  expect(readFileSync(join(result, "jobs.txt"), "utf8")).toContain("68 of 80")
  // Two distinct pairs and a warmup still fall short if the last pair is for another tip.
  const replay = (tip: string) => run([url, tip, "--packs", packs(), "--out", temporary(), "--commits", "2"])
  const wrong = await replay("1234567")
  expect(wrong.code).toBe(0)
  expect(wrong.stdout).toContain("measured commits: 2/2 incomplete")
  const matching = await replay(report.commits[1].commit)
  expect(matching.code).toBe(0)
  expect(matching.stdout).toContain("measured commits: 2/2, warmup:")
})

it("shares one byte cap across relay streams and drains them after truncation", async () => {
  const directory = temporary()
  const log = join(directory, "box.log")
  const binary = join(directory, "cfbox")
  writeFileSync(
    binary,
    "#!/bin/sh\nprintf 'é%.0s' ignored\nprintf 'abcdefghijk' >&2\nsleep 0.02\nprintf 'stdout-end'\nprintf 'stderr-end' >&2\n",
    {
      mode: 0o755
    }
  )
  vi.stubEnv("CFBOX", binary)
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true)
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true)
  const marker = "\n[box-replay: box.log truncated]\n"
  const limit = 6 + Buffer.byteLength(marker)
  try {
    const result = await box.cfbox([], log, undefined, 0, limit)
    expect(result.code).toBe(0)
    expect(stdout.mock.calls.map(([text]) => text).join("")).toBe("éstdout-end")
    expect(stderr.mock.calls.map(([text]) => text).join("")).toBe("abcdefghijkstderr-end")
    const bytes = readFileSync(log)
    expect(bytes.length).toBe(limit)
    expect(bytes.subarray(6).toString()).toBe(marker)
  } finally {
    vi.unstubAllEnvs()
  }
})

it.each(["SIGTERM", "SIGINT"] as const)("cancels running and queued jobs on %s", async (signal) => {
  const before = process.listeners(signal)
  const binary = join(temporary(), "cfbox")
  writeFileSync(binary, "#!/bin/sh\n[ \"$1\" != stop ] || exit 0\nexec sleep 20\n", { mode: 0o755 })
  process.env["CFBOX"] = binary
  const running = run([
    url,
    "1234567",
    "--packs",
    packs(),
    "--out",
    temporary(),
    ...["a", "b", "c", "d", "e"].flatMap((job) => ["--job", job])
  ])
  const listener = process.listeners(signal).find((each) => !before.includes(each))
  expect(listener).toBeDefined()
  listener!(signal)
  expect((await running).code).toBe(signal === "SIGTERM" ? 143 : 130)
  expect(process.listeners(signal)).toEqual(before)
})

it("stops the box and returns a collection failure when the host cannot relay output", async () => {
  const directory = temporary()
  const binary = join(directory, "cfbox")
  const stopped = join(directory, "stopped")
  writeFileSync(
    binary,
    `#!/bin/sh\nif [ "$1" = stop ]; then touch "${stopped}"; else echo progress; exec sleep 20; fi\n`,
    { mode: 0o755 }
  )
  process.env["CFBOX"] = binary
  vi.spyOn(process.stdout, "write").mockImplementationOnce(() => {
    throw new Error("output unavailable")
  })
  const outcome = await run([url, "1234567", "--packs", packs(), "--out", temporary()])
  expect(outcome.code).toBe(4)
  expect(outcome.stderr).toContain("output unavailable")
  expect(existsSync(stopped)).toBe(true)
})

it("preserves a signaled transport's status", async () => {
  const binary = join(temporary(), "cfbox")
  writeFileSync(binary, "#!/bin/sh\n[ \"$1\" != stop ] || exit 0\nkill -TERM \"$$\"\n", { mode: 0o755 })
  process.env["CFBOX"] = binary
  expect((await run([url, "1234567", "--packs", packs(), "--out", temporary()])).code).toBe(255)
})

it.each([0, 17])("keeps transport exit %s when report summary fields are malformed", (status) => {
  const directory = temporary()
  const report = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "replay-report.example.json"), "utf8"))
  report.commits[0].mismatches = null
  artifact({ "replay.json": JSON.stringify(report), exit: "0" }, directory)
  expect(box.collect(directory, "1", status)).toBe(status || 4)
})

it("reports missing tar tooling as a collection failure", () => {
  const out = temporary()
  artifact({ exit: "0" }, out)
  vi.stubEnv("PATH", temporary())
  try {
    expect(box.collect(out, "1", 0)).toBe(4)
  } finally {
    vi.unstubAllEnvs()
  }
})

it("runs the executable module when its real path is the process entry", async () => {
  const argv = process.argv
  const prior = process.exitCode
  vi.spyOn(console, "error").mockImplementation(() => undefined)
  try {
    process.argv = [process.execPath, script]
    vi.resetModules()
    await import(script)
    expect(process.exitCode).toBe(2)
  } finally {
    process.argv = argv
    process.exitCode = prior
  }
})
