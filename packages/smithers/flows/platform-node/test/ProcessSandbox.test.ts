/**
 * The sandbox contract, platform by platform.
 *
 * Fake hosts check Linux argv on macOS and seatbelt profiles on Linux. A
 * native enforcement probe verifies credential denial and explicit grants
 * using only synthetic files; broader end-to-end suites live in @smthrs/build-cli.
 */
import NodeChildProcess, { spawnSync } from "node:child_process"
import NodeFs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import * as NodeOs from "node:os"
import * as NodePath from "node:path"
import { describe, expect, it, vi } from "vitest"
import * as ProcessSandbox from "../src/ProcessSandbox.ts"

const fixtureDirectory = () => {
  const directory = process.env.SMITHERS_TEST_SCRATCH ?? NodeOs.tmpdir()
  NodeFs.mkdirSync(directory, { recursive: true })
  return directory
}

const root = "/work/ws"

const writeFixture = () => {
  const base = NodeFs.realpathSync(NodeFs.mkdtempSync(NodePath.join(fixtureDirectory(), "smthrs-write-grants-")))
  const workspaceRoot = NodePath.join(base, "workspace")
  const outside = NodePath.join(base, "outside")
  NodeFs.mkdirSync(workspaceRoot)
  NodeFs.mkdirSync(outside)
  const facts: ProcessSandbox.Host = {
    ...ProcessSandbox.host(),
    platform: "linux",
    executable: (name) => `/usr/bin/${name}`
  }
  const plan = (writes: ReadonlyArray<string>, writeFiles: ReadonlyArray<string> = []) =>
    ProcessSandbox.plan(
      { network: "none", reads: [], writes, writeFiles },
      { workspaceRoot, cwd: workspaceRoot, tmp: NodePath.join(workspaceRoot, ".tmp") },
      facts
    )
  return { base, workspaceRoot, outside, plan, facts }
}

describe("write grant symlink confinement", () => {
  it.each(
    [
      ["external directory", "out", false],
      ["missing directory below an external link", "out/missing/deep", false],
      ["existing directory below a linked ancestor", "out/existing", false],
      ["missing file below a linked ancestor", "out/missing/result.txt", true],
      ["linked file", "out/result.txt", true]
    ] as const
  )("refuses a write through an %s", (_, output, file) => {
    const { base, workspaceRoot, outside, plan } = writeFixture()
    try {
      NodeFs.mkdirSync(NodePath.join(outside, "existing"))
      NodeFs.writeFileSync(NodePath.join(outside, "result.txt"), "private")
      NodeFs.symlinkSync(outside, NodePath.join(workspaceRoot, "out"), "dir")
      const result = file ? plan([], [output]) : plan([output])
      // Port of security/1: refusing the plan prevents its grant becoming a
      // writable Docker or bubblewrap bind source outside the workspace.
      expect(ProcessSandbox.isUnenforceable(result)).toBe(true)
      expect(NodeFs.existsSync(NodePath.join(outside, "missing"))).toBe(false)
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })

  it.each(["internal", "dangling", "loop"] as const)("refuses a %s symlink component", (kind) => {
    const { base, workspaceRoot, outside, plan } = writeFixture()
    try {
      const out = NodePath.join(workspaceRoot, "out")
      const target = kind === "internal" ? workspaceRoot : kind === "loop" ? out : NodePath.join(outside, "missing")
      NodeFs.symlinkSync(target, out, "dir")
      expect(ProcessSandbox.isUnenforceable(plan(["out/deep"]))).toBe(true)
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })

  it.each([false, true])("checks a linked file before widening to its parent (writeFiles=%s)", (file) => {
    const { base, workspaceRoot, outside, plan } = writeFixture()
    try {
      const target = NodePath.join(outside, "result.txt")
      NodeFs.writeFileSync(target, "private")
      NodeFs.symlinkSync(target, NodePath.join(workspaceRoot, "result.txt"))
      expect(ProcessSandbox.isUnenforceable(file ? plan([], ["result.txt"]) : plan(["result.txt"]))).toBe(true)
      expect(NodeFs.readFileSync(target, "utf8")).toBe("private")
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })

  it("refuses unresolved existing write components and unavailable workspace roots", () => {
    const { base, workspaceRoot, facts } = writeFixture()
    try {
      NodeFs.mkdirSync(NodePath.join(workspaceRoot, "out"))
      for (
        const realpath of [() => undefined, () => {
          throw new Error("unreadable")
        }, (path: string) => path === workspaceRoot ? workspaceRoot : undefined]
      ) {
        expect(ProcessSandbox.isUnenforceable(ProcessSandbox.plan(
          { network: "none", reads: [], writes: ["out"] },
          { workspaceRoot, cwd: workspaceRoot, tmp: NodePath.join(workspaceRoot, ".tmp") },
          { ...facts, realpath }
        ))).toBe(true)
      }
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })

  it("canonicalizes a linked workspace root and uses real probes when optional probes are omitted", () => {
    const { base, workspaceRoot, facts } = writeFixture()
    try {
      const alias = NodePath.join(base, "alias")
      NodeFs.symlinkSync(workspaceRoot, alias, "dir")
      NodeFs.writeFileSync(NodePath.join(workspaceRoot, "input"), "declared input")
      const result = ProcessSandbox.plan(
        { network: "none", reads: ["input"], writes: ["out/new"] },
        { workspaceRoot: alias, cwd: workspaceRoot, tmp: NodePath.join(workspaceRoot, ".tmp") },
        { ...facts, realpath: undefined, isSymbolicLink: undefined }
      )
      if (result === undefined || ProcessSandbox.isUnenforceable(result)) throw new Error("expected a plan")
      expect(result.workspaceRoot).toBe(workspaceRoot)
      expect(result.reads).toEqual([NodePath.join(workspaceRoot, "input")])
      expect(result.externalReads).toEqual([])
      expect(result.writes).toEqual([NodePath.join(workspaceRoot, "out/new")])
      expect(() => ProcessSandbox.validateWrites(result)).not.toThrow()
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })

  it("revalidates missing outputs before the caller creates directories", () => {
    const { base, workspaceRoot, outside, plan } = writeFixture()
    try {
      NodeFs.mkdirSync(NodePath.join(workspaceRoot, "out"))
      const result = plan(["out/new/deep"])
      if (result === undefined || ProcessSandbox.isUnenforceable(result)) throw new Error("expected a plan")
      NodeFs.rmdirSync(NodePath.join(workspaceRoot, "out"))
      NodeFs.symlinkSync(outside, NodePath.join(workspaceRoot, "out"), "dir")
      expect(() => {
        ProcessSandbox.validateWrites(result)
        for (const write of result.writes) NodeFs.mkdirSync(write, { recursive: true })
      }).toThrow()
      expect(NodeFs.readdirSync(outside)).toEqual([])
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })

  it.each(["directory", "file"] as const)(
    "refuses a %s write when a path becomes a symlink during planning",
    (kind) => {
      const { base, workspaceRoot, outside, facts } = writeFixture()
      try {
        const output = NodePath.join(workspaceRoot, "output")
        NodeFs.mkdirSync(output)
        let probes = 0
        const changing: ProcessSandbox.Host = {
          ...facts,
          isSymbolicLink: (path) => {
            if (path === output && ++probes === 2) {
              NodeFs.rmdirSync(output)
              NodeFs.symlinkSync(outside, output, "dir")
            }
            try {
              return NodeFs.lstatSync(path).isSymbolicLink()
            } catch (cause) {
              if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false
              throw cause
            }
          }
        }
        const result = ProcessSandbox.plan(
          {
            network: "none",
            reads: [],
            writes: kind === "directory" ? ["output"] : [],
            writeFiles: kind === "file" ? ["output/result.txt"] : []
          },
          { workspaceRoot, cwd: workspaceRoot, tmp: NodePath.join(workspaceRoot, ".tmp") },
          changing
        )
        expect(probes).toBe(2)
        if (!ProcessSandbox.isUnenforceable(result)) throw new Error("expected a write-path refusal")
        expect(result.missing).toBe("canonical workspace write path")
        expect(result.message).toContain(`write path ${output} has a symbolic link`)
        expect(NodeFs.readdirSync(outside)).toEqual([])
      } finally {
        NodeFs.rmSync(base, { recursive: true, force: true })
      }
    }
  )

  it.each(["directory", "ancestor", "workspace"] as const)("revalidates a replaced %s before rendering", (replaced) => {
    const { base, workspaceRoot, outside, plan } = writeFixture()
    try {
      NodeFs.mkdirSync(NodePath.join(workspaceRoot, "out/deep"), { recursive: true })
      const result = plan(["out/deep"])
      if (result === undefined || ProcessSandbox.isUnenforceable(result)) throw new Error("expected a plan")
      const path = replaced === "workspace"
        ? workspaceRoot
        : NodePath.join(workspaceRoot, replaced === "ancestor" ? "out" : "out/deep")
      NodeFs.rmSync(path, { recursive: true })
      NodeFs.symlinkSync(outside, path, "dir")
      expect(() => ProcessSandbox.bubblewrap(result, ["true"])).toThrow()
      expect(() =>
        ProcessSandbox.docker(
          {
            ...result,
            mechanism: { _tag: "docker", executable: "/usr/bin/docker", image: "fixture" }
          },
          ["true"],
          {}
        )
      ).toThrow()
      expect(() =>
        ProcessSandbox.seatbelt({
          ...result,
          mechanism: { _tag: "seatbelt", executable: "/usr/bin/sandbox-exec" }
        })
      ).toThrow()
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })

  it("admits regular existing and missing output directories within the canonical workspace", () => {
    const { base, workspaceRoot, plan } = writeFixture()
    try {
      NodeFs.mkdirSync(NodePath.join(workspaceRoot, "out"))
      const result = plan(["out", "dist.new/nested"])
      if (result === undefined || ProcessSandbox.isUnenforceable(result)) throw new Error("expected a plan")
      expect(result.writes).toEqual([
        NodePath.join(workspaceRoot, "out"),
        NodePath.join(workspaceRoot, "dist.new/nested")
      ])
      for (const write of result.writes) NodeFs.mkdirSync(write, { recursive: true })
      for (const write of result.writes) {
        expect(NodeFs.realpathSync(write).startsWith(workspaceRoot + NodePath.sep)).toBe(true)
      }
      expect(ProcessSandbox.bubblewrap(result, ["true"])).toContain("--bind")
      const argv = ProcessSandbox.docker(
        {
          ...result,
          mechanism: { _tag: "docker", executable: "/usr/bin/docker", image: "fixture" }
        },
        ["true"],
        {}
      )
      for (const write of result.writes) {
        expect(argv).toContain(`type=bind,src=${write},dst=${write.split(NodePath.sep).join("/")}`)
      }
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })
})

const host = (
  platform: NodeJS.Platform,
  executables: Readonly<Record<string, string>> = {},
  existing: ReadonlyArray<string> = [],
  directories: ReadonlyArray<string> = []
): ProcessSandbox.Host => ({
  platform,
  executable: (name) => executables[name],
  exists: (path) => existing.includes(path) || directories.includes(path),
  isDirectory: (path) => directories.includes(path),
  isSymbolicLink: () => false,
  realpath: (path) => path,
  uid: 501,
  gid: 20
})

const linux = host("linux", { bwrap: "/usr/bin/bwrap" }, ["/work/ws/src/a.ts"], [
  "/work/ws/node_modules",
  "/work/ws/dist"
])
const darwin = host("darwin", { "/usr/bin/sandbox-exec": "/usr/bin/sandbox-exec" }, ["/work/ws/src/a.ts"], [
  "/work/ws/node_modules",
  "/work/ws/dist"
])
const windows = host("win32", { docker: "C:\\docker.exe" })

const request: ProcessSandbox.Request = {
  network: "none",
  reads: ["src/a.ts", "node_modules", "missing.txt", "../outside"],
  writes: ["dist"],
  writeFiles: ["out/bundle.js"],
  readOnly: [".flows/cache"]
}

const planned = (
  hostFacts: ProcessSandbox.Host,
  override: Partial<ProcessSandbox.Request> = {}
): ProcessSandbox.Plan => {
  const plan = ProcessSandbox.plan(
    { ...request, ...override },
    { workspaceRoot: root, cwd: `${root}/pkg`, tmp: "/work/ws/.flows/sandbox/run1" },
    hostFacts
  )
  if (plan === undefined || ProcessSandbox.isUnenforceable(plan)) throw new Error("expected a plan")
  return plan
}

describe("plan", () => {
  it("keeps Windows drive paths independent of the coordinator's path dialect", () => {
    const workspaceRoot = "C:\\work\\ws"
    const facts = host("win32", { docker: "docker" }, [workspaceRoot + "\\src\\a.ts"])
    const result = ProcessSandbox.plan(
      {
        network: "none",
        mechanism: { _tag: "docker", image: "fixture" },
        reads: ["src/a.ts", "../secret"],
        writes: ["dist", "dist/nested", "../outside"]
      },
      { workspaceRoot, cwd: workspaceRoot, tmp: workspaceRoot + "\\.tmp" },
      facts
    )
    if (ProcessSandbox.isUnenforceable(result)) throw new Error("expected a plan")
    expect(result.reads).toEqual([workspaceRoot + "\\src\\a.ts"])
    expect(result.writes).toEqual([workspaceRoot + "\\dist"])
    expect(ProcessSandbox.diagnose(result, `EACCES: permission denied, open '${workspaceRoot}\\dist\\out.txt'`))
      .toContain("dist/out.txt")
    expect(ProcessSandbox.docker(result, ["tool"], {}, facts)).toContain(
      "type=bind,src=" + workspaceRoot + "\\dist,dst=C:/work/ws/dist"
    )
  })

  it("anchors paths at the root, drops escapes and missing reads, and opens a file output's directory", () => {
    const plan = planned(linux)
    expect(plan.reads).toEqual(["/work/ws/src/a.ts", "/work/ws/node_modules"])
    expect(plan.writes).toEqual(["/work/ws/out", "/work/ws/dist"])
    expect(plan.readOnly).toEqual(["/work/ws/.flows/cache"])
    expect(plan.network).toBe("none")
    expect(plan.cwd).toBe("/work/ws/pkg")
  })

  /**
   * A declared output directory that the target has not created yet keeps its
   * own name. Reading a dot in the base name as a file extension would bind
   * the parent instead, and for a top-level `.cargo-home`, `.astro` or
   * `dist.new` that parent is the workspace root: bubblewrap then skips the
   * read-only remount and the whole workspace is writable for the run, on the
   * first run only, before the directory exists.
   */
  it("binds a not-yet-created write directory by its own name, dot in it or not", () => {
    const bare = host("linux", { bwrap: "/usr/bin/bwrap" }, [], ["/work/ws", "/work/ws/apps/site"])
    for (const write of [".cargo-home", ".astro", ".turbo", "dist.new"]) {
      const plan = planned(bare, { reads: [], writes: [write], writeFiles: [], readOnly: [] })
      expect(plan.writes).toEqual([`/work/ws/${write}`])
      expect(plan.writes).not.toContain("/work/ws")
      expect(ProcessSandbox.bubblewrap(plan, ["true"], linux).join(" ")).toContain("--remount-ro /work/ws")
    }
    const nested = planned(bare, { reads: [], writes: ["apps/site/.astro"], writeFiles: [], readOnly: [] })
    expect(nested.writes).toEqual(["/work/ws/apps/site/.astro"])
    // A declared output file keeps opening its parent, existing or not.
    const file = planned(bare, { reads: [], writes: [], writeFiles: ["apps/site/dist/index.js"], readOnly: [] })
    expect(file.writes).toEqual(["/work/ws/apps/site/dist"])
  })

  /**
   * A write is the one declaration that would open a hole: binding a path
   * that resolves outside the root would give the tool a writable window on
   * the host. It is dropped, not anchored back inside and not refused, which
   * is the same answer an escaping read gets.
   */
  it("drops a declared write and a read-only path that escape the root", () => {
    const plan = planned(linux, {
      writes: ["dist", "../outside", "../../etc/passwd"],
      writeFiles: ["../outside/out.txt"],
      readOnly: [".flows/cache", "../outside"]
    })
    expect(plan.writes).toEqual(["/work/ws/dist"])
    expect(plan.readOnly).toEqual(["/work/ws/.flows/cache"])
  })

  it("collapses a path covered by a broader entry", () => {
    const plan = planned(
      host("linux", { bwrap: "/usr/bin/bwrap" }, ["/work/ws/src/a.ts", "/work/ws/src/b.ts"], [
        "/work/ws/src"
      ]),
      { reads: ["src", "src/a.ts", "src/b.ts"] }
    )
    expect(plan.reads).toEqual(["/work/ws/src"])
  })

  /**
   * A sibling whose name extends the directory's own (`src.ts` against `src`)
   * sorts between the directory and its files under a plain comparison, so a
   * collapse that carries one ancestor forward must order by subtree.
   */
  it("collapses a covered path even when a sibling name sorts between it and its parent", () => {
    const paths = ["/work/ws/src", "/work/ws/src.ts", "/work/ws/src-gen", "/work/ws/src/a.ts", "/work/ws/src/lib/b.ts"]
    const plan = planned(
      host("linux", { bwrap: "/usr/bin/bwrap" }, paths, ["/work/ws/src", "/work/ws/src-gen", "/work/ws/src/lib"]),
      { reads: ["src/lib/b.ts", "src.ts", "src", "src-gen", "src/a.ts"] }
    )
    expect(plan.reads).toEqual(["/work/ws/src", "/work/ws/src.ts", "/work/ws/src-gen"])
  })

  /**
   * Bubblewrap and Docker bind each declared path, so a plan for one package's
   * sources holds thousands of sibling files. Searching the kept set for an
   * ancestor of every one of them made planning quadratic, and planning runs
   * synchronously before each confined execution.
   */
  it("collapses thousands of sibling files without scanning the kept set per path", () => {
    const collapsing = (count: number): number => {
      const relative = Array.from({ length: count }, (_, index) => `src/file${index}.ts`)
      const present = new Set(relative.map((path) => `${root}/${path}`))
      const facts: ProcessSandbox.Host = {
        platform: "linux",
        executable: (name) => (name === "bwrap" ? "/usr/bin/bwrap" : undefined),
        exists: (path) => path === root || present.has(path),
        isDirectory: () => false,
        isSymbolicLink: () => false,
        realpath: (path) => path,
        uid: 501,
        gid: 20
      }
      let operations = 0
      const visit = () => {
        operations += 1
        if (operations > count * 100) throw new Error("path collapse exceeded its linear collection budget")
      }
      const counted = <T extends Iterator<unknown>>(iterator: T): T => {
        const next = iterator.next.bind(iterator)
        iterator.next = () => {
          const entry = next()
          if (!entry.done) visit()
          return entry
        }
        return iterator
      }
      // Observe lookups and every visited entry, including spreads, values,
      // entries and forEach. A kept-set scan spends the same budget whether
      // its predicate uses startsWith, slice, a regex or another primitive.
      class CountingSet<T> extends Set<T> {
        override has(value: T): boolean {
          visit()
          return super.has(value)
        }
        override [Symbol.iterator]() {
          return counted(super[Symbol.iterator]())
        }
        override values() {
          return counted(super.values())
        }
        override keys() {
          return counted(super.keys())
        }
        override entries() {
          return counted(super.entries())
        }
        override forEach(callback: (value: T, key: T, set: Set<T>) => void, thisArg?: unknown): void {
          super.forEach((value, key, set) => {
            visit()
            callback.call(thisArg, value, key, set)
          })
        }
      }
      class CountingMap<K, V> extends Map<K, V> {
        override has(key: K): boolean {
          visit()
          return super.has(key)
        }
        override get(key: K): V | undefined {
          visit()
          return super.get(key)
        }
        override [Symbol.iterator]() {
          return counted(super[Symbol.iterator]())
        }
        override values() {
          return counted(super.values())
        }
        override keys() {
          return counted(super.keys())
        }
        override entries() {
          return counted(super.entries())
        }
        override forEach(callback: (value: V, key: K, map: Map<K, V>) => void, thisArg?: unknown): void {
          super.forEach((value, key, map) => {
            visit()
            callback.call(thisArg, value, key, map)
          })
        }
      }
      let plan: ProcessSandbox.Plan
      vi.stubGlobal("Set", CountingSet)
      vi.stubGlobal("Map", CountingMap)
      try {
        plan = planned(facts, { reads: relative, writes: [], writeFiles: [], readOnly: [] })
      } finally {
        vi.unstubAllGlobals()
      }
      expect(plan.reads).toHaveLength(count)
      expect(new Set(plan.reads)).toEqual(present)
      return operations
    }
    const small = collapsing(2_500)
    const large = collapsing(10_000)
    // Count collection work, including the planner's other probes.
    // A kept-set scan costs sixteen times as much for four times the paths;
    // the sorted sweep scales linearly regardless of host scheduling.
    expect(small).toBeGreaterThan(0)
    expect(large).toBeLessThan(small * 8)
    expect(large).toBeLessThan(10_000 * 100)
  })

  it("requires explicit authority for reads that link out of the workspace", () => {
    const linked: ProcessSandbox.Host = {
      ...linux,
      realpath: (path) => path === "/work/ws/node_modules" ? "/tmp/real-ws/node_modules" : path
    }
    expect(ProcessSandbox.isUnenforceable(ProcessSandbox.plan(request, {
      workspaceRoot: root,
      cwd: root,
      tmp: "/tmp/sandbox"
    }, linked))).toBe(true)
    expect(planned(linux).externalReads).toEqual([])
    const inside: ProcessSandbox.Host = {
      ...linux,
      realpath: (path) => path === "/work/ws/node_modules" ? "/work/ws/.store/node_modules" : path
    }
    expect(planned(inside).externalReads).toEqual([])
  })

  it("admits a requested external read only when it is absolute, outside the root, and present", () => {
    const present = host("linux", { bwrap: "/usr/bin/bwrap" }, ["/work/ws/src/a.ts", "/srv/git/one"], [
      "/work/ws/node_modules"
    ])
    const plan = planned(present, {
      externalReads: ["/srv/git/one", "/srv/git/missing", "/work/ws/src/a.ts", "relative/path"]
    })
    expect(plan.externalReads).toEqual(["/srv/git/one"])
  })

  it("drops a requested external read whose real location is inside the workspace", () => {
    // `/var/ws` is how macOS spells `/private/var/ws` before resolution; a
    // link outside the tree can point into it too. Either would otherwise
    // grant the whole workspace and override the declared read set.
    const aliased: ProcessSandbox.Host = {
      ...host("linux", { bwrap: "/usr/bin/bwrap" }, ["/work/ws/src/a.ts", "/alias/ws", "/srv/link"]),
      realpath: (path) => path === "/alias/ws" ? "/work/ws" : path === "/srv/link" ? "/work/ws/secret" : path
    }
    const plan = planned(aliased, { externalReads: ["/alias/ws", "/srv/link"] })
    expect(plan.externalReads).toEqual([])
    expect(ProcessSandbox.bubblewrap(plan, ["true"], aliased)).not.toContain("/work/ws/secret")
  })
})

describe("native host read confinement", () => {
  it.each(["linux", "darwin"] as const)("closes undeclared host credentials on %s", (platform) => {
    const { base, workspaceRoot, outside, facts } = writeFixture()
    try {
      const credential = NodePath.join(outside, ".aws/credentials")
      NodeFs.mkdirSync(NodePath.dirname(credential))
      NodeFs.writeFileSync(credential, "synthetic-secret")
      const native = { ...facts, platform }
      const render = (externalReads: ReadonlyArray<string>) => {
        const result = ProcessSandbox.plan(
          { network: "none", reads: [], writes: [], externalReads },
          { workspaceRoot, cwd: workspaceRoot, tmp: NodePath.join(workspaceRoot, ".tmp") },
          native
        )
        if (result === undefined || ProcessSandbox.isUnenforceable(result)) throw new Error("expected a plan")
        return platform === "linux"
          ? ProcessSandbox.bubblewrap(result, ["/bin/cat", credential], native).join(" ")
          : ProcessSandbox.seatbelt(result, native)
      }
      const closed = render([])
      const coversCredential = (path: string) => {
        const relative = NodePath.relative(path, credential)
        return relative === "" ||
          (relative !== ".." && !relative.startsWith(".." + NodePath.sep) && !NodePath.isAbsolute(relative))
      }
      if (platform === "linux") {
        // Inspect every bind, so a new broad grant cannot silently reopen the fixture.
        const mounts = [...closed.matchAll(/--(?:ro-bind|bind)(?:-try)? (\S+) (\S+)/g)]
        expect(mounts.some((match) => coversCredential(match[1]!))).toBe(false)
        expect(closed).not.toContain("--ro-bind / / ")
        expect(closed).not.toContain(`--ro-bind ${outside}`)
        expect(render([credential])).toContain(`--ro-bind ${credential} ${credential}`)
      } else {
        expect(closed).toContain("(deny file-read*)")
        const grants = [...closed.matchAll(/\(allow file-read\* ((?:\((?:subpath|literal) "[^"]*"\) *)+)\)/g)]
        for (const grant of grants) {
          const subpaths = [...grant[1]!.matchAll(/\(subpath "([^"]*)"\)/g)]
          expect(subpaths.some((match) => coversCredential(JSON.parse(`"${match[1]}"`)))).toBe(false)
        }
        expect(closed).not.toContain(`(subpath ${JSON.stringify(outside)})`)
        expect(render([credential])).toContain(`(allow file-read* (subpath ${JSON.stringify(credential)}))`)
      }
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })

  it("masks home credentials inside runtime grants and restores only explicit external reads", () => {
    const home = "/usr/local/dev"
    const ssh = `${home}/.ssh`
    const key = `${ssh}/key`
    const npmrc = `${home}/.npmrc`
    const facts: ProcessSandbox.Host = {
      ...host("linux", { bwrap: "/usr/bin/bwrap", node: `${home}/bin/node`, bun: "/custom/bun" }, [
        key,
        npmrc,
        `${home}/bin/node`,
        "/custom/bun"
      ], ["/usr", ssh, `${home}/lib/node_modules`]),
      home
    }
    const result = planned(facts, { reads: [], writes: [], writeFiles: [], externalReads: [key] })
    const argv = ProcessSandbox.bubblewrap(result, ["true"], facts).join(" ")
    expect(argv).toContain("--ro-bind /usr /usr")
    expect(argv).toContain(`--tmpfs ${ssh} --ro-bind ${key} ${key} --remount-ro ${ssh}`)
    expect(argv).toContain(`--ro-bind /dev/null ${npmrc}`)
    expect(argv).toContain("--ro-bind /custom/bun /custom/bun")
    expect(argv).not.toContain("--ro-bind /custom /custom")
    const broad = ProcessSandbox.bubblewrap(planned(facts, { externalReads: [ssh] }), ["true"], facts).join(" ")
    expect(broad).toContain(`--ro-bind ${ssh} ${ssh}`)
    expect(broad).not.toContain(`--tmpfs ${ssh}`)
    const profile = ProcessSandbox.seatbelt(
      { ...result, mechanism: { _tag: "seatbelt", executable: "sandbox-exec" } },
      facts
    )
    const deny = profile.indexOf("(deny file-read* (subpath")
    expect(profile.indexOf("(allow file-read* (subpath \"/usr\")")).toBeLessThan(deny)
    expect(profile).toContain(`(subpath "${ssh}")`)
    expect(profile.endsWith(`(allow file-read* (subpath "${key}"))`)).toBe(true)
  })

  it("binds a Smithers machine's toolchain layer read-only, never the rest of /opt/smithers", () => {
    // A check spawned as `pnpm run lint` execs pnpm by PATH inside the empty root (the walk at
    // 2dd209686e: "exec: pnpm: not found", exit 127), so the layer the machine puts on PATH is runtime.
    const facts = host("linux", { bwrap: "/usr/bin/bwrap" }, [], [
      "/usr",
      "/opt/smithers/toolchain",
      "/opt/smithers/rust"
    ])
    const argv = ProcessSandbox.bubblewrap(planned(facts), ["pnpm", "run", "lint"], facts).join(" ")
    expect(argv).toContain("--ro-bind /opt/smithers/toolchain /opt/smithers/toolchain")
    expect(argv).toContain("--ro-bind /opt/smithers/rust /opt/smithers/rust")
    expect(argv).not.toContain("--ro-bind /opt/smithers /opt/smithers")
    expect(argv).not.toContain("--bind /opt/smithers/toolchain")
    const elsewhere = ProcessSandbox.bubblewrap(planned(linux), ["true"], linux).join(" ")
    expect(elsewhere).not.toContain("/opt/smithers")
  })

  it("resolves runtime aliases without admitting their parent or unrelated install files", () => {
    const facts: ProcessSandbox.Host = {
      ...host("linux", { bwrap: "/usr/bin/bwrap", node: "/tools/node", bun: "/tools/bun" }, [
        "/tools/node",
        "/tools/bun",
        "/installed/bin/node",
        "/installed/bin/bun"
      ], ["/installed/lib/node_modules", "/home/dev/.cache/node/corepack"]),
      home: "/home/dev",
      realpath: (path) =>
        path === "/tools/node" ? "/installed/bin/node" : path === "/tools/bun" ? "/installed/bin/bun" : path
    }
    const argv = ProcessSandbox.bubblewrap(planned(facts), ["true"], facts).join(" ")
    for (
      const path of [
        "/tools/node",
        "/tools/bun",
        "/installed/bin/node",
        "/installed/bin/bun",
        "/installed/lib/node_modules",
        "/home/dev/.cache/node/corepack"
      ]
    ) {
      expect(argv).toContain(`--ro-bind ${path} ${path}`)
    }
    expect(argv).not.toContain("--ro-bind /installed /installed")
    expect(argv).not.toContain("--ro-bind /home/dev /home/dev")
    const unresolved = ProcessSandbox.bubblewrap(planned(facts, { writes: [], writeFiles: [] }), ["true"], {
      ...facts,
      realpath: undefined
    }).join(" ")
    expect(unresolved).toContain("--ro-bind /tools/node /tools/node")
  })

  it.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
    "enforces default denial and explicit external reads with the native kernel sandbox",
    () => {
      const { base, workspaceRoot, outside } = writeFixture()
      try {
        const credential = NodePath.join(outside, ".aws/credentials")
        NodeFs.mkdirSync(NodePath.dirname(credential))
        NodeFs.writeFileSync(credential, "synthetic-secret")
        const tmp = NodePath.join(workspaceRoot, ".tmp")
        NodeFs.mkdirSync(NodePath.join(tmp, "home"), { recursive: true })
        const run = (
          externalReads: ReadonlyArray<string>,
          broadHome = false,
          command: ReadonlyArray<string> = ["/bin/cat", credential]
        ) => {
          const result = ProcessSandbox.plan(
            { network: "none", reads: broadHome ? ["."] : [], writes: [], externalReads },
            { workspaceRoot: broadHome ? outside : workspaceRoot, cwd: workspaceRoot, tmp },
            { ...ProcessSandbox.host(), home: outside }
          )
          if (result === undefined || ProcessSandbox.isUnenforceable(result)) {
            throw new Error("native sandbox unavailable")
          }
          const wrapped = ProcessSandbox.wrap(result, command, {}, {
            ...ProcessSandbox.host(),
            home: outside
          })
          return spawnSync(wrapped.argv[0]!, wrapped.argv.slice(1), {
            encoding: "utf8",
            timeout: 10_000,
            // This guest runs plain JavaScript; its declared reads exclude the host source loader.
            env: { ...process.env, NODE_OPTIONS: "", ...wrapped.env }
          })
        }
        const runtime = run([], false, [process.execPath, "-e", "process.stdout.write(\"runtime-ok\")"])
        expect(runtime.error).toBeUndefined()
        expect(runtime.status, runtime.stderr).toBe(0)
        expect(runtime.stdout).toBe("runtime-ok")
        const allowed = run([credential])
        expect(allowed.error).toBeUndefined()
        expect(allowed.status, allowed.stderr).toBe(0)
        expect(allowed.stdout).toBe("synthetic-secret")
        const denied = run([])
        expect(denied.error).toBeUndefined()
        expect(denied.status, denied.stderr).toBe(1)
        expect(denied.stdout).not.toContain("synthetic-secret")
        const masked = run([], true)
        expect(masked.error).toBeUndefined()
        expect(masked.status, masked.stderr).toBe(1)
        expect(masked.stdout).not.toContain("synthetic-secret")
      } finally {
        NodeFs.rmSync(base, { recursive: true, force: true })
      }
    }
  )
})

describe("the run's own /var/tmp", () => {
  it.skipIf(process.platform !== "linux")("is there, empty, and gone with the run", () => {
    const { base, workspaceRoot } = writeFixture()
    try {
      const tmp = NodePath.join(workspaceRoot, ".tmp")
      NodeFs.mkdirSync(NodePath.join(tmp, "home"), { recursive: true })
      const facts = ProcessSandbox.host()
      const result = ProcessSandbox.plan(
        { network: "none", reads: [], writes: [] },
        { workspaceRoot, cwd: workspaceRoot, tmp },
        facts
      )
      if (result === undefined || ProcessSandbox.isUnenforceable(result)) throw new Error("native sandbox unavailable")
      const name = `smthrs-var-tmp-${process.pid}-${Date.now()}`
      const script = `ls -A /var/tmp | wc -l; mkdir /var/tmp/${name} && echo made`
      const wrapped = ProcessSandbox.wrap(result, ["/bin/sh", "-c", script], {}, facts)
      const ran = spawnSync(wrapped.argv[0]!, wrapped.argv.slice(1), {
        encoding: "utf8",
        timeout: 10_000,
        env: { ...process.env, ...wrapped.env }
      })
      expect(ran.status, ran.stderr).toBe(0)
      expect(ran.stdout.trim().split("\n").map((line) => line.trim())).toEqual(["0", "made"])
      expect(NodeFs.existsSync(NodePath.join("/var/tmp", name))).toBe(false)
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })
})

describe("the run's own directories", () => {
  it.skipIf(process.platform !== "linux")("are each there from the start", () => {
    const { base, workspaceRoot } = writeFixture()
    try {
      const tmp = NodePath.join(workspaceRoot, ".tmp")
      NodeFs.mkdirSync(NodePath.join(tmp, "home"), { recursive: true })
      const facts = ProcessSandbox.host()
      const result = ProcessSandbox.plan(
        { network: "none", reads: [], writes: [] },
        { workspaceRoot, cwd: workspaceRoot, tmp },
        facts
      )
      if (result === undefined || ProcessSandbox.isUnenforceable(result)) throw new Error("native sandbox unavailable")
      const named = ["HOME", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]
      const each = named.map((name) => `"$${name}"`).join(" ")
      const script = `ls /smthrs; for d in ${each}; do test -d "$d" || echo "missing $d"; done; ls /tmp`
      const wrapped = ProcessSandbox.wrap(result, ["/bin/sh", "-c", script], {}, facts)
      const ran = spawnSync(wrapped.argv[0]!, wrapped.argv.slice(1), {
        encoding: "utf8",
        timeout: 10_000,
        env: { ...process.env, ...wrapped.env }
      })
      expect(ran.status, ran.stderr).toBe(0)
      const lines = ran.stdout.trim().split("\n")
      expect(lines.slice(0, 5)).toEqual(["cache", "config", "data", "home", "state"])
      expect(ran.stdout).not.toContain("missing")
      // None is in /tmp, which a program may replace for what it starts; beside them is only this test's workspace.
      for (const name of ["cache", "config", "data", "home", "state"]) expect(lines.slice(5)).not.toContain(name)
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })
})

describe("a runtime path that is a link", () => {
  it.skipIf(
    process.platform !== "linux" || !NodeFs.lstatSync("/etc/localtime", { throwIfNoEntry: false })?.isSymbolicLink()
  )(
    "is that link in the run, as the host has it",
    () => {
      const { base, workspaceRoot } = writeFixture()
      try {
        const tmp = NodePath.join(workspaceRoot, ".tmp")
        NodeFs.mkdirSync(NodePath.join(tmp, "home"), { recursive: true })
        const facts = ProcessSandbox.host()
        const result = ProcessSandbox.plan(
          { network: "none", reads: [], writes: [] },
          { workspaceRoot, cwd: workspaceRoot, tmp },
          facts
        )
        if (result === undefined || ProcessSandbox.isUnenforceable(result)) {
          throw new Error("native sandbox unavailable")
        }
        const wrapped = ProcessSandbox.wrap(result, ["/bin/sh", "-c", "readlink /etc/localtime"], {}, facts)
        const ran = spawnSync(wrapped.argv[0]!, wrapped.argv.slice(1), {
          encoding: "utf8",
          timeout: 10_000,
          env: { ...process.env, ...wrapped.env }
        })
        expect(ran.status, ran.stderr).toBe(0)
        expect(ran.stdout.trim()).toBe(NodeFs.readlinkSync("/etc/localtime"))
      } finally {
        NodeFs.rmSync(base, { recursive: true, force: true })
      }
    }
  )

  it("is placed as the link where what it leads to is shown", () => {
    const facts: ProcessSandbox.Host = {
      ...linux,
      exists: (path) => linux.exists(path) || path === "/usr" || path === "/etc/localtime",
      isDirectory: (path) => linux.isDirectory(path) || path === "/usr",
      isSymbolicLink: (path) => path === "/etc/localtime",
      readlink: (path) => path === "/etc/localtime" ? "../usr/share/zoneinfo/UTC" : undefined,
      realpath: (path) => path === "/etc/localtime" ? "/usr/share/zoneinfo/UTC" : path
    }
    const text = ProcessSandbox.bubblewrap(planned(facts), ["true"], facts).join(" ")
    expect(text).toContain("--symlink ../usr/share/zoneinfo/UTC /etc/localtime")
    expect(text).toContain("--ro-bind /usr /usr")
    expect(text).not.toContain("--ro-bind /etc/localtime /etc/localtime")
    // A host that cannot read the link's text, tell a link, or say where it leads gets its bytes bound, as before.
    const { isSymbolicLink: _isSymbolicLink, ...plain } = facts
    const unresolved = { ...facts, realpath: (path: string) => path === "/etc/localtime" ? undefined : path }
    for (const host of [{ ...facts, readlink: () => undefined }, plain as ProcessSandbox.Host, unresolved]) {
      expect(ProcessSandbox.bubblewrap(planned(facts), ["true"], host).join(" "))
        .toContain("--ro-bind /etc/localtime /etc/localtime")
    }
  })
})

describe("the run's own user", () => {
  it.skipIf(process.platform !== "linux")("is named inside the jail, and no other user of the host is", () => {
    const { base, workspaceRoot } = writeFixture()
    try {
      const tmp = NodePath.join(workspaceRoot, ".tmp")
      NodeFs.mkdirSync(NodePath.join(tmp, "home"), { recursive: true })
      const facts = ProcessSandbox.host()
      const result = ProcessSandbox.plan(
        { network: "none", reads: [], writes: [] },
        { workspaceRoot, cwd: workspaceRoot, tmp },
        facts
      )
      if (result === undefined || ProcessSandbox.isUnenforceable(result)) throw new Error("native sandbox unavailable")
      const script = "id -un; id -gn; cat /etc/passwd /etc/group; ls /proc/self/fd"
      const wrapped = ProcessSandbox.wrap(result, ["/bin/sh", "-c", script], {}, facts)
      const ran = spawnSync(wrapped.argv[0]!, wrapped.argv.slice(1), {
        encoding: "utf8",
        timeout: 10_000,
        env: { ...process.env, ...wrapped.env }
      })
      expect(ran.status, ran.stderr).toBe(0)
      const uid = process.getuid!()
      const gid = process.getgid!()
      const name = uid === 0 ? "root" : "smithers"
      const lines = ran.stdout.trim().split("\n")
      expect(lines.slice(0, 4)).toEqual([
        name,
        name,
        `${name}:x:${uid}:${gid}::/smthrs/home:/bin/sh`,
        `${name}:x:${gid}:`
      ])
      // The host's own entries (root, the operator's name) are nowhere in the jail.
      if (uid !== 0) expect(ran.stdout).not.toContain("root")
      // Bubblewrap closed the two descriptors the files came on.
      expect(lines.slice(4)).not.toContain("8")
      expect(lines.slice(4)).not.toContain("9")
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })

  it("is left out when the host has no uid to name", () => {
    const argv = ProcessSandbox.bubblewrap({ ...planned(linux), uid: undefined }, ["true"], linux)
    expect(argv[0]).toBe("/usr/bin/bwrap")
    expect(argv).not.toContain("/etc/passwd")
  })
})

describe("bubblewrap argv", () => {
  it("starts with an empty root, shadows the workspace, binds the declared set, and remounts read-only last", () => {
    const argv = ProcessSandbox.bubblewrap(planned(linux), ["node", "build.js"], linux)
    const text = argv.join(" ")
    // A shell opens the run's own user files on descriptors 8 and 9 and starts bubblewrap.
    expect(argv.slice(0, 2)).toEqual(["/bin/sh", "-c"])
    expect(argv.slice(3, 7)).toEqual([
      "smithers-users",
      "smithers:x:501:20::/smthrs/home:/bin/sh",
      "smithers:x:20:",
      "/usr/bin/bwrap"
    ])
    expect(text).toContain("--file 8 /etc/passwd --file 9 /etc/group")
    expect(text).toContain("--tmpfs / ")
    expect(text).not.toContain("--ro-bind / /")
    expect(text).toContain("--tmpfs /work/ws")
    expect(text).toContain("--ro-bind /work/ws/src/a.ts /work/ws/src/a.ts")
    expect(text).toContain("--bind /work/ws/dist /work/ws/dist")
    expect(text).toContain("--remount-ro /work/ws")
    expect(text).toContain("--unshare-all")
    expect(text).not.toContain("--share-net")
    expect(text).toContain("--chdir /work/ws/pkg")
    expect(argv.slice(-2)).toEqual(["node", "build.js"])
    expect(argv.indexOf("--remount-ro")).toBeGreaterThan(argv.lastIndexOf("--bind"))
  })

  it("loads the seccomp filter from the descriptor the plan names, before the program", () => {
    const argv = ProcessSandbox.bubblewrap({ ...planned(linux), seccomp: 7 }, ["node", "build.js"], linux)
    expect(argv.slice(argv.indexOf("--seccomp"), argv.indexOf("--seccomp") + 2)).toEqual(["--seccomp", "7"])
    expect(argv.indexOf("--seccomp")).toBeLessThan(argv.lastIndexOf("--"))
    expect(ProcessSandbox.bubblewrap(planned(linux), ["true"], linux)).not.toContain("--seccomp")
  })

  it("names a run as root root in its own user files", () => {
    const argv = ProcessSandbox.bubblewrap({ ...planned(linux), uid: 0, gid: 0 }, ["true"], linux)
    expect(argv.slice(3, 6)).toEqual(["smithers-users", "root:x:0:0::/smthrs/home:/bin/sh", "root:x:0:"])
  })

  it("binds a linked read's real location before the link itself", () => {
    const linked: ProcessSandbox.Host = {
      ...linux,
      realpath: (path) => path === "/work/ws/node_modules" ? "/tmp/real-ws/node_modules" : path
    }
    const argv = ProcessSandbox.bubblewrap(
      planned({ ...linked, exists: (path) => path === "/tmp/real-ws/node_modules" || linked.exists(path) }, {
        externalReads: ["/tmp/real-ws/node_modules"]
      }),
      ["node", "build.js"],
      { ...linux, exists: (path) => path === "/tmp/real-ws/node_modules" || linux.exists(path) }
    )
    const text = argv.join(" ")
    expect(text).toContain("--ro-bind /tmp/real-ws/node_modules /tmp/real-ws/node_modules")
    expect(text).toContain("--ro-bind /work/ws/node_modules /work/ws/node_modules")
    expect(argv.indexOf("/tmp/real-ws/node_modules")).toBeLessThan(argv.indexOf("/work/ws/node_modules"))
    expect(argv.indexOf("/tmp/real-ws/node_modules")).toBeGreaterThan(argv.indexOf("/tmp"))
  })

  it("re-closes a read-only subtree under a writable directory", () => {
    const argv = ProcessSandbox.bubblewrap(
      planned(host("linux", { bwrap: "/usr/bin/bwrap" }, [], ["/work/ws/.flows", "/work/ws/.flows/cache"]), {
        writes: [".flows"],
        readOnly: [".flows/cache"]
      }),
      ["true"],
      host("linux", { bwrap: "/usr/bin/bwrap" }, [], ["/work/ws/.flows", "/work/ws/.flows/cache"])
    )
    const text = argv.join(" ")
    expect(text).toContain("--bind /work/ws/.flows /work/ws/.flows")
    expect(text).toContain("--ro-bind /work/ws/.flows/cache /work/ws/.flows/cache")
    expect(text.indexOf("--ro-bind")).toBeGreaterThan(text.indexOf("--bind /work/ws/.flows "))
  })

  it("does not remount the root read-only when the root itself is the declared write directory", () => {
    // A declared output file at the top level opens its parent, the root.
    const rootWrite = planned(host("linux", { bwrap: "/usr/bin/bwrap" }, [], ["/work/ws"]), {
      reads: [],
      writes: [],
      writeFiles: ["out.txt"],
      readOnly: []
    })
    expect(rootWrite.writes).toEqual(["/work/ws"])
    const argv = ProcessSandbox.bubblewrap(rootWrite, ["true"], linux)
    const text = argv.join(" ")
    expect(text).toContain("--bind /work/ws /work/ws")
    expect(text).not.toContain("--remount-ro /work/ws")
    expect(text).toContain("--remount-ro / --chdir")
    // A write below the root keeps the tmpfs at the root re-closed.
    const nested = ProcessSandbox.bubblewrap(planned(linux), ["true"], linux).join(" ")
    expect(nested).toContain("--remount-ro /work/ws")
  })

  it("leaves the workspace layer writable for a scratch request and still seals the root", () => {
    const scratch = planned(linux, { scratch: true })
    expect(scratch.scratch).toBe(true)
    const text = ProcessSandbox.bubblewrap(scratch, ["true"], linux).join(" ")
    expect(text).not.toContain("--remount-ro /work/ws")
    expect(text).toContain("--remount-ro / --chdir")
    // Declared reads stay read-only binds above the layer.
    expect(text).toContain("--ro-bind /work/ws/src/a.ts /work/ws/src/a.ts")
    expect(planned(linux).scratch).toBeUndefined()
  })

  it("refuses a scratch layer under seatbelt and docker, where the write would reach the host", () => {
    for (
      const [facts, override] of [
        [darwin, {}],
        [host("linux", { docker: "/usr/bin/docker" }), { mechanism: { _tag: "docker", image: "node:26" } }]
      ] as const
    ) {
      const refused = ProcessSandbox.plan(
        { ...request, ...override, scratch: true },
        { workspaceRoot: root, cwd: root, tmp: "/work/ws/.flows/sandbox/run1" },
        facts
      )
      expect(ProcessSandbox.isUnenforceable(refused) && refused.missing).toBe("bubblewrap")
      expect(ProcessSandbox.isUnenforceable(refused) && refused.message).toContain("discarded scratch layer")
    }
  })

  it.skipIf(
    process.platform !== "linux" ||
      ProcessSandbox.isUnenforceable(ProcessSandbox.select({ network: "none" }, ProcessSandbox.host()))
  )("runs a real tool whose undeclared write is readable inside the run and absent from the host", () => {
    const workspaceRoot = NodeFs.realpathSync(NodeFs.mkdtempSync(NodePath.join(fixtureDirectory(), "smthrs-scratch-")))
    try {
      NodeFs.mkdirSync(NodePath.join(workspaceRoot, "src"))
      NodeFs.mkdirSync(NodePath.join(workspaceRoot, ".tmp"))
      NodeFs.writeFileSync(NodePath.join(workspaceRoot, "src/declared.txt"), "declared\n")
      NodeFs.writeFileSync(NodePath.join(workspaceRoot, "src/undeclared.txt"), "undeclared\n")
      const run = (scratch: boolean, script: string) => {
        const plan = ProcessSandbox.plan(
          { network: "none", reads: ["src/declared.txt"], writes: [], scratch },
          { workspaceRoot, cwd: workspaceRoot, tmp: NodePath.join(workspaceRoot, ".tmp") },
          ProcessSandbox.host()
        )
        if (ProcessSandbox.isUnenforceable(plan)) throw new Error(plan.message)
        const [program, ...args] = ProcessSandbox.bubblewrap(plan, ["/bin/sh", "-c", script])
        return spawnSync(program!, args, { encoding: "utf8" })
      }
      // The sidecar is written beside the declared input and read back.
      const wrote = run(true, "cat src/declared.txt && echo sidecar > src/declared.d.txt && cat src/declared.d.txt")
      expect(wrote.stdout).toBe("declared\nsidecar\n")
      expect(wrote.status).toBe(0)
      expect(NodeFs.existsSync(NodePath.join(workspaceRoot, "src/declared.d.txt"))).toBe(false)
      // The layer opens no read: the undeclared sibling is still absent.
      expect(run(true, "test ! -e src/undeclared.txt").status).toBe(0)
      // A declared read stays read-only above the layer.
      expect(run(true, "echo changed > src/declared.txt").status).not.toBe(0)
      expect(NodeFs.readFileSync(NodePath.join(workspaceRoot, "src/declared.txt"), "utf8")).toBe("declared\n")
      // Without the layer the same write is refused.
      expect(run(false, "echo sidecar > src/declared.d.txt").status).not.toBe(0)
    } finally {
      NodeFs.rmSync(workspaceRoot, { recursive: true, force: true })
    }
  })

  it("unshares the network by default and shares the host network only for an open policy", () => {
    const open = ProcessSandbox.bubblewrap(planned(linux, { network: "open" }), ["true"], linux).join(" ")
    expect(open).toContain("--share-net")
    expect(ProcessSandbox.bubblewrap(planned(linux), ["true"], linux).join(" ")).not.toContain("--share-net")
    expect(() => ProcessSandbox.bubblewrap({ ...planned(linux), network: "loopback" }, ["true"], linux)).toThrow(
      "bubblewrap cannot render loopback-only networking"
    )
  })
})

describe("preserving declared read authority", () => {
  it("keeps every declared file its own read when the files cover their directories", () => {
    const files = ["/work/ws/src/lib/a.ts", "/work/ws/src/lib/b.ts", "/work/ws/src/c.ts"]
    const facts = host("darwin", { "/usr/bin/sandbox-exec": "/usr/bin/sandbox-exec" }, files, [
      "/work/ws/src",
      "/work/ws/src/lib"
    ])
    const plan = planned(facts, { reads: ["src/lib/a.ts", "src/lib/b.ts", "src/c.ts"], writes: [] })
    expect([...plan.reads].sort()).toEqual([...files].sort())
    expect(plan.readDenies).toEqual([])
    const profile = ProcessSandbox.seatbelt(plan, facts)
    expect(profile).not.toContain("(subpath \"/work/ws/src\")")
    expect(profile).not.toContain("(subpath \"/work/ws/src/lib\")")
  })
})

describe("seatbelt profile", () => {
  it("renders explicit read denials after workspace read grants", () => {
    const denied = "/work/ws/src/private"
    const profile = ProcessSandbox.seatbelt({ ...planned(darwin), readDenies: [denied] }, darwin)
    const denial = `(deny file-read* (subpath "${denied}"))`
    expect(profile).toContain(denial)
    expect(profile.indexOf(denial)).toBeGreaterThan(profile.indexOf("(allow file-read*"))
    expect(profile).toContain("(subpath \"/work/ws/src/a.ts\")")
  })

  it("reads the selected Xcode tree without opening arbitrary Applications paths", () => {
    const developerDirectory = "/Applications/Xcode_26.6.app/Contents/Developer"
    const selected: ProcessSandbox.Host = {
      ...darwin,
      developerDirectory,
      exists: (path) => path === developerDirectory || darwin.exists(path)
    }
    const profile = ProcessSandbox.seatbelt(planned(darwin), selected)
    expect(profile).toContain(`(subpath "${developerDirectory}")`)
    expect(profile).not.toContain("(subpath \"/Applications\")")
    const untrusted = ProcessSandbox.seatbelt(planned(darwin), { ...selected, developerDirectory: "/Users/owner/.ssh" })
    expect(untrusted).not.toContain("(subpath \"/Users/owner/.ssh\")")
  })

  it("denies network and writes, closes reads under the workspace, and reopens the declared set", () => {
    const profile = ProcessSandbox.seatbelt(planned(darwin), linux)
    expect(profile.startsWith("(version 1)(allow default)")).toBe(true)
    expect(profile).toContain("(deny network*)")
    expect(profile).toContain("(deny file-write*)")
    expect(profile).toContain(
      "(allow file-write* (subpath \"/dev\") (subpath \"/work/ws/out\") (subpath \"/work/ws/dist\") (subpath \"/work/ws/.flows/sandbox/run1\"))"
    )
    expect(profile).toContain("(deny file-write* (subpath \"/work/ws/.flows/cache\"))")
    expect(profile).toContain("(deny file-read* (subpath \"/work/ws\"))")
    expect(profile).toContain("(allow file-read-metadata (subpath \"/work/ws\"))")
    expect(profile).toContain("(literal \"/work/ws\")")
    expect(profile).toContain("(literal \"/work/ws/src\")")
    expect(profile).toContain("(subpath \"/work/ws/src/a.ts\")")
    expect(profile).toContain("(subpath \"/work/ws/node_modules\")")
    expect(profile).not.toContain("localhost")
  })

  it("opens loopback and the whole network in steps", () => {
    const loopback = ProcessSandbox.seatbelt(planned(darwin, { network: "loopback" }), linux)
    expect(loopback).toContain("(deny network*)")
    expect(loopback).toContain("(allow network-bind (local ip \"localhost:*\"))")
    const open = ProcessSandbox.seatbelt(planned(darwin, { network: "open" }), linux)
    expect(open).not.toContain("(deny network*)")
  })

  it("closes host Unix sockets when the caller requests strict network denial", () => {
    const strict = planned(darwin, { unixSockets: false })
    expect(ProcessSandbox.seatbelt(strict, linux)).toContain("(deny network*)")
    expect(ProcessSandbox.seatbelt(strict, linux)).not.toContain("(allow network* (local unix-socket))")
    expect(ProcessSandbox.seatbelt(planned(darwin, { unixSockets: true }), linux)).toContain(
      "(allow network* (local unix-socket))"
    )
    expect(ProcessSandbox.seatbelt(planned(darwin, { unixSockets: false, network: "open" }), linux)).not.toContain(
      "(deny network*)"
    )
    expect(ProcessSandbox.seatbelt(planned(darwin, { strict: true, unixSockets: false, network: "open" }), linux))
      .toContain("(deny network* (local unix-socket))")
    const resolver = "(allow network-outbound (literal \"/private/var/run/mDNSResponder\"))"
    const open = ProcessSandbox.seatbelt(planned(darwin, { strict: true, unixSockets: false, network: "open" }), linux)
    expect(open).toContain(resolver)
    expect(open.indexOf(resolver)).toBeGreaterThan(open.indexOf("(deny network* (local unix-socket))"))
    expect(open).not.toContain("(allow mach-lookup")
    expect(ProcessSandbox.seatbelt(planned(darwin, { strict: true, unixSockets: false }), linux)).not.toContain(
      resolver
    )
    expect(ProcessSandbox.seatbelt(planned(darwin, { unixSockets: false, network: "open" }), linux)).not.toContain(
      resolver
    )
    expect(ProcessSandbox.seatbelt(planned(darwin, { network: "open" }), linux)).not.toContain(resolver)
    expect(ProcessSandbox.seatbelt(planned(darwin, { network: "open" }), linux))
      .not.toContain("(deny network* (local unix-socket))")
  })

  it("escapes quotes and backslashes in paths", () => {
    const plan = planned(
      host("darwin", { "/usr/bin/sandbox-exec": "/usr/bin/sandbox-exec" }, [], ["/work/ws/we\"ird"]),
      {
        reads: ["we\"ird"],
        writes: []
      }
    )
    expect(ProcessSandbox.seatbelt(plan, linux)).toContain("(subpath \"/work/ws/we\\\"ird\")")
  })
})

describe("docker argv", () => {
  it("names each wrapped run uniquely and returns its removal identity", () => {
    const plan = planned(host("win32", { docker: "docker" }), {
      mechanism: { _tag: "docker", image: "node:22" }
    })
    const first = ProcessSandbox.wrap(plan, ["true"], {}, linux)
    const second = ProcessSandbox.wrap(plan, ["true"], {}, linux)
    expect(first).toHaveProperty("containerName", expect.stringMatching(/^smithers-[0-9a-f-]{36}$/))
    const name = first.containerName
    expect(first.argv.slice(first.argv.indexOf("--name"), first.argv.indexOf("--name") + 2))
      .toEqual(["--name", name])
    expect(second).not.toHaveProperty("containerName", name)
  })

  it("mounts an external read at its host path, read-only", () => {
    const plan = planned(
      host("win32", { docker: "docker" }, ["/work/ws/src/a.ts", "/srv/git/one"], ["/work/ws/node_modules"]),
      { mechanism: { _tag: "docker", image: "node:22" }, externalReads: ["/srv/git/one"] }
    )
    const text = ProcessSandbox.docker(plan, ["node"], {}, linux).join(" ")
    expect(text).toContain("--mount type=bind,src=/srv/git/one,dst=/srv/git/one,readonly")
  })

  it("mounts the declared set at its host paths, closes the network, and maps the user", () => {
    const plan = planned(
      host("win32", { docker: "docker" }, ["/work/ws/src/a.ts"], ["/work/ws/node_modules", "/work/ws/dist"]),
      {
        mechanism: { _tag: "docker", image: "node:22" }
      }
    )
    const argv = ProcessSandbox.docker(
      plan,
      ["node", "build.js"],
      { PATH: "/ignored", HOME: "/ignored", CI: "1" },
      linux
    )
    const text = argv.join(" ")
    expect(argv.slice(0, 3)).toEqual(["docker", "run", "--rm"])
    expect(text).toContain("--read-only")
    expect(text).toContain("--network none")
    expect(text).toContain("--workdir /work/ws/pkg")
    expect(text).toContain("--user 501:20")
    expect(text).toContain("--mount type=bind,src=/work/ws/src/a.ts,dst=/work/ws/src/a.ts,readonly")
    expect(text).toContain("--mount type=bind,src=/work/ws/dist,dst=/work/ws/dist ")
    expect(text).toContain("--env CI=1")
    expect(text).not.toContain("PATH=/ignored")
    expect(text).toContain("--env HOME=/tmp/home node:22 node build.js")
  })

  it("quotes mount fields whose path would break Docker's comma-separated mount syntax", () => {
    const plan = planned(
      host("win32", { docker: "docker" }, ["/work/ws/src/a.ts", "/srv/git/one,blue=x", "/srv/say \"hi\""]),
      {
        mechanism: { _tag: "docker", image: "node:22" },
        reads: ["src/a.ts"],
        writes: [],
        writeFiles: [],
        readOnly: [],
        externalReads: ["/srv/git/one,blue=x", "/srv/say \"hi\""]
      }
    )
    const argv = ProcessSandbox.docker(plan, ["node"], {}, linux)
    expect(argv).toContain("type=bind,\"src=/srv/git/one,blue=x\",\"dst=/srv/git/one,blue=x\",readonly")
    expect(argv).toContain("type=bind,\"src=/srv/say \"\"hi\"\"\",\"dst=/srv/say \"\"hi\"\"\",readonly")
    // A plain path keeps the unquoted spelling, and an `=` inside a value needs no quoting.
    expect(argv).toContain("type=bind,src=/work/ws/src/a.ts,dst=/work/ws/src/a.ts,readonly")
  })

  it("opens the bridge network only for an open policy", () => {
    const plan = planned(host("win32", { docker: "docker" }), {
      mechanism: { _tag: "docker", image: "node:22" },
      network: "open"
    })
    expect(ProcessSandbox.docker(plan, ["true"], {}, linux).join(" ")).toContain("--network bridge")
  })

  it("omits the user mapping when the host reports no uid or no gid", () => {
    // Windows has neither, and `process.getuid` is absent there, so the plan
    // carries `undefined` and the argv must not name a half-formed user.
    const facts = host("win32", { docker: "docker" }, ["/work/ws/src/a.ts"], ["/work/ws/node_modules", "/work/ws/dist"])
    const declared: Partial<ProcessSandbox.Request> = { mechanism: { _tag: "docker", image: "node:22" } }
    const neither = planned({ ...facts, uid: undefined, gid: undefined }, declared)
    const gidOnly = planned({ ...facts, uid: undefined }, declared)
    const uidOnly = planned({ ...facts, gid: undefined }, declared)
    expect(neither.uid).toBeUndefined()
    for (const plan of [neither, gidOnly, uidOnly]) {
      expect(ProcessSandbox.docker(plan, ["node"], {}, linux)).not.toContain("--user")
    }
    expect(ProcessSandbox.docker(planned(facts, declared), ["node"], {}, linux)).toContain("--user")
  })
})

/**
 * The renderers are pure: a `Plan` in, a profile or an argv out. Pinning the
 * whole emitted text means neither mechanism can drift on the host that does
 * not run it, which is how a Linux-only or macOS-only change used to reach a
 * release unread.
 */
describe("every mechanism renders the same text on any host", () => {
  it("emits the seatbelt profile verbatim", () => {
    expect(ProcessSandbox.seatbelt(planned(darwin), linux)).toBe(
      "(version 1)(allow default)" +
        "(deny network*)(allow network* (local unix-socket))" +
        "(deny file-write*)" +
        "(allow file-write* (subpath \"/dev\") (subpath \"/work/ws/out\") (subpath \"/work/ws/dist\")" +
        " (subpath \"/work/ws/.flows/sandbox/run1\"))" +
        "(deny file-write* (subpath \"/work/ws/.flows/cache\"))" +
        "(deny file-read*)(allow file-read* (literal \"/\") (subpath \"/dev\"))" +
        "(allow file-read* (literal \"/tmp\") (literal \"/var\") (literal \"/etc\"))" +
        "(allow file-read-metadata (literal \"/\") (literal \"/work\"))" +
        "(deny file-read* (subpath \"/work/ws\"))" +
        "(allow file-read-metadata (subpath \"/work/ws\"))" +
        "(allow file-read* (literal \"/work/ws\") (literal \"/work/ws/.flows\") (literal \"/work/ws/.flows/sandbox\")" +
        " (literal \"/work/ws/src\") (subpath \"/work/ws/src/a.ts\") (subpath \"/work/ws/node_modules\")" +
        " (subpath \"/work/ws/out\") (subpath \"/work/ws/dist\") (subpath \"/work/ws/.flows/sandbox/run1\"))"
    )
  })

  it("emits the bubblewrap argv verbatim", () => {
    expect(ProcessSandbox.bubblewrap(planned(linux), ["node", "build.js"], linux)).toEqual([
      "/bin/sh",
      "-c",
      "passwd=$1 group=$2\nshift 2\nexec \"$@\" 8<<PASSWD 9<<GROUP\n$passwd\nPASSWD\n$group\nGROUP\n",
      "smithers-users",
      "smithers:x:501:20::/smthrs/home:/bin/sh",
      "smithers:x:20:",
      "/usr/bin/bwrap",
      "--tmpfs",
      "/",
      "--file",
      "8",
      "/etc/passwd",
      "--file",
      "9",
      "/etc/group",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
      "--tmpfs",
      "/var/tmp",
      "--tmpfs",
      "/smthrs",
      "--dir",
      "/smthrs/home",
      "--dir",
      "/smthrs/cache",
      "--dir",
      "/smthrs/config",
      "--dir",
      "/smthrs/data",
      "--dir",
      "/smthrs/state",
      "--tmpfs",
      "/work/ws",
      "--dir",
      "/work/ws/pkg",
      "--ro-bind",
      "/work/ws/src/a.ts",
      "/work/ws/src/a.ts",
      "--ro-bind",
      "/work/ws/node_modules",
      "/work/ws/node_modules",
      "--bind",
      "/work/ws/out",
      "/work/ws/out",
      "--bind",
      "/work/ws/dist",
      "/work/ws/dist",
      "--tmpfs",
      "/tmp/.smthrs-egress",
      "--remount-ro",
      "/work/ws",
      "--remount-ro",
      "/",
      "--chdir",
      "/work/ws/pkg",
      "--unshare-all",
      "--new-session",
      "--die-with-parent",
      "--",
      "node",
      "build.js"
    ])
  })

  it("emits the docker argv verbatim", () => {
    const plan = planned(
      host("win32", { docker: "docker" }, ["/work/ws/src/a.ts"], ["/work/ws/node_modules", "/work/ws/dist"]),
      { mechanism: { _tag: "docker", image: "node:22" } }
    )
    expect(ProcessSandbox.docker(plan, ["node"], { CI: "1" }, linux, "smithers-fixture")).toEqual([
      "docker",
      "run",
      "--rm",
      "--init",
      "--name",
      "smithers-fixture",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,exec",
      "--network",
      "none",
      "--workdir",
      "/work/ws/pkg",
      "--user",
      "501:20",
      "--mount",
      "type=bind,src=/work/ws/src/a.ts,dst=/work/ws/src/a.ts,readonly",
      "--mount",
      "type=bind,src=/work/ws/node_modules,dst=/work/ws/node_modules,readonly",
      "--mount",
      "type=bind,src=/work/ws/out,dst=/work/ws/out",
      "--mount",
      "type=bind,src=/work/ws/dist,dst=/work/ws/dist",
      "--tmpfs",
      "/tmp/.smthrs-egress:rw,noexec,nosuid,nodev",
      "--env",
      "CI=1",
      "--env",
      "HOME=/tmp/home",
      "node:22",
      "node"
    ])
  })

  it("refuses to render a mechanism the plan did not select", () => {
    const seatbeltPlan = planned(darwin)
    const bubblewrapPlan = planned(linux)
    expect(() => ProcessSandbox.bubblewrap(seatbeltPlan, ["true"], linux)).toThrow(
      /bubblewrap argv needs a bubblewrap plan/
    )
    expect(() => ProcessSandbox.seatbelt(bubblewrapPlan, linux)).toThrow(/a seatbelt profile needs a seatbelt plan/)
    expect(() => ProcessSandbox.docker(seatbeltPlan, ["true"], {}, linux)).toThrow(/docker argv needs a docker plan/)
  })
})

describe("wrap and environment", () => {
  it.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
    "writes XDG state inside native confinement without touching inherited host directories",
    () => {
      const { base, workspaceRoot, outside } = writeFixture()
      try {
        const tmp = NodePath.join(workspaceRoot, ".tmp")
        NodeFs.mkdirSync(tmp)
        const inherited = {
          XDG_CONFIG_HOME: NodePath.join(outside, "config"),
          XDG_DATA_HOME: NodePath.join(outside, "data"),
          XDG_STATE_HOME: NodePath.join(outside, "state")
        }
        for (const directory of Object.values(inherited)) {
          NodeFs.mkdirSync(directory)
          NodeFs.writeFileSync(NodePath.join(directory, "host-only"), "private")
        }
        const facts = ProcessSandbox.host()
        const confinement = ProcessSandbox.plan(
          { network: "none", reads: [], writes: [] },
          { workspaceRoot, cwd: workspaceRoot, tmp },
          facts
        )
        if (confinement === undefined || ProcessSandbox.isUnenforceable(confinement)) {
          throw new Error("native sandbox unavailable")
        }
        const wrapped = ProcessSandbox.wrap(
          confinement,
          [
            "/bin/sh",
            "-c",
            "set -eu; for directory in \"$XDG_CONFIG_HOME\" \"$XDG_DATA_HOME\" \"$XDG_STATE_HOME\"; do mkdir -p \"$directory\"; printf private-state > \"$directory/probe\"; cat \"$directory/probe\"; done"
          ],
          inherited,
          facts
        )
        const result = spawnSync(wrapped.argv[0]!, wrapped.argv.slice(1), {
          cwd: workspaceRoot,
          encoding: "utf8",
          timeout: 10_000,
          env: { ...process.env, ...inherited, ...wrapped.env }
        })
        expect(result.error).toBeUndefined()
        expect(result.status, result.stderr).toBe(0)
        expect(result.stdout).toBe("private-stateprivate-stateprivate-state")
        for (const directory of Object.values(inherited)) {
          expect(NodeFs.readdirSync(directory)).toEqual(["host-only"])
          expect(NodeFs.readFileSync(NodePath.join(directory, "host-only"), "utf8")).toBe("private")
        }
      } finally {
        NodeFs.rmSync(base, { recursive: true, force: true })
      }
    }
  )

  it.each(["seatbelt", "bubblewrap", "docker"] as const)("replaces inherited XDG directories under %s", (mechanism) => {
    const plan = mechanism === "seatbelt" ? planned(darwin) : planned(linux)
    const confinement: ProcessSandbox.Plan = mechanism === "docker"
      ? { ...plan, mechanism: { _tag: "docker", executable: "/usr/bin/docker", image: "tools" } }
      : plan
    const inherited = {
      XDG_CONFIG_HOME: "/host/home/.config",
      XDG_DATA_HOME: "/host/home/.local/share",
      XDG_STATE_HOME: "/host/home/.local/state"
    }
    const wrapped = ProcessSandbox.wrap(confinement, ["true"], inherited, linux)
    const tmp = mechanism === "seatbelt" ? confinement.tmp : mechanism === "bubblewrap" ? "/smthrs" : "/tmp"
    for (
      const [name, suffix] of [["XDG_CONFIG_HOME", "config"], ["XDG_DATA_HOME", "data"], [
        "XDG_STATE_HOME",
        "state"
      ]] as const
    ) {
      if (mechanism === "docker") {
        expect(wrapped.argv).toContain(`${name}=${tmp}/${suffix}`)
        expect(wrapped.argv).not.toContain(`${name}=${inherited[name as keyof typeof inherited]}`)
      } else {
        expect({ ...inherited, ...wrapped.env }[name]).toBe(`${tmp}/${suffix}`)
      }
    }
  })

  it("redirects the temporary and home directories into the confinement", () => {
    const seatbelt = ProcessSandbox.wrap(planned(darwin), ["true"], {}, linux)
    expect(seatbelt.argv.slice(0, 2)).toEqual(["/usr/bin/sandbox-exec", "-p"])
    expect(seatbelt.env["TMPDIR"]).toBe("/work/ws/.flows/sandbox/run1")
    expect(seatbelt.env["HOME"]).toBe("/work/ws/.flows/sandbox/run1/home")
    const bubblewrap = ProcessSandbox.wrap(planned(linux), ["true"], {}, linux)
    expect(bubblewrap.env["TMPDIR"]).toBe("/tmp")
    // Beside /tmp, never in it, as on a host.
    expect(bubblewrap.env["HOME"]).toBe("/smthrs/home")
    expect(bubblewrap.env["XDG_CACHE_HOME"]).toBe("/smthrs/cache")
  })

  it("keeps corepack's binary cache where the host has it, so a shim still finds its package manager", () => {
    const plan = planned(linux)
    expect(ProcessSandbox.environment(plan, {}, "/home/dev")["COREPACK_HOME"]).toBe(
      process.platform === "win32" ? "/home/dev/AppData/Local/node/corepack" : "/home/dev/.cache/node/corepack"
    )
    expect(ProcessSandbox.environment(plan, { XDG_CACHE_HOME: "/var/cache/dev" }, "/home/dev")["COREPACK_HOME"]).toBe(
      "/var/cache/dev/node/corepack"
    )
    expect(ProcessSandbox.environment(plan, { COREPACK_HOME: "/opt/corepack" }, "/home/dev")["COREPACK_HOME"]).toBe(
      "/opt/corepack"
    )
    expect(ProcessSandbox.environment(plan)["COREPACK_HOME"]).not.toBe("/tmp/cache/node/corepack")
  })
})

describe("diagnose", () => {
  it("ignores quoted error codes from a printed program and retains the actual file error", () => {
    const plan = planned(linux)
    const source = [
      "answer({ code: error.code === \"ENOENT\" ? 127 : 126, signal: null }); child.on(\"exit\", finish)",
      "if (error.code === \"EACCES\" || error.code === \"EPERM\") log(\"denied\")",
      "if (code === 'EROFS') log('read only')"
    ].join("\n")
    expect(ProcessSandbox.diagnose(plan, source)).toBeUndefined()
    const actual = "Error: ENOENT: no such file or directory, open 'missing file.txt'"
    const note = ProcessSandbox.diagnose(plan, source + "\n" + actual)
    expect(note).toContain("sandbox: pkg/missing file.txt is outside the declared read set")
    expect(note).toBe(ProcessSandbox.diagnose(plan, actual))
  })

  it.each(["mkdir: notes: Operation not permitted", "touch: notes: Permission denied"])(
    "classifies write-tool denials: %s",
    (message) => {
      expect(ProcessSandbox.diagnose(planned(linux), message))
        .toContain("sandbox: pkg/notes is outside the declared write set")
    }
  )

  it("names the workspace paths a tool was denied and which side of the boundary they fell on", () => {
    const plan = planned(linux)
    const text = [
      "/bin/sh: 1: cannot create /work/ws/pkg/notes.txt: Read-only file system",
      "Error: ENOENT: no such file or directory, open '/work/ws/src/b.ts'",
      "/bin/sh: /work/ws/dist/x.js: Operation not permitted",
      "EACCES: permission denied, open '/etc/passwd'"
    ].join("\n")
    const note = ProcessSandbox.diagnose(plan, text)
    expect(note).toContain("sandbox: pkg/notes.txt is outside the declared write set")
    expect(note).toContain("sandbox: src/b.ts is outside the declared read set")
    expect(note).toContain("sandbox: dist/x.js was denied inside the declared set")
    expect(note).not.toContain("/etc/passwd")
    expect(note).toContain("bubblewrap, network none")
  })

  it("stays silent when the output names no workspace path", () => {
    expect(ProcessSandbox.diagnose(planned(linux), "everything is fine")).toBeUndefined()
  })

  it("reports an escape bubblewrap never mounted as a write outside the declared set", () => {
    // Under bubblewrap an undeclared path is absent rather than forbidden, and
    // dash reports that absence as "Directory nonexistent" against a bare
    // relative path; seatbelt says EPERM for the same escape.
    const plan = planned(linux, { reads: [], writes: ["out"] })
    const note = ProcessSandbox.diagnose(
      plan,
      "/bin/sh: 1: cannot create linkdir/target.txt: Directory nonexistent"
    )
    expect(note).toContain("sandbox: pkg/linkdir/target.txt is outside the declared write set")
    const rootDenied = ProcessSandbox.diagnose(plan, "sh: line 1: cannot create out/note.txt: Read-only file system")
    expect(rootDenied).toContain("sandbox: pkg/out/note.txt is outside the declared write set")
  })

  it("reports a write that leaves the workspace through a symlink as outside the write set", () => {
    // The declared output out.txt sits at the top level, so the write
    // directory is the root itself and linkdir/target.txt is lexically
    // covered; linkdir points outside the workspace, so the write escaped.
    const root = NodeFs.realpathSync(NodeFs.mkdtempSync(NodePath.join(fixtureDirectory(), "smthrs-ws-")))
    const elsewhere = NodeFs.realpathSync(NodeFs.mkdtempSync(NodePath.join(fixtureDirectory(), "smthrs-out-")))
    try {
      NodeFs.symlinkSync(elsewhere, NodePath.join(root, "linkdir"))
      const plan: ProcessSandbox.Plan = {
        ...planned(linux, { reads: [], writes: [], writeFiles: ["out.txt"] }),
        workspaceRoot: root,
        cwd: root,
        writes: [root]
      }
      const note = ProcessSandbox.diagnose(plan, "/bin/sh: 1: cannot create linkdir/target.txt: Directory nonexistent")
      expect(note).toMatch(/sandbox: linkdir\/target\.txt resolves to .* outside the declared write set/)
      const inside = ProcessSandbox.diagnose(plan, "/bin/sh: 1: cannot create sub/target.txt: Directory nonexistent")
      expect(inside).toContain("sandbox: sub/target.txt was denied inside the declared set")
    } finally {
      NodeFs.rmSync(root, { recursive: true, force: true })
      NodeFs.rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  it("reads relative paths against the working directory", () => {
    const plan = planned(darwin, { reads: ["src/a.ts"], writes: [] })
    const note = ProcessSandbox.diagnose(plan, "sh: line 1: out/esc: Operation not permitted")
    expect(note).toContain(`sandbox: ${NodePath.posix.join("pkg", "out/esc")} is outside the declared read set`)
  })
})

describe("host", () => {
  it("resolves executables on PATH and refuses a missing one", () => {
    const real = ProcessSandbox.host()
    expect(real.platform).toBe(process.platform)
    expect(real.executable("definitely-not-a-real-executable-xyz")).toBeUndefined()
    const node = real.executable(NodePath.basename(process.execPath))
    if (node !== undefined) expect(NodePath.isAbsolute(node)).toBe(true)
    expect(real.exists(process.execPath)).toBe(true)
    expect(real.isDirectory(NodePath.dirname(process.execPath))).toBe(true)
    expect(real.isDirectory("/definitely/not/a/real/directory")).toBe(false)
    expect(real.entries?.("/definitely/not/a/real/directory")).toBeUndefined()
    expect(real.realpath?.("/definitely/not/a/real/path")).toBeUndefined()
  })
})

describe("bubblewrap launcher (#3140)", () => {
  // pnpm as `pnpm/action-setup` installs it: a `.bin` link on PATH into a package outside every grant.
  const setup = "/home/runner/setup-pnpm/node_modules"
  const onPath = `${setup}/.bin/pnpm`
  const real = `${setup}/pnpm/bin/pnpm.cjs`
  const runner = (overrides: Partial<ProcessSandbox.Host> = {}): ProcessSandbox.Host => {
    const base: ProcessSandbox.Host = {
      ...host("linux", { [onPath]: onPath }, [`${setup}/pnpm/package.json`]),
      home: "/home/runner",
      realpath: (path) => path === onPath ? real : path,
      ...overrides
    }
    return { ...base, executable: (name) => name === "bwrap" ? "/usr/bin/bwrap" : base.executable(name) }
  }
  const tail = (argv: ReadonlyArray<string>) => argv.slice(argv.indexOf("--") + 1)

  it("execs a bare package manager outside every grant by its real file and binds its package read-only", () => {
    const facts = runner()
    const argv = ProcessSandbox.bubblewrap(planned(facts), ["pnpm", "exec", "vitest"], facts, `/usr/bin:${setup}/.bin`)
    expect(tail(argv)).toEqual([real, "exec", "vitest"])
    expect(argv.join(" ")).toContain(`--ro-bind ${setup}/pnpm ${setup}/pnpm`)
    expect(argv.join(" ")).not.toContain(`--ro-bind ${setup} `)
    // Bound before the read-only remounts, so the program is inside the root it runs in.
    expect(argv.indexOf(`${setup}/pnpm`)).toBeLessThan(argv.indexOf("--remount-ro"))
  })

  it("resolves on the tool PATH in order and falls back to the host lookup without one", () => {
    const facts = runner({ executable: (name) => name === "pnpm" ? onPath : name === onPath ? onPath : undefined })
    expect(tail(ProcessSandbox.bubblewrap(planned(facts), ["pnpm"], facts))).toEqual([real])
    expect(tail(ProcessSandbox.bubblewrap(planned(facts), ["pnpm"], facts, "relative:/nowhere"))).toEqual(["pnpm"])
  })

  it("leaves a program inside a granted path spelled as declared, binding nothing more", () => {
    const facts = runner({
      executable: (name) => name === "/usr/bin/busybox" ? name : undefined,
      exists: (path) => path === "/usr"
    })
    const argv = ProcessSandbox.bubblewrap(planned(facts), ["busybox", "true"], facts, "/usr/bin")
    expect(tail(argv)).toEqual(["busybox", "true"])
    const inside = runner({
      executable: (name) => name === "/usr/local/bin/pnpm" ? name : undefined,
      exists: (path) => path === "/usr",
      realpath: (path) => path === "/usr/local/bin/pnpm" ? "/usr/lib/node_modules/pnpm/bin/pnpm.cjs" : path
    })
    const linked = ProcessSandbox.bubblewrap(planned(inside), ["pnpm"], inside, "/usr/local/bin")
    expect(tail(linked)).toEqual(["pnpm"])
  })

  it("keeps a multi-call program in a runtime path spelled as asked when only workspace paths are granted (#4999)", () => {
    const links: Readonly<Record<string, string>> = {
      "/bin/sh": "/bin/busybox",
      "/bin/ls": "/bin/busybox",
      "/usr/bin/unxz": "/usr/bin/xz"
    }
    const facts = runner({
      executable: (name) => name in links || name === "/bin/busybox" || name === "/usr/bin/xz" ? name : undefined,
      exists: (path) => path === "/bin" || path === "/usr",
      realpath: (path) => links[path] ?? path
    })
    for (const [program, path] of [["ls", "/bin"], ["/bin/sh", "/bin"], ["unxz", "/usr/bin"]] as const) {
      expect(ProcessSandbox.launcher(program, path, [`${root}/src`], root, facts)).toEqual({ program, reads: [] })
    }
  })

  it("follows a link out of the grants to its real file, binding nothing when that file is granted", () => {
    const facts = runner({
      executable: (name) => name === "/opt/tools/pnpm" ? name : undefined,
      exists: (path) => path === "/usr",
      realpath: (path) => path === "/opt/tools/pnpm" ? "/usr/lib/pnpm.cjs" : path
    })
    const argv = ProcessSandbox.bubblewrap(planned(facts), ["pnpm"], facts, "/opt/tools")
    expect(tail(argv)).toEqual(["/usr/lib/pnpm.cjs"])
    expect(argv.join(" ")).not.toContain("/opt/tools")
  })

  it("never binds a program inside the workspace, which only the declaration may open", () => {
    const local = `${root}/node_modules/.bin/pnpm`
    const facts = runner({
      executable: (name) => name === local ? name : undefined,
      realpath: (path) => path === local ? `${root}/node_modules/pnpm/bin/pnpm.cjs` : path
    })
    const argv = ProcessSandbox.bubblewrap(planned(facts, { reads: [] }), ["pnpm"], facts, `${root}/node_modules/.bin`)
    expect(tail(argv)).toEqual(["pnpm"])
    expect(argv.join(" ")).not.toContain("node_modules/pnpm")
  })

  it("binds only the real file when no package holds it, and never the home or the root", () => {
    const loose = "/home/runner/bin/tool"
    const facts = runner({
      executable: (name) => name === loose ? name : undefined,
      exists: (path) => path === "/home/runner/package.json" || path === "/package.json",
      realpath: (path) => path
    })
    const argv = ProcessSandbox.bubblewrap(planned(facts), ["tool", "--flag"], facts, "/home/runner/bin")
    expect(tail(argv)).toEqual([loose, "--flag"])
    expect(argv.join(" ")).toContain(`--ro-bind ${loose} ${loose}`)
    expect(argv.join(" ")).not.toContain("--ro-bind /home/runner /home/runner")
    const top = runner({
      executable: (name) => name === "/tool" ? name : undefined,
      exists: (path) => path === "/package.json",
      realpath: (path) => path
    })
    expect(ProcessSandbox.bubblewrap(planned(top), ["tool"], top, "/").join(" ")).toContain("--ro-bind /tool /tool")
  })

  // pnpm as `pnpm/action-setup` installs it since pnpm 11: `pnpm self-update` writes a cmd-shim
  // script to `$PNPM_HOME/bin` that runs a package in pnpm's global store.
  describe("a package-manager shim script", () => {
    const shim = `${setup}/.bin/bin/pnpm`
    const named = `${setup}/.bin/global/v11/abc/node_modules/pnpm/bin/pnpm.mjs`
    const pkg = `${setup}/.bin/store/v11/links/pnpm/11.25.0/node_modules/pnpm`
    const stored = `${pkg}/bin/pnpm.mjs`
    const shimmed = (overrides: Partial<ProcessSandbox.Host> = {}) =>
      runner({
        executable: (name) => name === shim || name === named ? name : undefined,
        exists: (path) => path === `${pkg}/package.json`,
        realpath: (path) => path === named ? stored : path,
        shimTarget: (path) => path === shim ? named : undefined,
        ...overrides
      })

    it("execs the real file of the program the shim names and binds that program's package", () => {
      const facts = shimmed()
      const argv = ProcessSandbox.bubblewrap(planned(facts), ["pnpm", "--version"], facts, `${setup}/.bin/bin`)
      expect(tail(argv)).toEqual([stored, "--version"])
      expect(argv.join(" ")).toContain(`--ro-bind ${pkg} ${pkg}`)
      expect(argv.join(" ")).not.toContain(`--ro-bind ${shim} `)
    })

    it("keeps the shim as the program when the file it names cannot be executed", () => {
      const facts = shimmed({ executable: (name) => name === shim ? name : undefined })
      const argv = ProcessSandbox.bubblewrap(planned(facts), ["pnpm"], facts, `${setup}/.bin/bin`)
      expect(tail(argv)).toEqual([shim])
      expect(argv.join(" ")).toContain(`--ro-bind ${shim} ${shim}`)
    })

    it("never binds the program a shim names inside the workspace", () => {
      const local = `${root}/node_modules/pnpm/bin/pnpm.mjs`
      const facts = shimmed({
        executable: (name) => name === shim || name === local ? name : undefined,
        realpath: (path) => path,
        shimTarget: (path) => path === shim ? local : undefined
      })
      const argv = ProcessSandbox.bubblewrap(planned(facts, { reads: [] }), ["pnpm"], facts, `${setup}/.bin/bin`)
      expect(tail(argv)).toEqual(["pnpm"])
      expect(argv.join(" ")).not.toContain("node_modules/pnpm")
    })

    it("execs a named program inside a granted path by its spelling when its real file is unknown", () => {
      const facts = shimmed({
        executable: (name) => name === shim || name === "/usr/lib/node_modules/pnpm/bin/pnpm.mjs" ? name : undefined,
        exists: (path) => path === "/usr",
        realpath: (path) => path === "/usr/lib/node_modules/pnpm/bin/pnpm.mjs" ? undefined : path,
        shimTarget: (path) => path === shim ? "/usr/lib/node_modules/pnpm/bin/pnpm.mjs" : undefined
      })
      const argv = ProcessSandbox.bubblewrap(planned(facts), ["pnpm"], facts, `${setup}/.bin/bin`)
      expect(tail(argv)).toEqual(["/usr/lib/node_modules/pnpm/bin/pnpm.mjs"])
      expect(argv.join(" ")).not.toContain(`${setup}/.bin`)
    })
  })

  it("leaves a name that resolves nowhere, and a workspace-relative program, for execvp to report", () => {
    const facts = runner()
    expect(tail(ProcessSandbox.bubblewrap(planned(facts), ["missing"], facts, "/usr/bin"))).toEqual(["missing"])
    expect(tail(ProcessSandbox.bubblewrap(planned(facts), ["./run.sh"], facts, `${setup}/.bin`))).toEqual(["./run.sh"])
  })

  it("stops the package search at the home, binding only the real file", () => {
    const facts = runner({
      exists: (path) => path === `${setup}/pnpm/package.json`,
      home: `${setup}/pnpm`
    })
    const argv = ProcessSandbox.bubblewrap(planned(facts), ["pnpm"], facts, `${setup}/.bin`).join(" ")
    expect(argv).toContain(`--ro-bind ${real} ${real}`)
    expect(argv).not.toContain(`--ro-bind ${setup}/pnpm ${setup}/pnpm`)
  })

  it("wrap resolves the bubblewrap program on the tool environment's PATH", () => {
    const facts = runner()
    const wrapped = ProcessSandbox.wrap(planned(facts), ["pnpm", "--version"], { PATH: `${setup}/.bin` }, facts)
    expect(tail(wrapped.argv)).toEqual([real, "--version"])
  })

  it.each(["{\"type\":\"module\"}", "{\"name\":\"\"}", "{\"name\":7}", "null", "{"])(
    "finds the named tool package beyond module metadata %s",
    (metadata) => {
      const { base, workspaceRoot, outside } = writeFixture()
      try {
        const pkg = NodePath.join(outside, "tool")
        const program = NodePath.join(pkg, "bin/tool.cjs")
        NodeFs.mkdirSync(NodePath.dirname(program), { recursive: true })
        NodeFs.writeFileSync(NodePath.join(pkg, "package.json"), "{\"name\":\"tool\"}")
        NodeFs.writeFileSync(NodePath.join(pkg, "bin/package.json"), metadata)
        NodeFs.writeFileSync(program, "#!/usr/bin/env node\n", { mode: 0o755 })
        const facts = ProcessSandbox.host()
        expect(ProcessSandbox.launcher(program, undefined, [], workspaceRoot, facts)).toEqual({
          program,
          reads: [pkg]
        })
        // A declared executable or its bin directory does not cover sibling modules.
        for (const granted of [[program], [NodePath.dirname(program)]]) {
          expect(ProcessSandbox.launcher(program, undefined, granted, workspaceRoot, facts)).toEqual({
            program,
            reads: [pkg]
          })
        }
        expect(ProcessSandbox.launcher(program, undefined, [pkg], workspaceRoot, facts)).toEqual({
          program,
          reads: []
        })
        expect(facts.packageDirectory!(NodePath.join(outside, "absent"))).toBe(false)
      } finally {
        NodeFs.rmSync(base, { recursive: true, force: true })
      }
    }
  )

  const bwrap = process.platform === "linux" ? ProcessSandbox.host().executable("bwrap") : undefined
  // Linux only: bubblewrap exists nowhere else, so macOS and Windows skip this and ubuntu CI is its evidence.
  it.skipIf(bwrap === undefined)("runs a confined package-manager script that lives outside every grant", () => {
    const { base, workspaceRoot, outside } = writeFixture()
    try {
      const pkg = NodePath.join(outside, "node_modules/fake-pm")
      const bin = NodePath.join(outside, "node_modules/.bin")
      NodeFs.mkdirSync(NodePath.join(pkg, "bin"), { recursive: true })
      NodeFs.mkdirSync(bin, { recursive: true })
      NodeFs.writeFileSync(NodePath.join(pkg, "package.json"), "{\"name\":\"fake-pm\"}")
      NodeFs.writeFileSync(NodePath.join(pkg, "bin/package.json"), "{\"type\":\"module\"}")
      NodeFs.writeFileSync(NodePath.join(pkg, "lib.cjs"), "module.exports = \"fake-pm-ok\"\n")
      NodeFs.writeFileSync(
        NodePath.join(pkg, "bin/fake-pm.cjs"),
        "#!/usr/bin/env node\nprocess.stdout.write(require(\"../lib.cjs\"))\n",
        { mode: 0o755 }
      )
      NodeFs.symlinkSync("../fake-pm/bin/fake-pm.cjs", NodePath.join(bin, "fake-pm"))
      const tmp = NodePath.join(workspaceRoot, ".tmp")
      NodeFs.mkdirSync(NodePath.join(tmp, "home"), { recursive: true })
      const hostFacts = ProcessSandbox.host()
      const run = (command: ReadonlyArray<string>, path: string) => {
        const result = ProcessSandbox.plan(
          { network: "none", reads: [], writes: [] },
          { workspaceRoot, cwd: workspaceRoot, tmp },
          hostFacts
        )
        if (result === undefined || ProcessSandbox.isUnenforceable(result)) throw new Error("bubblewrap unavailable")
        const wrapped = ProcessSandbox.wrap(result, command, { PATH: path }, hostFacts)
        return spawnSync(wrapped.argv[0]!, wrapped.argv.slice(1), {
          encoding: "utf8",
          timeout: 20_000,
          env: { ...process.env, NODE_OPTIONS: "", PATH: path, ...wrapped.env }
        })
      }
      // The same package behind a cmd-shim script, as `pnpm self-update` installs pnpm under
      // `pnpm/action-setup`: the script runs node on a path relative to itself, outside every grant.
      const shims = NodePath.join(outside, "pnpm-home/bin")
      const named = NodePath.join(outside, "pnpm-home/global/node_modules/fake-pm/bin/fake-pm.cjs")
      NodeFs.mkdirSync(shims, { recursive: true })
      NodeFs.mkdirSync(NodePath.dirname(NodePath.dirname(NodePath.dirname(named))), { recursive: true })
      NodeFs.symlinkSync(pkg, NodePath.dirname(NodePath.dirname(named)))
      NodeFs.writeFileSync(
        NodePath.join(shims, "shim-pm"),
        "#!/bin/sh\nbasedir=$(dirname \"$0\")\n"
          + "exec node \"$basedir/../global/node_modules/fake-pm/bin/fake-pm.cjs\" \"$@\"\n"
          + `# cmd-shim-target=${named}\n`,
        { mode: 0o755 }
      )
      const path = [bin, shims, ...(process.env["PATH"] ?? "").split(":"), NodePath.dirname(process.execPath)].join(":")
      const fake = run(["fake-pm"], path)
      expect(fake.status, fake.stderr).toBe(0)
      expect(fake.stdout).toBe("fake-pm-ok")
      const shimmed = run(["shim-pm"], path)
      expect(shimmed.status, shimmed.stderr).toBe(0)
      expect(shimmed.stdout).toBe("fake-pm-ok")
      const pnpm = hostFacts.executable("pnpm")
      if (pnpm !== undefined) {
        const real = run(["pnpm", "--version"], path)
        expect(real.stderr).not.toContain("execvp")
        expect(real.status, real.stderr).toBe(0)
        expect(real.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/)
      }
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })
})

describe("mechanism selection", () => {
  it("selects the native mechanism on each supported platform", () => {
    expect(ProcessSandbox.select(request, linux)).toEqual({ _tag: "bubblewrap", executable: "/usr/bin/bwrap" })
    expect(ProcessSandbox.select(request, darwin)).toEqual({ _tag: "seatbelt", executable: "/usr/bin/sandbox-exec" })
  })

  it.each(
    [
      ["linux", "bwrap"],
      ["darwin", "/usr/bin/sandbox-exec"],
      ["win32", "docker image"]
    ] as const
  )("refuses a %s host missing %s", (platform, missing) => {
    expect(ProcessSandbox.select(request, host(platform))).toMatchObject({
      _tag: "@smthrs/platform-node/SandboxUnenforceable",
      platform,
      missing
    })
  })

  it("refuses loopback on Linux instead of opening all host networking", () => {
    expect(ProcessSandbox.select({ ...request, network: "loopback" }, linux)).toMatchObject({
      mechanism: "bubblewrap",
      missing: "network: true"
    })
  })

  it("honors a declared Docker image and refuses a missing executable", () => {
    const docker: ProcessSandbox.Request = { ...request, mechanism: { _tag: "docker", image: "node:22" } }
    expect(ProcessSandbox.select(docker, windows)).toEqual({
      _tag: "docker",
      executable: "C:\\docker.exe",
      image: "node:22"
    })
    expect(ProcessSandbox.select(docker, host("win32"))).toMatchObject({ mechanism: "docker", missing: "docker" })
  })

  it("refuses a launcher a confined write could plant inside the workspace or link into it (#4999)", () => {
    const location = { workspaceRoot: root, cwd: root, tmp: "/work/private" }
    const refused = { missing: "launcher outside the workspace" }
    expect(ProcessSandbox.plan(request, location, host("linux", { bwrap: `${root}/node_modules/.bin/bwrap` })))
      .toMatchObject({ ...refused, mechanism: "bubblewrap" })
    const linked = { ...linux, realpath: (path: string) => path === "/usr/bin/bwrap" ? `${root}/.bin/bwrap` : path }
    expect(ProcessSandbox.plan(request, location, linked)).toMatchObject({ ...refused, mechanism: "bubblewrap" })
    const docker: ProcessSandbox.Request = { ...request, mechanism: { _tag: "docker", image: "node:22" } }
    expect(ProcessSandbox.plan(docker, location, host("linux", { docker: `${root}/bin/docker` })))
      .toMatchObject({ ...refused, mechanism: "docker" })
    expect(ProcessSandbox.isUnenforceable(ProcessSandbox.plan(request, location, linux))).toBe(false)
  })

  it("never searches a relative PATH entry, which names a directory below the current one (#4999)", () => {
    const { base } = writeFixture()
    let cleanup = base
    try {
      let fixtureRoot = base
      if (NodePath.isAbsolute(NodePath.relative(process.cwd(), base))) {
        fixtureRoot = NodeFs.mkdtempSync(NodePath.join(process.cwd(), ".smthrs-rel-path-"))
        cleanup = fixtureRoot
      }
      const bin = NodePath.join(fixtureRoot, "bin")
      NodeFs.mkdirSync(bin)
      NodeFs.writeFileSync(NodePath.join(bin, "bwrap"), "#!/bin/sh\n", { mode: 0o755 })
      const relativeBin = NodePath.relative(process.cwd(), bin)
      expect(NodePath.isAbsolute(relativeBin)).toBe(false)
      // The relative spelling reaches the same file from the test's current directory.
      expect(ProcessSandbox.host({ PATH: relativeBin }).executable("bwrap")).toBeUndefined()
      expect(ProcessSandbox.host({ PATH: bin }).executable("bwrap")).toBe(NodePath.join(bin, "bwrap"))
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
      if (cleanup !== base) NodeFs.rmSync(cleanup, { recursive: true, force: true })
    }
  })

  it("refuses bubblewrap off Linux and returns planning refusals", () => {
    expect(ProcessSandbox.select({ ...request, mechanism: { _tag: "bubblewrap" } }, darwin)).toMatchObject({
      mechanism: "bubblewrap",
      missing: "linux"
    })
    expect(ProcessSandbox.isUnenforceable(ProcessSandbox.plan(
      request,
      { workspaceRoot: root, cwd: root, tmp: "/work/private" },
      host("linux")
    ))).toBe(true)
    expect(ProcessSandbox.isUnenforceable(undefined)).toBe(false)
    expect(ProcessSandbox.isUnenforceable(null)).toBe(false)
  })
})

describe("sandbox refusal and declaration boundaries", () => {
  it("refuses write validation outside the workspace and unreadable filesystem entries", () => {
    const { base, workspaceRoot, facts } = writeFixture()
    try {
      const valid = ProcessSandbox.plan(
        { network: "none", reads: [], writes: [] },
        { workspaceRoot, cwd: workspaceRoot, tmp: NodePath.join(base, "tmp") },
        facts
      )
      if (ProcessSandbox.isUnenforceable(valid)) throw new Error("expected a plan")
      expect(() => ProcessSandbox.validateWrites({ ...valid, writes: [NodePath.join(base, "outside")] }, facts))
        .toThrow()
      const lstat = NodeFs.lstatSync
      const denied = NodePath.join(workspaceRoot, "denied")
      const stat = vi.spyOn(NodeFs, "lstatSync").mockImplementation(
        ((path: NodeFs.PathLike, ...args: Array<unknown>) => {
          if (String(path) === denied) throw Object.assign(new Error("entry unreadable"), { code: "EACCES" })
          return Reflect.apply(lstat, NodeFs, [path, ...args])
        }) as typeof NodeFs.lstatSync
      )
      syncBuiltinESMExports()
      try {
        expect(ProcessSandbox.isUnenforceable(ProcessSandbox.plan(
          { network: "none", reads: [], writes: ["denied"] },
          { workspaceRoot, cwd: workspaceRoot, tmp: NodePath.join(base, "tmp") },
          { ...facts, isSymbolicLink: undefined }
        ))).toBe(true)
      } finally {
        stat.mockRestore()
        syncBuiltinESMExports()
      }
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })

  it("keeps existing output directories exact and falls back to an external read's host spelling", () => {
    const { base, workspaceRoot, outside, facts } = writeFixture()
    try {
      NodeFs.mkdirSync(NodePath.join(workspaceRoot, "out"))
      const result = ProcessSandbox.plan(
        { network: "none", reads: [], writes: [], writeFiles: ["out"], externalReads: [outside] },
        { workspaceRoot, cwd: workspaceRoot, tmp: NodePath.join(base, "tmp") },
        { ...facts, realpath: undefined }
      )
      if (ProcessSandbox.isUnenforceable(result)) throw new Error("expected a plan")
      expect(result.writes).toEqual([NodePath.join(workspaceRoot, "out")])
      expect(result.externalReads).toEqual([outside])
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })

  it("re-closes Docker mounts under a write and omits unrelated read-only paths", () => {
    const result = planned(windows, {
      mechanism: { _tag: "docker", image: "node:22" },
      writes: ["."],
      writeFiles: [],
      readOnly: ["src", "../outside"]
    })
    const argv = ProcessSandbox.docker(result, ["true"], { HOME: "private", PATH: "/host/bin" }, windows)
    expect(argv).toContain("type=bind,src=/work/ws/src,dst=/work/ws/src,readonly")
    expect(argv).not.toContain("HOME=private")
    expect(argv).not.toContain("PATH=/host/bin")
  })

  it("keeps sibling file grants exact and absorbs files under an explicitly declared directory", () => {
    const listing: ProcessSandbox.Host = {
      ...darwin,
      exists: () => true,
      isDirectory: (path) => !path.endsWith(".ts")
    }
    const result = planned(listing, {
      reads: ["src/a/one.ts", "src/a/two.ts", "src/b/one.ts", "src/b/two.ts", "explicit", "explicit/one.ts"],
      writes: [],
      writeFiles: []
    })
    expect([...result.reads].sort()).toEqual([
      "/work/ws/explicit",
      "/work/ws/src/a/one.ts",
      "/work/ws/src/a/two.ts",
      "/work/ws/src/b/one.ts",
      "/work/ws/src/b/two.ts"
    ])
  })

  it("renders an empty argv without inventing a launcher", () => {
    const argv = ProcessSandbox.bubblewrap(planned(linux), [], linux)
    expect(argv.at(-1)).toBe("--")
  })

  it("limits diagnostics to five paths and distinguishes readable from writable denials", () => {
    const result = planned(linux, { reads: ["src"], writes: ["out"], writeFiles: [], readOnly: [] })
    const messages = Array.from({ length: 8 }, (_, index) => `EPERM: open '/work/ws/missing-${index}.txt'`).join("\n")
    const diagnosis = ProcessSandbox.diagnose(result, messages)!
    expect(diagnosis.match(/outside the declared read set/g)).toHaveLength(5)
    expect(diagnosis).not.toContain("missing-5")
    expect(ProcessSandbox.diagnose(result, "EPERM: open '/work/ws/out/present.txt'")).toContain(
      "was denied inside the declared set"
    )
  })

  it("reports a readable symlink escape as outside the read set", () => {
    const { base, workspaceRoot, outside, facts } = writeFixture()
    try {
      NodeFs.mkdirSync(NodePath.join(outside, "existing"))
      NodeFs.symlinkSync(outside, NodePath.join(workspaceRoot, "link"), "dir")
      const result = ProcessSandbox.plan(
        { network: "none", reads: ["link"], writes: [], externalReads: [outside] },
        { workspaceRoot, cwd: workspaceRoot, tmp: NodePath.join(base, "tmp") },
        facts
      )
      if (ProcessSandbox.isUnenforceable(result)) throw new Error("expected a plan")
      expect(ProcessSandbox.diagnose(result, `EPERM: open '${workspaceRoot}/link/existing'`)).toContain(
        "outside the declared read set"
      )
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })

  it("resolves Windows executable extensions and hosts without POSIX identity probes", () => {
    const { base } = writeFixture()
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!
    const uid = Object.getOwnPropertyDescriptor(process, "getuid")
    const gid = Object.getOwnPropertyDescriptor(process, "getgid")
    try {
      const executable = NodePath.join(base, "fixture.EXE")
      NodeFs.writeFileSync(executable, "fixture", { mode: 0o755 })
      Object.defineProperty(process, "platform", { ...descriptor, value: "win32" })
      Object.defineProperty(process, "getuid", { configurable: true, ...uid, value: undefined })
      Object.defineProperty(process, "getgid", { configurable: true, ...gid, value: undefined })
      const facts = ProcessSandbox.host({ PATH: base })
      expect(facts.executable("fixture")).toBe(executable)
      expect(facts.executable(executable)).toBe(executable)
      expect(facts.executable(NodePath.join(base, "missing.EXE"))).toBeUndefined()
      expect(facts.executable(base)).toBeUndefined()
      expect(facts.uid).toBeUndefined()
      expect(facts.gid).toBeUndefined()
      Object.defineProperty(process, "getuid", { configurable: true, value: () => 501 })
      Object.defineProperty(process, "getgid", { configurable: true, value: () => 20 })
      const identified = ProcessSandbox.host({})
      expect(identified.uid).toBe(501)
      expect(identified.gid).toBe(20)
      expect(ProcessSandbox.host({ PATH: base, PATHEXT: ".EXE" }).executable("fixture")).toBe(executable)
      expect(ProcessSandbox.host({}).executable("fixture")).toBeUndefined()
      expect(ProcessSandbox.environment(planned(linux), {}, "/home/dev")["COREPACK_HOME"]).toBe(
        "/home/dev/AppData/Local/node/corepack"
      )
      Object.defineProperty(process, "platform", { ...descriptor, value: "linux" })
      expect(ProcessSandbox.environment(planned(linux), {}, "/home/dev")["COREPACK_HOME"]).toBe(
        "/home/dev/.cache/node/corepack"
      )
    } finally {
      Object.defineProperty(process, "platform", descriptor)
      uid === undefined ? Reflect.deleteProperty(process, "getuid") : Object.defineProperty(process, "getuid", uid)
      gid === undefined ? Reflect.deleteProperty(process, "getgid") : Object.defineProperty(process, "getgid", gid)
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })
})

describe("host runtime lookup boundaries", () => {
  it("reads a shim's program from the line cmd-shim writes, and no program from any other file", () => {
    const { base } = writeFixture()
    try {
      const write = (name: string, text: string) => {
        const file = NodePath.join(base, name)
        NodeFs.writeFileSync(file, text, { mode: 0o755 })
        return file
      }
      const facts = ProcessSandbox.host({})
      const shim = write(
        "shim",
        "#!/bin/sh\nexec node \"$basedir/pm.mjs\" \"$@\"\n# cmd-shim-target=/opt/pm/bin/pm.mjs\n"
      )
      expect(facts.shimTarget?.(shim)).toBe("/opt/pm/bin/pm.mjs")
      expect(facts.shimTarget?.(write("relative", "#!/bin/sh\n# cmd-shim-target=pm.mjs\n"))).toBeUndefined()
      expect(facts.shimTarget?.(write("plain", "#!/bin/sh\necho pm\n"))).toBeUndefined()
      expect(facts.shimTarget?.(write("binary", "\u007fELF\n# cmd-shim-target=/opt/pm/bin/pm.mjs\n"))).toBeUndefined()
      const large = `#!/bin/sh\n${"#".repeat(64 * 1024)}\n# cmd-shim-target=/opt/pm/bin/pm.mjs\n`
      expect(facts.shimTarget?.(write("large", large))).toBeUndefined()
      expect(facts.shimTarget?.(NodePath.join(base, "missing"))).toBeUndefined()
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })

  it("asks xcode-select for the developer tree only on macOS with no DEVELOPER_DIR, and survives its absence", () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!
    const calls: Array<ReadonlyArray<unknown>> = []
    let selected: string | Error = "/Applications/Xcode_26.6.app/Contents/Developer\n"
    const select = vi.spyOn(NodeChildProcess, "execFileSync").mockImplementation(
      ((...args: ReadonlyArray<unknown>) => {
        calls.push(args)
        if (selected instanceof Error) throw selected
        return selected
      }) as typeof NodeChildProcess.execFileSync
    )
    syncBuiltinESMExports()
    try {
      Object.defineProperty(process, "platform", { ...descriptor, value: "darwin" })
      expect(ProcessSandbox.host({}).developerDirectory).toBe("/Applications/Xcode_26.6.app/Contents/Developer")
      expect(calls).toEqual([["/usr/bin/xcode-select", ["-p"], { encoding: "utf8", timeout: 2_000 }]])
      selected = new Error("xcode-select: error: unable to get active developer directory")
      expect(ProcessSandbox.host({}).developerDirectory).toBeUndefined()
      expect(ProcessSandbox.host({ DEVELOPER_DIR: "/Library/Developer/CommandLineTools" }).developerDirectory)
        .toBe("/Library/Developer/CommandLineTools")
      Object.defineProperty(process, "platform", { ...descriptor, value: "linux" })
      expect(ProcessSandbox.host({}).developerDirectory).toBeUndefined()
      expect(calls).toHaveLength(2)
    } finally {
      Object.defineProperty(process, "platform", descriptor)
      select.mockRestore()
      syncBuiltinESMExports()
    }
  })

  it("honors an explicit developer tree and Windows cache environment", () => {
    expect(ProcessSandbox.host({ DEVELOPER_DIR: "/Applications/Selected/Developer" }).developerDirectory).toBe(
      "/Applications/Selected/Developer"
    )
    expect(ProcessSandbox.environment(planned(linux), { LOCALAPPDATA: "/windows/cache" }, "/home/dev")["COREPACK_HOME"])
      .toBe("/windows/cache/node/corepack")
  })

  it("uses the launcher spelling when a canonical executable lookup is unavailable", () => {
    const facts: ProcessSandbox.Host = {
      ...linux,
      executable: (name) => name === "/usr/bin/tool" || name === "tool" ? "/opt/tool" : linux.executable(name),
      realpath: (path) => path === "/opt/tool" ? undefined : path
    }
    const argv = ProcessSandbox.bubblewrap(planned(facts), ["/usr/bin/tool"], facts)
    expect(argv).toContain("/opt/tool")
    expect(argv.slice(-2)).toEqual(["--", "/opt/tool"])
  })
})

describe("diagnostic ordering", () => {
  it("sorts denied paths and names a read-only grant's write boundary", () => {
    const result = planned(linux)
    const note = ProcessSandbox.diagnose(result, "EPERM: open '/work/ws/z.txt'\nEPERM: open '/work/ws/a.txt'")!
    expect(note.indexOf("a.txt")).toBeLessThan(note.indexOf("z.txt"))
    expect(ProcessSandbox.diagnose(result, "EPERM: open '/work/ws/src/a.ts'")).toContain(
      "outside the declared write set"
    )
  })
})

describe("strict native seatbelt policy", () => {
  it("denies credential writes when the workspace contains the host home", () => {
    const facts = { ...darwin, home: "/work/ws/home" }
    const profile = ProcessSandbox.seatbelt(planned(facts, { strict: true, writes: ["."], writeFiles: [] }), facts)
    const writeDenies = profile.match(/\(deny file-write\* .*?\)\)/g) ?? []
    expect(writeDenies.some((rule) => rule.includes("(subpath \"/work/ws/home/.ssh\")"))).toBe(true)
    const build = ProcessSandbox.seatbelt(planned(facts, { writes: ["."], writeFiles: [] }), facts)
    expect((build.match(/\(deny file-write\* .*?\)\)/g) ?? [])
      .some((rule) => rule.includes("(subpath \"/work/ws/home/.ssh\")"))).toBe(false)
  })

  it("admits ancestor metadata without exposing unrelated workspace metadata or directory listings", () => {
    const result = planned(darwin, { strict: true, reads: ["src/a.ts"], writes: [], writeFiles: [] })
    const profile = ProcessSandbox.seatbelt({ ...result, cwd: "/work/ws/nested/cwd" }, linux)
    expect(profile).not.toContain("(allow file-read-metadata (subpath \"/work/ws\"))")
    const metadata = profile.match(/\(allow file-read-metadata(?: \(literal "[^"]+"\))+\)/g)!
      .find((rule) => rule.includes("(literal \"/work/ws\")"))!
    for (const path of ["/work/ws", "/work/ws/nested", "/work/ws/nested/cwd", "/work/ws/src"]) {
      expect(metadata).toContain(`(literal "${path}")`)
    }
    expect(profile).not.toContain("(allow file-read* (literal \"/work/ws\")")
    expect(profile).toContain("(subpath \"/work/ws/src/a.ts\")")
  })

  it("does not grant raw device access or host delegation", () => {
    const profile = ProcessSandbox.seatbelt(planned(darwin, { strict: true, unixSockets: false }), linux)
    expect(profile).toContain("(deny default)")
    expect(profile).toContain("(allow process-exec)")
    expect(profile).not.toContain("(allow default)")
    expect(profile).not.toContain("(subpath \"/dev\")")
    expect(profile).toContain("(literal \"/dev/null\")")
    expect(profile).not.toContain("(allow sysctl-read)")
    expect(profile).not.toContain("sysctl-name-prefix \"kern.proc\"")
    expect(profile).not.toContain("(allow mach-lookup")
    expect(profile).not.toContain("(allow job-creation")
    expect(profile).not.toContain("(allow appleevent-send")
  })
})

describe("portable sandbox refusal contracts", () => {
  it("refuses Docker loopback networking before granting a wider network", () => {
    expect(ProcessSandbox.select({
      network: "loopback",
      mechanism: { _tag: "docker", image: "fixture" }
    }, windows)).toMatchObject({ _tag: "@smthrs/platform-node/SandboxUnenforceable", missing: "network: true" })
  })

  it("refuses a file declared as a writable directory instead of granting its parent", () => {
    const result = ProcessSandbox.plan(
      { network: "none", reads: [], writes: ["src/a.ts"] },
      { workspaceRoot: root, cwd: root, tmp: `${root}/.tmp` },
      linux
    )
    expect(result).toMatchObject({ _tag: "@smthrs/platform-node/SandboxUnenforceable", missing: "directory write" })
  })

  it("refuses an absent read-only subtree inside a writable bubblewrap mount", () => {
    const result = planned(linux, { writes: ["dist"], writeFiles: [], readOnly: ["dist/private"] })
    expect(() => ProcessSandbox.bubblewrap(result, ["true"], linux))
      .toThrow(/a missing readOnly path cannot be sealed/)
  })

  it("renders explicit read denials under seatbelt grants", () => {
    const result = { ...planned(darwin), readDenies: [`${root}/private`] }
    expect(ProcessSandbox.seatbelt(result, darwin))
      .toContain("(deny file-read* (subpath \"/work/ws/private\"))")
  })

  it("rechecks loopback-only networking when rendering an existing Docker plan", () => {
    const result = {
      ...planned(windows, { mechanism: { _tag: "docker", image: "fixture" } }),
      network: "loopback" as const
    }
    expect(() => ProcessSandbox.docker(result, ["true"], {}, windows, "fixture"))
      .toThrow(/docker cannot render loopback-only networking/)
  })
})

it("resolves declared reads through the native filesystem when no realpath adapter is supplied", () => {
  const { base, workspaceRoot, facts } = writeFixture()
  try {
    const input = NodePath.join(workspaceRoot, "input.txt")
    NodeFs.writeFileSync(input, "input")
    const result = ProcessSandbox.plan(
      { network: "none", reads: ["input.txt"], writes: [] },
      { workspaceRoot, cwd: workspaceRoot, tmp: NodePath.join(workspaceRoot, ".tmp") },
      { ...facts, realpath: undefined }
    )
    expect(result).toMatchObject({ reads: [input], externalReads: [] })
  } finally {
    NodeFs.rmSync(base, { recursive: true, force: true })
  }
})

describe("destination broker mounts", () => {
  const brokerRoot = "/tmp/.smthrs-egress"
  const socket = brokerRoot + "/run-owner/p.sock"
  it("masks broad grants before restoring only the owning broker socket", () => {
    const base = planned(linux)
    const argv = ProcessSandbox.bubblewrap(
      {
        ...base,
        externalReads: [brokerRoot],
        destinationSocket: socket
      },
      ["true"],
      linux
    )
    const broad = argv.findIndex((value, index) => value === brokerRoot && argv[index - 1] === "--ro-bind")
    const mask = argv.findIndex((value, index) => value === brokerRoot && argv[index - 1] === "--tmpfs")
    const own = argv.indexOf(socket)
    expect(argv.slice(own - 1, own + 2)).toEqual(["--ro-bind", socket, socket])
    expect(argv.lastIndexOf(brokerRoot)).toBeLessThan(own)
    expect(argv[argv.lastIndexOf(brokerRoot) - 1]).toBe("--tmpfs")
    expect(broad).toBeGreaterThan(-1)
    expect(broad).toBeLessThan(mask)
    expect(mask).toBeGreaterThan(-1)
  })
  it("masks the broker root in ordinary native and Docker sandboxes too", () => {
    const native = ProcessSandbox.bubblewrap(planned(linux), ["true"], linux)
    expect(native[native.lastIndexOf(brokerRoot) - 1]).toBe("--tmpfs")
    const docker = ProcessSandbox.docker(
      planned(windows, { mechanism: { _tag: "docker", image: "fixture" } }),
      ["true"],
      {},
      windows,
      "fixture"
    )
    expect(docker).toContain(brokerRoot + ":rw,noexec,nosuid,nodev")
  })
  it("refuses a socket outside the reserved per-run directory", () => {
    for (const destinationSocket of ["/outside/p.sock", brokerRoot + "/run-x/../p.sock", brokerRoot + "/p.sock"]) {
      expect(() => ProcessSandbox.bubblewrap({ ...planned(linux), destinationSocket }, ["true"], linux))
        .toThrow(/invalid destination broker socket/)
    }
  })
})

describe("destination broker aliases", () => {
  it("refuses directory aliases to the broker tree, its ancestors and its sockets", () => {
    for (const target of ["/tmp", "/tmp/.smthrs-egress", "/tmp/.smthrs-egress/run-other/p.sock"]) {
      const alias = root + "/broker-alias"
      const facts = { ...linux, realpath: (path: string) => path === alias ? target : path }
      expect(() => ProcessSandbox.bubblewrap({ ...planned(linux), reads: [alias] }, ["true"], facts))
        .toThrow(/aliases the private destination broker tree/)
      expect(() =>
        ProcessSandbox.docker(
          {
            ...planned(windows, { mechanism: { _tag: "docker", image: "fixture" } }),
            reads: [alias]
          },
          ["true"],
          {},
          { ...windows, realpath: facts.realpath },
          "fixture"
        )
      )
        .toThrow(/aliases the private destination broker tree/)
    }
  })
})

describe("link inputs", () => {
  const alias = { path: "consumer/alias", target: "agent" }

  it("plans a link at its absolute path with its target string, and never as a read", () => {
    const plan = planned(linux, { links: [alias] })
    expect(plan.links).toEqual([{ path: "/work/ws/consumer/alias", target: "agent" }])
    expect(plan.reads).not.toContain("/work/ws/consumer/alias")
  })

  it.each([
    ["an absolute target", "/etc/hostname"],
    ["a target that climbs out of the workspace", "../../outside"],
    ["a Windows drive target", "C:/tools"]
  ])("places a link with %s as a link, and grants nothing through it", (_, target) => {
    const plan = planned(linux, { links: [{ path: "consumer/alias", target }] })
    expect(plan.links).toEqual([{ path: "/work/ws/consumer/alias", target }])
    expect(plan.reads).toEqual(planned(linux).reads)
    expect(plan.externalReads).toEqual(planned(linux).externalReads)
  })

  it("refuses a link whose own path is outside the workspace, naming it", () => {
    const result = ProcessSandbox.plan(
      { ...request, links: [{ path: "../alias", target: "agent" }] },
      { workspaceRoot: root, cwd: `${root}/pkg`, tmp: "/work/ws/.flows/sandbox/run1" },
      linux
    )
    expect(ProcessSandbox.isUnenforceable(result)).toBe(true)
    expect(result).toMatchObject({
      message: expect.stringContaining("the link input ../alias is outside the workspace")
    })
  })

  it("refuses links under docker, whose bind would grant what the link points at", () => {
    const result = ProcessSandbox.plan(
      { ...request, mechanism: { _tag: "docker", image: "node:22" }, links: [alias] },
      { workspaceRoot: root, cwd: `${root}/pkg`, tmp: "/work/ws/.flows/sandbox/run1" },
      host("linux", { docker: "/usr/bin/docker" }, ["/work/ws/src/a.ts"], ["/work/ws/node_modules"])
    )
    expect(ProcessSandbox.isUnenforceable(result)).toBe(true)
    expect(result).toMatchObject({ message: expect.stringContaining("/work/ws/consumer/alias") })
  })

  it("creates the link in the workspace tmpfs before the read-only remount, and never binds it", () => {
    const argv = ProcessSandbox.bubblewrap(planned(linux, { links: [alias] }), ["true"], linux)
    const at = argv.indexOf("--symlink")
    expect(argv.slice(at, at + 3)).toEqual(["--symlink", "agent", "/work/ws/consumer/alias"])
    expect(at).toBeGreaterThan(argv.indexOf("/work/ws"))
    expect(at).toBeLessThan(argv.lastIndexOf("--remount-ro"))
    expect(argv.join(" ")).not.toContain("--ro-bind /work/ws/consumer/alias")
  })

  it("leaves a link inside a bound read or write to the host's own copy of it", () => {
    const facts = host("linux", { bwrap: "/usr/bin/bwrap" }, ["/work/ws/src/a.ts"], [
      "/work/ws/node_modules",
      "/work/ws/dist",
      "/work/ws/consumer"
    ])
    const argv = ProcessSandbox.bubblewrap(
      planned(facts, { reads: ["consumer"], links: [alias, { path: "dist/alias", target: "../consumer" }] }),
      ["true"],
      facts
    )
    expect(argv).not.toContain("--symlink")
  })

  it.skipIf(process.platform !== "darwin" && process.platform !== "linux").each([false, true])(
    "places the link under the native kernel sandbox and grants nothing through it (strict %s)",
    (strict) => {
      const { base, workspaceRoot } = writeFixture()
      try {
        NodeFs.mkdirSync(NodePath.join(workspaceRoot, "consumer/agent"), { recursive: true })
        NodeFs.writeFileSync(NodePath.join(workspaceRoot, "consumer/agent/index.js"), "agent")
        NodeFs.symlinkSync("agent", NodePath.join(workspaceRoot, "consumer/alias"))
        const tmp = NodePath.join(workspaceRoot, ".tmp")
        NodeFs.mkdirSync(NodePath.join(tmp, "home"), { recursive: true })
        const run = (reads: ReadonlyArray<string>, script: string) => {
          const facts = ProcessSandbox.host()
          const result = ProcessSandbox.plan(
            { network: "none", strict, reads, links: [alias], writes: [] },
            { workspaceRoot, cwd: workspaceRoot, tmp },
            facts
          )
          if (result === undefined || ProcessSandbox.isUnenforceable(result)) {
            throw new Error("native sandbox unavailable")
          }
          const wrapped = ProcessSandbox.wrap(result, ["/bin/sh", "-c", script], {}, facts)
          return spawnSync(wrapped.argv[0]!, wrapped.argv.slice(1), {
            cwd: workspaceRoot,
            encoding: "utf8",
            timeout: 10_000,
            env: { ...process.env, ...wrapped.env }
          })
        }
        const link = run([], "readlink consumer/alias")
        expect(link.status, link.stderr).toBe(0)
        expect(link.stdout.trim()).toBe("agent")
        const through = run([], "cat consumer/alias/index.js")
        expect(through.status).not.toBe(0)
        expect(through.stdout).not.toContain("agent")
        const declared = run(["consumer/agent/index.js"], "cat consumer/alias/index.js")
        expect(declared.status, declared.stderr).toBe(0)
        expect(declared.stdout).toBe("agent")
      } finally {
        NodeFs.rmSync(base, { recursive: true, force: true })
      }
    }
  )

  it("grants seatbelt the link itself as a literal, and nothing below it", () => {
    const profile = ProcessSandbox.seatbelt(planned(darwin, { links: [alias] }), linux)
    expect(profile).toContain("(allow file-read* (literal \"/work/ws/consumer/alias\"))")
    expect(profile).toContain("(literal \"/work/ws/consumer\")")
    expect(profile).not.toContain("(subpath \"/work/ws/consumer/alias\")")
    expect(profile).not.toContain("/work/ws/consumer/agent")
  })
})

describe("verification toolchain reads (#5436)", () => {
  const home = "/home/u"
  const nvm = `${home}/.nvm/versions/node/v22`
  const npmPackage = `${nvm}/lib/node_modules/npm`
  const facts = (overrides: Partial<ProcessSandbox.Host> = {}): ProcessSandbox.Host => ({
    ...host(
      "linux",
      { bwrap: "/usr/bin/bwrap", [`${nvm}/bin/npm`]: `${nvm}/bin/npm`, [`${nvm}/bin/node`]: `${nvm}/bin/node` },
      [`${npmPackage}/package.json`, `${nvm}/bin/node`, `${home}/.ssh`],
      [
        `${nvm}/bin`,
        npmPackage,
        "/usr/bin",
        "/opt/link",
        "/opt/real",
        home,
        "/",
        `${root}/node_modules/.bin`,
        `${home}/.ssh`,
        "/srv"
      ]
    ),
    home,
    realpath: (path) =>
      path === `${nvm}/bin/npm` ? `${npmPackage}/bin/npm-cli.js` : path === "/opt/link" ? "/opt/real" : path,
    ...overrides
  })

  it("opens each PATH directory under both spellings and each package manager's install root", () => {
    const reads = ProcessSandbox.toolchainReads(
      `${nvm}/bin:relative/bin::/usr/bin:/opt/link:/missing:${nvm}/bin/node`,
      root,
      facts()
    )
    expect(reads).toEqual(["/usr/bin", "/opt/link", "/opt/real", `${nvm}/bin`, npmPackage])
  })

  it("never opens the workspace, the home, a credential location, or an ancestor of one", () => {
    const reads = ProcessSandbox.toolchainReads(
      `/:/home:${home}:${home}/.ssh:${home}/.docker/bin:/srv:${root}/node_modules/.bin:/usr/bin`,
      "/srv/ws",
      {
        ...facts(),
        isDirectory: () => true,
        exists: () => true
      }
    )
    expect(reads).toEqual(["/usr/bin", `${root}/node_modules/.bin`])
    // The same entry is inside the workspace when the workspace is its root.
    expect(ProcessSandbox.toolchainReads(`${root}/node_modules/.bin`, root, facts())).toEqual([])
    // A link on PATH that resolves into the workspace would bind that tree under a second name.
    expect(ProcessSandbox.toolchainReads("/opt/alias:/usr/bin", root, {
      ...facts(),
      isDirectory: () => true,
      exists: () => true,
      realpath: (path) => path === "/opt/alias" ? `${root}/node_modules/.bin` : path
    })).toEqual(["/usr/bin"])
  })

  it("falls back to the host lookup with no PATH, and to the spelled entry with no realpath probe", () => {
    const lookup = facts({ executable: (name) => name === "npm" ? `${nvm}/bin/npm` : undefined })
    expect(ProcessSandbox.toolchainReads(undefined, root, lookup)).toEqual([npmPackage])
    const { realpath: _, ...bare } = facts({ home: undefined })
    expect(ProcessSandbox.toolchainReads("/opt/link", root, bare)).toEqual(["/opt/link"])
  })
})

describe("hidden workspace entries (#5436)", () => {
  const listing: Readonly<Record<string, ReadonlyArray<string>>> = {
    [root]: [".env", ".ENV.local", ".environment", "env", "node_modules", "src", "linked", ".envlink", "locked"],
    [`${root}/src`]: [".env.test", "config", "a.ts"],
    [`${root}/src/config`]: [".Env"],
    [`${root}/node_modules`]: [".env"],
    [`${root}/.environment`]: [".env"],
    [`${root}/locked`]: []
  }
  const directories = [root, `${root}/src`, `${root}/src/config`, `${root}/node_modules`, `${root}/.environment`]
  const facts: ProcessSandbox.Host = {
    ...host("linux", { bwrap: "/usr/bin/bwrap" }, [], [...directories, `${root}/linked`, `${root}/locked`]),
    entries: (directory) => listing[directory],
    isSymbolicLink: (path) => path === `${root}/linked` || path === `${root}/.envlink`
  }

  it("finds every entry a prefix names, in any case and under a dependency tree, without following links", () => {
    expect(ProcessSandbox.hiddenEntries(root, [".env"], [], facts)).toEqual([
      `${root}/.ENV.local`,
      `${root}/.env`,
      `${root}/.environment`,
      // An earlier run can move a directory under node_modules, so it is searched.
      `${root}/node_modules/.env`,
      `${root}/src/.env.test`,
      `${root}/src/config/.Env`
    ])
  })

  it("leaves out what the operator reopened and a prefix a pattern rule cannot carry", () => {
    expect(ProcessSandbox.hiddenEntries(root, [".env"], [`${root}/src`, `${root}/.env`], facts)).toEqual([
      `${root}/.ENV.local`,
      `${root}/.environment`,
      `${root}/node_modules/.env`
    ])
    expect(ProcessSandbox.hiddenEntries(root, [".env/x", "a b", ""], [], facts)).toEqual([])
    expect(ProcessSandbox.hiddenEntries(root, [".env", "*"], [`${root}/src`], facts)).toHaveLength(4)
  })

  it("refuses a directory it cannot list, and probes links itself when the host has no probe", () => {
    // An entry the search cannot see would stay open: a run that removed a
    // directory's read permission must not get the next run past the mask.
    const unlistable: ProcessSandbox.Host = {
      ...facts,
      entries: (directory) => directory === `${root}/locked` ? undefined : listing[directory]
    }
    expect(() => ProcessSandbox.hiddenEntries(root, [".env"], [], unlistable)).toThrow(/cannot be listed/)
    const { entries: _, ...unlisted } = facts
    expect(() => ProcessSandbox.hiddenEntries(root, [".env"], [], unlisted)).toThrow(/cannot be listed/)
    // With no name to hide there is nothing to search for.
    expect(ProcessSandbox.hiddenEntries(root, [], [], unlisted)).toEqual([])
    const base = NodeFs.realpathSync(NodeFs.mkdtempSync(NodePath.join(fixtureDirectory(), "smthrs-hidden-")))
    try {
      NodeFs.mkdirSync(NodePath.join(base, "sub"))
      NodeFs.writeFileSync(NodePath.join(base, "sub/.env"), "value")
      NodeFs.symlinkSync(NodePath.join(base, "sub/.env"), NodePath.join(base, ".env.link"))
      NodeFs.symlinkSync(NodePath.join(base, "sub"), NodePath.join(base, "alias"))
      const { isSymbolicLink: __, ...real } = ProcessSandbox.host()
      expect(ProcessSandbox.hiddenEntries(base, [".env"], [], real)).toEqual([NodePath.join(base, "sub/.env")])
    } finally {
      NodeFs.rmSync(base, { recursive: true, force: true })
    }
  })

  const withHidden = (hostFacts: ProcessSandbox.Host, hidden: ProcessSandbox.Hidden): ProcessSandbox.Plan => ({
    ...planned(hostFacts, { reads: ["."], writes: ["."], writeFiles: [], readOnly: [] }),
    hidden
  })

  it("masks each hidden entry under bubblewrap after the workspace bind, and rebinds what was reopened", () => {
    const file = `${root}/.env`
    const tree = `${root}/.environment`
    const inner = `${tree}/public`
    const reopened = `${root}/src/.env.test`
    const hostFacts: ProcessSandbox.Host = {
      ...host("linux", { bwrap: "/usr/bin/bwrap" }, [file, inner, reopened], [root, tree])
    }
    const argv = ProcessSandbox.bubblewrap(
      withHidden(hostFacts, {
        prefixes: [".env"],
        paths: [file, tree],
        restored: [inner, reopened, `${tree}/missing`, `${root}/gone`]
      }),
      ["true"],
      hostFacts
    )
    const text = argv.join(" ")
    expect(text).toContain(`--ro-bind /dev/null ${file}`)
    expect(text).toContain(`--tmpfs ${tree} --ro-bind ${inner} ${inner} --remount-ro ${tree}`)
    expect(text).toContain(`--ro-bind ${reopened} ${reopened}`)
    expect(text).not.toContain("missing")
    expect(text).not.toContain(`${root}/gone`)
    expect(text.split(`--ro-bind ${inner} ${inner}`)).toHaveLength(2)
    expect(text.indexOf(`--ro-bind /dev/null ${file}`)).toBeGreaterThan(text.indexOf(`--bind ${root} ${root}`))
    // A hidden directory the operator reopened whole is bound once, read-only.
    const whole = ProcessSandbox.bubblewrap(
      withHidden(hostFacts, { prefixes: [".env"], paths: [], restored: [tree] }),
      ["true"],
      hostFacts
    ).join(" ")
    expect(whole).toContain(`--ro-bind ${tree} ${tree}`)
    expect(whole).not.toContain("--tmpfs /work/ws/.environment")
  })

  it("closes hidden names under seatbelt with one pattern after every grant, then the reopened paths", () => {
    const hostFacts = { ...darwin, exists: () => true, isDirectory: (path: string) => path === root }
    const plan = withHidden(hostFacts, { prefixes: [".env", "id_rsa"], paths: [], restored: [`${root}/.env.public`] })
    const profile = ProcessSandbox.seatbelt({ ...plan, externalReads: ["/opt/tools"] }, hostFacts)
    // The run's temporary directory is covered too: a workspace directory can be renamed into it.
    const deny = "(deny file-read* file-write* (regex #\"^(/work/ws|/work/ws/\\.flows/sandbox/run1)/(.*/)?" +
      "(\\.[eE][nN][vV]|[iI][dD]_[rR][sS][aA])[^/]*(/|$)\"))"
    // Reopened for reading only, so nothing can be moved in beside it.
    const reopen = "(allow file-read* (subpath \"/work/ws/.env.public\"))" +
      "(deny file-write* (subpath \"/work/ws/.env.public\"))"
    expect(profile.endsWith(deny + reopen)).toBe(true)
    expect(profile.indexOf(deny)).toBeGreaterThan(profile.indexOf("(subpath \"/opt/tools\")"))
    const none = ProcessSandbox.seatbelt(withHidden(hostFacts, { prefixes: [], paths: [], restored: [] }), hostFacts)
    expect(none).not.toContain("regex")
    const closed = ProcessSandbox.seatbelt(
      withHidden(hostFacts, { prefixes: [".env"], paths: [], restored: [] }),
      hostFacts
    )
    expect(closed.endsWith("[^/]*(/|$)\"))")).toBe(true)
  })

  it("escapes the workspace path in the seatbelt pattern and refuses what a pattern cannot carry", () => {
    const odd = "/work/a.b (c)+[d]"
    const hostFacts = { ...darwin, exists: () => true, isDirectory: () => true }
    const at = (workspaceRoot: string, prefixes: ReadonlyArray<string>): ProcessSandbox.Plan => ({
      ...planned(hostFacts, { reads: [], writes: [], writeFiles: [], readOnly: [] }),
      workspaceRoot,
      cwd: workspaceRoot,
      hidden: { prefixes, paths: [], restored: [] }
    })
    expect(ProcessSandbox.seatbelt(at(odd, [".env"]), hostFacts))
      .toContain(
        "(regex #\"^(/work/a\\.b \\(c\\)\\+\\[d\\]|/work/ws/\\.flows/sandbox/run1)/(.*/)?(\\.[eE][nN][vV])[^/]*(/|$)\")"
      )
    for (const [workspaceRoot, prefix] of [["/work/a\"b", ".env"], ["/work/a\nb", ".env"], [root, ".env*"]] as const) {
      expect(() => ProcessSandbox.seatbelt(at(workspaceRoot, [prefix]), hostFacts))
        .toThrow(/cannot be written as a seatbelt pattern/)
    }
  })
})

describe("a staged workspace", () => {
  const plan: ProcessSandbox.Plan = {
    mechanism: { _tag: "bubblewrap", executable: "/usr/bin/bwrap" },
    network: "none",
    workspaceRoot: "/work/ws",
    cwd: "/work/ws/src",
    reads: ["/work/ws/src/a.ts", "/work/ws/src/b.ts", "/work/ws/node_modules"],
    links: [{ path: "/work/ws/src/l.ts", target: "a.ts" }, { path: "/work/ws/src/m.ts", target: "b.ts" }],
    readDenies: [],
    writes: ["/work/ws/dist"],
    readOnly: [],
    externalReads: [],
    tmp: "/work/tmp",
    uid: 501,
    gid: 20
  }
  const stage = { directory: "/stage/workspace", files: ["/work/ws/src/a.ts"], links: ["/work/ws/src/l.ts"] }

  it("mounts the directory read-only at the workspace root and binds only what it does not hold", () => {
    const argv = ProcessSandbox.bubblewrap({ ...plan, stage: { ...stage, writable: false } }, ["true"], linux)
      .join(" ")
    expect(argv).toContain("--ro-bind /stage/workspace /work/ws --dir /work/ws/src")
    expect(argv).not.toContain("--tmpfs /work/ws ")
    expect(argv).not.toContain("/work/ws/src/a.ts /work/ws/src/a.ts")
    expect(argv).toContain("--ro-bind /work/ws/src/b.ts /work/ws/src/b.ts")
    expect(argv).toContain("--ro-bind /work/ws/node_modules /work/ws/node_modules")
    expect(argv).toContain("--bind /work/ws/dist /work/ws/dist")
    expect(argv).not.toContain("/work/ws/src/l.ts")
    expect(argv).toContain("--symlink b.ts /work/ws/src/m.ts")
    expect(argv).toContain("--remount-ro /work/ws ")
  })

  it("mounts it writable under a scratch layer, which leaves the root writable", () => {
    const argv = ProcessSandbox.bubblewrap(
      { ...plan, scratch: true, stage: { ...stage, writable: true } },
      ["true"],
      linux
    ).join(" ")
    expect(argv).toContain("--bind /stage/workspace /work/ws --dir /work/ws/src")
    expect(argv).not.toContain("--remount-ro /work/ws ")
  })

  it("keeps the empty root and every bind when there is no stage", () => {
    const argv = ProcessSandbox.bubblewrap(plan, ["true"], linux).join(" ")
    expect(argv).toContain("--tmpfs /work/ws --dir /work/ws/src")
    expect(argv).toContain("--ro-bind /work/ws/src/a.ts /work/ws/src/a.ts")
    expect(argv).toContain("--symlink a.ts /work/ws/src/l.ts")
  })

  const bwrap = ProcessSandbox.host().executable("bwrap")
  it.skipIf(process.platform !== "linux" || bwrap === undefined)(
    "names the limit this host's bubblewrap enforces, which reading arguments from a descriptor does not lift",
    () => {
      const run = (count: number, descriptor: boolean) => {
        const options = Array.from({ length: count / 2 }, () => ["--unsetenv", "SMTHRS_PROBE"]).flat()
        const head = ["--ro-bind", "/", "/"]
        if (!descriptor) return spawnSync(bwrap!, [...head, ...options, "--", "/bin/true"], { encoding: "utf8" })
        const file = NodePath.join(NodeFs.mkdtempSync(NodePath.join(fixtureDirectory(), "smthrs-args-")), "args")
        NodeFs.writeFileSync(file, [...head, ...options].map((argument) => `${argument}\0`).join(""))
        const fd = NodeFs.openSync(file, "r")
        try {
          return spawnSync(bwrap!, ["--args", "3", "--", "/bin/true"], {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe", fd]
          })
        } finally {
          NodeFs.closeSync(fd)
          NodeFs.rmSync(NodePath.dirname(file), { recursive: true, force: true })
        }
      }
      const under = ProcessSandbox.bubblewrapArgumentLimit - 100
      const over = ProcessSandbox.bubblewrapArgumentLimit + 100
      for (const descriptor of [false, true]) {
        expect(run(under, descriptor).status).toBe(0)
        expect(run(over, descriptor).stderr).toContain("Exceeded maximum number of arguments")
      }
    }
  )

  it("splits semicolon-delimited Windows PATH entries without breaking drive letters", () => {
    const winHost = {
      ...host("linux", { bwrap: "/usr/bin/bwrap", "C:\\tools\\mytool": "C:\\tools\\mytool" }, ["C:\\tools\\mytool"], [
        "C:\\tools",
        "C:\\work"
      ]),
      entries: (candidate: string) => (candidate === "C:\\tools" ? ["mytool"] : []),
      realpath: (candidate: string) => candidate
    }
    const reads = ProcessSandbox.toolchainReads("C:\\tools;C:\\other", "C:\\work", winHost)
    expect(reads).toContain("C:\\tools")
    const mixedReads = ProcessSandbox.toolchainReads("C:\\tools:/usr/bin", "C:\\work", winHost)
    expect(mixedReads).toContain("C:\\tools")
    const slashHost = {
      ...host("linux", { bwrap: "/usr/bin/bwrap" }, [], ["C:/tools", "C:/work"]),
      entries: (candidate: string) => (candidate === "C:/tools" ? ["mytool"] : []),
      realpath: (candidate: string) => candidate
    }
    const slashReads = ProcessSandbox.toolchainReads("C:/tools:/usr/bin", "C:/work", slashHost)
    expect(slashReads).toContain("C:/tools")
    const found = ProcessSandbox.plan(
      {
        network: "none",
        reads: [],
        writes: []
      },
      { workspaceRoot: "C:\\work", cwd: "C:\\work", tmp: "C:\\tmp" },
      winHost
    )
    expect(found).toBeDefined()
  })
})
