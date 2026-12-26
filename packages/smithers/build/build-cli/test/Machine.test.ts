/**
 * A machine, made from real workspaces: real git checkouts, real files, real
 * links. A git that fails is supplied as a function.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as Machine from "../src/internal/Machine.ts"
import * as ObservedReads from "../src/internal/ObservedReads.ts"

const posixIt = it.skipIf(process.platform === "win32")
const linuxIt = it.skipIf(process.platform !== "linux")

const temporary: Array<string> = []
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((root) => Machine.remove(root)))
})

const directory = async (name: string, base = Os.tmpdir()): Promise<string> => {
  const made = await Fs.realpath(await Fs.mkdtemp(Path.join(base, `smithers-machine-${name}-`)))
  temporary.push(made)
  return made
}

const git = (root: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", ["-c", "user.name=Machine", "-c", "user.email=machine@example.invalid", "-C", root, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trim()

const write = async (root: string, name: string, text: string, mode = 0o644): Promise<void> => {
  const file = Path.join(root, name)
  await Fs.mkdir(Path.dirname(file), { recursive: true })
  await Fs.writeFile(file, text, { mode })
  await Fs.chmod(file, mode)
}

/**
 * A checkout with one commit: two tracked files, a tracked link, an ignored
 * directory and the cache directory. `origin` is its remote.
 */
const checkout = async (): Promise<string> => {
  const root = Path.join(await directory("checkout"), "repo")
  await Fs.mkdir(root)
  git(root, "init", "--quiet", "--initial-branch=main")
  await write(root, ".gitignore", "node_modules\nout\n.flows\n")
  await write(root, "src/a.txt", "a\n")
  await write(root, "tool.sh", "#!/bin/sh\nexit 0\n", 0o755)
  await Fs.symlink("src/a.txt", Path.join(root, "link"))
  git(root, "add", "-A")
  git(root, "commit", "--quiet", "-m", "one")
  git(root, "remote", "add", "origin", "https://example.invalid/repo.git")
  await write(root, "node_modules/dep/index.js", "module.exports = 1\n")
  await write(root, "out/built", "built\n")
  await write(root, ".flows/cache/entry", "cached\n")
  return root
}

const sorted = (names: Iterable<string>): ReadonlyArray<string> => [...names].sort()

describe("where machines are kept", () => {
  it("is the directory the variable names, else the user's state directory, by the workspace's path", () => {
    const named = Machine.holding("/work/repo", { [Machine.holdingVariable]: "/kept" })
    expect(Path.dirname(named)).toBe("/kept")
    expect(Path.basename(named)).toMatch(/^[0-9a-f]{16}$/)
    expect(Machine.holding("/work/other", { [Machine.holdingVariable]: "/kept" })).not.toBe(named)
    expect(Path.dirname(Machine.holding("/work/repo", { XDG_STATE_HOME: "/state", HOME: "/home/me" })))
      .toBe("/state/smthrs/machines")
    // Never the cache directory: Biome skips a project's nested biome.json under a directory named .cache.
    expect(Path.dirname(Machine.holding("/work/repo", { XDG_CACHE_HOME: "/cache", HOME: "/home/me" })))
      .toBe("/home/me/.local/state/smthrs/machines")
    // A relative XDG_STATE_HOME is ignored, as the XDG Base Directory Specification asks.
    expect(Path.dirname(Machine.holding("/work/repo", { XDG_STATE_HOME: "state", HOME: "/home/me" })))
      .toBe("/home/me/.local/state/smthrs/machines")
  })

  it("reads only absolute kept-machine destinations", () => {
    const keep = (value?: string) => Machine.toKeep({ [Machine.keepVariable]: value })
    const dest = Path.resolve("kept/example")
    expect(keep()).toEqual(new Map())
    expect(keep("")).toEqual(new Map())
    expect(keep(JSON.stringify({ job: dest }))).toEqual(new Map([["job", dest]]))
    for (const invalid of ["{", "null", "7", "[]", "{\"job\":7}", "{\"job\":\"relative\"}"]) {
      expect(keep(invalid)).toMatchObject({ problem: expect.stringContaining(Machine.keepVariable) })
    }
  })

  posixIt("replaces the kept checkout while preserving times and links", async () => {
    const base = await directory("keep")
    const machine = Machine.named(base, "/work/repo", "job")
    const dest = Path.join(base, "exports", "job")
    await write(machine.tree, "file", "kept")
    await Fs.utimes(Path.join(machine.tree, "file"), 1000, 1000)
    await Fs.symlink("file", Path.join(machine.tree, "link"))
    await write(dest, "old", "old")
    await Machine.keep(machine, dest)
    expect(sorted(await Fs.readdir(dest))).toEqual(["file", "link"])
    expect(await Fs.readFile(Path.join(dest, "file"), "utf8")).toBe("kept")
    expect((await Fs.stat(Path.join(dest, "file"))).mtimeMs).toBe(1000_000)
    expect(await Fs.readlink(Path.join(dest, "link"))).toBe("file")
  })

  it("names the part of a path under which a tool skips a project's own configuration", () => {
    expect(Machine.skippedPart("/home/me/.local/state/smthrs/machines/abc/job/w/repo")).toBeUndefined()
    expect(Machine.skippedPart("/home/me/.cache/smthrs/machines/abc/job/w/repo")).toBe(".cache")
    expect(Machine.skippedPart("/srv/app/node_modules/x")).toBe("node_modules")
    // A name that only starts like one is not one.
    expect(Machine.skippedPart("/srv/.cachex/cache/.temp/tmp/dist/build")).toBeUndefined()
  })

  it("was the user's cache directory before, where the environment names one", () => {
    expect(Path.dirname(Machine.formerHolding("/work/repo", { HOME: "/home/me" })!))
      .toBe("/home/me/.cache/smthrs/machines")
    expect(Path.dirname(Machine.formerHolding("/work/repo", { XDG_CACHE_HOME: "/cache", HOME: "/home/me" })!))
      .toBe("/cache/smthrs/machines")
    expect(Path.basename(Machine.formerHolding("/work/repo", { HOME: "/home/me" })!))
      .toBe(Path.basename(Machine.holding("/work/repo", { HOME: "/home/me" })))
    expect(Machine.formerHolding("/work/repo", { [Machine.holdingVariable]: "/kept" })).toBeUndefined()
  })

  posixIt("removes what builds left where machines were kept before, and only this workspace's", async () => {
    const home = await directory("home")
    const environment = { HOME: home }
    const former = Machine.formerHolding("/work/repo", environment)!
    const other = Machine.formerHolding("/work/other", environment)!
    await write(former, "job/home/left", "left\n")
    await write(`${former}.gone-1-00000000`, "job/home/left", "left\n")
    await write(other, "job/home/left", "left\n")
    const kept = await Machine.prepare("/work/repo", environment)
    expect(kept).toBe(Path.join(await Fs.realpath(home), ".local/state/smthrs/machines", Path.basename(kept)))
    expect(await Fs.readdir(Path.dirname(former))).toEqual([Path.basename(other)])
  })

  posixIt(
    "refuses a directory under one a tool skips the configuration of a project under, and removes nothing",
    async () => {
      const base = await directory("kept")
      const under = Path.join(base, ".cache", "machines")
      const environment = { [Machine.holdingVariable]: under }
      await write(Machine.holding("/work/repo", environment), "job/home/left", "left\n")
      await expect(Machine.prepare("/work/repo", environment)).rejects.toThrow(
        `under a directory named .cache, where tools such as Biome skip a project's own configuration files. ` +
          `Set ${Machine.holdingVariable} to a directory with no part named .cache, .git, .hg, .output, .svn, .yarn, ` +
          `node_modules.`
      )
      expect(await Fs.readdir(Machine.holding("/work/repo", environment))).toEqual(["job"])
    }
  )

  posixIt("refuses a directory whose real path is under one a tool skips", async () => {
    const base = await directory("kept")
    await Fs.mkdir(Path.join(base, "node_modules", "real"), { recursive: true })
    await Fs.symlink(Path.join(base, "node_modules", "real"), Path.join(base, "link"))
    const environment = { [Machine.holdingVariable]: Path.join(base, "link") }
    await expect(Machine.prepare("/work/repo", environment)).rejects.toThrow("under a directory named node_modules")
  })

  it("gives each machine a directory of its own with its tree under the workspace's name", () => {
    const one = Machine.named("/kept", "/work/repo", "ci.yml:lint (node 22)")
    expect(one).toEqual({
      name: "ci.yml:lint (node 22)",
      directory: one.directory,
      tree: Path.join(one.directory, "w", "repo"),
      home: Path.join(one.directory, "home"),
      tmp: Path.join(one.directory, "tmp")
    })
    expect(Path.basename(one.directory)).toMatch(/^[0-9a-f]{16}$/)
    // Two names that read alike once their marks are replaced are still two machines.
    expect(Machine.named("/kept", "/work/repo", "ci.yml/lint (node 22)").directory).not.toBe(one.directory)
  })

  posixIt("keeps long matrix jobs distinct with space for a socket in the temporary directory", () => {
    const kept = "/tmp/smithers-ci-replay-123456/machines/ddc5e473a09bd156"
    const name = "package-manager-ci.yml:pnpm node-version=24 os=ubuntu-latest pnpm-version=10"
    const one = Machine.named(kept, "/work/repo", name)
    expect(one.name).toBe(name)
    expect(one.tmp).toBe(`${kept}/2f7ac5e53a5789d8/tmp`)
    expect(`${one.tmp}/fastify-server.socket`.length).toBeLessThan(104)
    expect(Machine.named(kept, "/work/repo", name + "0").directory).not.toBe(one.directory)
    expect(Machine.named(kept, "/work/repo", "test").tmp).toMatch(/\/test-[0-9a-f]{8}\/tmp$/)
  })

  posixIt("is made empty before a build: what an earlier build left is removed", async () => {
    const base = await directory("kept")
    const environment = { [Machine.holdingVariable]: Path.join(base, "machines") }
    const kept = await Machine.prepare("/work/repo", environment)
    expect(kept).toBe(Machine.holding("/work/repo", environment))
    await write(kept, "old/home/left", "left\n")
    expect(await Machine.prepare("/work/repo", environment)).toBe(kept)
    expect(await Fs.readdir(kept)).toEqual([])
  })

  posixIt("is set aside when a build ends, and removed by a command the build does not wait for", async () => {
    const base = await directory("kept")
    const environment = { [Machine.holdingVariable]: Path.join(base, "machines") }
    const kept = await Machine.prepare("/work/repo", environment)
    await write(kept, "job/home/go/pkg/mod/x/file", "locked\n")
    // A directory nothing can be removed from, as Go leaves its module cache.
    await Fs.chmod(Path.join(kept, "job/home/go/pkg/mod/x"), 0o555)
    const started: Array<ReadonlyArray<string>> = []
    await Machine.discard(kept, (argv) => {
      started.push(argv)
    })
    // It is gone at once for whatever looks next; what removes it has its new name.
    expect(NodeFs.existsSync(kept)).toBe(false)
    const [aside] = await Fs.readdir(Path.dirname(kept))
    expect(aside).toMatch(new RegExp(`^${Path.basename(kept)}\\.gone-${process.pid}-[0-9a-f]{8}$`))
    expect(started).toEqual([Machine.remover(Path.join(Path.dirname(kept), aside!))])
    // The command removes it, locked directory and all, with nobody waiting.
    Machine.startApart(started[0] as [string, ...Array<string>], () => undefined)
    await expect.poll(() => Fs.readdir(Path.dirname(kept)), { timeout: 30_000 }).toEqual([])
  })

  posixIt("is removed by the next build where the command that removes it was stopped", async () => {
    const base = await directory("kept")
    const environment = { [Machine.holdingVariable]: Path.join(base, "machines") }
    const kept = await Machine.prepare("/work/repo", environment)
    await write(kept, "job/home/left", "left\n")
    // The command never runs, as in a jail that ends with the build.
    await Machine.discard(kept, () => undefined)
    // Another workspace's machines, and its leftovers, are not this build's to remove.
    const other = await Machine.prepare("/work/other", environment)
    await write(`${other}.gone-1-00000000`, "job/home/left", "left\n")
    expect(await Fs.readdir(Path.dirname(kept))).toHaveLength(3)
    expect(await Machine.prepare("/work/repo", environment)).toBe(kept)
    expect((await Fs.readdir(Path.dirname(kept))).sort()).toEqual(
      [Path.basename(kept), Path.basename(other), `${Path.basename(other)}.gone-1-00000000`].sort()
    )
  })

  posixIt("is removed here and now where no command can remove it apart", async () => {
    const base = await directory("kept")
    const environment = { [Machine.holdingVariable]: Path.join(base, "machines") }
    // Windows has no such command.
    const kept = await Machine.prepare("/work/repo", environment)
    await write(kept, "job/home/left", "left\n")
    const never = (): void => {
      throw new Error("no command is started")
    }
    await Machine.discard(kept, never, "win32")
    expect(await Fs.readdir(Path.dirname(kept))).toEqual([])
    // A directory that is not there cannot be renamed, and there is nothing to remove.
    await Machine.discard(kept, never)
    expect(await Fs.readdir(Path.dirname(kept))).toEqual([])
    // A command that cannot be started says so, and the directory is removed here.
    await write(kept, "job/home/left", "left\n")
    await Machine.discard(
      kept,
      (argv, failed) => Machine.startApart(["/nonexistent-smithers-remover", ...argv], failed)
    )
    await expect.poll(() => Fs.readdir(Path.dirname(kept)), { timeout: 30_000 }).toEqual([])
  })

  posixIt("leaves the directory set aside when neither the command nor this build can remove it", async () => {
    const base = await directory("kept")
    const environment = { [Machine.holdingVariable]: Path.join(base, "machines") }
    const kept = await Machine.prepare("/work/repo", environment)
    await write(kept, "job/home/left", "left\n")
    const parent = Path.dirname(kept)
    // The command cannot start, and nothing can be taken out of the directory the machines were kept in.
    await Machine.discard(kept, (_argv, failed) => {
      NodeFs.chmodSync(parent, 0o555)
      failed()
    })
    const [aside] = await Fs.readdir(parent)
    expect(aside).toContain(".gone-")
    // The removal failed and said nothing: the next build removes what is left.
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(await Fs.readdir(parent)).toEqual([aside])
    await Fs.chmod(parent, 0o755)
    await Machine.remove(Path.join(parent, aside!))
  })
})

/**
 * Another build's hold on the machines, as a process of its own: it listens at `path` until it is killed. One that
 * `drops` closes each connection to it at once, and still listens.
 */
const otherHold = async (path: string, drops = false): Promise<ChildProcess> => {
  const child = spawn(process.execPath, [
    "-e",
    `require('node:net').createServer(${drops ? "(c) => c.destroy()" : ""})` +
    ".listen(process.argv[1], () => console.log('held'))",
    path
  ], { stdio: ["ignore", "pipe", "inherit"] })
  await new Promise((resolve, reject) => {
    child.stdout!.once("data", resolve)
    child.once("exit", reject)
  })
  return child
}

/** Kills `child` and waits until it has ended. */
const killed = async (child: ChildProcess): Promise<void> => {
  const ended = new Promise((resolve) => child.once("exit", resolve))
  child.kill("SIGKILL")
  await ended
}

describe("where machines are kept when the environment names no home", () => {
  it("is under the user's own home, and never fails for want of a variable", () => {
    const kept = Machine.holding("/work/repo", {})
    expect(Path.dirname(kept)).toBe(Path.join(Os.homedir() || Os.tmpdir(), ".local", "state", "smthrs", "machines"))
    expect(Machine.holding("/work/repo", { HOME: "" })).toBe(kept)
    expect(Path.basename(kept)).toBe(Path.basename(Machine.holding("/work/repo", { HOME: "/home/me" })))
  })

  posixIt("uses the temporary directory when the platform home is empty", () => {
    vi.stubEnv("HOME", "")
    try {
      expect(Path.dirname(Machine.holding("/work/repo", {}))).toBe(
        Path.join(Os.tmpdir(), ".local", "state", "smthrs", "machines")
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe("the configuration of a machine's repository", () => {
  const token = "ghs_secretsecretsecret"
  const config = [
    "[core]",
    "\trepositoryformatversion = 0",
    "\tbare = false",
    `\tsshCommand = ssh -i /home/me/.ssh/deploy_${token}`,
    "\taskPass = /usr/local/bin/pass-helper",
    "[remote \"origin\"]",
    `\turl = https://x-access-token:${token}@github.com/acme/repo.git`,
    "\tfetch = +refs/heads/*:refs/remotes/origin/*",
    `\tpushurl = https://me:${token}@github.com/acme/repo.git`,
    "[remote \"mirror\"]",
    "\turl = git@github.com:acme/mirror.git",
    "[branch \"main\"]",
    "\tremote = origin",
    "\tmerge = refs/heads/main",
    "[http \"https://github.com/\"]",
    `\textraheader = AUTHORIZATION: basic ${token}`,
    "\tsslVerify = true",
    `\tproxy = http://proxy-user:${token}@proxy.example:3128`,
    "\tcookieFile = /home/me/.gitcookies",
    "[credential]",
    "\thelper = store --file /home/me/.git-credentials",
    `\tusername = ${token}`,
    "[credential \"https://example.com\"]",
    "\thelper = !f() { echo password=" + token + "; }; f",
    `[url "https://${token}:x-oauth-basic@github.com/"]`,
    "\tinsteadOf = https://github.com/",
    "[url \"https://github.com/\"]",
    `\tinsteadOf = https://gh:${token}@internal.example/`,
    "[url \"ssh://git@github.com/\"]",
    "\tinsteadOf = gh:",
    "[includeIf \"gitdir:/home/runner/work/\"]",
    "\tpath = /home/runner/work/_temp/git-credentials-1.config",
    "[include]",
    `\tpath = /tmp/${token}.config`,
    "[sendemail]",
    `\tsmtpPass = ${token}`,
    "\tsmtpServer = smtp.example.com",
    "[alias]",
    "\tlong = log \\",
    "\t\t--oneline",
    `[http] extraheader = AUTHORIZATION: bearer ${token}`,
    "[user] name = Me",
    "[http \"https://ci.example/\"]",
    `\textraheader = AUTHORIZATION: \\`,
    `\t\tbearer ${token}`,
    "\tpostBuffer = 1",
    ""
  ].join("\n")

  it("holds nothing that authenticates the person whose checkout it copies", () => {
    const clean = Machine.withoutCredentials(config)
    expect(clean).not.toContain(token)
    expect(clean.split("\n")).toEqual([
      "[core]",
      "\trepositoryformatversion = 0",
      "\tbare = false",
      "[remote \"origin\"]",
      "\turl = https://github.com/acme/repo.git",
      "\tfetch = +refs/heads/*:refs/remotes/origin/*",
      "\tpushurl = https://github.com/acme/repo.git",
      "[remote \"mirror\"]",
      "\turl = git@github.com:acme/mirror.git",
      "[branch \"main\"]",
      "\tremote = origin",
      "\tmerge = refs/heads/main",
      "[http \"https://github.com/\"]",
      "\tsslVerify = true",
      "\tproxy = http://proxy.example:3128",
      "[sendemail]",
      "\tsmtpServer = smtp.example.com",
      "[alias]",
      "\tlong = log \\",
      "\t\t--oneline",
      "[http]",
      "[user] name = Me",
      "[http \"https://ci.example/\"]",
      "\tpostBuffer = 1",
      ""
    ])
    // A configuration with nothing to take out is as it was.
    const plain = "[core]\n\tbare = false\n[remote \"origin\"]\n\turl = https://github.com/acme/repo.git\n"
    expect(Machine.withoutCredentials(plain)).toBe(plain)
    expect(Machine.withoutCredentials("")).toBe("")
  })

  it("removes escaped URL userinfo and authenticated proxies without a scheme", () => {
    const input = [
      "[remote \"origin\"]",
      String.raw`url = "https://CORP\\alice:private@host/repo"`,
      String.raw`[url "https://CORP\\alice:private@host/"]`,
      "insteadOf = internal:",
      "[http \"https://host\"] Proxy = \"account:private@proxy.example:8080\"",
      "proxy = account:pri\\",
      "vate@proxy.example:8080",
      "proxy = proxy.example:8888",
      "proxy = https://gateway.example",
      "[remote \"mirror\"]",
      "proxy = user:private@proxy.example"
    ]
    expect(Machine.withoutCredentials(input.join("\n")).split("\n")).toEqual([
      "[remote \"origin\"]",
      "url = \"https://host/repo\"",
      "[http \"https://host\"]",
      "proxy = proxy.example:8888",
      "proxy = https://gateway.example",
      "[remote \"mirror\"]"
    ])
  })

  it("preserves empty query parameters that carry no credentials", () => {
    const config = "[remote \"origin\"]\nurl = https://example.invalid/path?&public=x"
    expect(Machine.withoutCredentials(config)).toBe(config)
  })

  it("sanitizes URL subsections, query parameters and continued values", () => {
    const input = [
      "[http \"https://ci:private@host/?token=private\"] sslVerify = true",
      "proxy = socks5://user:private@proxy:1080/?keep=value&access_token=private&other=1",
      "url = custom+tls://user:pri\\",
      "vate@host/repo?password=private&sig=private&%6bey=private&X-Amz-Signature=private",
      "path = some\\\\",
      "apiToken = private",
      "long = three\\\\\\",
      "continued",
      "# ignored \\",
      "refreshSecret = private",
      "sslKeyPassphrase = private",
      "[url \"socks5://proxy/\"] insteadOf = socks5://proxy/?token=private",
      "insteadOf = private",
      "[core] bare = false"
    ]
    expect(Machine.withoutCredentials(input.join("\n")).split("\n")).toEqual([
      "[http \"https://host/\"] sslVerify = true",
      "proxy = socks5://proxy:1080/?keep=value&other=1",
      "url = custom+tls://host/repo",
      "path = some\\\\",
      "long = three\\\\\\",
      "continued",
      "# ignored \\",
      "[core] bare = false"
    ])
  })
})

describe("the hold on a workspace's machines", () => {
  const unprivilegedIt = it.skipIf(process.platform === "win32" || process.getuid?.() === 0)
  // macOS user temp paths can exceed the socket limit before these tests even acquire the lock.
  const lockDirectory = () => directory("held", process.platform === "darwin" ? "/tmp" : Os.tmpdir())
  const never = (): void => {
    throw new Error("it never waits")
  }

  posixIt("is one build's at a time: the others wait, each says so once, and goes on when it is released", async () => {
    const base = await lockDirectory()
    const environment = { [Machine.holdingVariable]: Path.join(base, "machines") }
    const said: Array<string> = []
    const first = await Machine.hold("/work/repo", environment, never)
    const second = Machine.hold("/work/repo", environment, () => said.push("second"))
    const third = Machine.hold("/work/repo", environment, () => said.push("third"))
    await expect.poll(() => said.toSorted()).toEqual(["second", "third"])
    // Another workspace's machines are held apart.
    await (await Machine.hold("/work/other", environment, never)).release()
    const both = Promise.all([second, third])
    await first.release()
    // One of the two goes on; the other waits for that one, and says nothing again.
    const next = await Promise.race([second, third])
    await next.release()
    await (await both).find((each) => each !== next)!.release()
    expect(said.toSorted()).toEqual(["second", "third"])
    // Released, it leaves nothing beside the machines.
    expect(await Fs.readdir(Path.join(base, "machines"))).toEqual([])
  })

  posixIt("is taken over from a build that was killed, which never released it", async () => {
    const base = await lockDirectory()
    const environment = { [Machine.holdingVariable]: Path.join(base, "machines") }
    const path = Machine.holdPath(Machine.holding("/work/repo", environment))
    await Fs.mkdir(Path.dirname(path), { recursive: true })
    const said: Array<string> = []
    // Killed while another build waits for it.
    const other = await otherHold(path)
    const waiting = Machine.hold("/work/repo", environment, () => said.push("waits"))
    await expect.poll(() => said).toEqual(["waits"])
    await killed(other)
    await (await waiting).release()
    // Killed with nobody waiting: its socket is still there, and the next build does not wait for it.
    await killed(await otherHold(path))
    expect(await Fs.readdir(Path.dirname(path))).toEqual([Path.basename(path)])
    const held = await Machine.hold("/work/repo", environment, never)
    expect(await Fs.readdir(Path.dirname(path))).toEqual([Path.basename(path)])
    await held.release()
    expect(said).toEqual(["waits"])
    expect(await Fs.readdir(Path.dirname(path))).toEqual([])
  })

  posixIt("is waited for again, with nothing said again, while the other build still holds it", async () => {
    const base = await lockDirectory()
    const environment = { [Machine.holdingVariable]: Path.join(base, "machines") }
    const path = Machine.holdPath(Machine.holding("/work/repo", environment))
    await Fs.mkdir(Path.dirname(path), { recursive: true })
    // Its connection closes at once, as when the other build has gone on to another that holds them.
    const other = await otherHold(path, true)
    const said: Array<string> = []
    let held: Machine.Held | undefined
    const waiting = Machine.hold("/work/repo", environment, () => said.push("waits")).then((each) => {
      held = each
    })
    await expect.poll(() => said).toEqual(["waits"])
    // Still waiting a while later.
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(held).toBeUndefined()
    await killed(other)
    await waiting
    await held!.release()
    expect(said).toEqual(["waits"])
  })

  posixIt("is put back where a build took it while another found it left by a killed build", async () => {
    const base = await lockDirectory()
    const environment = { [Machine.holdingVariable]: Path.join(base, "machines") }
    const path = Machine.holdPath(Machine.holding("/work/repo", environment))
    await Fs.mkdir(Path.dirname(path), { recursive: true })
    const other = await otherHold(path)
    try {
      // The other build listens at it: it stays the other build's, and nothing is left beside it.
      await Machine.unstale(path)
      expect(await Fs.readdir(Path.dirname(path))).toEqual([Path.basename(path)])
      const said: Array<string> = []
      const stop = new AbortController()
      const waiting = Machine.hold("/work/repo", environment, () => said.push("waits"), stop.signal)
      await expect.poll(() => said).toEqual(["waits"])
      // A build that waits stops when it is told to.
      stop.abort(new Error("stopped"))
      await expect(waiting).rejects.toThrow("stopped")
      await expect(Machine.hold("/work/repo", environment, never, AbortSignal.abort(new Error("stopped first"))))
        .rejects.toThrow("stopped first")
      // Gone already: there is nothing to take away.
      await Machine.unstale(`${path}.gone`)
      expect(await Fs.readdir(Path.dirname(path))).toEqual([Path.basename(path)])
    } finally {
      await killed(other)
    }
  })

  posixIt("recovers a dead file-system turn while preserving a live owner's marker", async () => {
    const base = await directory("turn")
    const path = Path.join(base, "lock")
    const turn = `${path}.turn`
    // A live owner may have been paused for longer than a stale file's lifetime.
    const live = `${process.pid}-0000000000000001`
    await write(turn, live, "")
    await Fs.utimes(turn, 0, 0)
    const stop = new AbortController()
    const waiting = Machine.unstale(path, stop.signal, "darwin")
    await expect.poll(async () => (await Fs.readdir(base)).length).toBe(2)
    stop.abort(new Error("stopped"))
    await expect(waiting).rejects.toThrow("stopped")
    expect(await Fs.readdir(turn)).toEqual([live])
    // Race multiple reapers over the same abandoned marker while the hold itself is live.
    const other = await otherHold(path)
    try {
      const dead = await otherHold(Path.join(base, "other"))
      await killed(dead)
      await Fs.rename(Path.join(turn, live), Path.join(turn, `${dead.pid}-0000000000000002`))
      await Promise.all(Array.from({ length: 12 }, () => Machine.unstale(path, undefined, "darwin")))
      expect((await Fs.readdir(base)).sort()).toEqual(["lock", "other"])
      // A pre-upgrade regular-file turn can be reaped concurrently too.
      await Fs.writeFile(turn, "")
      await Fs.utimes(turn, 0, 0)
      await Promise.all(Array.from({ length: 8 }, () => Machine.unstale(path, undefined, "darwin")))
      expect((await Fs.readdir(base)).sort()).toEqual(["lock", "other"])
    } finally {
      await killed(other)
    }
  })

  posixIt("refuses an unrecognized file-system turn owner and leaves its marker", async () => {
    const base = await directory("invalid-turn")
    const path = Path.join(base, "lock")
    const turn = `${path}.turn`
    await write(turn, "unknown-owner", "")
    await expect(Machine.unstale(path, undefined, "darwin")).rejects.toMatchObject({
      _tag: "smithers-build/UnrecognizedTurnOwner"
    })
    expect(await Fs.readdir(base)).toEqual([Path.basename(turn)])
    expect(await Fs.readdir(turn)).toEqual(["unknown-owner"])
  })

  unprivilegedIt("keeps a turn when the operating system denies checking its owner", async () => {
    const base = await directory("denied-owner")
    const path = Path.join(base, "lock")
    const live = "1-0000000000000001"
    const turn = `${path}.turn`
    await write(turn, live, "")
    await expect(Machine.unstale(path, AbortSignal.timeout(250), "darwin")).rejects.toMatchObject({
      name: "TimeoutError"
    })
    expect(await Fs.readdir(turn)).toEqual([live])
  })

  linuxIt("propagates an invalid system PID and keeps its turn marker", async () => {
    const base = await directory("invalid-pid")
    const path = Path.join(base, "lock")
    const turn = `${path}.turn`
    const marker = "2147483648-0000000000000001"
    await write(turn, marker, "")
    await expect(Machine.unstale(path, undefined, "darwin")).rejects.toMatchObject({
      code: "ERR_INVALID_ARG_TYPE"
    })
    expect(await Fs.readdir(base)).toEqual([Path.basename(turn)])
    expect(await Fs.readdir(turn)).toEqual([marker])
  })

  posixIt("keeps an unexpected entry at the turn path", async () => {
    const base = await directory("linked-turn")
    const path = Path.join(base, "lock")
    const turn = `${path}.turn`
    const target = Path.join(base, "destination")
    await Fs.mkdir(target)
    await Fs.symlink(target, turn)
    await expect(Machine.unstale(path, undefined, "darwin")).rejects.toMatchObject({ code: "ENOTDIR" })
    expect(await Fs.readlink(turn)).toBe(target)
  })

  linuxIt("serializes concurrent checks of an abandoned machine hold", async () => {
    const base = await directory("linux-turn")
    const path = Path.join(base, "lock")
    await killed(await otherHold(path))
    await Promise.all(Array.from({ length: 12 }, () => Machine.unstale(path)))
    expect(await Fs.readdir(base)).toEqual([])
  })

  unprivilegedIt("propagates a rename error and removes its staging directory", async () => {
    const base = await directory("turn-rename")
    const path = Path.join(base, "lock")
    await expect(Machine.unstale(path, undefined, "darwin", {
      ...Fs,
      rename: async (from, to) => {
        await Fs.chmod(base, 0o500)
        try {
          await Fs.rename(from, to)
        } finally {
          await Fs.chmod(base, 0o700)
        }
      }
    })).rejects.toMatchObject({ code: "EACCES" })
    expect(await Fs.readdir(base)).toEqual([])
  })

  posixIt("retries when the previous owner releases after a contested rename", async () => {
    const base = await directory("turn-release")
    const path = Path.join(base, "lock")
    const turn = `${path}.turn`
    const marker = `${process.pid}-0000000000000001`
    await write(turn, marker, "")
    await Machine.unstale(path, undefined, "darwin", {
      ...Fs,
      readdir: async (path) => {
        await Fs.unlink(Path.join(turn, marker))
        await Fs.rmdir(turn)
        return Fs.readdir(path)
      }
    })
    expect(await Fs.readdir(base)).toEqual([])
  })

  posixIt.each(["successor", "absent"] as const)(
    "allows a portable turn directory to become %s during cleanup",
    async (after) => {
      const base = await directory("turn-successor")
      const path = Path.join(base, "lock")
      const turn = `${path}.turn`
      const successor = Path.join(base, "successor")
      const marker = `${process.pid}-0000000000000002`
      await write(successor, marker, "")
      await Machine.unstale(path, undefined, "darwin", {
        ...Fs,
        rmdir: async () => {
          if (after === "successor") await Fs.rename(successor, turn)
          else await Fs.rmdir(turn)
          await Fs.rmdir(turn)
        }
      })
      if (after === "successor") expect(await Fs.readdir(turn)).toEqual([marker])
      else await expect(Fs.lstat(turn)).rejects.toMatchObject({ code: "ENOENT" })
    }
  )

  posixIt("waits for a recent legacy turn and preserves it on cancellation", async () => {
    const base = await directory("turn-recent")
    const path = Path.join(base, "lock")
    const turn = `${path}.turn`
    await Fs.writeFile(turn, "legacy")
    const stop = new AbortController()
    const waiting = Machine.unstale(path, stop.signal, "darwin", {
      ...Fs,
      lstat: async (file) => {
        const info = await Fs.lstat(file)
        stop.abort()
        return info
      }
    })
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" })
    expect(await Fs.readFile(turn, "utf8")).toBe("legacy")
    expect(await Fs.readdir(base)).toEqual([Path.basename(turn)])
  })

  posixIt.each(["absent", "directory", "replaced"] as const)(
    "handles an expired legacy turn whose path becomes %s before unlink",
    async (replacement) => {
      const base = await directory("turn-legacy")
      const path = Path.join(base, "lock")
      const turn = `${path}.turn`
      await Fs.writeFile(turn, "")
      await Fs.utimes(turn, 0, 0)
      const attempt = Machine.unstale(path, undefined, "darwin", {
        ...Fs,
        unlink: async (file) => {
          if (file !== turn) return Fs.unlink(file)
          await Fs.unlink(turn)
          if (replacement !== "absent") await Fs.mkdir(turn)
          try {
            await Fs.unlink(turn)
          } finally {
            if (replacement === "replaced") {
              await Fs.rmdir(turn)
              await Fs.writeFile(turn, "another legacy owner")
            }
          }
        }
      })
      if (replacement === "replaced") {
        await expect(attempt).rejects.toMatchObject({ code: expect.stringMatching(/^(EISDIR|EPERM)$/) })
        expect(await Fs.readFile(turn, "utf8")).toBe("another legacy owner")
      } else {
        await attempt
        expect(await Fs.readdir(base)).toEqual([])
      }
    }
  )

  unprivilegedIt("propagates a denied legacy unlink and leaves the old turn", async () => {
    const base = await directory("turn-unlink")
    const path = Path.join(base, "lock")
    const turn = `${path}.turn`
    await Fs.writeFile(turn, "")
    await Fs.utimes(turn, 0, 0)
    await expect(Machine.unstale(path, undefined, "darwin", {
      ...Fs,
      unlink: async (file) => {
        await Fs.chmod(base, 0o500)
        try {
          await Fs.unlink(file)
        } finally {
          await Fs.chmod(base, 0o700)
        }
      }
    })).rejects.toMatchObject({ code: "EACCES" })
    expect(await Fs.readdir(base)).toEqual([Path.basename(turn)])
  })

  posixIt("propagates a missing parent when acquiring a file-system turn", async () => {
    const path = Path.join(await directory("missing-turn"), "missing", "lock")
    await expect(Machine.unstale(path, undefined, "darwin")).rejects.toMatchObject({ code: "ENOENT" })
  })

  unprivilegedIt("propagates permission errors acquiring a file-system turn", async () => {
    const base = await directory("denied-turn")
    await Fs.chmod(base, 0o500)
    try {
      await expect(Machine.unstale(Path.join(base, "lock"), undefined, "darwin")).rejects.toMatchObject({
        code: "EACCES"
      })
    } finally {
      await Fs.chmod(base, 0o700)
    }
  })

  linuxIt("is named apart from the file system on Linux where machines are kept too deep for a socket", async () => {
    // A build run on a machine keeps its own machines under that machine's home.
    const base = Path.join(await directory("deep"), "d".repeat(100))
    const environment = { [Machine.holdingVariable]: base }
    expect(Machine.holdPath(Machine.holding("/work/repo", environment))).toMatch(/^\0smthrs-machines-[0-9a-f]{64}$/)
    const said: Array<string> = []
    const first = await Machine.hold("/work/repo", environment, never)
    const second = Machine.hold("/work/repo", environment, () => said.push("second"))
    await expect.poll(() => said).toEqual(["second"])
    await first.release()
    await (await second).release()
    expect(await Fs.readdir(base)).toEqual([])
  })

  it("is a socket beside the machines, where its path is short enough for one", () => {
    expect(Machine.holdPath("/kept/0123456789abcdef", "darwin")).toBe("/kept/0123456789abcdef.lock")
    expect(Machine.holdPath("C:\\Users\\me\\kept", "win32")).toMatch(/^\\\\\.\\pipe\\smthrs-machines-[0-9a-f]{64}$/)
    // macOS takes 103 bytes, Linux 107.
    expect(Machine.holdPath(`/${"k".repeat(97)}`, "darwin")).toBe(`/${"k".repeat(97)}.lock`)
    expect(Machine.holdPath(`/${"k".repeat(101)}`, "linux")).toBe(`/${"k".repeat(101)}.lock`)
    expect(() => Machine.holdPath(`/${"k".repeat(98)}`, "darwin")).toThrow(
      `machines would be kept in /${"k".repeat(98)}, a path too long for a socket that holds them while a build ` +
        `uses them. Set ${Machine.holdingVariable} to a shorter directory.`
    )
  })

  posixIt("refuses a directory under one a tool skips, and makes nothing", async () => {
    const base = await lockDirectory()
    const environment = { [Machine.holdingVariable]: Path.join(base, ".cache", "machines") }
    await expect(Machine.hold("/work/repo", environment, never)).rejects.toThrow("under a directory named .cache")
    expect(await Fs.readdir(base)).toEqual([])
  })

  unprivilegedIt("fails with why where its socket cannot be made", async () => {
    const base = await lockDirectory()
    await Fs.mkdir(Path.join(base, "machines"))
    await Fs.chmod(Path.join(base, "machines"), 0o500)
    try {
      await expect(Machine.hold("/work/repo", { [Machine.holdingVariable]: Path.join(base, "machines") }, never))
        .rejects.toThrow("EACCES")
    } finally {
      await Fs.chmod(Path.join(base, "machines"), 0o700)
    }
  })
})

describe("a fresh checkout", () => {
  posixIt("holds what git tracks and what it does not ignore, as the working tree has it now", async () => {
    const root = await checkout()
    await write(root, "new.txt", "untracked\n")
    await write(root, "src/b.txt", "untracked beside a tracked file\n")
    await Fs.rm(Path.join(root, "tool.sh"))
    const held = await Machine.fresh(root, ".flows")
    expect(sorted(held!.files)).toEqual([".gitignore", "link", "new.txt", "src/a.txt", "src/b.txt"])
    expect(sorted(held!.directories)).toEqual(["src"])
  })

  posixIt("keeps Git path spelling with a trailing workspace separator", async () => {
    const root = await checkout()
    const name = "src/spaces and λ/line\nbreak"
    await write(root, name, "new")
    const held = await Machine.fresh(`${root}/`, ".flows")
    expect(held!.files.has(name)).toBe(true)
    expect(held!.directories.has("src/spaces and λ")).toBe(true)
    expect(held!.files.has("link")).toBe(true)
  })

  posixIt("honors both repository-local and configured exclude files", async () => {
    const root = await checkout()
    const excludes = Path.join(await directory("excludes"), "ignore")
    await Fs.writeFile(excludes, "global-only\nsrc/a.txt\n")
    await Fs.appendFile(Path.join(root, ".git/config"), `\n[core]\n\texcludesFile = "${excludes}"\n`)
    await write(root, ".git/info/exclude", "local-only\n")
    await write(root, "local-only", "ignored")
    await write(root, "global-only", "ignored")
    const held = await Machine.fresh(root, ".flows")
    expect(sorted(held!.files)).toEqual([".gitignore", "link", "src/a.txt", "tool.sh"])
  })

  posixIt("holds a submodule as an empty directory, and every directory on the way to a file", async () => {
    const root = await checkout()
    const inner = Path.join(root, "vendor", "lib")
    await Fs.mkdir(inner, { recursive: true })
    git(inner, "init", "--quiet", "--initial-branch=main")
    await write(inner, "x", "x\n")
    git(inner, "add", "-A")
    git(inner, "commit", "--quiet", "-m", "inner")
    git(root, "add", "vendor/lib")
    await write(root, "deep/er/still/file", "f\n")
    const held = await Machine.fresh(root, ".flows")
    expect(sorted(held!.directories)).toEqual(["deep", "deep/er", "deep/er/still", "src", "vendor", "vendor/lib"])
    expect(held!.files.has("vendor/lib/x")).toBe(false)
  })

  posixIt("is not known for a workspace that is no git checkout, and fails when git does", async () => {
    const plain = await directory("plain")
    expect(await Machine.fresh(plain, ".flows")).toBeUndefined()
    const root = await checkout()
    await expect(Machine.fresh(root, ".flows", () => Promise.reject(new Error("git is broken")))).rejects.toThrow(
      "git is broken"
    )
  })
})

describe("the host as a machine that is not made yet would find it", () => {
  posixIt("counts visible directories without following links or including ignored siblings", async () => {
    const root = await checkout()
    await write(root, "src/other/child", "a")
    await Fs.symlink("other", Path.join(root, "src/alias"))
    await write(root, "src/node_modules/ignored", "a")
    const kept = await directory("kept")
    const start = { root, kept, held: await Machine.fresh(root, ".flows"), cacheDirectory: ".flows" }
    const direct = Machine.unmade(start).io
    const custom = Machine.unmade(start, undefined, { ...ObservedReads.defaultIo }).io
    const src = Path.join(root, "src")
    expect(direct.lstat(root).nlink).toBe(5)
    expect(direct.lstat(src).nlink).toBe(3)
    expect(ObservedReads.dirLinks(src, ["other"], direct)).toBe(2)
    expect(custom.lstat(src).nlink).toBe(direct.lstat(src).nlink)
    await Fs.rename(Path.join(src, "other"), Path.join(src, "unlisted"))
    await Fs.symlink("unlisted", Path.join(src, "other"))
    expect(direct.lstat(src).nlink).toBe(2)
    expect(custom.lstat(src).nlink).toBe(2)
  })

  posixIt("projects only the root mode when copying a workspace without Git", async () => {
    const root = await directory("plain")
    await write(root, "src/a.txt", "a")
    const kept = await Machine.prepare(root, { PATH: "", [Machine.holdingVariable]: await directory("modes") })
    const start = { root, kept, held: undefined, cacheDirectory: ".flows" }
    const other = ((await Fs.stat(kept)).mode & 0o777) === 0o700 ? 0o755 : 0o700
    for (const name of [".", "src"]) await Fs.chmod(Path.join(root, name), other)
    const view = Machine.unmade(start)
    const machine = await Machine.make({ ...start, machine: Machine.named(kept, root, "job") })
    for (const name of [".", "src"]) {
      expect(view.io.lstat(Path.join(root, name)).mode).toBe((await Fs.stat(Path.join(machine.tree, name))).mode)
    }
  })

  posixIt("checks directory modes against a fresh Git machine, even when its source has other modes", async () => {
    const root = await checkout()
    const kept = await Machine.prepare(root, { PATH: "", [Machine.holdingVariable]: await directory("modes") })
    const start = { root, kept, held: await Machine.fresh(root, ".flows"), cacheDirectory: ".flows" }
    const expected = (await Fs.stat(kept)).mode & 0o7777
    const other = expected === 0o700 ? 0o755 : 0o700
    for (const name of [".", "src"]) await Fs.chmod(Path.join(root, name), other)
    const view = Machine.unmade(start)
    const machine = await Machine.make({ ...start, machine: Machine.named(kept, root, "job") })
    for (const name of [".", "src"]) {
      const actual = (await Fs.stat(Path.join(machine.tree, name))).mode & 0o7777
      expect(actual).toBe(expected)
      const change = (mode: number) =>
        ObservedReads.changed({ reads: [], lists: [], stats: [[name, mode, -1]] }, root, view.measured, view.io)
      expect(change(actual)).toBeUndefined()
      expect(change(other)).toBe(`${name} changed`)
    }
    for (const name of ["src/a.txt", ".git", ".flows"]) {
      const path = Path.join(root, name)
      expect(view.io.lstat(path).mode).toBe((await Fs.lstat(path)).mode)
    }
  })

  posixIt("has of the workspace only what a fresh checkout holds, the cache and the repository's store", async () => {
    const root = await checkout()
    const kept = await directory("kept")
    const held = await Machine.fresh(root, ".flows")
    const { io, measured } = Machine.unmade({ root, cacheDirectory: ".flows", held, kept })
    expect(measured(Path.join(root, "src/a.txt"))).toBe(ObservedReads.measure(Path.join(root, "src/a.txt")))
    expect(measured(Path.join(root, "src"))).toBe("d")
    expect(measured(root)).toBe("d")
    // An installed tree and a build's output are in no fresh checkout.
    expect(measured(Path.join(root, "node_modules"))).toBe("-")
    expect(measured(Path.join(root, "node_modules/dep/index.js"))).toBe("-")
    expect(measured(Path.join(root, "out/built"))).toBe("-")
    // The cache and the repository's store are in every copy.
    expect(measured(Path.join(root, ".flows"))).toBe("d")
    expect(measured(Path.join(root, ".git"))).toBe("d")
    expect(measured(Path.join(root, ".git/HEAD"))).toMatch(/^f:/)
    // Anything else of the host is as it is.
    expect(measured("/")).toBe("d")
    expect(measured(kept)).toBe("d")
    expect(sorted(io.readdir(root))).toEqual([".flows", ".git", ".gitignore", "link", "src", "tool.sh"])
    expect(() => io.readdir(Path.join(root, "node_modules"))).toThrow("ENOENT")
    expect(() => io.lstat(Path.join(root, "out"))).toThrow("ENOENT")
    expect(io.lstat(Path.join(root, "src")).isDirectory()).toBe(true)
    expect(ObservedReads.listing(Path.join(root, "node_modules"), [], io)).toBeUndefined()
    expect(ObservedReads.listing(root, [], io)).toBe(
      ObservedReads.listing(root, ["node_modules", "out"], ObservedReads.defaultIo)
    )
  })

  posixIt("has every machine's three directories, with an empty home and an empty temporary directory", async () => {
    const root = await checkout()
    const kept = await directory("kept")
    // What an earlier build left where a machine goes is not what a new machine starts with.
    await write(kept, "job-1/home/.seen", "seen\n")
    const { io, measured } = Machine.unmade({ root, cacheDirectory: ".flows", held: undefined, kept })
    const machine = Machine.named(kept, root, "job")
    expect(measured(machine.directory)).toBe("d")
    expect(sorted(io.readdir(machine.directory))).toEqual(["home", "tmp", "w"])
    expect(measured(machine.home)).toBe("d")
    expect(io.readdir(machine.home)).toEqual([])
    expect(measured(Path.join(machine.home, ".seen"))).toBe("-")
    expect(measured(Path.join(kept, "job-1/home/.seen"))).toBe("-")
    expect(() => io.lstat(Path.join(machine.home, ".seen"))).toThrow("ENOENT")
    expect(io.lstat(machine.home).isDirectory()).toBe(true)
    expect(measured(machine.tmp)).toBe("d")
    expect(io.readdir(machine.tmp)).toEqual([])
    expect(measured(Path.join(machine.tmp, "left"))).toBe("-")
    expect(() => io.readdir(Path.join(machine.tmp, "left"))).toThrow("ENOENT")
    // The tree is where the workspace's copy goes, under the workspace's name.
    expect(measured(Path.dirname(machine.tree))).toBe("d")
    expect(io.readdir(Path.dirname(machine.tree))).toEqual(["repo"])
    expect(measured(machine.tree)).toBe("d")
    expect(measured(Path.join(Path.dirname(machine.tree), "other"))).toBe("-")
    expect(measured(Path.join(machine.tree, "src"))).toBe("-")
    expect(measured(Path.join(machine.directory, "elsewhere"))).toBe("-")
    // A workspace that is no git checkout is copied whole.
    expect(measured(Path.join(root, "node_modules/dep/index.js"))).toMatch(/^f:/)
  })

  posixIt("resolves a bare home's tool links once and only for a home observation", async () => {
    const root = await checkout()
    const kept = await directory("kept")
    const target = await directory("tool")
    const machine = Machine.named(kept, root, "job")
    let calls = 0
    const view = Machine.unmade({
      root,
      cacheDirectory: ".flows",
      held: undefined,
      kept,
      get links() {
        calls += 1
        return [{ path: ".tool", target }]
      }
    })
    expect(view.measured(root)).toBe("d")
    expect(view.io.readdir(machine.tmp)).toEqual([])
    expect(calls).toBe(0)
    expect(view.measured(Path.join(machine.home, ".tool"))).toBe(`l:${target}`)
    expect(view.io.readdir(machine.home)).toEqual([".tool"])
    expect(calls).toBe(1)
  })

  posixIt("has in a machine's home the template and the links it will start with", async () => {
    const root = await checkout()
    const kept = await directory("kept")
    const template = await directory("template")
    await write(template, ".gitconfig", "[core]\n")
    await write(template, ".config/tool/settings", "s\n")
    const volta = await directory("volta")
    await write(volta, "bin/node", "node\n")
    const links = [{ path: ".volta", target: volta }, { path: ".local/share/mise", target: volta }, {
      path: ".gitconfig",
      target: volta
    }]
    const start = { root, cacheDirectory: ".flows", held: undefined, kept, homeTemplate: template, links }
    const { io, measured } = Machine.unmade(start)
    const home = Machine.named(kept, root, "job").home
    expect(sorted(io.readdir(home))).toEqual([".config", ".gitconfig", ".local", ".volta"])
    expect(measured(Path.join(home, ".gitconfig"))).toBe(ObservedReads.measure(Path.join(template, ".gitconfig")))
    expect(measured(Path.join(home, ".config/tool/settings"))).toMatch(/^f:/)
    expect(sorted(io.readdir(Path.join(home, ".config")))).toEqual(["tool"])
    expect(measured(Path.join(home, ".config/absent"))).toBe("-")
    expect(measured(Path.join(home, ".volta"))).toBe(`l:${volta}`)
    expect(measured(Path.join(home, ".volta/bin/node"))).toBe(ObservedReads.measure(Path.join(volta, "bin/node")))
    expect(io.readdir(Path.join(home, ".volta"))).toEqual(["bin"])
    // A link of the home is a link, never a directory: it is no directory of the home's own count.
    const link = io.lstat(Path.join(home, ".volta"))
    expect([link.isSymbolicLink(), link.isDirectory(), link.isFile()]).toEqual([true, false, false])
    expect(ObservedReads.dirLinks(home, [".volta"], io)).toBe(io.lstat(home).nlink)
    expect(measured(Path.join(home, ".local"))).toBe("d")
    expect(io.readdir(Path.join(home, ".local"))).toEqual(["share"])
    expect(io.readdir(Path.join(home, ".local/share"))).toEqual(["mise"])
    // What the made machine holds is what the one that is not made was taken to hold.
    const machine = await Machine.make({
      ...start,
      held: await Machine.fresh(root, ".flows"),
      machine: Machine.named(kept, root, "job")
    })
    for (
      const name of [
        "",
        ".gitconfig",
        ".config",
        ".config/tool/settings",
        ".volta",
        ".local",
        ".local/share/mise",
        ".absent"
      ]
    ) {
      expect([name, measured(Path.join(home, name))]).toEqual([
        name,
        ObservedReads.measure(Path.join(machine.home, name))
      ])
    }
    // With no template the home holds the links and the directories on the way to them.
    const bare = Machine.unmade({ ...start, homeTemplate: undefined })
    expect(sorted(bare.io.readdir(home))).toEqual([".gitconfig", ".local", ".volta"])
    expect(bare.measured(Path.join(home, ".config"))).toBe("-")
  })
})

describe("making a machine", () => {
  const made = async (root: string, extra: Partial<Parameters<typeof Machine.make>[0]> = {}) => {
    const kept = await directory("kept")
    return Machine.make({
      machine: Machine.named(kept, root, "job"),
      root,
      cacheDirectory: ".flows",
      held: await Machine.fresh(root, ".flows"),
      kept,
      ...extra
    })
  }

  posixIt("copies symlinked configuration and refs into private regular files", async () => {
    const root = await checkout()
    const outside = await directory("linked")
    const common = Path.join(root, ".git")
    const config = Path.join(outside, "config")
    const refs = Path.join(outside, "refs")
    await Fs.rename(Path.join(common, "config"), config)
    await Fs.appendFile(config, "\n[http]\n\textraHeader = private\n")
    const original = await Fs.readFile(config, "utf8")
    await Fs.symlink(config, Path.join(common, "config"))
    await Fs.rename(Path.join(common, "refs"), refs)
    await Fs.symlink(refs, Path.join(common, "refs"))
    await Fs.symlink("../heads/main", Path.join(refs, "tags/copy"))
    const copy = Path.join((await made(root)).tree, ".git")
    expect((await Fs.lstat(Path.join(copy, "config"))).isFile()).toBe(true)
    expect(await Fs.readFile(Path.join(copy, "config"), "utf8")).not.toContain("private")
    expect(await Fs.readFile(config, "utf8")).toBe(original)
    expect((await Fs.lstat(Path.join(copy, "refs"))).isDirectory()).toBe(true)
    expect((await Fs.lstat(Path.join(copy, "refs/tags/copy"))).isFile()).toBe(true)
    const originalRef = await Fs.readFile(Path.join(refs, "heads/main"), "utf8")
    await Fs.writeFile(Path.join(copy, "refs/heads/main"), "changed")
    expect(await Fs.readFile(Path.join(refs, "heads/main"), "utf8")).toBe(originalRef)
  })

  posixIt("leaves configuration absent when the checkout has none", async () => {
    const root = await checkout()
    await Fs.unlink(Path.join(root, ".git", "config"))
    const machine = await made(root)
    await expect(Fs.lstat(Path.join(machine.tree, ".git", "config"))).rejects.toMatchObject({ code: "ENOENT" })
    expect(await Fs.readFile(Path.join(machine.tree, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/main\n")
  })

  posixIt("stages wide trees in parent order and checks the current kind of each entry", async () => {
    const root = await directory("source")
    const tree = await directory("destination")
    const names = Array.from({ length: 70 }, (_, index) => `packages/unit-${index}/src`)
    await Promise.all(names.map((name) => write(root, `${name}/entry`, name)))
    git(root, "init", "--quiet")
    const held = await Machine.fresh(root, ".flows")
    const last = Path.join(root, names[69]!, "entry")
    await Fs.unlink(last)
    await Fs.symlink("../../unit-0/src/entry", last)
    await Machine.stageFresh(root, tree, held!)
    expect((await Fs.readdir(Path.join(tree, "packages"))).length).toBe(70)
    for (const name of names.slice(0, -1)) {
      expect(await Fs.readFile(Path.join(tree, name, "entry"), "utf8")).toBe(name)
    }
    expect(await Fs.readlink(Path.join(tree, names[69]!, "entry"))).toBe("../../unit-0/src/entry")
  })

  it("rejects an incomplete directory inventory without copying any files", async () => {
    const root = await directory("incomplete")
    const tree = await directory("partial")
    await write(root, "file", "not copied")
    await expect(Machine.stageFresh(root, tree, {
      directories: new Set(["missing/child"]),
      files: new Set(["file"])
    })).rejects.toMatchObject({ code: "ENOENT" })
    expect(await Fs.readdir(tree)).toEqual([])
  })

  posixIt("copies a fresh checkout: files with their modes, links as links, nothing ignored, no cache", async () => {
    const root = await checkout()
    await write(root, "src/a.txt", "a, edited and not committed\n")
    await write(root, "new.txt", "untracked\n")
    const machine = await made(root)
    expect(Path.basename(machine.tree)).toBe("repo")
    expect(sorted(await Fs.readdir(machine.tree))).toEqual([".git", ".gitignore", "link", "new.txt", "src", "tool.sh"])
    expect(await Fs.readFile(Path.join(machine.tree, "src/a.txt"), "utf8")).toBe("a, edited and not committed\n")
    expect(await Fs.readlink(Path.join(machine.tree, "link"))).toBe("src/a.txt")
    expect((await Fs.stat(Path.join(machine.tree, "tool.sh"))).mode & 0o111).toBe(0o111)
    expect((await Fs.stat(Path.join(machine.tree, "src/a.txt"))).mode & 0o111).toBe(0)
    expect(await Fs.readdir(machine.home)).toEqual([])
    expect(await Fs.readdir(machine.tmp)).toEqual([])
  })

  posixIt(
    "gives the copy a repository of its own at the same commit, with the same branch, remote and changes",
    async () => {
      const root = await checkout()
      git(root, "tag", "v1")
      await write(root, "src/a.txt", "a, edited\n")
      const before = git(root, "status", "--porcelain")
      const machine = await made(root)
      expect(git(machine.tree, "rev-parse", "HEAD")).toBe(git(root, "rev-parse", "HEAD"))
      expect(git(machine.tree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main")
      expect(git(machine.tree, "status", "--porcelain")).toBe(before)
      expect(git(machine.tree, "remote", "get-url", "origin")).toBe("https://example.invalid/repo.git")
      expect(git(machine.tree, "tag", "--list")).toBe("v1")
      expect(git(machine.tree, "log", "--format=%s")).toBe("one")
      // What a target does with git in the copy stays in the copy.
      git(machine.tree, "commit", "--quiet", "-am", "on the machine")
      git(machine.tree, "config", "core.hooksPath", "/nowhere")
      expect(git(root, "log", "--format=%s")).toBe("one")
      expect(git(root, "status", "--porcelain")).toBe(before)
      expect(() => git(root, "config", "--get", "core.hooksPath")).toThrow()
    }
  )

  posixIt("gives a checkout with a detached commit and a submodule a copy that git reads", async () => {
    const root = await checkout()
    const inner = Path.join(root, "vendor", "lib")
    await Fs.mkdir(inner, { recursive: true })
    git(inner, "init", "--quiet", "--initial-branch=main")
    await write(inner, "x", "x\n")
    git(inner, "add", "-A")
    git(inner, "commit", "--quiet", "-m", "inner")
    git(root, "add", "vendor/lib")
    git(root, "commit", "--quiet", "-m", "two")
    git(root, "checkout", "--quiet", "--detach", "HEAD")
    const machine = await made(root)
    expect(git(machine.tree, "rev-parse", "HEAD")).toBe(git(root, "rev-parse", "HEAD"))
    expect(git(machine.tree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD")
    expect(await Fs.readdir(Path.join(machine.tree, "vendor/lib"))).toEqual([])
    // A submodule's own store is copied the same way, without the place of its working tree.
    const store = Path.join(await directory("store"), "lib")
    await Fs.mkdir(store)
    git(inner, "config", "core.worktree", inner)
    const copy = await Machine.make({
      machine: Machine.named(Path.dirname(store), inner, "inner"),
      root: inner,
      cacheDirectory: ".flows",
      held: await Machine.fresh(inner, ".flows"),
      kept: Path.dirname(store)
    })
    expect(git(copy.tree, "status", "--porcelain")).toBe("")
    expect(() => git(copy.tree, "config", "--get", "core.worktree")).toThrow()
  })

  posixIt("copies a workspace that is no git checkout whole, apart from the cache and a jj store", async () => {
    const plain = Path.join(await directory("plain"), "ws")
    await write(plain, "a.txt", "a\n")
    await write(plain, "node_modules/dep", "dep\n")
    await write(plain, ".flows/cache/entry", "cached\n")
    await write(plain, ".jj/repo/store", "store\n")
    const machine = await made(plain)
    expect(sorted(await Fs.readdir(machine.tree))).toEqual(["a.txt", "node_modules"])
  })

  posixIt("starts the home with the template and the links it is given", async () => {
    const root = await checkout()
    const template = await directory("template")
    await write(template, ".gitconfig", "[core]\n")
    await write(template, ".hooks/pre-push", "#!/bin/sh\nexit 1\n", 0o755)
    const volta = await directory("volta")
    const machine = await made(root, {
      homeTemplate: template,
      links: [{ path: ".volta", target: volta }, { path: ".local/share/mise", target: volta }, {
        path: ".gitconfig",
        target: volta
      }]
    })
    expect(sorted(await Fs.readdir(machine.home))).toEqual([".gitconfig", ".hooks", ".local", ".volta"])
    expect(await Fs.readlink(Path.join(machine.home, ".volta"))).toBe(volta)
    expect(await Fs.readlink(Path.join(machine.home, ".local/share/mise"))).toBe(volta)
    // A link never replaces what the template put there.
    expect(await Fs.readFile(Path.join(machine.home, ".gitconfig"), "utf8")).toBe("[core]\n")
    expect((await Fs.stat(Path.join(machine.home, ".hooks/pre-push"))).mode & 0o111).toBe(0o111)
  })

  posixIt(
    "replaces what an earlier build left where it goes, also a directory nothing can be removed from",
    async () => {
      const root = await checkout()
      const kept = await directory("kept")
      const machine = Machine.named(kept, root, "job")
      await write(machine.home, "go/pkg/mod/x/file", "locked\n")
      await Fs.chmod(Path.join(machine.home, "go/pkg/mod/x"), 0o555)
      await Fs.chmod(Path.join(machine.home, "go/pkg/mod"), 0o555)
      await write(machine.tree, "left-by-the-last-build", "left\n")
      await Machine.make({ machine, root, cacheDirectory: ".flows", held: await Machine.fresh(root, ".flows"), kept })
      expect(await Fs.readdir(machine.home)).toEqual([])
      expect(NodeFs.existsSync(Path.join(machine.tree, "left-by-the-last-build"))).toBe(false)
      await Machine.remove(Path.join(kept, "not-there"))
    }
  )

  // The fourth ship review's cobra replay: a build's machines are set aside and removed by a command nobody waits
  // for, and the next build, which removes what is left, met that command at work in Go's module cache. The
  // directory it was about to make writable was gone, and the build stopped with `ENOENT ... chmod`.
  posixIt("removes a directory another remover is taking away at the same time", async () => {
    const kept = await directory("kept")
    const locked = Path.join(kept, "home/go/pkg/mod")
    await write(kept, "home/go/pkg/mod/cache/download/sumdb/file", "locked\n")
    await write(kept, "home/go/pkg/mod/other/file", "locked\n")
    for (const name of ["cache/download/sumdb", "cache/download", "cache", "other", ""]) {
      await Fs.chmod(Path.join(locked, name), 0o555)
    }
    const taken: Array<string> = []
    /** The other remover: it takes a directory away just before this one makes it writable, or lists it. */
    const takenAway = async (path: string): Promise<void> => {
      if (!path.endsWith("/download") && !path.endsWith("/other")) return
      if (taken.includes(path)) return
      taken.push(path)
      execFileSync("sh", ["-c", "chmod -R u+rwx \"$1\" && rm -rf \"$1\"", "sh", path])
    }
    const racing: Machine.Removal = {
      lstat: Fs.lstat,
      rm: Fs.rm,
      // `download` is gone when it is to be made writable, and `other` when it is to be listed.
      chmod: async (path, mode) => {
        if (String(path).endsWith("/download")) await takenAway(String(path))
        return Fs.chmod(path, mode)
      },
      readdir: (async (path: string) => {
        if (path.endsWith("/other")) await takenAway(path)
        return Fs.readdir(path)
      }) as typeof Fs.readdir
    }
    await Machine.remove(kept, racing)
    expect(taken.map((path) => Path.relative(locked, path)).sort()).toEqual(["cache/download", "other"])
    expect(NodeFs.existsSync(kept)).toBe(false)
    // Any other failure is still a failure: a directory that cannot be made writable is not passed over.
    const denied = await directory("denied")
    await write(denied, "locked/file", "locked\n")
    await Fs.chmod(Path.join(denied, "locked"), 0o555)
    const refusing: Machine.Removal = {
      ...racing,
      chmod: (path, mode) =>
        String(path).endsWith("/locked")
          ? Promise.reject(Object.assign(new Error("EPERM: operation not permitted, chmod"), { code: "EPERM" }))
          : Fs.chmod(path, mode),
      readdir: Fs.readdir
    }
    await expect(Machine.remove(denied, refusing)).rejects.toMatchObject({ code: "EPERM" })
    await Machine.remove(denied)
  })

  posixIt("passes over a directory another remover took away before this one looked at it", async () => {
    const kept = await directory("kept")
    await write(kept, "home/go/pkg/mod/cache/file", "locked\n")
    const locked = Path.join(kept, "home/go/pkg/mod")
    await Fs.chmod(locked, 0o555)
    const looked: Array<string> = []
    const racing: Machine.Removal = {
      ...Fs,
      lstat: (async (path: string) => {
        looked.push(Path.relative(kept, path))
        // The other remover takes `cache` away just before this one asks what it is.
        if (path.endsWith("/cache")) execFileSync("sh", ["-c", "chmod u+w \"$1\" && rm -rf \"$1/cache\"", "sh", locked])
        return Fs.lstat(path)
      }) as typeof Fs.lstat
    }
    await Machine.remove(kept, racing)
    expect(looked).toContain("home/go/pkg/mod/cache")
    expect(NodeFs.existsSync(kept)).toBe(false)
  })

  posixIt("fails when git cannot say where the repository is", async () => {
    const root = await checkout()
    const held = await Machine.fresh(root, ".flows")
    await expect(made(root, { held, git: () => Promise.reject(new Error("no repository here")) })).rejects.toThrow(
      "no repository here"
    )
  })
})

describe("the links of a machine's home", () => {
  it("are the ones a confined run is given under its private home", () => {
    expect(Machine.homeLinks([
      { path: "home/.volta", target: "/opt/volta" },
      { path: "data/mise", target: "/opt/mise" },
      { path: "home/.local/share/mise", target: "/opt/mise" }
    ])).toEqual([{ path: ".volta", target: "/opt/volta" }, { path: ".local/share/mise", target: "/opt/mise" }])
  })
})

describe("a target on a machine", () => {
  it("is told the machine's home, cache, temporary directory, and where git stops looking", () => {
    const machine = Machine.named("/kept", "/work/repo", "job")
    expect(Machine.environment(machine)).toEqual({
      HOME: machine.home,
      XDG_CACHE_HOME: Path.join(machine.home, ".cache"),
      XDG_CONFIG_HOME: Path.join(machine.home, ".config"),
      XDG_DATA_HOME: Path.join(machine.home, ".local", "share"),
      XDG_STATE_HOME: Path.join(machine.home, ".local", "state"),
      TMPDIR: machine.tmp,
      TMP: machine.tmp,
      TEMP: machine.tmp,
      SMTHRS_MACHINE_TMP: machine.tmp,
      GIT_CEILING_DIRECTORIES: Path.dirname(machine.tree)
    })
    expect(Machine.temporaryVariable).toBe("SMTHRS_MACHINE_TMP")
  })

  it("leaves a longer path that only holds the workspace's path as it is", () => {
    const moved = (value: string): string => Machine.relocated(value, "/work", "/m/w/work", ".flows")
    // The end of another directory's path is another directory.
    expect(moved("/home/runner/work/repo")).toBe("/home/runner/work/repo")
    expect(moved("/usr/bin:/home/runner/work:/work/bin")).toBe("/usr/bin:/home/runner/work:/m/w/work/bin")
    expect(moved("src/work/main.ts")).toBe("src/work/main.ts")
    expect(moved("@scope/work")).toBe("@scope/work")
    expect(moved("cd /work && make")).toBe("cd /m/w/work && make")
    expect(moved("cd '/work' && ls /work/.flows; (cd /work)")).toBe("cd '/m/w/work' && ls /work/.flows; (cd /m/w/work)")
    expect(moved("../work/src")).toBe("../work/src")
    // A path begins after a flag, an equals sign, a quote, a list's separator and the slashes of a URL.
    expect(moved("-I/work/include")).toBe("-I/m/w/work/include")
    expect(moved("--prefix=/work")).toBe("--prefix=/m/w/work")
    expect(moved("cd '/work/a' && ls \"/work/src\"")).toBe("cd '/m/w/work/a' && ls \"/m/w/work/src\"")
    expect(moved("file:///work/a.txt")).toBe("file:///m/w/work/a.txt")
    expect(moved("a,/work/x;b(/work/y)")).toBe("a,/m/w/work/x;b(/m/w/work/y)")
    expect(moved("/work/.flows/x:/work")).toBe("/work/.flows/x:/m/w/work")
  })

  it("names the copy where its plan named the workspace, and the cache where it is", () => {
    const moved = (value: string): string => Machine.relocated(value, "/work/repo", "/m/w/repo", ".flows")
    expect(moved("/work/repo")).toBe("/m/w/repo")
    expect(moved("/work/repo/scripts/run.sh")).toBe("/m/w/repo/scripts/run.sh")
    expect(moved("/work/repo/node_modules/.bin:/usr/bin:/work/repo")).toBe(
      "/m/w/repo/node_modules/.bin:/usr/bin:/m/w/repo"
    )
    // The cache is the build's own, and another directory that starts alike is another directory.
    expect(moved("/work/repo/.flows/tmp/tools:/work/repo/bin")).toBe("/work/repo/.flows/tmp/tools:/m/w/repo/bin")
    expect(moved("/work/repo/.flows")).toBe("/work/repo/.flows")
    expect(moved("/work/repo/.flowsheet")).toBe("/m/w/repo/.flowsheet")
    expect(moved("/work/repository/x")).toBe("/work/repository/x")
    expect(moved("echo hello")).toBe("echo hello")
    // The text a declaration writes for the cache directory names the workspace's, where it is given.
    expect(moved("{cache}/store")).toBe("{cache}/store")
    expect(Machine.relocated("ls {cache}/store /work/repo/src", "/work/repo", "/m/w/repo", ".flows", "{cache}")).toBe(
      "ls /work/repo/.flows/store /m/w/repo/src"
    )
    expect(Machine.relocated("{cache}/store", "/work/repo", "/m/w/repo", "../kept", "{cache}")).toBe("/work/kept/store")
    // Also where the mark stands alone on a line of a script.
    expect(Machine.relocated("read kept <<E\n{cache}\nE", "/work/repo", "/m/w/repo", ".flows", "{cache}")).toBe(
      "read kept <<E\n/work/repo/.flows\nE"
    )
  })
})

describe("the temporary directory of a machine as /tmp", () => {
  const machine = Machine.named("/kept/abc", "/work/repo", "job")

  it("is put in place of /tmp for a command, and every other path is the host's", () => {
    expect(Machine.sharedTmp).toBe("/tmp")
    expect(Machine.withOwnTmp("/usr/bin/bwrap", machine, ["sh", "-c", "true"])).toEqual([
      "/usr/bin/bwrap",
      "--dev-bind",
      "/",
      "/",
      "--bind",
      machine.tmp,
      "/tmp",
      "--die-with-parent",
      "--",
      "sh",
      "-c",
      "true"
    ])
  })

  it("mounts just the hidden recorder, read-only, with the same path for validation", async () => {
    const file = "/tmp/installer/native/smthrs-observe"
    const sight = ["/tmp/install"]
    expect(Machine.tmpBinds(machine, sight, file)).toEqual([
      ...Machine.tmpBinds(machine, sight),
      "--ro-bind",
      file,
      file
    ])
    expect(Machine.mountsOf(machine.tmp, sight, file)).toEqual([
      ["/tmp/install", "/tmp/install"],
      [file, file],
      ["/tmp", machine.tmp]
    ])
    for (const visible of ["/usr/bin/smthrs-observe", "/tmp/install/observe", "/tmp/install"]) {
      expect(Machine.tmpBinds(machine, sight, visible)).toEqual(Machine.tmpBinds(machine, sight))
    }
    if (process.platform !== "linux") return
    const base = await directory("private-tmp")
    const host = await Machine.mounting(process.env, base)
    if (!("bwrap" in host)) return
    const install = await Fs.mkdtemp("/tmp/smthrs-recorder-")
    temporary.push(install)
    await write(install, "observe", "#!/bin/sh\nexit 0\n", 0o755)
    await write(install, "sibling", "private")
    const job = Machine.named(base, "/work/repo", "job")
    await Fs.mkdir(job.tmp, { recursive: true })
    const [command, ...args] = Machine.withOwnTmp(
      host.bwrap,
      job,
      [
        "/bin/sh",
        "-c",
        "\"$1\" && test ! -w \"$1\" && test ! -e \"$2\"",
        "sh",
        Path.join(install, "observe"),
        Path.join(install, "sibling")
      ],
      [],
      Path.join(install, "observe")
    )
    execFileSync(command, args)
  })

  it("names the variable that forbids two machines one /tmp, and says why a target cannot run", () => {
    expect(Machine.ownTmpVariable).toBe("SMTHRS_MACHINE_OWN_TMP")
    expect(Machine.sharedRefusal("test", "lint", "bwrap is not on PATH")).toBe(
      "machine test needs a /tmp of its own, and this host gives none (bwrap is not on PATH); " +
        "machine lint has used the host's in this build, so it would see what that one left there"
    )
  })

  it("keeps in sight the entries of /tmp that hold what the build itself uses", () => {
    // A workspace, its machines and a tool under `/tmp`, each named by the entry of `/tmp` that holds it, once.
    const sight = Machine.inSight([
      "/tmp/work/home/.cache/smthrs/machines/abc/job",
      "/tmp/work/copy",
      "/tmp/bunx-1000/node_modules/.bin",
      "/usr/bin",
      "/tmp",
      "/tmp/",
      "/tmpfile/x",
      ""
    ], () => true)
    expect(sight).toEqual(["/tmp/bunx-1000", "/tmp/work"])
    expect(Machine.withOwnTmp("/usr/bin/bwrap", machine, ["true"], sight)).toEqual([
      "/usr/bin/bwrap",
      "--dev-bind",
      "/",
      "/",
      "--bind",
      machine.tmp,
      "/tmp",
      "--bind",
      "/tmp/bunx-1000",
      "/tmp/bunx-1000",
      "--bind",
      "/tmp/work",
      "/tmp/work",
      "--die-with-parent",
      "--",
      "true"
    ])
    // The recorder finds an entry in sight where it is, and anything else under `/tmp` on the machine.
    expect(Machine.mountsOf("/real/tmp", sight)).toEqual([
      ["/tmp/bunx-1000", "/tmp/bunx-1000"],
      ["/tmp/work", "/tmp/work"],
      ["/tmp", "/real/tmp"]
    ])
  })

  posixIt(
    "leaves out an entry of /tmp that is not there, as the node_modules/.bin npx names above where it starts",
    () => {
      // inSight matches literal PATH entries under /tmp. On macOS realpath would change that to /private/tmp.
      const here = NodeFs.mkdtempSync("/tmp/smthrs-sight-")
      try {
        // npx starts in `<here>/repository` and puts `<here>/node_modules/.bin`, `/tmp/node_modules/.bin` and
        // `/node_modules/.bin` on PATH; of the entries of /tmp they name, only `<here>` is there.
        const missing = `${here}-not-there`
        expect(Machine.inSight([
          `${here}/repository/node_modules/.bin`,
          `${here}/node_modules/.bin`,
          `${missing}/node_modules/.bin`,
          "/node_modules/.bin"
        ])).toEqual([here])
      } finally {
        NodeFs.rmSync(here, { recursive: true, force: true })
      }
    }
  )

  it.skipIf(process.platform !== "linux")(
    "validates recorded mount names on a fresh machine using the current build's PATH",
    async () => {
      const root = await directory("view-root")
      const base = await directory("view")
      const tools = Path.join(base, "bin")
      // A distinct top-level /tmp child changes what the command sees, even if the test runner has a private TMPDIR.
      const extra = await Fs.realpath(await Fs.mkdtemp("/tmp/smthrs-mount-path-"))
      temporary.push(extra)
      await Fs.mkdir(tools)
      const host = await Machine.mounting(process.env, base)
      if ("bwrap" in host) await Fs.symlink(host.bwrap, Path.join(tools, "bwrap"))
      else await write(tools, "bwrap", "#!/bin/sh\nexit 0\n", 0o755)

      const begin = async (path: string) => {
        const environment = { PATH: path, [Machine.holdingVariable]: Path.join(base, "machines") }
        const kept = await Machine.prepare(root, environment)
        const start = { root, kept, held: undefined, cacheDirectory: ".flows" }
        const machine = Machine.named(kept, root, "build")
        const unmade = Machine.unmade(start)
        const actual = Machine.actual(machine)
        const changed = (record: ObservedReads.Record, made = false) =>
          ObservedReads.changed(
            record,
            root,
            (path) => (made ? ObservedReads.measure : unmade.measured)(actual(path)),
            Machine.through(actual, made ? undefined : unmade.io)
          )
        return { start, machine, changed, environment, kept }
      }

      const path = [tools, "/usr/bin", "/bin"].join(":")
      const first = await begin(path)
      const machine = await Machine.make({ ...first.start, machine: first.machine })
      const support = await Machine.mounting(first.environment, first.kept)
      expect(support).toEqual({ bwrap: Path.join(tools, "bwrap") })
      const prepared = await Machine.prepare(root, {
        PATH: path,
        [Machine.holdingVariable]: Path.join(base, "prepared")
      })
      const beforeStart = Machine.named(prepared, root, "build")
      expect(Machine.through(Machine.actual(beforeStart)).mounts?.()).toEqual(
        Machine.mountsOf(
          `${Machine.anchor}/tmp`,
          Machine.inSight([
            root,
            beforeStart.directory,
            process.execPath,
            ...path.split(":")
          ]),
          ObservedReads.supervisorPath(process.platform, process.arch, {})
        )
      )
      await Machine.discard(prepared, () => {})
      const sight = Machine.inSight([
        root,
        Path.join(root, ".flows"),
        machine.directory,
        process.execPath,
        ...path.split(":")
      ])
      const recorder = ObservedReads.supervisorPath(process.platform, process.arch, {})
      const mounts = Machine.mountsOf(machine.tmp, sight, recorder)
      const names = Machine.inSight(mounts.map(([path]) => path)).map((entry) => Path.basename(entry)).sort()
      if ("bwrap" in host) {
        // A child Node process writes V8 coverage into the private /tmp after listing it.
        // Use a read-only probe. NUL delimiters preserve whitespace and an empty view.
        const list = ["find", "/tmp", "-mindepth", "1", "-maxdepth", "1", "-print0"]
        const [command, ...args] = Machine.withOwnTmp(host.bwrap, machine, list, sight, recorder)
        const output = execFileSync(command, args, { encoding: "utf8", env: { PATH: path } })
        expect(output.split("\0").filter(Boolean).sort()).toEqual(names.map((name) => `/tmp/${name}`))
        expect((await Fs.readdir(machine.tmp)).filter((name) => !names.includes(name))).toEqual([])
      } else {
        for (const name of names) await Fs.mkdir(Path.join(machine.tmp, name))
      }
      const observed = ObservedReads.observe(
        ObservedReads.read(() => ["100 getdents64(3</tmp>, 0x55 /* entries */, 32768) = 80"], machine.tree),
        { root: machine.tree, ignore: [], startedMs: Date.now() + 60_000, mounts }
      )
      if ("refusal" in observed) throw new Error(observed.refusal)
      const { record } = Machine.recorded(observed, machine)
      expect(record.lists.map(([path]) => path)).toEqual([`${Machine.anchor}/tmp`])
      expect(first.changed(record, true)).toBeUndefined()
      await Machine.discard(first.kept, () => {})

      const same = await begin(path)
      expect(same.changed(record)).toBeUndefined()
      await Machine.make({ ...same.start, machine: same.machine })
      expect(same.changed(record, true)).toBeUndefined()
      await Machine.discard(same.kept, () => {})

      const more = await begin(`${path}:${extra}`)
      expect(more.changed(record)).toBe(`${Machine.anchor}/tmp gained or lost an entry`)
      await Machine.make({ ...more.start, machine: more.machine })
      expect(more.changed(record, true)).toBe(`${Machine.anchor}/tmp gained or lost an entry`)
      await Machine.discard(more.kept, () => {})
    }
  )

  posixIt("is asked of the host: a bubblewrap on PATH that starts, or the reason there is none", async () => {
    const base = await directory("mounting")
    // A bubblewrap that starts, one that the host refuses, and a directory that holds none.
    const starts = Path.join(base, "starts")
    const refused = Path.join(base, "refused")
    const empty = Path.join(base, "empty")
    await write(base, "starts/bwrap", "#!/bin/sh\nexit 0\n")
    await write(base, "refused/bwrap", "#!/bin/sh\nexit 1\n")
    await write(base, "empty/readme", "nothing to run\n")
    await Fs.chmod(Path.join(starts, "bwrap"), 0o755)
    await Fs.chmod(Path.join(refused, "bwrap"), 0o755)
    // An empty entry of PATH and a directory with no bwrap are passed over.
    expect(await Machine.mounting({ PATH: `:${empty}:${starts}:${refused}` }, base, "linux")).toEqual({
      bwrap: Path.join(starts, "bwrap")
    })
    expect(await Machine.mounting({ PATH: `${refused}:${starts}` }, base, "linux")).toEqual({
      reason: `${Path.join(refused, "bwrap")} cannot give a process a mount of its own on this host`
    })
    expect(await Machine.mounting({ PATH: empty }, base, "linux")).toEqual({
      reason: "bwrap is not on PATH (install the bubblewrap package)"
    })
    expect(await Machine.mounting({}, base, "linux")).toEqual({
      reason: "bwrap is not on PATH (install the bubblewrap package)"
    })
    expect(await Machine.mounting({ PATH: starts }, base, "darwin")).toEqual({
      reason: "a private /tmp needs bubblewrap, which runs only on Linux"
    })
    // This host, as it is: an answer either way.
    const here = await Machine.mounting(process.env, base)
    expect("bwrap" in here || here.reason.length > 0).toBe(true)
  })
})

describe("a record of a run on a machine", () => {
  const machine = Machine.named("/kept/abc", "/work/repo", "job")

  it("names the machine's own paths from the machine, and finds them again on any host", () => {
    const name = Machine.neutral(machine)
    expect(name(Path.join(machine.home, ".npmrc"))).toBe("/smthrs-machine/home/.npmrc")
    expect(name(machine.tmp)).toBe("/smthrs-machine/tmp")
    expect(name(machine.directory)).toBe("/smthrs-machine")
    expect(name("/usr/lib/node")).toBe("/usr/lib/node")
    expect(name(`${machine.directory}-other/home`)).toBe(`${machine.directory}-other/home`)
    // The directory the machine is kept in holds the workspace's path in its name: it has a name of its own.
    expect(name("/kept/abc")).toBe("/smthrs-machines")
    expect(name("/kept")).toBe("/kept")
    const elsewhere = Machine.named("/other/kept/def", "/elsewhere/repo", "job")
    const found = Machine.actual(elsewhere)
    expect(found("/smthrs-machine/home/.npmrc")).toBe(Path.join(elsewhere.home, ".npmrc"))
    expect(found("/smthrs-machine")).toBe(elsewhere.directory)
    expect(found("/usr/lib/node")).toBe("/usr/lib/node")
    expect(found("/smthrs-machines")).toBe("/other/kept/def")
    expect(found("/smthrs-machines/x")).toBe("/smthrs-machines/x")
  })

  it("keeps for its later targets what is under its home or its temporary directory, and nothing else", () => {
    expect(Machine.own("/smthrs-machine/home/.npmrc")).toBe(true)
    expect(Machine.own("/smthrs-machine/tmp/state/outcome")).toBe(true)
    // The two directories themselves are every machine's, and the tree is kept from its root.
    expect(Machine.own("/smthrs-machine/home")).toBe(false)
    expect(Machine.own("/smthrs-machine/tmp")).toBe(false)
    expect(Machine.own("/smthrs-machine/w/repo/a.txt")).toBe(false)
    expect(Machine.own("/smthrs-machine/other/a")).toBe(false)
    expect(Machine.own("/tmp/a")).toBe(false)
    expect(Machine.own("home/a")).toBe(false)
    // A name that leaves the machine, or is no one path, is never put back.
    expect(Machine.own("/smthrs-machine/home/../../elsewhere")).toBe(false)
    expect(Machine.own("/smthrs-machine/home//a")).toBe(false)
    expect(Machine.own("/smthrs-machine/tmp/a/")).toBe(false)
    expect(Machine.own("/smthrs-machine/tmp/a\0b")).toBe(false)
  })

  it("reports no recorded mounts without a prepared view or without mount support", async () => {
    expect(Machine.through((path) => path).mounts?.()).toEqual([])
    const root = await directory("unsupported-view-root")
    const base = await directory("unsupported-view")
    const kept = await Machine.prepare(root, { [Machine.holdingVariable]: base, PATH: "" })
    try {
      expect(await Machine.mounting({}, kept)).toEqual({
        reason: process.platform === "linux"
          ? "bwrap is not on PATH (install the bubblewrap package)"
          : "a private /tmp needs bubblewrap, which runs only on Linux"
      })
      expect(Machine.through(Machine.actual(Machine.named(kept, root, "job"))).mounts?.()).toEqual([])
    } finally {
      await Machine.discard(kept, () => {})
    }
  })

  posixIt("reads each path where it is placed", async () => {
    const real = await directory("placed")
    await write(real, "home/file", "content\n")
    await Fs.symlink("file", Path.join(real, "home/link"))
    const io = Machine.through(Machine.actual({ ...machine, directory: real }))
    expect(io.lstat("/smthrs-machine/home").isDirectory()).toBe(true)
    expect(io.readdir("/smthrs-machine/home").toSorted()).toEqual(["file", "link"])
    expect(io.readlink("/smthrs-machine/home/link")).toBe("file")
    expect(io.readFile("/smthrs-machine/home/file").toString()).toBe("content\n")
    expect(io.head("/smthrs-machine/home/file", 3).toString()).toBe("con")
    expect(ObservedReads.measure("/smthrs-machine/home/file", io)).toBe(
      ObservedReads.measure(Path.join(real, "home/file"))
    )
  })

  it("digests a file through the machine's paths as the host's own, a block at a time", async () => {
    const real = await directory("digested")
    await write(real, "home/file", "content\n")
    const io = Machine.through(Machine.actual({ ...machine, directory: real }))
    expect(io.digest?.("/smthrs-machine/home/file")).toBe(ObservedReads.digestOf(Path.join(real, "home/file")))
    // Reads a caller supplies stay the ones used.
    const given = Machine.through((path) => path, { ...ObservedReads.defaultIo, readFile: () => Buffer.from("given") })
    expect(ObservedReads.measure(Path.join(real, "home/file"), given)).toBe(
      `f:${ObservedReads.digestOf("", { ...ObservedReads.defaultIo, readFile: () => Buffer.from("given") })}`
    )
  })

  it("holds no path of the checkout it was made in", () => {
    const home = (name: string): string => Path.join(machine.home, name)
    const body = {
      reads: [["src/a.txt", "f:1"], [home(".npmrc"), "-"], ["/usr/bin/node", "f:2:x"], [home(".seen"), "f:3", "-"]],
      lists: [[machine.home, "digest", [".seen"]], ["src", "digest", []]],
      links: [[home(".config"), 3, ["own"]], ["src", 2, []], [machine.tmp, 2, [], [["made", 0]]]],
      given: [[home("bin/tool"), "f:4:x", 0, "f:prior"]],
      from: [["//:install", "id"]]
    } as const
    const observation: ObservedReads.Observation = {
      record: { ...body, id: ObservedReads.idOf(body) } as never,
      made: new Set([home(".seen")]),
      touched: new Set([home(".seen")]),
      left: { keep: ["deps/a"], gone: [], outside: [[home("bin/tool"), "f:4:x"]] }
    }
    const written = Machine.recorded(observation, machine)
    expect(written.record.reads).toEqual([
      ["/smthrs-machine/home/.npmrc", "-"],
      ["/smthrs-machine/home/.seen", "f:3", "-"],
      ["/usr/bin/node", "f:2:x"],
      ["src/a.txt", "f:1"]
    ])
    expect(written.record.lists).toEqual([["/smthrs-machine/home", "digest", [".seen"]], ["src", "digest", []]])
    // A directory's count of directories names its path as a read does.
    expect(written.record.links).toEqual([
      ["/smthrs-machine/home/.config", 3, ["own"]],
      ["/smthrs-machine/tmp", 2, [], [["made", 0]]],
      ["src", 2, []]
    ])
    expect(JSON.stringify(written.record)).not.toContain(machine.directory)
    expect(written.record.given).toEqual([["/smthrs-machine/home/bin/tool", "f:4:x", 0, "f:prior"]])
    expect(written.record.from).toEqual(body.from)
    expect(written.left).toEqual({ keep: ["deps/a"], gone: [], outside: [["/smthrs-machine/home/bin/tool", "f:4:x"]] })
    // What the run left and removed in the machine's home and temporary directory is kept from the machine. A
    // path beside them, as the host's own temporary directory is, stays where it is.
    const kept = Machine.recorded(
      {
        ...observation,
        left: {
          keep: [
            "deps/a",
            home("bin"),
            home("bin/tool"),
            Path.join(machine.tmp, "state"),
            "/tmp/elsewhere",
            machine.home
          ],
          gone: [Path.join(machine.tmp, "old"), "deps/old", `${machine.directory}/other`],
          outside: []
        }
      },
      machine
    )
    expect(kept.left).toEqual({
      keep: [
        "deps/a",
        "/smthrs-machine/home/bin",
        "/smthrs-machine/home/bin/tool",
        "/smthrs-machine/tmp/state",
        "/tmp/elsewhere",
        machine.home
      ],
      gone: ["/smthrs-machine/tmp/old", "deps/old", `${machine.directory}/other`],
      outside: []
    })
    // The paths the run wrote stay the host's: the targets after it in this build read them there.
    expect(written.made).toBe(observation.made)
    const { id, ...rest } = written.record
    expect(id).toBe(ObservedReads.idOf(rest))
    expect(id).not.toBe(observation.record.id)
    // The same run on another host gives the same record.
    const elsewhere = Machine.named("/other/def", "/elsewhere/repo", "job")
    const moved = JSON.parse(JSON.stringify(observation.record).replaceAll(machine.directory, elsewhere.directory))
    expect(Machine.recorded({ ...observation, record: moved }, elsewhere).record).toEqual(written.record)
    // A run that read nothing a step before it wrote, and one whose files cannot be kept, keep what they have.
    const { given: _given, ...plain } = body
    const refused = Machine.recorded(
      { ...observation, record: { ...plain, id: "x" } as never, left: { refusal: "it left too much to keep" } },
      machine
    )
    expect(refused.record.given).toBeUndefined()
    expect(refused.left).toEqual({ refusal: "it left too much to keep" })
    const { left: _left, ...nothingLeft } = observation
    expect(Machine.recorded(nothingLeft, machine).left).toBeUndefined()
  })
})

describe("holding a job's processes", () => {
  linuxIt("accepts a bubblewrap that can start a process in its own namespace", async () => {
    const base = await directory("keeping")
    const support = await Machine.mounting(process.env, base)
    if ("bwrap" in support) expect(await Machine.keeping(support.bwrap, base, process.env)).toBeUndefined()
    else expect(support.reason).toContain("bwrap")
  })

  it("is refused where no bubblewrap starts, and says which", async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), "machine-keeping-"))
    try {
      expect(await Machine.keeping("/nonexistent/bwrap", directory, process.env)).toBe(
        "/nonexistent/bwrap cannot give a process a process namespace of its own here"
      )
    } finally {
      await Fs.rm(directory, { recursive: true, force: true })
    }
  })

  it("waits for its keeper to listen, and not for one that ended or never listens", async () => {
    const directory = await Fs.mkdtemp(Path.join(Os.tmpdir(), "machine-listening-"))
    try {
      const alive = { exitCode: null, signalCode: null }
      expect(await Machine.listening(directory, "keeper.sock", alive, 30)).toBe(false)
      expect(await Machine.listening(directory, "keeper.sock", { exitCode: 1, signalCode: null })).toBe(false)
      await Fs.writeFile(Path.join(directory, "keeper.sock"), "")
      expect(await Machine.listening(directory, "keeper.sock", alive)).toBe(true)
    } finally {
      await Fs.rm(directory, { recursive: true, force: true })
    }
  })
})
