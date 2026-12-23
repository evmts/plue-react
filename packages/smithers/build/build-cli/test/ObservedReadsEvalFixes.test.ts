import { Smithers as S } from "@smthrs/targets"
import * as Effect from "effect/Effect"
import * as Fs from "node:fs"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import * as ObservedReads from "../src/internal/ObservedReads.ts"
import { executeEffect, ExecutionServices, executionServicesLive } from "../src/internal/PackageRunner.ts"
import { plan } from "../src/PackageExec.ts"
import { PackageIndex } from "../src/PackageIndex.ts"

const dirs: Array<string> = []
afterAll(() => {
  for (const dir of dirs) Fs.rmSync(dir, { recursive: true, force: true })
})

const tempDir = (prefix: string): string => {
  const dir = Fs.realpathSync(Fs.mkdtempSync(Path.join(Os.tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

const read = (trace: string, cwd = "/w") =>
  ObservedReads.read(function*() {
    for (const line of trace.split("\n")) {
      if (line !== "") yield line
    }
  }, cwd)

const exec = (pid: number, program: string, ...argv: ReadonlyArray<string>): string =>
  `${pid} execve(${JSON.stringify(program)}, [${
    argv.map((word) => JSON.stringify(word)).join(", ")
  }], 0x7ffc /* 9 vars */) = 0`

const openAt = (pid: number, dir: string, path: string, flags = "O_RDONLY|O_CLOEXEC", fd = 3): string =>
  `${pid} openat(AT_FDCWD<${dir}>, ${JSON.stringify(path)}, ${flags}) = ${fd}`

const openMissing = (pid: number, dir: string, path: string): string =>
  `${pid} openat(AT_FDCWD<${dir}>, ${JSON.stringify(path)}, O_RDONLY|O_CLOEXEC) = -1 ENOENT (No such file or directory)`

const remote = (pid: number, ip = "104.16.4.34", port = 443): string =>
  `${pid} connect(3<socket:[9]>, {sa_family=AF_INET, sin_port=htons(${port}), sin_addr=inet_addr(${
    JSON.stringify(ip)
  })}, 16) = 0`

const thread = (pid: number, child: number): string =>
  `${pid} clone3({flags=CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_SIGHAND|CLONE_THREAD, stack=0x7f}, 88) = ${child}`

const forkProc = (pid: number, child: number): string =>
  `${pid} clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|SIGCHLD) = ${child}`

describe("expanded safe flags and runner forms for locked installs", () => {
  it("recognizes safe flags, boolean =true/=false forms, safe node flags, and versioned yarn outside workspace", () => {
    const locked = [
      ["npm", "ci", "--engine-strict"],
      ["npm", "ci", "--audit=false", "--fund=false", "--progress=false", "--engine-strict=true"],
      ["npm", "ci", "--registry=https://packagefeedproxy.microsoft.io/npm/", "--fetch-retries=3"],
      ["pnpm", "install", "--frozen-lockfile", "--strict-peer-dependencies", "--shamefully-hoist"],
      ["pnpm", "install", "--frozen-lockfile=true", "--prefer-offline=true"],
      ["pnpm", "install", "--frozen-lockfile=true", "--prefer-offline=false"],
      ["uv", "run", "--locked", "pytest", "--locked=false"],
      ["yarn", "--immutable", "--skip-builds", "--no-inline-builds"],
      ["bun", "install", "--frozen-lockfile", "--linker=hoisted", "--omit=optional"],
      ["node", "--no-warnings", "/usr/lib/node_modules/npm/bin/npm-cli.js", "ci", "--engine-strict"],
      ["node", "--max-old-space-size=4096", "/usr/local/lib/yarn-4.19.0.cjs", "--immutable"],
      ["node", "--disable-warning", "ExperimentalWarning", "/usr/local/lib/pnpm.cjs", "install", "--frozen-lockfile"]
    ]
    for (const argv of locked) {
      expect([argv.join(" "), ObservedReads.lockedInstall(argv, "/w")]).toEqual([argv.join(" "), true])
    }
  })

  it("negative control: rejects disabled lock flags, workspace scripts, eval node flags, and unknown flags", () => {
    const rejected = [
      ["pnpm", "--frozen-lockfile=false", "install", "--frozen-lockfile"],
      ["pnpm", "--frozen-lockfile", "install", "--frozen-lockfile=false"],
      ["pnpm", "ci", "--frozen-lockfile=false"],
      ["vp", "install", "--frozen-lockfile=false", "--immutable"],
      ["yarn", "--immutable", "install", "--frozen-lockfile=false"],
      ["cargo", "fetch", "--frozen", "--locked=false"],
      ["uv", "run", "--locked", "--frozen=false", "pytest"],
      ["pnpm", "install", "--frozen-lockfile=false"],
      ["pnpm", "install", "--no-frozen-lockfile"],
      ["yarn", "install", "--immutable=false"],
      ["yarn", "install", "--frozen-lockfile=false"],
      ["npm", "ci", "--audit=maybe"],
      ["npm", "ci", "--unknown-flag"],
      ["node", "--no-warnings", "/w/scripts/npm.js", "ci"],
      ["node", "/w/.yarn/releases/yarn-4.19.0.cjs", "--immutable"],
      ["node", "-e", "process.exit(0)", "/usr/lib/node_modules/npm/bin/npm-cli.js", "ci"],
      ["node", "--require", "./preload.js", "/usr/lib/node_modules/npm/bin/npm-cli.js", "ci"],
      ["node", "--import=./preload.js", "/usr/lib/node_modules/npm/bin/npm-cli.js", "ci"],
      ["node", "--max-old-space-size", "--no-warnings", "/usr/lib/node_modules/npm/bin/npm-cli.js", "ci"]
    ]
    for (const argv of rejected) {
      expect([argv.join(" "), ObservedReads.lockedInstall(argv, "/w")]).toEqual([argv.join(" "), false])
    }
  })
})

describe("lockfile-verified pnpm, yarn, and bun installs in lockedBuild", () => {
  it("identifies pnpm/yarn/bun installs without explicit --frozen-lockfile while rejecting unsafe flags and args", () => {
    expect(ObservedReads.lockedBuild(["pnpm", "install"], "/w")).toEqual({
      pins: ["pnpm-lock.yaml"],
      rewrites: ["pnpm-lock.yaml"],
      install: true
    })
    expect(ObservedReads.lockedBuild(["pnpm", "-C", "apps/web", "install", "--prefer-offline"], "/w")).toEqual({
      pins: ["pnpm-lock.yaml"],
      rewrites: ["pnpm-lock.yaml"],
      install: true
    })
    expect(ObservedReads.lockedBuild(["node", "/usr/local/lib/yarn-4.19.0.cjs", "install"], "/w")).toEqual({
      pins: ["yarn.lock"],
      rewrites: ["yarn.lock"],
      install: true
    })
    expect(ObservedReads.lockedBuild(["yarn"], "/w")).toEqual({
      pins: ["yarn.lock"],
      rewrites: ["yarn.lock"],
      install: true
    })
    expect(ObservedReads.lockedBuild(["bun", "install"], "/w")).toEqual({
      pins: ["bun.lock", "bun.lockb"],
      rewrites: ["bun.lock", "bun.lockb"],
      install: true
    })
    const vpLocks = ["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb"]
    expect(ObservedReads.lockedBuild(["vp", "install"], "/w")).toEqual({
      pins: vpLocks,
      rewrites: vpLocks,
      install: true
    })
    expect(ObservedReads.lockedBuild(["vp", "i", "--filter=@t3tools/scripts..."], "/w")).toEqual({
      pins: vpLocks,
      rewrites: vpLocks,
      install: true
    })
    expect(ObservedReads.lockedInstall(["vp", "install", "--frozen-lockfile"], "/w")).toBe(true)
    expect(ObservedReads.lockedInstall(["vp", "ci"], "/w")).toBe(true)
    expect(ObservedReads.lockedInstall(["vp", "install"], "/w")).toBe(false)

    // Negative controls: positional packages, disabling lockfile, --no-save, workspace scripts, and npm install.
    for (
      const bad of [
        ["pnpm", "install", "lodash"],
        ["pnpm", "install", "--no-frozen-lockfile"],
        ["pnpm", "install", "--frozen-lockfile=false"],
        ["pnpm", "install", "--prefer-frozen-lockfile=false"],
        ["pnpm", "run", "test"],
        ["vp", "install", "lodash"],
        ["vp", "install", "--no-frozen-lockfile"],
        ["vp", "install", "--frozen-lockfile=false"],
        ["vp", "install", "--immutable=false"],
        ["vp", "run", "test"],
        ["./vp", "install"],
        ["yarn", "install", "lodash"],
        ["yarn", "install", "--immutable=false"],
        ["yarn", "install", "--frozen-lockfile=false"],
        ["yarn", "--version"],
        ["yarn", "test"],
        ["bun", "install", "--no-save"],
        ["bun", "install", "--frozen-lockfile=false"],
        ["bun", "install", "lodash"],
        ["npm", "install"],
        ["node", "/w/scripts/pnpm.cjs", "install"],
        ["node", "/w/.yarn/releases/yarn-4.19.0.cjs", "install"],
        ["pnpm", "install", "&&", "curl", "https://example.com"]
      ]
    ) {
      expect([bad.join(" "), ObservedReads.lockedBuild(bad, "/w")]).toEqual([bad.join(" "), undefined])
    }
  })

  it("allows pnpm/yarn/bun network + nscd + git fetch helper + store writes when lockfile is read and unmodified", () => {
    const pnpmTrace = read([
      exec(100, "/usr/local/bin/pnpm", "pnpm", "install"),
      exec(100, "/usr/local/bin/node", "node", "/usr/local/bin/pnpm", "install"),
      openAt(100, "/w", "pnpm-lock.yaml"),
      thread(100, 101),
      "101 connect(4<socket:[10]>, {sa_family=AF_UNIX, sun_path=\"/var/run/nscd/socket\"}, 110) = 0",
      remote(101),
      openAt(101, "/w", "/home/u/.local/share/pnpm/store/v10/entry", "O_WRONLY|O_CREAT|O_TRUNC, 0644", 5),
      forkProc(100, 102),
      exec(102, "/usr/bin/git", "git", "fetch", "origin"),
      remote(102)
    ].join("\n"))
    expect(pnpmTrace.refusals).toEqual([])
    expect(pnpmTrace.fetched.has("/home/u/.local/share/pnpm/store/v10/entry")).toBe(true)

    // Supports -C / --dir subdirectory lockfile resolution.
    const subTrace = read([
      exec(100, "/usr/local/bin/pnpm", "pnpm", "-C", "apps/web", "install"),
      openAt(100, "/w", "/w/apps/web/pnpm-lock.yaml"),
      remote(100)
    ].join("\n"))
    expect(subTrace.refusals).toEqual([])

    // Supports vp install reading pnpm-lock.yaml and writing cache without rewriting lockfile.
    const vpTrace = read([
      exec(100, "/home/u/.vite-plus/bin/vp", "vp", "install", "--filter=@t3tools/scripts..."),
      openAt(100, "/w", "pnpm-lock.yaml"),
      remote(100),
      openAt(100, "/w", "/home/u/.local/share/pnpm/store/v10/vp-entry", "O_WRONLY|O_CREAT|O_TRUNC, 0644", 5)
    ].join("\n"))
    expect(vpTrace.refusals).toEqual([])
    expect(vpTrace.fetched.has("/home/u/.local/share/pnpm/store/v10/vp-entry")).toBe(true)

    // Refuses vp install when lockfile is rewritten.
    const vpRewrite = read([
      exec(100, "/home/u/.vite-plus/bin/vp", "vp", "install"),
      openAt(100, "/w", "pnpm-lock.yaml"),
      remote(100),
      openAt(100, "/w", "pnpm-lock.yaml", "O_WRONLY|O_TRUNC, 0644", 4)
    ].join("\n"))
    expect(vpRewrite.refusals).toEqual([
      "it opened a network connection (vp to 104.16.4.34 port 443), and wrote pnpm-lock.yaml: no lockfile fixed what it fetched"
    ])
  })

  it("negative control: refuses when lockfile is missing, rewritten, or a lifecycle script reaches the network", () => {
    // Missing lockfile
    const missingLock = read([
      exec(100, "/usr/local/bin/pnpm", "pnpm", "install"),
      openMissing(100, "/w", "pnpm-lock.yaml"),
      remote(100),
      openAt(100, "/w", "/home/u/.local/share/pnpm/store/v10/entry", "O_WRONLY|O_CREAT|O_TRUNC, 0644", 5)
    ].join("\n"))
    expect(missingLock.refusals).toEqual([
      "it opened a network connection (pnpm to 104.16.4.34 port 443), with no pnpm-lock.yaml to say what it fetches"
    ])
    expect(missingLock.fetched.has("/home/u/.local/share/pnpm/store/v10/entry")).toBe(false)

    // Rewritten lockfile
    const rewrittenLock = read([
      exec(100, "/usr/local/bin/yarn", "yarn", "install"),
      openAt(100, "/w", "yarn.lock"),
      remote(100),
      openAt(100, "/w", "yarn.lock", "O_WRONLY|O_TRUNC, 0644", 4),
      openAt(100, "/w", "/home/u/.cache/yarn/entry", "O_WRONLY|O_CREAT|O_TRUNC, 0644", 5)
    ].join("\n"))
    expect(rewrittenLock.refusals).toEqual([
      "it opened a network connection (yarn to 104.16.4.34 port 443), and wrote yarn.lock: no lockfile fixed what it fetched"
    ])
    expect(rewrittenLock.fetched.has("/home/u/.cache/yarn/entry")).toBe(false)

    // Lifecycle postinstall script opening a network connection is still refused
    const postinstall = read([
      exec(100, "/usr/local/bin/pnpm", "pnpm", "install"),
      openAt(100, "/w", "pnpm-lock.yaml"),
      forkProc(100, 102),
      exec(102, "/bin/sh", "sh", "-c", "curl https://example.com"),
      forkProc(102, 103),
      exec(103, "/usr/bin/curl", "curl", "https://example.com"),
      remote(103)
    ].join("\n"))
    expect(postinstall.refusals).toEqual([
      "it opened a network connection (curl to 104.16.4.34 port 443)"
    ])
  })

  it("caches across unrelated edits and invalidates when pnpm-lock.yaml or package.json changes", () => {
    const root = tempDir("eval-pnpm-lock-")
    const toolsDir = tempDir("eval-tools-")
    const fakePnpm = Path.join(toolsDir, "pnpm.cjs")
    Fs.writeFileSync(fakePnpm, "// fake pnpm\n")
    Fs.writeFileSync(Path.join(root, "package.json"), "{\"name\":\"demo\"}\n")
    Fs.writeFileSync(Path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
    Fs.writeFileSync(Path.join(root, "README.md"), "v1\n")

    const trace = read(
      [
        exec(100, process.execPath, process.execPath, fakePnpm, "install"),
        openAt(100, root, "package.json"),
        openAt(100, root, "pnpm-lock.yaml"),
        remote(100)
      ].join("\n"),
      root
    )
    expect(trace.refusals).toEqual([])

    const obs = ObservedReads.observe(trace, { root, ignore: [], startedMs: Date.now() + 5_000 })
    expect(obs).not.toHaveProperty("refusal")
    if ("refusal" in obs) return

    // Unrelated edit hits cache
    Fs.writeFileSync(Path.join(root, "README.md"), "v2\n")
    expect(ObservedReads.changed(obs.record, root)).toBeUndefined()

    // Lockfile edit invalidates cache (negative control)
    Fs.writeFileSync(Path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n# changed\n")
    expect(ObservedReads.changed(obs.record, root)).toBe("pnpm-lock.yaml changed")
  })
})

describe("lockfile-verified deno commands in lockedBuild", () => {
  it("recognizes passive deno commands and network-denied deno test/run, while rejecting net-permitted or --no-lock", () => {
    expect(ObservedReads.lockedBuild(["deno", "cache", "src/mod.ts"], "/w")).toEqual({
      pins: ["deno.lock"],
      rewrites: ["deno.lock"],
      install: true
    })
    expect(ObservedReads.lockedBuild(["deno", "check", "src/mod.ts"], "/w")).toEqual({
      pins: ["deno.lock"],
      rewrites: ["deno.lock"]
    })
    expect(ObservedReads.lockedBuild(["deno", "test", "--allow-read", "--allow-env"], "/w")).toEqual({
      pins: ["deno.lock"],
      rewrites: ["deno.lock"]
    })
    expect(ObservedReads.lockedBuild(["deno", "test", "--no-run", "-A"], "/w")).toEqual({
      pins: ["deno.lock"],
      rewrites: ["deno.lock"]
    })

    // Negative controls: any network permission or --no-lock / --lock-write MUST be rejected
    for (
      const bad of [
        ["deno", "test", "--allow-net"],
        ["deno", "test", "--allow-net=example.com"],
        ["deno", "test", "-A"],
        ["deno", "test", "--allow-all"],
        ["deno", "test", "-N"],
        ["deno", "test", "-N=example.com"],
        ["deno", "test", "-RN"],
        ["deno", "test", "-RN=example.com"],
        ["deno", "run", "-P"],
        ["deno", "run", "-P=net", "main.ts"],
        ["deno", "run", "--permission-set=net", "main.ts"],
        ["deno", "cache", "--no-lock", "src/mod.ts"],
        ["deno", "check", "--no-lock=true", "src/mod.ts"],
        ["deno", "cache", "--lock-write", "src/mod.ts"],
        ["deno", "upgrade"],
        ["/w/bin/deno", "check", "src/mod.ts"]
      ]
    ) {
      expect([bad.join(" "), ObservedReads.lockedBuild(bad, "/w")]).toEqual([bad.join(" "), undefined])
    }
  })

  it("invalidates Deno reads and misses for workspace files named latest_release.txt", () => {
    const root = tempDir("eval-deno-")
    const deno = Path.join(tempDir("eval-tools-"), "deno")
    Fs.writeFileSync(deno, "#!/bin/sh\n", { mode: 0o755 })
    Fs.mkdirSync(Path.join(root, "fixtures"))
    const file = Path.join(root, "latest_release.txt")
    Fs.writeFileSync(file, "v1\n")
    const trace = read(
      [
        exec(100, deno, "deno", "run", "--allow-read", "check.ts"),
        openAt(100, root, "latest_release.txt"),
        openMissing(100, root, "fixtures/latest_release.txt")
      ].join("\n"),
      root
    )
    const obs = ObservedReads.observe(trace, { root, ignore: [], startedMs: Date.now() + 5_000 })
    expect(obs).not.toHaveProperty("refusal")
    if ("refusal" in obs) return

    expect(ObservedReads.changed(obs.record, root)).toBeUndefined()
    Fs.writeFileSync(file, "v2\n")
    expect(ObservedReads.changed(obs.record, root)).toBe("latest_release.txt changed")
    Fs.writeFileSync(file, "v1\n")
    Fs.writeFileSync(Path.join(root, "fixtures/latest_release.txt"), "new\n")
    expect(ObservedReads.changed(obs.record, root)).toBe("fixtures/latest_release.txt now exists")
  })

  it("refuses Deno network access granted by short flags even after reading deno.lock", () => {
    for (const flag of ["-N=example.com", "-RN=example.com", "-P=net"]) {
      const trace = read([
        exec(100, "/usr/local/bin/deno", "deno", "run", flag, "check.ts"),
        openAt(100, "/w", "deno.lock"),
        remote(100)
      ].join("\n"))
      expect(trace.refusals).toEqual(["it opened a network connection (deno to 104.16.4.34 port 443)"])
    }
  })

  it("allows deno module fetch pinned by deno.lock and refuses missing/rewritten deno.lock or subprocess network", () => {
    const ok = read([
      exec(100, "/usr/local/bin/deno", "deno", "test", "--allow-read"),
      openAt(100, "/w", "deno.lock"),
      openAt(100, "/w", "/home/u/.cache/deno/latest_release.txt"),
      remote(100)
    ].join("\n"))
    expect(ok.refusals).toEqual([])
    expect(ok.found.has("/home/u/.cache/deno/latest_release.txt")).toBe(true)

    // Missing deno.lock
    const noLock = read([
      exec(100, "/usr/local/bin/deno", "deno", "test", "--allow-read"),
      openMissing(100, "/w", "deno.lock"),
      remote(100)
    ].join("\n"))
    expect(noLock.refusals).toEqual([
      "it opened a network connection (deno to 104.16.4.34 port 443), with no deno.lock to say what it fetches"
    ])

    // Rewritten deno.lock
    const rewrote = read([
      exec(100, "/usr/local/bin/deno", "deno", "cache", "mod.ts"),
      openAt(100, "/w", "deno.lock"),
      remote(100),
      openAt(100, "/w", "deno.lock", "O_WRONLY|O_TRUNC, 0644", 4)
    ].join("\n"))
    expect(rewrote.refusals).toEqual([
      "it opened a network connection (deno to 104.16.4.34 port 443), and wrote deno.lock: no lockfile fixed what it fetched"
    ])

    // Subprocess spawned by deno run --allow-run is NOT exempted
    const childNet = read([
      exec(100, "/usr/local/bin/deno", "deno", "run", "--allow-run", "script.ts"),
      openAt(100, "/w", "deno.lock"),
      forkProc(100, 102),
      exec(102, "/usr/bin/curl", "curl", "https://example.com"),
      remote(102)
    ].join("\n"))
    expect(childNet.refusals).toEqual([
      "it opened a network connection (curl to 104.16.4.34 port 443)"
    ])
  })
})

describe("preimage soundness when a step modifies a file produced or left by an earlier step", () => {
  it("never records absent ('-') as preimage when entry was found before modification", () => {
    const root = tempDir("eval-preimage-")
    const generated = Path.join(root, "generated.txt")
    Fs.writeFileSync(generated, "after\n")

    const trace = read(
      [
        exec(100, "/bin/sh", "sh", "-c", "update"),
        openAt(100, root, "generated.txt", "O_RDWR|O_CLOEXEC", 3)
      ].join("\n"),
      root
    )

    // Pristine checkout reports absent ('-') for a file an untracked earlier step created.
    const obs = ObservedReads.observe(trace, {
      root,
      ignore: [],
      startedMs: Date.now() + 5_000,
      before: () => "-"
    })
    expect("refusal" in obs).toBe(false)
    if ("refusal" in obs) return

    const row = obs.record.reads.find(([p]) => p === "generated.txt")
    expect(row).toBeDefined()
    // Must store unmeasured ('?'), NEVER absent ('-').
    expect(row?.[2]).toBe("?")

    // Negative control: when the file is absent on a later run, it must NOT falsely hit!
    Fs.unlinkSync(generated)
    expect(ObservedReads.changed(obs.record, root)).toBe("generated.txt is gone")
  })

  it("hits when a consumer modifies a producer file and its preimage is measured via found, and invalidates on change", () => {
    const root = tempDir("eval-given-preimage-")
    const artifact = Path.join(root, "dist", "state.json")
    Fs.mkdirSync(Path.dirname(artifact), { recursive: true })
    Fs.writeFileSync(artifact, "{\"v\":1}\n")
    const beforeState = ObservedReads.measure(artifact)

    // Step 2 reads and updates artifact produced by Step 1.
    Fs.writeFileSync(artifact, "{\"v\":2}\n")
    const trace = read(
      [
        exec(100, "/bin/sh", "sh", "-c", "mutate"),
        openAt(100, root, "dist/state.json", "O_RDWR|O_CLOEXEC", 3)
      ].join("\n"),
      root
    )

    const producer: ObservedReads.Producer = {
      label: "//:install",
      id: "prod-1",
      made: new Set([artifact]),
      touched: new Set([artifact])
    }

    // Run 1 (with found preimage measured before step 2 starts):
    const obs = ObservedReads.observe(trace, {
      root,
      ignore: [],
      startedMs: Date.now() + 5_000,
      producers: [producer],
      found: new Map([[artifact, beforeState]])
    })
    expect("refusal" in obs).toBe(false)
    if ("refusal" in obs) return

    const givenRow = obs.record.given?.find(([p]) => p === "dist/state.json")
    expect(givenRow).toBeDefined()
    expect(givenRow?.[3]).toBe(beforeState)

    // Positive: next commit where Step 1 produces the exact same beforeState -> CACHE HIT!
    Fs.writeFileSync(artifact, "{\"v\":1}\n")
    expect(ObservedReads.changed(obs.record, root)).toBeUndefined()

    // Negative control: Step 1 produces different bytes -> CACHE MISS!
    Fs.writeFileSync(artifact, "{\"v\":999}\n")
    expect(ObservedReads.changed(obs.record, root)).toBe("dist/state.json, which //:install left, changed")
  })

  it.skipIf(process.platform === "win32")(
    "PackageRunner foundBefore measures 4-element given rows so consumer hits on repeat runs and invalidates on producer change",
    async () => {
      const base = Fs.realpathSync(Fs.mkdtempSync(Path.join("/tmp", "ev-g-")))
      dirs.push(base)
      const root = Path.join(base, "ws")
      Fs.mkdirSync(root, { recursive: true })
      Fs.writeFileSync(Path.join(root, "seed.txt"), "pass\n")

      const tracer = Path.join(base, "tracer.sh")
      Fs.writeFileSync(
        tracer,
        [
          "#!/bin/sh",
          "while [ \"$1\" != \"-o\" ]; do shift; done",
          "out=\"$2\"",
          "while [ \"$1\" != \"--\" ]; do shift; done",
          "shift",
          "\"$@\" || exit $?",
          "case \"$*\" in",
          "  *STEP1*)",
          "    printf '100 openat(AT_FDCWD<%s>, \"seed.txt\", O_RDONLY|O_CLOEXEC) = 3\\n' \"$PWD\" > \"$out\"",
          "    printf '100 openat(AT_FDCWD<%s>, \"shared.txt\", O_WRONLY|O_CREAT|O_TRUNC, 0644) = 4\\n' \"$PWD\" >> \"$out\"",
          "    ;;",
          "  *STEP2*)",
          "    printf '200 openat(AT_FDCWD<%s>, \"shared.txt\", O_RDWR|O_CLOEXEC) = 3\\n' \"$PWD\" > \"$out\"",
          "    ;;",
          "esac"
        ].join("\n"),
        { mode: 0o755 }
      )

      const step1 = S.Shell.Test({
        sandbox: "none",
        machine: "ci",
        data: [],
        shell: "# STEP1\n/bin/cat seed.txt > shared.txt",
        observe: true
      })
      const step2 = S.Shell.Test({
        sandbox: "none",
        machine: "ci",
        data: [step1],
        shell: "# STEP2\n/usr/bin/grep -q pass shared.txt && echo done >> shared.txt",
        observe: true
      })

      const index = PackageIndex.make({
        root,
        workspace: S.Workspace("eval-runner-given", {
          repository: "git+https://example.invalid/eval-runner-given.git",
          cache: S.Cache({ directory: ".flows" }),
          host: S.Host({ bins: ["sh"] })
        }),
        factory: undefined,
        packages: [{ file: "PACKAGE.ts", packagePath: "", value: S.Package({ targets: { step1, step2 } }) }]
      })

      const services: ExecutionServices = {
        ...executionServicesLive,
        observer: () => ({ tracer })
      }
      const runOnce = async () => {
        const opts = {
          index,
          cacheDirectory: ".flows",
          verb: "auto" as const,
          patterns: ["//:step2"],
          environment: { PATH: "/usr/bin:/bin", SMTHRS_MACHINES: Path.join(base, "m") },
          log: () => {}
        }
        const planned = await plan(opts)
        const summary = await Effect.runPromise(
          executeEffect(planned, opts).pipe(Effect.provideService(ExecutionServices, services))
        )
        return Object.fromEntries(summary.results.map((r) => [r.label.split(":")[1]!, r.status]))
      }

      // Run 1: both run; step2 records 4-element given row with prior="?" (first time seeing shared.txt modified).
      expect(await runOnce()).toEqual({ step1: "ran", step2: "ran" })
      // Run 2: step1 hits, step2 runs once more with foundBefore measuring shared.txt from the 4-element given row.
      expect(await runOnce()).toEqual({ step1: "hit", step2: "ran" })
      // Run 3: BOTH hit cache! (Without the foundBefore given-row fix, step2 missed forever.)
      expect(await runOnce()).toEqual({ step1: "hit", step2: "hit" })

      // Negative control: mutating seed.txt causes step1 to write failing content -> both invalidate and step2 fails!
      Fs.writeFileSync(Path.join(root, "seed.txt"), "fail\n")
      expect(await runOnce()).toEqual({ step1: "ran", step2: "failed" })
    }
  )

  it.skipIf(process.platform === "win32")(
    "PackageRunner omits pristine checkout before() when an earlier untracked step ran on the same machine",
    async () => {
      const base = Fs.realpathSync(Fs.mkdtempSync(Path.join("/tmp", "ev-u-")))
      dirs.push(base)
      const root = Path.join(base, "ws")
      Fs.mkdirSync(root, { recursive: true })
      Fs.writeFileSync(Path.join(root, "config.txt"), "pristine-fail\n")
      Fs.writeFileSync(Path.join(root, "toggle.txt"), "rewrite\n")

      const tracer = Path.join(base, "tracer.sh")
      Fs.writeFileSync(
        tracer,
        [
          "#!/bin/sh",
          "while [ \"$1\" != \"-o\" ]; do shift; done",
          "out=\"$2\"",
          "while [ \"$1\" != \"--\" ]; do shift; done",
          "shift",
          "\"$@\" || exit $?",
          "case \"$*\" in",
          "  *PREP*)",
          "    printf '100 connect(3, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr(\"104.16.4.34\")}, 16) = 0\\n' > \"$out\"",
          "    ;;",
          "  *CHECK*)",
          "    printf '200 openat(AT_FDCWD<%s>, \"config.txt\", O_RDWR|O_CLOEXEC) = 3\\n' \"$PWD\" > \"$out\"",
          "    ;;",
          "esac"
        ].join("\n"),
        { mode: 0o755 }
      )

      // Unstored step (refused due to network) mutates an existing workspace file on the machine when toggle.txt says "rewrite".
      const prep = S.Shell.Test({
        sandbox: "none",
        machine: "ci",
        data: [],
        shell: "# PREP\nif /usr/bin/grep -q rewrite toggle.txt; then echo rewritten-pass > config.txt; fi",
        observe: true
      })
      const check = S.Shell.Test({
        sandbox: "none",
        machine: "ci",
        data: [prep],
        shell: "# CHECK\n/usr/bin/grep -q pass config.txt && echo after >> config.txt",
        observe: true
      })

      const index = PackageIndex.make({
        root,
        workspace: S.Workspace("eval-runner-untracked", {
          repository: "git+https://example.invalid/eval-runner-untracked.git",
          cache: S.Cache({ directory: ".flows" }),
          host: S.Host({ bins: ["sh"] })
        }),
        factory: undefined,
        packages: [{ file: "PACKAGE.ts", packagePath: "", value: S.Package({ targets: { prep, check } }) }]
      })

      const services: ExecutionServices = {
        ...executionServicesLive,
        observer: () => ({ tracer })
      }
      const runOnce = async () => {
        const opts = {
          index,
          cacheDirectory: ".flows",
          verb: "auto" as const,
          patterns: ["//:check"],
          environment: { PATH: "/usr/bin:/bin", SMTHRS_MACHINES: Path.join(base, "m") },
          log: () => {}
        }
        const planned = await plan(opts)
        const summary = await Effect.runPromise(
          executeEffect(planned, opts).pipe(Effect.provideService(ExecutionServices, services))
        )
        return Object.fromEntries(summary.results.map((r) => [r.label.split(":")[1]!, r.status]))
      }

      // Run 1: prep rewrites config.txt to "rewritten-pass"; check passes and overwrites config.txt.
      // Because prep ran untracked on the machine, check MUST NOT record pristine-fail from realRoot as preimage!
      expect(await runOnce()).toEqual({ prep: "ran", check: "ran" })

      // Negative control: prep no longer rewrites config.txt (so machine sees "pristine-fail").
      // If check had wrongly recorded pristine checkout's "pristine-fail" as its preimage, this would FALSELY HIT!
      Fs.writeFileSync(Path.join(root, "toggle.txt"), "keep\n")
      expect(await runOnce()).toEqual({ prep: "ran", check: "failed" })
    }
  )
})
