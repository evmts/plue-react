// Exercise read tracking and invalidation separately from multi-step jobs and recorder failure handling.
import * as ExecSandbox from "@smthrs/targets/ExecSandbox"
import { spawn } from "node:child_process"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as Net from "node:net"
import * as Os from "node:os"
import * as Path from "node:path"
import { describe, expect } from "vitest"
import * as CacheEvidence from "../src/internal/CacheEvidence.ts"
import * as ObservedReads from "../src/internal/ObservedReads.ts"
import { executionServicesLive } from "../src/internal/PackageRunner.ts"
import { fixture, posixIt, temporary, tracedIt, withPath } from "./helpers/ObservedFixture.ts"
import { selfSignalling, signalling, survivedTimer } from "./helpers/SignalStorm.ts"

/**
 * The recorder a build here records with, as a failure memo names it:
 * `smthrs-observe` and its digest where the package holds one that runs
 * here and `SMTHRS_OBSERVE_WITH` does not ask for strace, else strace.
 */
const recorderHere = (): string => {
  const used = ObservedReads.observer({ ...ExecSandbox.host(), supervisor: ObservedReads.supervisorPath() })
  return "supervisor" in used && used.supervisor === true ? ObservedReads.recorder() : "strace"
}

/** Programs outside a run: UDP on a loopback port, a datagram socket path, an abstract name; each answers `ok`. */
const outsideServer = String.raw`
import json, os, select, socket, sys
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
u.bind(("127.0.0.1", 0))
path = os.path.join(sys.argv[1], "outside.sock")
p = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
p.bind(path)
name = "smthrs-outside-%d" % os.getpid()
a = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
a.bind("\0" + name)
print(json.dumps({"port": u.getsockname()[1], "path": path, "name": name}), flush=True)
while True:
    for s in select.select([u, p, a], [], [])[0]:
        data, sender = s.recvfrom(64)
        if sender:
            s.sendto(b"ok", sender)
`

/** A step that sends to {@link outsideServer} one way (`python3 send.py <way>`), and passes on its answer. */
const sender = String.raw`
import ctypes, json, socket, struct, sys
way = sys.argv[1]
outside = json.load(open("outside.json"))
to = ("127.0.0.1", outside["port"])
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.settimeout(10)
if way == "sendto":
    s.sendto(b"q", to)
elif way == "sendmsg":
    s.sendmsg([b"q"], [], 0, to)
elif way == "sendmmsg":
    # A sockaddr_in: the family in the machine's order, the port and the address in the network's.
    address = ctypes.create_string_buffer(struct.pack("=H", socket.AF_INET) + struct.pack("!H4s8x", to[1], socket.inet_aton(to[0])))
    data = ctypes.create_string_buffer(b"q")
    iov = ctypes.create_string_buffer(struct.pack("PN", ctypes.addressof(data), 1))
    header = struct.pack("PI4xPNPNi4xI4x", ctypes.addressof(address), 16, ctypes.addressof(iov), 1, 0, 0, 0, 0)
    vector = ctypes.create_string_buffer(header * 2)
    libc = ctypes.CDLL(None, use_errno=True)
    libc.sendmmsg.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint, ctypes.c_int]
    if libc.sendmmsg(s.fileno(), ctypes.addressof(vector), 2, 0) != 2:
        sys.exit(2)
    s.recv(64)
elif way == "connected":
    s.connect(to)
    s.send(b"q")
elif way in ("path", "abstract"):
    u = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    u.sendto(b"q", outside["path"] if way == "path" else "\0" + outside["name"])
    sys.exit(0)
elif way == "netlink":
    n = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 0)
    # RTM_GETLINK, a dump of the machine's interfaces, to the kernel (pid 0).
    n.sendto(struct.pack("=IHHII", 32, 18, 0x301, 1, 0) + struct.pack("=BxHiII", 0, 0, 0, 0, 0), (0, 0))
    sys.exit(0 if len(n.recv(65536)) > 0 else 1)
sys.exit(0 if s.recv(64) == b"ok" else 1)
`

describe("a plan", () => {
  posixIt("keys an observed test by its declaration, apart from the files it declares", async () => {
    const { node, write } = await fixture()
    const original = await node("check")
    expect(original.refusal).toBeUndefined()
    expect(original.cacheable).toBe(true)
    expect(original.observed?.ignore).toEqual([])
    expect((await node("plain")).observed).toBeUndefined()
    await write("docs/readme.md", "changed\n")
    await write("input.txt", "pass, changed\n")
    const edited = await node("check")
    expect(edited.keyPreview).not.toBe(original.keyPreview)
    expect(edited.observed?.key).toBe(original.observed?.key)
    // Another command is another declaration.
    expect((await node("second")).observed?.key).not.toBe(original.observed?.key)
    // So is another search path: it decides which programs and files a run looks for.
    const elsewhere = await withPath(
      `${process.env["PATH"]}${Path.delimiter}/nonexistent-smithers-observed-bin`,
      () => node("check")
    )
    expect(elsewhere.observed?.key).not.toBe(original.observed?.key)
    // A search path that names a directory of the workspace names the same one in any checkout.
    const one = await fixture()
    const other = await fixture()
    const local = (root: string): string =>
      `${Path.join(root, "node_modules", ".bin")}${Path.delimiter}${process.env["PATH"]}`
    const inOne = await withPath(local(one.root), () => one.node("check"))
    const inOther = await withPath(local(other.root), () => other.node("check"))
    expect(inOne.observed?.key).not.toBe(original.observed?.key)
    expect(inOther.observed?.key).toBe(inOne.observed?.key)
    const ignoring = await fixture({ observe: { ignore: ["volatile.txt"] } })
    const declared = await ignoring.node("check")
    expect(declared.observed?.ignore).toEqual(["volatile.txt"])
    expect(declared.observed?.quiet).toEqual([])
    expect(declared.observed?.key).not.toBe(original.observed?.key)
    expect(original.observed?.quiet).toEqual([])
    const quiet = await (await fixture({ observe: { quiet: ["asks.commit=1"] } })).node("check")
    expect(quiet.observed?.quiet).toEqual(["asks.commit=1"])
    expect(quiet.observed?.ignore).toEqual([])
    expect(quiet.observed?.key).not.toBe(original.observed?.key)
  })
})

describe("an observed test", () => {
  tracedIt("is answered from the cache while everything it read is unchanged", async () => {
    const { logs, run, traceFiles, write } = await fixture()
    expect(await run()).toEqual({ check: "ran" })
    expect(await run()).toEqual({ check: "hit" })
    // A file it declares and never reads does not rerun it.
    await write("docs/readme.md", "changed\n")
    await write("docs/new.md", "new\n")
    expect(await run()).toEqual({ check: "hit" })
    expect(logs.filter((line) => line.includes("runs again"))).toEqual([])
    expect(await traceFiles()).toEqual([])
    // A test that does not ask to be observed is keyed by all it declares.
    expect(await run(["plain"])).toEqual({ plain: "ran" })
    expect(await run(["plain"])).toEqual({ plain: "hit" })
    await write("docs/readme.md", "changed again\n")
    expect(await run(["plain"])).toEqual({ plain: "ran" })
  })

  tracedIt("trusts what an earlier build measured outside the workspace while it is the same file", async () => {
    const { base, reasons, root, run, write } = await fixture()
    expect(await run()).toEqual({ check: "ran" })
    const file = Path.join(root, ".flows", "plan", "observed-digests.json")
    const kept = JSON.parse(await Fs.readFile(file, "utf8")) as {
      readonly digests: Array<[string, string, string]>
    }
    // The program the check runs is kept; nothing of the workspace is.
    const cat = kept.digests.find(([path]) => path.endsWith("/cat"))!
    expect(cat[2]).toMatch(/^f:[0-9a-f]{64}:x$/)
    expect(kept.digests.filter(([path]) => path.startsWith(`${base}/`))).toEqual([])
    // A file the check declares and never reads changed, so its record is held against what it read.
    await write("docs/readme.md", "changed\n")
    expect(await run()).toEqual({ check: "hit" })
    // Told that `cat` held something else, the next build believes it, as it would have measured it again: the
    // file's size, times and inode are the same.
    cat[2] = `f:${"0".repeat(64)}:x`
    await Fs.writeFile(file, JSON.stringify(kept))
    await write("docs/readme.md", "changed again\n")
    expect(await run()).toEqual({ check: "ran" })
    expect(reasons).toEqual([`${cat[0]} changed`])
  })

  posixIt("fails the build, and stores nothing, when smthrs-observe stops before the step ends", async () => {
    const { base, run, write } = await fixture()
    const stopping = Path.join(base, "tools", "smthrs-observe")
    // Stands where smthrs-observe does: runs the command, and writes the first line of a trace and not the last.
    await write(
      stopping,
      "#!/bin/sh\ntrace=$1\nshift 2\necho \"1 +++ smthrs-observe 1 +++\" > \"$trace\"\nexec \"$@\"\n",
      0o755
    )
    const services = {
      ...executionServicesLive,
      observer: () => ({ tracer: stopping, supervisor: true as const }),
      // A full disk has its own diagnosis, covered by RecorderKilled.test.ts.
      diskSpace: async () => ({ free: 10_000_000_000, total: 100_000_000_000 })
    }
    await expect(run(["check"], services)).rejects.toThrow(
      "//:check: smthrs-observe stopped before the step ended, so its run says nothing about the step"
    )
    // Nothing was stored: the step runs, under strace, as if it never had.
    expect(await run()).toEqual({ check: "ran" })
  })

  tracedIt("fails the build when the step kills smthrs-observe", async () => {
    const supervisor = ObservedReads.supervisorPath(process.platform, process.arch, {
      SMTHRS_OBSERVE_WITH: "smthrs-observe"
    })
    if (supervisor === undefined) return
    // The step kills its parent only when that is the recorder: a step whose recorder is already gone is adopted by
    // the nearest subreaper, which can be the session's own service manager.
    const { run } = await fixture({
      check:
        "p=$PPID; c=$(ps -o comm= -p \"$p\"); case \"${c##*/}\" in smthrs-observe) kill -9 \"$p\";; *) echo \"the parent $p is ${c:-gone}, not smthrs-observe: nothing is killed\" >&2; exit 97;; esac; /bin/cat input.txt > /dev/null"
    })
    const services = { ...executionServicesLive, observer: () => ({ tracer: supervisor, supervisor: true as const }) }
    await expect(run(["check"], services)).rejects.toThrow("smthrs-observe stopped before the step ended")
  })

  tracedIt(
    "runs again without the recording a step whose signals come faster than a recorded call completes",
    async () => {
      const supervisor = ObservedReads.supervisorPath(process.platform, process.arch, {
        SMTHRS_OBSERVE_WITH: "smthrs-observe"
      })
      if (supervisor === undefined) return
      // A timer, to a handler, while the program asks for a file: unrecorded, it ends with this timer.
      const timer = survivedTimer()
      const { logs, run, write } = await fixture({
        check: `/usr/bin/python3 storm.py ${timer} input.txt && /bin/cat input.txt > /dev/null`
      })
      await write("storm.py", signalling)
      const services = { ...executionServicesLive, observer: () => ({ tracer: supervisor, supervisor: true as const }) }
      expect(await run(["check"], services)).toEqual({ check: "ran" })
      expect(logs).toContain(
        `//:check  its recording was ended: ${ObservedReads.signalStorm}; it runs again without it`
      )
      expect(logs).toContain(`//:check  not cached: ${ObservedReads.signalStorm}, so it ran without the recording`)
    },
    120_000
  )

  tracedIt(
    "says in one line that a step ran slower recorded when its recording stopped it many times for signals",
    async () => {
      const supervisor = ObservedReads.supervisorPath(process.platform, process.arch, {
        SMTHRS_OBSERVE_WITH: "smthrs-observe"
      })
      if (supervisor === undefined) return
      // 12,000 signals it sends itself: 12,000 stops, each a round trip to the recorder.
      const { logs, run, write } = await fixture({
        check: "/usr/bin/python3 self-signalling.py 12000 && /bin/cat input.txt > /dev/null"
      })
      await write("self-signalling.py", selfSignalling)
      const services = { ...executionServicesLive, observer: () => ({ tracer: supervisor, supervisor: true as const }) }
      expect(await run(["check"], services)).toEqual({ check: "ran" })
      expect(logs.filter((line) => line.includes("for signals"))).toEqual([
        expect.stringMatching(
          /^\/\/:check {2}its recording stopped it [\d,]+ times for signals, so it ran slower than it does unrecorded$/
        )
      ])
      // The run ended recorded, so it is stored as any other.
      expect(await run(["check"], services)).toEqual({ check: "hit" })
    },
    120_000
  )

  // uv fills its cache so: it makes a directory under a temporary name and each directory of the package in it as
  // `pkg/`, with a slash at the end, writes the package's files, moves the directory into place, then reads them.
  // The step made all of it, so none of it is an input. smthrs-observe wrote `mkdir("pkg/")` as failing, the
  // move then did not carry the files, and every uv step ran at every commit: `.../RECORD changed while it ran`.
  tracedIt(
    "is stored when it read a file it made in a directory it named with a slash at the end, then moved",
    async () => {
      const uv = [
        "set -e",
        "python3 -c 'import os; os.mkdir(\"cache\"); os.mkdir(\"cache/archive\"); os.mkdir(\"cache/.tmp\"); os.mkdir(\"cache/.tmp/pkg/\")'",
        "echo one > cache/.tmp/pkg/RECORD",
        "python3 -c 'import os; os.rename(\"cache/.tmp\", \"cache/archive/one\")'",
        "/bin/cat cache/archive/one/pkg/RECORD input.txt > /dev/null"
      ].join("\n")
      const { reasons, run, write } = await fixture({ check: uv })
      expect(await run()).toEqual({ check: "ran" })
      await write("docs/readme.md", "changed\n")
      expect([await run(), reasons]).toEqual([{ check: "hit" }, [undefined]])
    }
  )

  // tokio, and so uv, waits for a child by polling its pidfd and then reaping it without blocking, and panics when
  // it cannot reap it yet. A tracer reaps a traced child that ended before its parent can, so a step running uv
  // failed at random while it was recorded and ran unrecorded for a day. This program fails as tokio does, and waits
  // for its children as tokio does on a kernel without pidfds.
  tracedIt("passes recorded when it waits for its children as tokio does", async () => {
    const reaping = [
      "import errno, os, select, signal, sys",
      "for i in range(1000):",
      "    pid = os.fork()",
      "    if pid == 0:",
      "        signal.signal(signal.SIGUSR1, lambda *a: None)",
      "        os._exit(0)",
      "    try:",
      "        fd = os.pidfd_open(pid)",
      "    except OSError as error:",
      "        if error.errno != errno.ENOSYS: raise",
      "        os.waitpid(pid, 0)",
      "        continue",
      "    poll = select.poll()",
      "    poll.register(fd, select.POLLIN)",
      "    poll.poll()",
      "    if os.waitpid(pid, os.WNOHANG)[0] == 0: sys.exit('pidfd is ready to read, the process should have exited')",
      "    os.close(fd)"
    ].join("\n")
    const { run, write } = await fixture({ check: "/usr/bin/python3 reaping.py && /bin/cat input.txt > /dev/null" })
    await write("reaping.py", `${reaping}\n`)
    expect(await run()).toEqual({ check: "ran" })
    await write("docs/readme.md", "changed\n")
    expect(await run()).toEqual({ check: "hit" })
  }, 120_000)

  // A program of many threads ends while its threads are asking about files: Go's tools do at every exit. The
  // tracer then writes lines for calls it could not follow, each for a thread killed where it stopped. Here a
  // process of twenty-five threads is killed three times. The step still passes, and its result is stored.
  tracedIt("is stored when a program ended while its threads were in the middle of calls", async () => {
    // The process is killed a moment after the last of its threads says it is asking about files.
    const threads = [
      "const { Worker, isMainThread, parentPort } = require(\"node:worker_threads\")",
      "const fs = require(\"node:fs\")",
      "if (isMainThread) {",
      "  let asking = 0",
      "  const started = () => {",
      "    asking += 1",
      "    if (asking === 24) setTimeout(() => process.kill(process.pid, \"SIGKILL\"), 100)",
      "  }",
      "  for (let index = 0; index < 24; index += 1) new Worker(__filename).on(\"message\", started)",
      "} else {",
      "  fs.statSync(\"input.txt\")",
      "  parentPort.postMessage(\"asking\")",
      "  for (;;) fs.statSync(\"input.txt\")",
      "}"
    ].join("\n")
    const { logs, reasons, run, write } = await fixture({
      check: `for round in 1 2 3; do '${process.execPath}' threads.cjs; done; /bin/cat input.txt > /dev/null`
    })
    await write("threads.cjs", threads)
    expect(await run()).toEqual({ check: "ran" })
    expect(logs.filter((line) => line.includes("cannot be read"))).toEqual([])
    // On a failure the build's own lines say why the step ran: why it was not stored, or what changed.
    expect(await run(), logs.join("\n")).toEqual({ check: "hit" })
    await write("docs/readme.md", "changed\n")
    expect(await run(), logs.join("\n")).toEqual({ check: "hit" })
    await write("input.txt", "pass, changed\n")
    expect(await run()).toEqual({ check: "ran" })
    expect(reasons).toEqual(["input.txt changed"])
  }, 120_000)

  // A CI runner's script starts a job by removing the state an earlier run of the job left and making it again.
  // The directory changed while the step ran, and the step is what changed it.
  tracedIt("runs again when it cannot verify a directory it listed before replacing it", async () => {
    const { logs, root, run, write } = await fixture({
      check: ["/bin/rm -rf left", "/bin/mkdir -p left/temp", "/bin/ls left/temp", "/bin/cat input.txt > /dev/null"]
        .join("\n")
    })
    // What the earlier run left: a directory with an empty one in it.
    await Fs.mkdir(Path.join(root, "left", "temp"), { recursive: true })
    expect(await run()).toEqual({ check: "ran" })
    expect(logs.filter((line) => line.includes("changed while it ran"))).toEqual([])
    expect(await run(), logs.join("\n")).toEqual({ check: "ran" })
    expect(logs).toContain("//:check  runs again: left changed")
  })

  tracedIt("reuses an empty directory it removed from an earlier run and recreated", async () => {
    const { logs, root, run, write } = await fixture({
      check: ["set -e", "/bin/rmdir left", "/bin/mkdir left", "/bin/ls left", "/bin/cat input.txt > /dev/null"].join(
        "\n"
      )
    })
    await Fs.mkdir(Path.join(root, "left"))
    expect(await run()).toEqual({ check: "ran" })
    expect(await run(), logs.join("\n")).toEqual({ check: "hit" })
    await write("input.txt", "pass, changed\n")
    expect(await run()).toEqual({ check: "ran" })
    expect(logs).toContain("//:check  runs again: input.txt changed")
    await write("left/regular.txt", "prevents rmdir\n")
    expect(await run()).toEqual({ check: "failed" })
    expect(logs).toContain("//:check  runs again: left gained or lost an entry")
  })

  tracedIt("is answered from the cache after a step it depends on ran again", async () => {
    const { run, write } = await fixture()
    expect(await run(["second"])).toEqual({ setup: "ran", second: "ran" })
    await write("docs/readme.md", "changed\n")
    expect(await run(["second"])).toEqual({ setup: "ran", second: "hit" })
    await write("input.txt", "pass, changed\n")
    expect(await run(["second"])).toEqual({ setup: "ran", second: "ran" })
  })

  tracedIt("runs again when a file it read changes", async () => {
    const { logs, reasons, run, write } = await fixture()
    expect(await run()).toEqual({ check: "ran" })
    // A first run has no stored result to say anything about.
    expect(reasons).toEqual([undefined])
    await write("tests/a.test", "changed\n")
    expect(await run()).toEqual({ check: "ran" })
    expect(logs).toContain("//:check  runs again: tests/a.test changed")
    // The run's record says so too, on the target's row.
    expect(reasons).toEqual(["tests/a.test changed"])
    expect(await run()).toEqual({ check: "hit" })
    expect(reasons).toEqual([undefined])
    // Both states now have a record, so going back is answered too.
    await write("tests/a.test", "a\n")
    expect(await run()).toEqual({ check: "hit" })
  })

  tracedIt("runs again when a directory it listed gains a file", async () => {
    const { logs, run, write } = await fixture()
    expect(await run()).toEqual({ check: "ran" })
    await write("tests/b.test", "b\n")
    expect(await run()).toEqual({ check: "ran" })
    expect(logs).toContain("//:check  runs again: tests gained or lost an entry")
    expect(await run()).toEqual({ check: "hit" })
  })

  tracedIt("runs again when a path it found missing now exists", async () => {
    const { logs, run, write } = await fixture()
    expect(await run()).toEqual({ check: "ran" })
    await write("optional.cfg", "now here\n")
    expect(await run()).toEqual({ check: "ran" })
    expect(logs).toContain("//:check  runs again: optional.cfg now exists")
    expect(await run()).toEqual({ check: "hit" })
  })

  tracedIt("fails when its command fails, and stores nothing", async () => {
    const { attempts, logs, reasons, run, write } = await fixture()
    expect(await run()).toEqual({ check: "ran" })
    await write("input.txt", "fail\n")
    expect(await run()).toEqual({ check: "failed" })
    // A failure after a change names the change.
    expect(reasons).toEqual(["input.txt changed"])
    expect(logs).toContain("//:check  failed while its reads were recorded; it runs again without the recording")
    expect(await attempts()).toEqual([])
    // The passing run's record still answers once the file is as that run read it.
    await write("input.txt", "pass\n")
    expect(await run()).toEqual({ check: "hit" })
  })

  tracedIt("leaves out the paths its declaration ignores", async () => {
    const reading = "/bin/cat input.txt volatile.txt > /dev/null"
    const ignoring = await fixture({ check: reading, observe: { ignore: ["volatile.txt"] } })
    expect(await ignoring.run()).toEqual({ check: "ran" })
    await ignoring.write("volatile.txt", "2\n")
    expect(await ignoring.run()).toEqual({ check: "hit" })
    const strict = await fixture({ check: reading })
    expect(await strict.run()).toEqual({ check: "ran" })
    await strict.write("volatile.txt", "2\n")
    expect(await strict.run()).toEqual({ check: "ran" })
  })

  tracedIt("leaves out what a program it starts with a quiet word reads", async () => {
    // The command asks a program marked by the word for a value, as a CI runner's text asks git for the commit.
    const asking = "/bin/sh -c '/bin/cat volatile.txt > /dev/null' asks.commit=1; /bin/cat input.txt > /dev/null"
    const quiet = await fixture({ check: asking, observe: { quiet: ["asks.commit=1"] } })
    expect(await quiet.run()).toEqual({ check: "ran" })
    await quiet.write("volatile.txt", "2\n")
    expect(await quiet.run()).toEqual({ check: "hit" })
    await quiet.write("input.txt", "pass, changed\n")
    expect(await quiet.run()).toEqual({ check: "ran" })
    const loud = await fixture({ check: asking })
    expect(await loud.run()).toEqual({ check: "ran" })
    await loud.write("volatile.txt", "2\n")
    expect(await loud.run()).toEqual({ check: "ran" })
  })

  tracedIt("is not traced for a day once it passed only untraced", async () => {
    // The command refuses to run while it is recorded (traced, or under a filter of its calls), as a debugger or a
    // privileged program does.
    const refusing = "if /bin/grep -q -e '^TracerPid:[[:space:]]*[1-9]' -e '^Seccomp_filters:[[:space:]]*[1-9]' " +
      "/proc/self/status; then exit 1; fi\n" +
      "/bin/cat input.txt > /dev/null"
    const { attempts, logs, run, write } = await fixture({ check: refusing })
    expect(await run()).toEqual({ check: "ran" })
    expect(
      logs.some((line) =>
        line.startsWith(
          "//:check  not cached: it passed, but failed while its reads were recorded; the failed run's output is in .flows/evidence/"
        )
      )
    ).toBe(true)
    const remembered = await attempts()
    expect(remembered.map((attempt) => attempt.label)).toEqual(["//:check"])
    // It names the build and the recorder the run failed under.
    expect(remembered[0]).toMatchObject({ build: expect.stringMatching(/./), recorder: recorderHere() })
    // The next runs stay unstored during cooldown rather than falling back to declared-input caching.
    expect(await run()).toEqual({ check: "ran" })
    expect(logs.some((line) => line.startsWith("//:check  its reads are not recorded: it passed, but failed while")))
      .toBe(true)
    expect(logs).toContainEqual(expect.stringContaining(
      "they are recorded again a day after that run, or by another build of Smithers build or another recorder."
    ))
    expect(await run()).toEqual({ check: "ran" })
    await write("docs/readme.md", "changed\n")
    expect(await run()).toEqual({ check: "ran" })
  })

  // A recorder fixed by an upgrade, and a build fixed by one, still waited a day.
  tracedIt("records again once under another build or another recorder, and not again under the same", async () => {
    const refusing = "if /bin/grep -q -e '^TracerPid:[[:space:]]*[1-9]' -e '^Seccomp_filters:[[:space:]]*[1-9]' " +
      "/proc/self/status; then exit 1; fi\n" +
      "/bin/cat input.txt > /dev/null"
    const { attempts, logs, root, run, write } = await fixture({ check: refusing })
    const failedRecorded = "//:check  failed while its reads were recorded; it runs again without the recording"
    expect(await run()).toEqual({ check: "ran" })
    const [first] = await attempts()
    const recorder = recorderHere()
    expect(first).toMatchObject({ recorder })
    const evidence = Path.join(root, ".flows", "evidence")
    const [name] = await Fs.readdir(evidence)
    for (
      const other of [
        { ...first, build: "another build" },
        { ...first, recorder: recorder === "strace" ? "smthrs-observe:another" : "strace" },
        { ...first, build: undefined, recorder: undefined }
      ]
    ) {
      await Fs.writeFile(Path.join(evidence, name!), JSON.stringify(other))
      // A change the declared inputs see, so the run is not answered by its plain result.
      await write("input.txt", `pass ${logs.length}\n`)
      const before = logs.length
      expect(await run()).toEqual({ check: "ran" })
      expect(logs.slice(before)).toContain(failedRecorded)
      expect((await attempts())[0]).toMatchObject({ build: first!.build, recorder })
    }
    await write("input.txt", "pass again\n")
    const before = logs.length
    expect(await run()).toEqual({ check: "ran" })
    expect(logs.slice(before)).not.toContain(failedRecorded)
  })

  tracedIt("gives its command the signals a plain run has", async () => {
    // A command that passes only when no signal is ignored, as none is when nothing traces it.
    const unignored = "/bin/grep -q '^SigIgn:[[:space:]]*0000000000000000$' /proc/self/status\n" +
      "/bin/cat input.txt > /dev/null"
    const { logs, run } = await fixture({ check: unignored })
    expect(await run()).toEqual({ check: "ran" })
    expect(logs.filter((line) => line.includes("failed while its reads were recorded"))).toEqual([])
    expect(await run()).toEqual({ check: "hit" })
  })

  tracedIt("remembers an absent file between runs of a nonexclusive creator", async () => {
    const { root, run, write } = await fixture({ check: "/usr/bin/python3 -I -B create.py" })
    await write(
      "create.py",
      "import os, sys\nfd = os.open('out', os.O_WRONLY | os.O_CREAT)\n" +
        "if os.fstat(fd).st_size: sys.exit(1)\nos.write(fd, b'content')\n"
    )
    // A first trace alone cannot prove the file was absent. The next build measures it before running.
    expect(await run()).toEqual({ check: "ran" })
    await Fs.unlink(Path.join(root, "out"))
    expect(await run()).toEqual({ check: "ran" })
    await Fs.unlink(Path.join(root, "out"))
    expect(await run()).toEqual({ check: "hit" })
    // Supplying even the exact bytes the run wrote must change the answer.
    await write("out", "content")
    expect(await run()).toEqual({ check: "failed" })
  })

  tracedIt("checks a nonexclusive creator that seeks to the end without looking up the path again", async () => {
    const { root, run, write } = await fixture({ check: "/usr/bin/python3 -I -B seek.py" })
    await write(
      "seek.py",
      "import os, sys\nfd = os.open('out', os.O_WRONLY | os.O_CREAT)\n" +
        "if os.lseek(fd, 0, os.SEEK_END): sys.exit(1)\nos.write(fd, b'content')\n"
    )
    expect(await run()).toEqual({ check: "ran" })
    await Fs.unlink(Path.join(root, "out"))
    expect(await run()).toEqual({ check: "ran" })
    await Fs.unlink(Path.join(root, "out"))
    expect(await run()).toEqual({ check: "hit" })
    await write("out", "content")
    expect(await run()).toEqual({ check: "failed" })
    await write("out", "different")
    expect(await run()).toEqual({ check: "failed" })
  })

  tracedIt("is reused after a run that changed the mode and the time of a file it read", async () => {
    const marking = "/bin/chmod +x input.txt\n/usr/bin/touch input.txt\n/bin/cat input.txt > /dev/null"
    const { logs, run } = await fixture({ check: marking })
    expect(await run()).toEqual({ check: "ran" })
    expect(logs.filter((line) => line.includes("not cached"))).toEqual([])
    // The first run changed input.txt in place without a prior record; the second measures it before starting.
    expect(await run()).toEqual({ check: "ran" })
    expect(await run()).toEqual({ check: "hit" })
  })

  tracedIt("is reused after a run that filled a directory, moved it into place and read it there", async () => {
    // What `uv`, `go mod download` and `pnpm` do with their caches.
    const staging = [
      "/bin/mkdir -p stage/pkg",
      "/bin/cat input.txt > stage/pkg/RECORD",
      "/bin/mv stage unpacked",
      "/bin/cat unpacked/pkg/RECORD > /dev/null"
    ].join("\n")
    const { logs, root, run, write } = await fixture({ check: staging })
    expect(await run()).toEqual({ check: "ran" })
    expect(logs.filter((line) => line.includes("not cached"))).toEqual([])
    expect(await run()).toEqual({ check: "hit" })
    // What it moved into place is its own product: a fresh checkout without it is answered too.
    await Fs.rm(Path.join(root, "unpacked"), { recursive: true })
    expect(await run()).toEqual({ check: "hit" })
    await write("input.txt", "pass, changed\n")
    expect(await run()).toEqual({ check: "ran" })
  })

  tracedIt("is reused when it finds a file it rewrites as an earlier run found it", async () => {
    // What mypy does with `.mypy_cache/cache.db`, which a cache step puts back from one entry at every commit:
    // reads it and writes it again. `scratch` is a file it makes when it is missing.
    const rewriting = [
      "/bin/cat input.txt > /dev/null",
      "/bin/mkdir -p cache",
      "if [ -f cache/db ]; then /bin/cat cache/db > /dev/null; fi",
      "/bin/date +%s%N >> cache/db",
      "if [ ! -f scratch ]; then echo made > scratch; fi",
      "if [ ! -f ../outside/scratch ]; then echo made > ../outside/scratch; fi"
    ].join("\n")
    const { root, run, write, reasons } = await fixture({ check: rewriting })
    // `scratch` and the file outside the workspace are gone again before each run.
    const putBack = async (): Promise<void> => {
      await write("cache/db", "the entry\n")
      await Fs.rm(Path.join(root, "scratch"), { force: true })
      await Fs.rm(Path.join(root, "..", "outside", "scratch"), { force: true })
    }
    await Fs.mkdir(Path.join(root, "..", "outside"))
    await putBack()
    expect(await run()).toEqual({ check: "ran" })
    await putBack()
    await write("input.txt", "pass, changed\n")
    expect(await run()).toEqual({ check: "ran" })
    // As the cache step puts it back again: what the run read is what the earlier run read.
    await putBack()
    expect(await run()).toEqual({ check: "hit" })
    // Another entry is another input.
    await write("cache/db", "another entry\n")
    expect(await run()).toEqual({ check: "ran" })
    expect(reasons).toEqual(["cache/db changed"])
  })

  tracedIt("does not reuse a step that rewrote a file it read when a later run holds what it left (u2)", async () => {
    const rewrite = [
      "read -r line < data.txt",
      "printf 'xx\\n' > data.txt",
      "[ \"$line\" = ok ]"
    ].join("\n")
    const { run, write } = await fixture({ check: rewrite })
    await write("data.txt", "ok\n")
    expect(await run()).toEqual({ check: "ran" })
    // data.txt now holds `xx` (what the step left): reusing it would be a stale pass.
    expect(await run()).toEqual({ check: "failed" })
    // Putting `ok` back lets the second successful run measure what it found; the next run with `ok` hits.
    await write("data.txt", "ok\n")
    expect(await run()).toEqual({ check: "ran" })
    await write("data.txt", "ok\n")
    expect(await run()).toEqual({ check: "hit" })
    // Still fails when a later commit holds `xx`.
    await write("data.txt", "xx\n")
    expect(await run()).toEqual({ check: "failed" })
  })

  tracedIt("runs again when a directory a step only stated gains or loses a subdirectory (u3)", async () => {
    const checkNlink = "python3 -c 'import os, sys; sys.exit(0 if os.stat(\"nl\").st_nlink == 3 else 1)'"
    const { reasons, root, run } = await fixture({ check: checkNlink })
    await Fs.mkdir(Path.join(root, "nl", "s1"), { recursive: true })
    expect(await run()).toEqual({ check: "ran" })
    expect(await run()).toEqual({ check: "hit" })
    await Fs.mkdir(Path.join(root, "nl", "s2"))
    expect(await run()).toEqual({ check: "failed" })
    expect(reasons).toEqual(["nl gained or lost a subdirectory"])
  })

  tracedIt("ends when its command ends, and stops a process the command left running", async () => {
    const leaving = "sleep 600 > /dev/null 2>&1 &\necho $! > left.pid\n/bin/cat input.txt > /dev/null"
    const { root, run, traceFiles } = await fixture({ check: leaving })
    const started = Date.now()
    expect(await run()).toEqual({ check: "ran" })
    expect(Date.now() - started).toBeLessThan(110_000)
    const left = Number(await Fs.readFile(Path.join(root, "left.pid"), "utf8"))
    expect(() => process.kill(left, 0)).toThrow()
    expect(await traceFiles()).toEqual([])
    expect(await run()).toEqual({ check: "hit" })
  })

  tracedIt("is traced again when the failed attempt could not be remembered", async () => {
    const refusing = "if /bin/grep -q -e '^TracerPid:[[:space:]]*[1-9]' -e '^Seccomp_filters:[[:space:]]*[1-9]' " +
      "/proc/self/status; then exit 1; fi"
    const { logs, root, run, write } = await fixture({ check: refusing })
    // The place attempts are remembered is taken by a file.
    await write(Path.join(root, ".flows", "evidence"), "in the way\n")
    expect(await run()).toEqual({ check: "ran" })
    expect(await run()).toEqual({ check: "ran" })
    expect(logs.filter((line) => line.includes("failed while its reads were recorded; it runs again")).length).toBe(2)
  })

  tracedIt("stores nothing for a run that reached a program outside it", async () => {
    const server = Net.createServer((socket) => socket.end())
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const port = (server.address() as Net.AddressInfo).port
      const connecting =
        `${process.execPath} -e "require('net').connect(${port}, '127.0.0.1').on('connect', function () { this.end() })"`
      const { logs, run } = await fixture({ check: connecting })
      expect(await run()).toEqual({ check: "ran" })
      expect(logs).toContain(`//:check  not cached: it reached a program outside the run on local port ${port}`)
      expect(await run()).toEqual({ check: "ran" })
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  // Linux connects the unspecified address, `::` or `0.0.0.0`, to this machine itself (measured on nyc-01: both reach
  // a server listening on `::`). A run that reaches its own server there reached nothing outside it.
  tracedIt("is stored when it reaches its own dual-stack server through wildcard and loopback addresses", async () => {
    const serving = `${process.execPath} -e "` +
      "const net = require('net'); const server = net.createServer((s) => s.end('ok')).listen(0, '::', async () => {" +
      " const port = server.address().port;" +
      " for (const host of ['::', '::1', '0.0.0.0', '127.0.0.1']) await new Promise((done, fail) => net.connect(port, host)" +
      ".on('data', done).on('error', fail));" +
      " server.close() })" +
      `"`
    const { run } = await fixture({ check: serving })
    expect(await run()).toEqual({ check: "ran" })
    expect(await run()).toEqual({ check: "hit" })
  })

  tracedIt("stores nothing for a run that reached a program outside it on ::", async () => {
    const server = Net.createServer((socket) => socket.end())
    await new Promise<void>((resolve) => server.listen(0, "::", resolve))
    try {
      const port = (server.address() as Net.AddressInfo).port
      const connecting =
        `${process.execPath} -e "require('net').connect(${port}, '::').on('connect', function () { this.end() })"`
      const { logs, run } = await fixture({ check: connecting })
      expect(await run()).toEqual({ check: "ran" })
      expect(logs).toContain(`//:check  not cached: it reached a program outside the run on local port ${port}`)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  tracedIt("stores nothing for a run that sent to a program outside it, by any call that sends", async () => {
    // Programs outside the run, as a server on the machine is: UDP on a loopback port, a datagram socket path, and
    // an abstract name. Each answers `ok`.
    const where = await Fs.realpath(await Fs.mkdtemp(Path.join(Os.tmpdir(), "smithers-outside-")))
    temporary.push(where)
    const server = spawn("python3", ["-c", outsideServer, where], { stdio: ["ignore", "pipe", "inherit"] })
    try {
      const outside = JSON.parse(
        await new Promise<string>((resolve) => server.stdout.once("data", (data) => resolve(String(data))))
      ) as { readonly port: number; readonly path: string; readonly name: string }
      const local = `it reached a program outside the run on local port ${outside.port}`
      const ways: ReadonlyArray<readonly [string, string]> = [
        ["sendto", local],
        ["sendmsg", local],
        ["sendmmsg", local],
        // A connected datagram socket: its connect is what the run reached.
        ["connected", local],
        ["path", `it reached a program outside the run through the socket "${outside.path}"`],
        ["abstract", `it reached a program outside the run through the socket @"${outside.name}"`]
      ]
      for (const [way, reason] of ways) {
        const { logs, run, write } = await fixture({ check: `python3 send.py ${way}` })
        await write("send.py", sender)
        await write("outside.json", JSON.stringify(outside))
        expect([way, await run()]).toEqual([way, { check: "ran" }])
        expect([way, logs]).toEqual([way, expect.arrayContaining([`//:check  not cached: ${reason}`])])
      }
      // The kernel's own netlink end answers with the machine's state, as /proc does: the run is stored.
      const kernel = await fixture({ check: "python3 send.py netlink" })
      await kernel.write("send.py", sender)
      await kernel.write("outside.json", JSON.stringify(outside))
      expect(await kernel.run()).toEqual({ check: "ran" })
      expect(await kernel.run()).toEqual({ check: "hit" })
    } finally {
      server.kill()
    }
  })

  tracedIt("gives no run an io_uring, and a step that needs one takes its plain run's verdict", async () => {
    // The kernel takes a ring's requests from memory the step can change after any recorder read it: no run has one.
    const needing = "python3 -c 'import ctypes, sys; libc = ctypes.CDLL(None, use_errno=True); " +
      "sys.exit(0 if libc.syscall(425, 4, ctypes.create_string_buffer(120)) >= 0 else 1)'"
    const { logs, run, summaries } = await fixture({ check: needing })
    expect(await run()).toEqual({ check: "ran" })
    // It fails recorded, passes plain, and the plain run is the verdict: nothing is stored, and the line names why.
    expect(logs).toContain(
      "//:check  failed while its reads were recorded, where it asked for io_uring, which a recorded step does not " +
        "get; it runs again without the recording"
    )
    expect(summaries[0]!.results[0]!.notStored).toBe(
      "it passed, but failed while its reads were recorded, where it asked for io_uring, which a recorded step does " +
        "not get"
    )
    expect(await run()).toEqual({ check: "ran" })
    expect(summaries[1]!.results[0]!.status).toBe("ran")
    // node's libuv sets up rings at every start, and runs on without them: its step is stored.
    const node = await fixture({ check: `${process.execPath} -e "require('fs').readFileSync('input.txt')"` })
    expect(await node.run()).toEqual({ check: "ran" })
    expect(node.summaries[0]!.results[0]!.notStored).toBeUndefined()
    expect(await node.run()).toEqual({ check: "hit" })
  })

  tracedIt("stores nothing for a run whose connection ended before the recorder looked at it", async () => {
    // A server outside the run that ends each connection at once. The step stays out of the kernel, where the recorder
    // could ask its socket, until the connection is over both ways, and asks next with a lookup.
    const server = Net.createServer((socket) => socket.end())
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const port = (server.address() as Net.AddressInfo).port
      const connecting = "python3 -c 'import os, socket, time\n" +
        "def spin():\n    end = time.perf_counter() + 0.3\n    while time.perf_counter() < end: pass\n" +
        `s = socket.socket(); s.connect(("127.0.0.1", ${port})); spin(); s.shutdown(socket.SHUT_RDWR); s.close()\n` +
        "spin(); os.stat(\"input.txt\")'"
      const { logs, run } = await fixture({ check: connecting })
      expect(await run()).toEqual({ check: "ran" })
      expect(logs).toContain(`//:check  not cached: it reached a program outside the run on local port ${port}`)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  tracedIt("runs without the recording for a day after a run that reached outside it", async () => {
    const server = Net.createServer((socket) => socket.end())
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const port = (server.address() as Net.AddressInfo).port
      const connecting =
        `${process.execPath} -e "require('net').connect(${port}, '127.0.0.1').on('connect', function () { this.end() })"\n` +
        "case \"$(/bin/cat input.txt)\" in *fail*) exit 1 ;; esac"
      const { base, logs, root, run, tracer, write } = await fixture({ check: connecting })
      const reason = `it reached a program outside the run on local port ${port}`
      expect(await run()).toEqual({ check: "ran" })
      const evidence = Path.join(root, ".flows", "evidence")
      const [name] = (await Fs.readdir(evidence)).filter((entry) => entry.endsWith(".outside.json"))
      const file = Path.join(evidence, name!)
      const remembered = JSON.parse(await Fs.readFile(file, "utf8")) as { readonly at: number }
      expect(remembered).toEqual({
        format: "smthrs-reached-outside/1",
        at: expect.any(Number),
        label: "//:check",
        reason
      })
      // A tracer that says when it is started: the next run starts none, and stores nothing as before.
      const marker = Path.join(base, "traced")
      const telling = await tracer(`: > ${marker}\n"$@"`)
      expect(await run(["check"], telling)).toEqual({ check: "ran" })
      expect(NodeFs.existsSync(marker)).toBe(false)
      expect(logs).toContain(
        `//:check  not cached: ${reason}, when its reads were last recorded; they are recorded again a day after that run`
      )
      // The run is the verdict, recorded or not.
      await write("input.txt", "fail\n")
      expect(await run(["check"], telling)).toEqual({ check: "failed" })
      expect(NodeFs.existsSync(marker)).toBe(false)
      await write("input.txt", "pass\n")
      // A day after the recorded run its reads are recorded again.
      await Fs.writeFile(file, JSON.stringify({ ...remembered, at: remembered.at - CacheEvidence.attemptMemoryMs }))
      expect(await run(["check"], telling)).toEqual({ check: "ran" })
      expect(NodeFs.existsSync(marker)).toBe(true)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  tracedIt("records a run that reached outside it again when that could not be remembered", async () => {
    const server = Net.createServer((socket) => socket.end())
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const port = (server.address() as Net.AddressInfo).port
      const connecting =
        `${process.execPath} -e "require('net').connect(${port}, '127.0.0.1').on('connect', function () { this.end() })"`
      const { logs, root, run, write } = await fixture({ check: connecting })
      // The place it is remembered is taken by a file.
      await write(Path.join(root, ".flows", "evidence"), "in the way\n")
      expect(await run()).toEqual({ check: "ran" })
      expect(await run()).toEqual({ check: "ran" })
      const line = `//:check  not cached: it reached a program outside the run on local port ${port}`
      expect(logs.filter((entry) => entry === line).length).toBe(2)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  tracedIt("names the run of a step it does not record", async () => {
    const { run, summaries } = await fixture()
    // A test run with no recording, and a build that is never stored, as a job's cache step is.
    expect(await run(["plain", "setup"])).toEqual({ plain: "ran", setup: "ran" })
    for (const result of summaries[0]!.results) {
      expect(Object.keys(result.parts?.ms ?? {}), result.label).toEqual(["step"])
      expect(result.parts!.ms["step"]!, result.label).toBeGreaterThan(0)
      // The step is the target's time: nothing of it is left unnamed but the scheduling around it.
      expect(result.parts!.ms["step"]!, result.label).toBeLessThanOrEqual(result.durationMs + 1)
    }
  })

  tracedIt("says what each part of its run took", async () => {
    const { run, summaries, write } = await fixture()
    expect(await run()).toEqual({ check: "ran" })
    const first = summaries[0]!
    const ran = first.results[0]!.parts!
    // The command, reading what it read and storing the record are timed; so is the look at the records before.
    expect(Object.keys(ran.ms).sort()).toEqual(["check", "keep", "reads", "step", "store"])
    for (const ms of Object.values(ran.ms)) expect(ms).toBeGreaterThanOrEqual(0)
    expect(ran.ms["step"]).toBeGreaterThan(0)
    expect(ran.ms["reads"]).toBeGreaterThan(0)
    // The parts are within the target's own time.
    expect(Object.values(ran.ms).reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(first.results[0]!.durationMs + 1)
    // Linux says what the command's processes used.
    expect(ran.cpuMs?.["step"]).toBeGreaterThan(0)
    expect(Object.keys(first.parts!.ms)).toContain("answer")
    // A run answered from its record ran no command and read no trace.
    expect(await run()).toEqual({ check: "hit" })
    expect(summaries[1]!.results[0]!.parts).toBeUndefined()
    expect(Object.keys(summaries[1]!.parts!.ms)).toContain("answer")
    // One that has to run again says what holding its record against the files took.
    await write("input.txt", "pass, changed\n")
    expect(await run()).toEqual({ check: "ran" })
    expect(summaries[2]!.results[0]!.parts!.ms["check"]).toBeGreaterThanOrEqual(0)
  })
})
