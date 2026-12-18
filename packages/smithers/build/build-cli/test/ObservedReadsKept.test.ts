/**
 * What the build reads of a program a step left running: the step's own lines and what its recorder wrote after
 * them, as strace and `smthrs-observe --keep` write them, in real files.
 */
import * as NodeFs from "node:fs"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import * as ObservedReads from "../src/internal/ObservedReads.ts"

const made: Array<string> = []
afterEach(() => {
  for (const directory of made.splice(0)) NodeFs.rmSync(directory, { recursive: true, force: true })
})
const directory = (): string => {
  const made_ = NodeFs.mkdtempSync(Path.join(Os.tmpdir(), "observed-kept-"))
  made.push(made_)
  return made_
}

describe("the lines of a trace a recorder still writes", () => {
  it("are its whole lines, from and to a byte, read again at each call", () => {
    const file = Path.join(directory(), "trace")
    expect([...ObservedReads.wholeLinesOf(file)()]).toEqual([])
    expect(ObservedReads.wholeLength(file)).toBe(0)
    NodeFs.writeFileSync(file, "1 a\n2 b\n3 cut sh")
    expect(ObservedReads.wholeLength(file)).toBe(8)
    const lines = ObservedReads.wholeLinesOf(file)
    expect([...lines()]).toEqual(["1 a", "2 b"])
    expect([...ObservedReads.wholeLinesOf(file, 4)()]).toEqual(["2 b"])
    expect([...ObservedReads.wholeLinesOf(file, 0, 4)()]).toEqual(["1 a"])
    expect([...ObservedReads.wholeLinesOf(file, 8)()]).toEqual([])
    NodeFs.appendFileSync(file, "ort\n")
    expect([...lines()]).toEqual(["1 a", "2 b", "3 cut short"])
  })

  it("end for the step at the line where its shell opens the status file to write it", () => {
    const file = Path.join(directory(), "trace")
    expect(ObservedReads.stepLength(file)).toBe(0)
    const opened = `9 openat(AT_FDCWD, "${file}.status", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3`
    const text = [`9 execve("/bin/sh", ["/bin/sh", "-c", "x", "${file}.status"], 0x1) = 0`, opened, "12 later"].join(
      "\n"
    )
    NodeFs.writeFileSync(file, `${text}\n`)
    expect(ObservedReads.stepLength(file)).toBe(text.indexOf("12 later"))
    // Before the status is written, the step's lines are every whole line.
    NodeFs.writeFileSync(file, "9 one\n9 tw")
    expect(ObservedReads.stepLength(file)).toBe(6)
    NodeFs.writeFileSync(file, `9 one\n${opened}`)
    expect(ObservedReads.stepLength(file)).toBe(6)
  })

  it("waits past the status open until concurrent unfinished calls resume so ENOENT lookups are not cut off", () => {
    const root = directory()
    const file = Path.join(root, "trace")
    const missing = Path.join(root, "pyvenv.cfg")
    const served = Path.join(root, "site.txt")
    NodeFs.writeFileSync(served, "ok\n")
    // Background process 12 starts an ENOENT stat right before shell 9 opens the status file, and resumes right after.
    const text = [
      `9 execve("/bin/sh", ["/bin/sh", "-c", "x", "${file}.status"], 0x1) = 0`,
      `12 newfstatat(AT_FDCWD, "${missing}", <unfinished ...>`,
      `9 openat(AT_FDCWD, "${file}.status", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3`,
      "12 <... newfstatat resumed>0x7ff0, 0) = -1 ENOENT (No such file or directory)",
      `12 openat(AT_FDCWD, "${served}", O_RDONLY) = 4`
    ].join("\n") + "\n"
    NodeFs.writeFileSync(file, text)
    const cut = ObservedReads.stepLength(file)
    expect(cut).toBe(text.indexOf(`12 openat(AT_FDCWD, "${served}"`))
    // Parsing [0, cut) records `missing` as missing (not found -> "was removed while it ran"), so observe() succeeds.
    const own = ObservedReads.read(ObservedReads.wholeLinesOf(file, 0, cut), root)
    expect(own.refusals).toEqual([])
    expect(own.missing.has(missing)).toBe(true)
    expect(own.found.has(missing)).toBe(false)
    const observed = ObservedReads.observe(own, {
      root,
      ignore: [file, `${file}.status`],
      startedMs: Date.now() + 10_000
    })
    expect("refusal" in observed).toBe(false)
    // And servedBy starts cleanly at `cut` with no orphan `<... resumed>` line.
    const after = ObservedReads.servedBy(
      ObservedReads.wholeLinesOf(file, 0, cut),
      ObservedReads.wholeLinesOf(file, cut),
      root
    )
    expect(after.refusals).toEqual([])
    expect([...after.found.keys()]).toEqual([served])
  })

  it("handles an unfinished status open, overlapping unfinished calls, and permanently open calls", () => {
    const file = Path.join(directory(), "trace")
    // 1. The status open itself is `<unfinished ...>` and resumes after a background call.
    const splitStatus = [
      `9 openat(AT_FDCWD, "${file}.status", O_WRONLY|O_CREAT|O_TRUNC, 0666 <unfinished ...>`,
      "12 newfstatat(AT_FDCWD, \"/nope\", 0x1, 0) = -1 ENOENT (No such file or directory)",
      `9 <... openat resumed>) = 3<${file}.status>`,
      "12 openat(AT_FDCWD, \"/after\", O_RDONLY) = 4"
    ].join("\n") + "\n"
    NodeFs.writeFileSync(file, splitStatus)
    expect(ObservedReads.stepLength(file)).toBe(splitStatus.indexOf("12 openat(AT_FDCWD, \"/after\""))

    // 2. Two overlapping unfinished calls across the status open settle at the first clean boundary.
    const overlapping = [
      "12 openat(AT_FDCWD, \"/a\", O_RDONLY <unfinished ...>",
      `9 openat(AT_FDCWD, "${file}.status", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3`,
      "13 newfstatat(AT_FDCWD, \"/b\", <unfinished ...>",
      "12 <... openat resumed>) = -1 ENOENT (No such file or directory)",
      "13 <... newfstatat resumed>0x1, 0) = -1 ENOENT (No such file or directory)",
      "12 openat(AT_FDCWD, \"/after\", O_RDONLY) = 4"
    ].join("\n") + "\n"
    NodeFs.writeFileSync(file, overlapping)
    expect(ObservedReads.stepLength(file)).toBe(overlapping.indexOf("12 openat(AT_FDCWD, \"/after\""))

    // 3. A call that never resumes in the file falls back to the end of the status open line.
    const blocked = [
      "12 openat(AT_FDCWD, \"/tmp/fifo\", O_RDONLY <unfinished ...>",
      `9 openat(AT_FDCWD, "${file}.status", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3`,
      "13 openat(AT_FDCWD, \"/after\", O_RDONLY) = 4"
    ].join("\n") + "\n"
    NodeFs.writeFileSync(file, blocked)
    expect(ObservedReads.stepLength(file)).toBe(blocked.indexOf("13 openat(AT_FDCWD, \"/after\""))
  })

  it("matches escaped non-ASCII status paths, crosses chunk boundaries, and propagates non-ENOENT errors", () => {
    const dir = directory()
    expect(() => ObservedReads.stepLength(dir)).toThrow()
    expect(() => ObservedReads.wholeLength(dir)).toThrow()

    for (const style of ["octal", "hex", "raw"] as const) {
      const file = Path.join(dir, `trace-café-${style}`)
      const status = `${file}.status`
      const escaped = style === "raw"
        ? status
        : Array.from(Buffer.from(status, "utf8"), (byte) =>
          byte >= 0x20 && byte < 0x7f
            ? String.fromCharCode(byte)
            : style === "octal"
            ? `\\${byte.toString(8).padStart(3, "0")}`
            : `\\x${byte.toString(16).padStart(2, "0")}`).join("")
      const prefix = `${"1 read() = 0\n".repeat(5500)}`
      const opened = `9 openat(AT_FDCWD, "${escaped}", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3`
      NodeFs.writeFileSync(file, `${prefix}${opened}\n12 daemon_after() = 0\n`)
      expect(ObservedReads.stepLength(file)).toBe(Buffer.byteLength(`${prefix}${opened}\n`))
      expect(ObservedReads.wholeLength(file)).toBe(Buffer.byteLength(`${prefix}${opened}\n12 daemon_after() = 0\n`))
    }
  })
})

describe("what a program a step left read while the steps after it ran", () => {
  const server = (root: string): ReadonlyArray<string> => [
    "20 +++ smthrs-observe 1 +++",
    `20 openat(AT_FDCWD, "${root}/tool.py", O_RDONLY) = 3`,
    `20 bind(3, {sa_family=AF_INET, sin_port=htons(8767), sin_addr=inet_addr("127.0.0.1")} /* smthrs: tcp */, 16) = 0`,
    "20 +++ complete +++"
  ]

  it("is the paths found, missing and listed after the step's own lines, and the sockets it listens on", () => {
    const root = directory()
    const after = [
      `20 openat(AT_FDCWD, "${root}/tool.py", O_RDONLY) = 3`,
      `20 openat(AT_FDCWD, "${root}/site/x.txt", O_RDONLY) = 4`,
      `20 newfstatat(AT_FDCWD, "${root}/site/gone.txt", 0x1, 0) = -1 ENOENT (No such file or directory)`
    ]
    const served = ObservedReads.servedBy(() => server(root), () => after, root)
    expect([...served.found]).toEqual([[`${root}/tool.py`, 4], [`${root}/site/x.txt`, 5]])
    expect([...served.missing.keys()]).toEqual([`${root}/site/gone.txt`])
    expect([...served.bound]).toEqual(["tcp:inet:8767:127.0.0.1"])
    expect(served.refusals).toEqual([])
    // A step that talks to it on its port reaches its job, not outside the run.
    const asked = ObservedReads.read(
      () => [
        "30 +++ smthrs-observe 1 +++",
        `30 connect(3, {sa_family=AF_INET, sin_port=htons(8767), sin_addr=inet_addr("127.0.0.1")} /* smthrs: tcp */, 16) = 0`,
        `30 openat(AT_FDCWD, "${root}/got.txt", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3`,
        "30 +++ complete +++"
      ],
      root,
      [],
      served.bound
    )
    expect(asked.refusals).toEqual([])
    const alone = ObservedReads.read(() => [
      "30 +++ smthrs-observe 1 +++",
      `30 connect(3, {sa_family=AF_INET, sin_port=htons(8767), sin_addr=inet_addr("127.0.0.1")} /* smthrs: tcp */, 16) = 0`,
      "30 +++ complete +++"
    ], root)
    expect(alone.refusals).toEqual(["it reached a program outside the run on local port 8767"])
    // Joined, the program's reads are the step's, after its own lines: a path the step made stays its own.
    const joined = ObservedReads.withServed(asked, [served])
    expect([...joined.found.keys()]).toEqual([`${root}/tool.py`, `${root}/site/x.txt`])
    // The step's own trace is four lines long.
    expect(joined.found.get(`${root}/site/x.txt`)! > 4).toBe(true)
    expect([...joined.missing.keys()]).toEqual([`${root}/site/gone.txt`])
    expect(joined.refusals).toEqual([])
    // What it did that cannot be recorded is the step's too.
    const unseen = ObservedReads.servedBy(
      () => server(root),
      () => ["20 +++ unrecorded: it read through io_uring +++"],
      root
    )
    expect(unseen.refusals).toEqual(["it read through io_uring"])
    expect(ObservedReads.withServed(asked, [unseen]).refusals).toEqual(["it read through io_uring"])
  })

  it("records the first observation of each path again in a new step", () => {
    const calls = [
      "execve(\"/usr/bin/npm\", [\"npm\", \"ci\"], 0x1) = 0",
      "lstat(\"link\", {st_mode=S_IFLNK}) = 0",
      "stat(\"missing\", 0x1) = -1 ENOENT (No such file)",
      "getdents64(3</w/dir>, 0x1, 64) = 0",
      "openat(AT_FDCWD, \"truncated\", O_WRONLY|O_TRUNC) = 4",
      "symlink(\"target\", \"scratch\") = 0",
      "unlink(\"scratch\") = 0",
      "unlink(\"pidfile\") = 0",
      "utimensat(AT_FDCWD, \"stamp\", NULL, 0) = 0"
    ].map((call) => `20 ${call}`)
    const served = ObservedReads.servedBy(() => calls, () => [...calls, ...calls], "/w")
    const at = (index: number) => calls.length + index + 1
    expect([...served.started]).toEqual([["/usr/bin/npm", at(0)]])
    expect(served.unfollowed?.get("/w/link")).toBe(at(1))
    expect(served.missing.get("/w/missing")).toBe(at(2))
    expect(served.listed.get("/w/dir")).toBe(at(3))
    expect(served.emptied.get("/w/truncated")).toBe(at(4))
    expect(served.required?.get("/w/truncated")).toBe(at(4))
    expect(served.made.get("/w/scratch")).toBe(at(5))
    expect(served.exclusive?.get("/w/scratch")).toBe(at(5))
    expect(served.transientLinks).toEqual(new Set(["/w/scratch"]))
    expect(served.unlinked).toEqual(new Set(["/w/pidfile"]))
    expect(served.meta).toEqual(new Set(["/w/stamp"]))
    expect(served.fetched).toContain("/w/truncated")
  })

  it("keeps the completed observation of a call still pending at the seal", () => {
    const served = ObservedReads.servedBy(
      () => ["20 openat(AT_FDCWD, \"input\", O_RDONLY <unfinished ...>"],
      () => ["20 <... openat resumed>) = 3</w/input>"],
      "/w"
    )
    expect([...served.found]).toEqual([["/w/input", 2]])
    expect(served.refusals).toEqual([])
  })

  it("reads a trace that was not sealed, as strace writes it", () => {
    const root = directory()
    const served = ObservedReads.servedBy(
      () => [`20 openat(AT_FDCWD, "${root}/a", O_RDONLY) = 3`],
      () => [`20 openat(AT_FDCWD, "${root}/b", O_RDONLY) = 3`],
      root
    )
    expect([...served.found.keys()]).toEqual([`${root}/b`])
  })
})

describe("a step that left a program running, as the steps after it read it", () => {
  it("is read from the trace smthrs-observe sealed and the lines it kept after, once it answers", async () => {
    const root = directory()
    const trace = Path.join(root, "trace")
    NodeFs.writeFileSync(trace, "20 +++ smthrs-observe 1 +++\n20 +++ complete +++\n")
    NodeFs.writeFileSync(`${trace}.kept`, `20 openat(AT_FDCWD, "${root}/x", O_RDONLY) = 3\n`)
    const kept = ObservedReads.keptStep("//:serve", "id", root, trace, true)
    expect([...kept.step()]).toEqual(["20 +++ smthrs-observe 1 +++", "20 +++ complete +++"])
    expect([...kept.after()]).toEqual([`20 openat(AT_FDCWD, "${root}/x", O_RDONLY) = 3`])
    // The recorder answers a request once every line it holds is written.
    const answering = setTimeout(() => NodeFs.writeFileSync(`${trace}.answered`, "1\n"), 20)
    expect(await kept.flush()).toBe(true)
    clearTimeout(answering)
    expect(await ObservedReads.askFlush(trace, 30)).toBe(false)
    NodeFs.writeFileSync(`${trace}.answered`, "9223372036854775807\n")
    expect(await ObservedReads.askFlush(trace, 30)).toBe(true)
  })

  it("is read from strace's trace, split where the step's own lines end", async () => {
    const root = directory()
    const trace = Path.join(root, "trace")
    NodeFs.writeFileSync(trace, "1 own\n2 after\n")
    const kept = ObservedReads.keptStep("//:serve", undefined, root, trace, false, 6)
    expect([...kept.step()]).toEqual(["1 own"])
    expect([...kept.after()]).toEqual(["2 after"])
    expect(await kept.flush()).toBe(true)
    const none = ObservedReads.unrecordedStep("//:plain")
    expect([none.id, [...none.step()], [...none.after()], await none.flush()]).toEqual([undefined, [], [], true])
  })

  it("wrote nothing a step after it reads as its, where its reads could not be known", () => {
    expect(ObservedReads.wrote({ refusal: "x" })).toEqual({ made: new Set(), touched: new Set() })
  })
})

describe("a run that asks a server of its own before the server listens", () => {
  it("allows a refused readiness probe and credits its later connection only after a bind", () => {
    const lines = (address: string, bound: boolean): Array<string> => [
      "10 +++ smthrs-observe 1 +++",
      `11 connect(3, ${address}, 16) = -1 ECONNREFUSED (Connection refused)`,
      ...(bound ? [`12 bind(4, ${address}, 16) = 0`] : []),
      `11 connect(5, ${address}, 16) = 0`,
      "10 +++ complete +++"
    ]
    const port = "{sa_family=AF_INET, sin_port=htons(8768), sin_addr=inet_addr(\"127.0.0.1\")} /* smthrs: tcp */"
    const socket = "{sa_family=AF_UNIX, sun_path=\"/tmp/s.sock\"}"
    for (const address of [port, socket]) {
      expect(ObservedReads.read(() => lines(address, true), "/w").refusals).toEqual([])
    }
    expect(ObservedReads.read(() => lines(port, false), "/w").refusals).toEqual([
      "it reached a program outside the run on local port 8768"
    ])
    expect(ObservedReads.read(() => lines(socket, false), "/w").refusals).toEqual([
      "it reached a program outside the run through the socket \"/tmp/s.sock\""
    ])
  })
})
