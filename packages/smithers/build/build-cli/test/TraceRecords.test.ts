// Exercise recorder selection, failure handling and large traces in an independent worker.
import { spawnSync } from "node:child_process"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as Path from "node:path"
import { describe, expect } from "vitest"
import * as ObservedReads from "../src/internal/ObservedReads.ts"
import { ExecutionServices, executionServicesLive } from "../src/internal/PackageRunner.ts"
import * as KernelProbe from "./helpers/KernelProbe.ts"
import { fixture, host, posixIt, tracedIt } from "./helpers/ObservedFixture.ts"

describe("a step that reaches a file by other rules than an open's", () => {
  tracedIt("retries only transient scoped opens without changing the directory or constraints", () => {
    const script = `${KernelProbe.definitions}
import errno

def check(form, error, attempts, recover):
    calls = []
    def simulated(directory, path, scope, flags):
        calls.append((directory, path, scope, flags))
        assert len(calls) <= attempts
        if recover and len(calls) == attempts:
            return 17, 0
        return -1, error

    global openat2, fd_text
    openat2 = simulated
    fd_text = lambda fd: "ok"
    assert resolved(form, "sub/back", base=".")() == recover
    assert len(calls) == attempts and len(set(calls)) == 1
    assert calls[0][2] == RESOLVE[form]

check("in-root", EAGAIN, 2, True)
check("beneath", EAGAIN, 2, True)
check("in-root", EAGAIN, 4, False)
check("in-root", errno.EACCES, 1, False)
check("no-symlinks", EAGAIN, 1, False)
`
    const check = spawnSync("python3", ["-c", script], { encoding: "utf8", timeout: 5000 })
    expect(check.status, check.stderr).toBe(0)
  })

  /** Each recorder this host has: strace, and smthrs-observe where the package holds one that runs here. */
  const recorders = (): ReadonlyArray<readonly [string, ExecutionServices]> => {
    const supervisor = ObservedReads.supervisorPath(process.platform, process.arch, {
      SMTHRS_OBSERVE_WITH: "smthrs-observe"
    })
    return [
      ["strace", { ...executionServicesLive, observer: () => host }],
      ...(supervisor === undefined ? [] : [
        [
          "smthrs-observe",
          { ...executionServicesLive, observer: () => ({ tracer: supervisor, supervisor: true as const }) }
        ] as const
      ])
    ]
  }
  const probe = async (way: string) => {
    // The link to `/sub/y.txt` that `in-root-link` leaves is the step's own, not a file the check declares: a
    // declared link must lead inside the workspace by itself.
    const made = await fixture({ check: `python3 probe.py ${way}`, exclude: ["data/root/abs"] })
    await made.write("probe.py", KernelProbe.program)
    for (const [path, text] of KernelProbe.files) {
      if (!text.startsWith("-> ")) await made.write(path, text)
      else {
        await Fs.mkdir(Path.dirname(Path.join(made.root, path)), { recursive: true })
        await Fs.symlink(text.slice(3), Path.join(made.root, path))
      }
    }
    const change = async (): Promise<void> => {
      const [path, text] = KernelProbe.ways[way]!.change
      if (text === undefined) await Fs.rm(Path.join(made.root, path))
      else await made.write(path, text)
    }
    return { ...made, change }
  }

  // openat2 with RESOLVE_IN_ROOT is how filepath-securejoin and libpathrs (runc, containerd, podman) open a file
  // inside a container's root. smthrs-observe wrote `/x.txt` for data/root's `/x.txt`, the machine's root, and the
  // reader of strace's line did too; a RENAME_EXCHANGE was read as a move, so the name moved onto counted as the
  // run's own. Each step was answered from the cache at the commit that changed what it read.
  tracedIt.each([
    "in-root",
    "in-root-up",
    "in-root-made-link",
    "in-root-link",
    "beneath",
    "no-symlinks",
    "exchange",
    "no-replace"
  ])("%s: is reused while what it read holds, and runs again when that changes", async (way) => {
    for (const [recorder, services] of recorders()) {
      const { change, logs, reasons, root, run } = await probe(way)
      const refused = () => logs.filter((line) => line.includes("not cached"))
      expect([recorder, await run(["check"], services), refused()]).toEqual([recorder, { check: "ran" }, []])
      if (way === "exchange") {
        // RENAME_EXCHANGE modifies data/ya.txt in place without a prior record; the second run measures it before starting.
        expect([recorder, await run(["check"], services)]).toEqual([recorder, { check: "ran" }])
      }
      if (way === "in-root-made-link") {
        expect([recorder, await run(["check"], services)]).toEqual([recorder, { check: "ran" }])
        expect(reasons).toEqual(["data/root/abs changed"])
        await Fs.unlink(Path.join(root, "data/root/abs"))
      }
      expect([recorder, await run(["check"], services)]).toEqual([recorder, { check: "hit" }])
      await change()
      expect([recorder, await run(["check"], services)]).toEqual([recorder, { check: "failed" }])
    }
  }, 120_000)

  tracedIt("stores nothing, and says why, when it swaps two directories", async () => {
    for (const [recorder, services] of recorders()) {
      const { change, logs, run } = await probe("exchange-directories")
      expect([recorder, await run(["check"], services)]).toEqual([recorder, { check: "ran" }])
      expect(logs).toContain(
        `//:check  not cached: ${ObservedReads.cannotFollow("renameat2 with RENAME_EXCHANGE of a directory")}`
      )
      expect([recorder, await run(["check"], services)]).toEqual([recorder, { check: "ran" }])
      await change()
      expect([recorder, await run(["check"], services)]).toEqual([recorder, { check: "failed" }])
    }
  }, 120_000)
})

describe("a host that cannot observe a run", () => {
  posixIt("runs observed targets without caching and says so once", async () => {
    const { logs, run, summaries, write } = await fixture()
    const unobserving: ExecutionServices = {
      ...executionServicesLive,
      observer: () => ({ reason: "strace is not installed" })
    }
    expect(await run(["check", "second"], unobserving)).toEqual({ check: "ran", second: "ran", setup: "ran" })
    expect(logs.filter((line) => line.includes("reads are not observed"))).toEqual([
      "smthrs: reads are not observed on this host: strace is not installed; " +
      "targets that ask for it run without caching"
    ])
    expect(summaries.at(-1)?.recorder).toEqual({ name: "none", why: "strace is not installed" })
    expect(summaries.at(-1)?.notStored).toContainEqual({
      reason: "this host cannot record what it reads: strace is not installed",
      count: 2
    })
    // Re-running without a recorder never reuses a fallback declared-input cache entry.
    expect(await run(["check", "second"], unobserving)).toEqual({ check: "ran", second: "ran", setup: "ran" })
    await write("docs/readme.md", "changed\n")
    expect(await run(["check"], unobserving)).toEqual({ check: "ran" })
  })
})

describe("a tracer that fails", () => {
  posixIt("stores nothing when it leaves no trace", async () => {
    const { logs, run, tracer, traceFiles } = await fixture()
    const silent = await tracer("exec \"$@\"")
    expect(await run(["check"], silent)).toEqual({ check: "ran" })
    expect(logs).toContain("//:check  not cached: its trace is empty")
    expect(await run(["check"], silent)).toEqual({ check: "ran" })
    expect(await traceFiles()).toEqual([])
  })

  posixIt("stores nothing when its trace cannot be read", async () => {
    const { logs, run, tracer, traceFiles } = await fixture()
    const blocking = await tracer("rm -f \"$out\"\nmkdir \"$out\"\nexec \"$@\"")
    expect(await run(["check"], blocking)).toEqual({ check: "ran" })
    expect(logs.some((line) => line.startsWith("//:check  not cached: what it read could not be recorded: "))).toBe(
      true
    )
    expect(await traceFiles()).toEqual([])
  })

  /**
   * A tracer that writes, after the command, a trace of `count` missing paths, each of `parts` names of `digits`
   * digits.
   */
  const flood = (count: number, digits: number, parts = 1): string => {
    const name = Array.from({ length: parts }, () => `%0${digits}d`).join("/")
    const values = Array.from({ length: parts }, () => "i").join(", ")
    return "\"$@\" || exit $?\n" +
      `awk 'BEGIN { for (i = 0; i < ${count}; i++) printf "1 access(\\"/nonexistent-smithers-observed/${name}\\", ` +
      `F_OK) = -1 ENOENT (No such file or directory)\\n", ${values} }' > "$out"`
  }

  // eliza's `turbo run build` reads 168,803 paths. 170,000 paths are over 500,000 members in one JSON value, more
  // than one cache entry holds: the record is kept in the content store and the entry names it.
  posixIt("stores and reuses a run that read 170,000 paths", async () => {
    const { logs, run, tracer } = await fixture()
    const flooding = await tracer(flood(170000, 8))
    expect(await run(["check"], flooding)).toEqual({ check: "ran" })
    expect(logs.filter((line) => line.includes("not cached") || line.includes("could not store"))).toEqual([])
    expect(await run(["check"], flooding)).toEqual({ check: "hit" })
  })

  // The cache's entries carried to another place without the content store beside them, as a workflow that saves
  // only the entries would: the entry is looked up and its record is not there.
  posixIt("runs and says why when its record is not in the content store, then is answered again", async () => {
    const { logs, root, run, tracer } = await fixture()
    const flooding = await tracer(flood(10, 8))
    expect(await run(["check"], flooding)).toEqual({ check: "ran" })
    expect(await run(["check"], flooding)).toEqual({ check: "hit" })
    await Fs.rm(Path.join(root, ".flows", "cas"), { recursive: true })
    expect(await run(["check"], flooding)).toEqual({ check: "ran" })
    expect(logs).toContain(
      "//:check  runs again: its record of what it read is not in the cache's content store, the cas directory beside " +
        "the cache's entries"
    )
    expect(await run(["check"], flooding)).toEqual({ check: "hit" })
  })

  posixIt("stores nothing when the run read more paths than a record holds, and says how many", async () => {
    const { logs, run, tracer } = await fixture()
    const flooding = await tracer(flood(400_001, 1))
    expect(await run(["check"], flooding)).toEqual({ check: "ran" })
    expect(logs).toContain("//:check  not cached: it read 400,001 paths, more than the 400,000 one record holds")
    expect(logs.filter((line) => line.includes("could not store"))).toEqual([])
  })

  posixIt("removes the trace of a run that failed", async () => {
    const { run, tracer, traceFiles, write } = await fixture()
    const leaving = await tracer(": > \"$out\"\nexec \"$@\"")
    await write("input.txt", "fail\n")
    expect(await run(["check"], leaving)).toEqual({ check: "failed" })
    expect(await traceFiles()).toEqual([])
    expect(NodeFs.existsSync("/nonexistent-smithers-observed")).toBe(false)
  })
})
