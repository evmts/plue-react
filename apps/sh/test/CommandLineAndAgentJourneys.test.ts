import { type ChildProcess, execFile, spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Effect } from "effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { WebSocket } from "ws"
import type { Changeset, Sandbox, TerminalServerMessage, User } from "../src/protocol/Schemas.ts"
import { startLocalServer } from "../src/server/LocalServer.ts"
import { signUserToken } from "../worker/Auth.ts"
import * as PublicSource from "../worker/PublicSource.ts"

// The tools a person and their agent use outside the browser, run as real processes against
// one real local hub: the `smithers-sh` command line client and the stdio bridge that carries
// an agent's MCP traffic to Code Mode. The hub is the production router, storage and SQLite on
// disk with /bin/sh behind each sandbox. Public source is never read.

interface Person { readonly user: User; readonly token: string }
interface Quota { readonly activeSandboxes: number; readonly forksToday: number }
interface Ran { readonly exitCode: number; readonly output: string }

const appRoot = fileURLToPath(new URL("../", import.meta.url))
const bridgeScript = fileURLToPath(new URL("../infra/sandbox/smithers-mcp.mjs", import.meta.url))
const sessionSecret = "command-line-journey-secret-" + process.pid
const mainId = "main-acme-tools"

let hub: Awaited<ReturnType<typeof startLocalServer>>
let root: string
let will: Person
let serial = 0
const children: ChildProcess[] = []
const sockets: WebSocket[] = []
const savedEnv: Record<string, string | undefined> = {}
// What a child process inherits: where programs and temporary files live and how the TypeScript
// loader is configured. Nothing else of this environment is passed on, so a child holds only the
// address and credential its journey gives it.
const inheritedNames = ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "NODE_PATH", "XDG_CACHE_HOME"]
const cleanEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && (inheritedNames.includes(name) || name.startsWith("VIBELANG_"))) env[name] = value
  }
  return env
}

const unavailable = () => Effect.fail(new PublicSource.PublicSourceError({ code: "offline", message: "Journeys never read public source.", retryable: false }))
const offlineSource: PublicSource.PublicSource = { resolve: unavailable, enumerate: unavailable, readBlob: unavailable }

const signIn = async (login: string, role: User["role"], secret = sessionSecret): Promise<Person> => {
  const user: User = { id: "gh:" + login, login, avatarUrl: "", role }
  return { user, token: await Effect.runPromise(signUserToken(user, secret)) }
}
const person = (role: User["role"] = "user") => signIn(role + "-" + ++serial, role)

const request = async (base: string, who: Person | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const response = await fetch(base + path, {
    method, redirect: "manual",
    headers: {
      ...(who ? { authorization: "Bearer " + who.token } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  })
  const text = await response.text()
  let json: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed !== null && typeof parsed === "object") json = parsed as Record<string, unknown>
  } catch { /* Not a JSON body. */ }
  return { status: response.status, headers: response.headers, text, json }
}
const api = (who: Person | null, method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
  request(hub.url, who, method, path, body, headers)

const scratch = async (who: Person) => {
  const opened = await api(who, "POST", "/api/sandboxes/open", { kind: "empty" })
  expect(opened.status).toBe(201)
  return opened.json["sandbox"] as Sandbox
}
const forkOf = async (who: Person, sandboxId: string, branch: string) => {
  const forked = await api(who, "POST", "/api/sandboxes/" + sandboxId + "/fork", { branch })
  expect(forked.status).toBe(201)
  return forked.json["sandbox"] as Sandbox
}
const read = async (who: Person, sandboxId: string) => (await api(who, "GET", "/api/sandboxes/" + sandboxId)).json["sandbox"] as Sandbox
const exec = async (who: Person, sandboxId: string, command: string, timeoutMs?: number) => {
  const ran = await api(who, "POST", "/api/sandboxes/" + sandboxId + "/exec", timeoutMs === undefined ? { command } : { command, timeoutMs })
  expect([ran.status, ran.json["error"]]).toEqual([200, undefined])
  return ran.json as unknown as Ran
}
const stop = (who: Person, sandboxId: string) => api(who, "POST", "/api/sandboxes/" + sandboxId + "/stop")
const scratchIds = async (who: Person) =>
  ((await api(who, "GET", "/api/sandboxes?kind=empty")).json["sandboxes"] as ReadonlyArray<Sandbox>).map(sandbox => sandbox.id)

// --- smithers-sh, run to completion. The credential travels in the environment, as documented. ---
const cliArgs = (args: ReadonlyArray<string>) => ["--import=vibelang/register", "src/cli/main.ts", ...args]
const cli = async (who: Person | null, args: ReadonlyArray<string>, options: { readonly env?: Record<string, string>; readonly url?: string | null } = {}) => {
  const address = options.url === undefined ? hub.url : options.url
  const ended = await new Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>(resolve => {
    execFile(process.execPath, cliArgs(address === null ? args : [...args, "--url", address]), {
      cwd: appRoot, timeout: 30_000,
      env: { ...cleanEnv(), ...(who ? { SMITHERS_TOKEN: who.token } : {}), ...options.env },
    }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, stdout, stderr })
    })
  })
  // No command ever prints the credential it was given.
  if (who) expect((ended.stdout + ended.stderr).includes(who.token)).toBe(false)
  return { ...ended, lines: ended.stdout.split("\n") }
}

// --- smithers-sh attach, left running the way a terminal that is not interactive leaves it. ---
const follow = (who: Person, args: ReadonlyArray<string>) => {
  const child = spawn(process.execPath, cliArgs([...args, "--url", hub.url]), {
    cwd: appRoot, env: { ...cleanEnv(), SMITHERS_TOKEN: who.token }, stdio: ["ignore", "pipe", "pipe"],
  })
  children.push(child)
  let stdout = ""
  let stderr = ""
  let code: number | null | undefined
  const watchers = new Set<() => void>()
  const changed = () => { for (const watcher of [...watchers]) watcher() }
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; changed() })
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk })
  const exited = new Promise<number | null>(resolve => {
    child.once("exit", status => { code = status; changed(); resolve(status) })
  })
  const seen = (text: string) => new Promise<void>((resolve, reject) => {
    const check = () => {
      if (!stdout.includes(text) && code === undefined) return false
      clearTimeout(timer)
      watchers.delete(check)
      if (stdout.includes(text)) resolve()
      else reject(new Error("The client exited with " + String(code) + " before printing " + JSON.stringify(text) + ": " + stderr.slice(-400)))
      return true
    }
    const timer = setTimeout(() => {
      watchers.delete(check)
      reject(new Error("Timed out waiting for the client to print " + JSON.stringify(text) + ". It printed: " + JSON.stringify(stdout.slice(-300)) + " " + stderr.slice(-300)))
    }, 30_000)
    if (!check()) watchers.add(check)
  })
  return {
    seen, exited, stdout: () => stdout, stderr: () => stderr,
    quit: async () => { child.kill("SIGTERM"); await exited },
  }
}

// --- A browser tab's terminal connection. Every wait is driven by an arriving frame. ---
const tab = async (who: Person, sandboxId: string) => {
  const socket = new WebSocket(hub.url.replace(/^http/, "ws") + "/api/sandboxes/" + sandboxId + "/ws", { headers: { authorization: "Bearer " + who.token } })
  sockets.push(socket)
  const frames: TerminalServerMessage[] = []
  const watchers = new Set<() => void>()
  socket.on("message", raw => {
    frames.push(JSON.parse(raw.toString("utf8")) as TerminalServerMessage)
    for (const watcher of [...watchers]) watcher()
  })
  socket.on("error", () => { /* A dropped tab surfaces as a timed-out wait. */ })
  const output = () => frames.flatMap(frame => frame.type === "output" ? [frame.data] : []).join("")
  const until = (label: string, ready: () => boolean) => new Promise<void>((resolve, reject) => {
    const check = () => {
      if (!ready()) return false
      clearTimeout(timer)
      watchers.delete(check)
      resolve()
      return true
    }
    const timer = setTimeout(() => {
      watchers.delete(check)
      reject(new Error("Timed out waiting for " + label + ". Terminal tail: " + JSON.stringify(output().slice(-300))))
    }, 20_000)
    if (!check()) watchers.add(check)
  })
  await until("the first lease frame", () => frames.some(frame => frame.type === "lease"))
  return {
    socket, output,
    type: (data: string) => { socket.send(JSON.stringify({ type: "input", data })) },
    seen: (text: string) => until(JSON.stringify(text), () => output().includes(text)),
  }
}
const leaseOf = async (who: Person, sandboxId: string) => (await read(who, sandboxId)).lease

// --- The stdio bridge an agent speaks MCP through. One request line, one answer line. ---
const bridge = (env: Record<string, string>) => {
  const child = spawn(process.execPath, [bridgeScript], { env: { ...cleanEnv(), ...env }, stdio: ["pipe", "pipe", "pipe"] })
  children.push(child)
  const ready: string[] = []
  const waiting: Array<(line: string) => void> = []
  let buffered = ""
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffered += chunk
    for (let end = buffered.indexOf("\n"); end !== -1; end = buffered.indexOf("\n")) {
      const line = buffered.slice(0, end)
      buffered = buffered.slice(end + 1)
      const waiter = waiting.shift()
      if (waiter) waiter(line)
      else ready.push(line)
    }
  })
  const next = () => new Promise<string>((resolve, reject) => {
    const line = ready.shift()
    if (line !== undefined) return resolve(line)
    const timer = setTimeout(() => reject(new Error("The bridge printed nothing for 30 seconds.")), 30_000)
    waiting.push(answer => { clearTimeout(timer); resolve(answer) })
  })
  const say = (line: string) => { child.stdin.write(line + "\n") }
  const ask = async (message: unknown) => {
    say(typeof message === "string" ? message : JSON.stringify(message))
    return JSON.parse(await next()) as Record<string, unknown>
  }
  const finish = () => new Promise<{ readonly code: number | null; readonly unread: ReadonlyArray<string> }>(resolve => {
    child.once("exit", code => resolve({ code, unread: [...ready] }))
    child.stdin.end()
  })
  return { say, ask, finish }
}
const agentFor = (who: Person) => bridge({ SMITHERS_HUB_URL: hub.url, SMITHERS_TOKEN: who.token })
// Run a Code Mode snippet through a bridge and unwrap what the tool printed.
const execute = async (agent: ReturnType<typeof bridge>, code: string, timeoutMs = 30_000) => {
  const answer = await agent.ask({ jsonrpc: "2.0", id: ++serial, method: "tools/call", params: { name: "smithers_execute", arguments: { code, timeoutMs } } })
  const result = answer["result"] as { readonly isError?: boolean; readonly content: ReadonlyArray<{ readonly text: string }> }
  const printed = JSON.parse(result.content[0]?.text ?? "{}") as { readonly result?: unknown; readonly error?: string; readonly logs?: ReadonlyArray<string> }
  return { failed: result.isError === true, value: printed.result, error: printed.error ?? "", logs: printed.logs ?? [] }
}

// A port nothing listens on.
const closedPort = async () => {
  const probe = http.createServer()
  await new Promise<void>(resolve => { probe.listen(0, "127.0.0.1", () => resolve()) })
  const port = (probe.address() as AddressInfo).port
  await new Promise<void>(resolve => { probe.close(() => resolve()) })
  return port
}

beforeAll(async () => {
  for (const name of ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]) {
    savedEnv[name] = process.env[name]
    delete process.env[name]
  }
  root = await mkdtemp(join(tmpdir(), "sh-cli-journeys-"))
  hub = await startLocalServer({
    port: 0, host: "127.0.0.1", dataDir: join(root, "data"), sourceReader: offlineSource,
    publicApprovedRepositories: "acme/tools", repositoryProvisioners: "will",
    auth: { sessionSecret, allowDevLogin: true, maintainerLogins: new Set(["will"]) },
  })
  // The operator brings one repository online and opens its shared main sandbox.
  will = await signIn("will", "maintainer")
  const created = await api(will, "POST", "/api/hub/v1/repos", { org: "acme", name: "tools", visibility: "public" })
  expect(created.status).toBe(201)
  const main = await api(will, "POST", "/api/sandboxes/open", { kind: "repo", org: "acme", repo: "tools" })
  expect([main.status, (main.json["sandbox"] as Sandbox).id]).toEqual([201, mainId])
}, 90_000)

afterAll(async () => {
  for (const child of children) {
    try { child.kill("SIGKILL") } catch { /* Already gone. */ }
  }
  for (const socket of sockets) {
    try { socket.terminate() } catch { /* Already closed. */ }
  }
  await hub?.close()
  if (root) await rm(root, { recursive: true, force: true })
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}, 90_000)

describe("the command line client", () => {
  // 1
  it("lists a person's sandboxes one line each and names whoever is at the keyboard", async () => {
    const [owner, stranger] = [await person(), await person()]
    const sandbox = await scratch(owner)
    const idle = await cli(owner, ["ls"])
    expect(idle.code).toBe(0)
    expect(idle.lines).toContain(sandbox.id + "\tempty:scratch\tready\tno driver")

    const term = await tab(owner, sandbox.id)
    await expect.poll(async () => (await leaseOf(owner, sandbox.id)).driver?.label, { timeout: 15_000 }).toBe(owner.user.login)
    const driven = await cli(owner, ["ls"])
    expect(driven.lines).toContain(sandbox.id + "\tempty:scratch\tready\tdriver=" + owner.user.login)
    expect(driven.lines.filter(line => line.startsWith(sandbox.id + "\t"))).toHaveLength(1)

    // Another person's listing succeeds and never mentions it.
    const theirs = await cli(stranger, ["ls"])
    expect([theirs.code, theirs.stdout.includes(sandbox.id)]).toEqual([0, false])
    term.socket.close()
  }, 120_000)

  // 2
  it("lists one repository's sandboxes, shared main first, however the repository is spelled", async () => {
    const [author, other] = [await person(), await person()]
    const mine = await scratch(author)
    const fork = await forkOf(author, mainId, "listing-topic")

    const [canonical, spelled, unlisted, malformed] = await Promise.all([
      cli(other, ["ls", "--repo", "acme/tools"]),
      cli(other, ["ls", "--repo=Acme/Tools.git"]),
      cli(other, ["ls", "--repo", "acme/elsewhere"]),
      cli(other, ["ls", "--repo", "tools"]),
    ])
    expect([canonical.code, spelled.code]).toEqual([0, 0])
    expect(canonical.lines[0]?.startsWith(mainId + "\tacme/tools:main\tready\t")).toBe(true)
    expect(canonical.lines).toContain(fork.id + "\tacme/tools:listing-topic\tready\tno driver")
    expect(spelled.stdout).toBe(canonical.stdout)
    // Scratch work is not part of a repository, and every line is one of its sandboxes.
    expect(canonical.stdout.includes(mine.id)).toBe(false)
    expect(canonical.lines.filter(Boolean).every(line => line.split("\t")[1]?.startsWith("acme/tools:"))).toBe(true)

    // A repository the hub does not host lists nothing; a malformed name is refused before any request.
    expect([unlisted.code, unlisted.stdout]).toEqual([0, ""])
    expect(malformed.code).toBe(1)
    expect(malformed.stderr).toContain("Expected a repository in owner/repo form.")
  }, 120_000)

  // 3
  it("forks a sandbox, prints the new record and relays the hub's own sentence when the quota is spent", async () => {
    const owner = await person()
    const sandbox = await scratch(owner)
    await exec(owner, sandbox.id, "echo original > notes.txt")

    const forked = await cli(owner, ["fork", sandbox.id, "--branch", "try me!"])
    expect(forked.code).toBe(0)
    const fork = JSON.parse(forked.stdout) as Sandbox
    expect(fork).toMatchObject({
      kind: "empty", branch: "try-me", isMain: false, parentSandboxId: sandbox.id, ownerLogin: owner.user.login, status: "ready",
    })
    expect(forked.stdout).toBe(JSON.stringify(fork, null, 2) + "\n")
    expect((await scratchIds(owner)).sort()).toEqual([sandbox.id, fork.id].sort())
    // The fork is a workspace of its own.
    await exec(owner, fork.id, "echo edited > notes.txt")
    expect((await exec(owner, sandbox.id, "cat notes.txt")).output).toBe("original\n")

    const [full, bare, missing] = await Promise.all([cli(owner, ["fork", fork.id]), cli(owner, ["fork"]), cli(owner, ["fork", "sb-missing"])])
    expect([full.code, full.stdout]).toEqual([1, ""])
    expect(full.stderr).toContain("Non-maintainer sandbox limit reached (2/2). Stop an existing sandbox to open another.")
    expect([bare.code, bare.stdout]).toEqual([1, ""])
    expect(bare.stderr).toContain("Usage: smithers-sh fork <sandboxId> [--branch <name>]")
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain("Sandbox not found.")
    expect(await scratchIds(owner)).toHaveLength(2)
  }, 120_000)

  // 4
  it("explains why scratch work cannot become a changeset and what each changeset command needs", async () => {
    const owner = await person()
    const sandbox = await scratch(owner)
    const [fromScratch, untitled, unnamed, incomplete, unknown] = await Promise.all([
      cli(owner, ["changeset", "create", sandbox.id, "Tidy", "the", "docs"]),
      cli(owner, ["changeset", "create", sandbox.id]),
      cli(owner, ["changeset", "merge"]),
      cli(owner, ["changeset"]),
      cli(owner, ["changeset", "create", "sb-missing", "Title"]),
    ])
    expect(fromScratch.stderr).toContain("Empty scratch sandboxes do not belong to a repository. Open a repo sandbox to create a changeset.")
    expect(untitled.stderr).toContain("Usage: smithers-sh changeset create <sandboxId> <title>")
    expect(unnamed.stderr).toContain("Usage: smithers-sh changeset merge <changesetId>")
    expect(incomplete.stderr).toContain("Expected attach, ls, gift, fork, changeset create, or changeset merge.")
    expect(unknown.stderr).toContain("Sandbox not found.")
    for (const refused of [fromScratch, untitled, unnamed, incomplete, unknown]) expect([refused.code, refused.stdout]).toEqual([1, ""])
    const stored = (await api(owner, "GET", "/api/repos/acme/tools/changesets")).json["changesets"] as ReadonlyArray<Changeset>
    expect(stored.filter(entry => entry.sandboxId === sandbox.id || entry.authorLogin === owner.user.login)).toEqual([])
  }, 120_000)

  // 5
  it("turns a fork's stored commit into a changeset titled from its words, and leaves merging to a person in a browser", async () => {
    const author = await person()
    const fork = await forkOf(author, mainId, "release-note")
    const hubApi = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => api(author, method, "/api/hub/v1" + path, body, headers)

    const mounted = await hubApi("GET", "/sandboxes/" + fork.id)
    expect(mounted.status).toBe(200)
    const mount = (mounted.json["mounts"] as ReadonlyArray<{ readonly ref: string; readonly baseCommitId: string }>)[0]
    if (mount === undefined) throw new Error("The fork has no repository mount")
    const blob = await hubApi("PUT", "/blobs/auto", "Released from the command line.\n", { "content-type": "application/octet-stream" })
    expect(blob.status).toBe(201)
    const committed = await hubApi("POST", "/repos/acme/tools/commits", {
      targetRef: mount.ref, baseCommitId: mount.baseCommitId, expectedHeadCommitId: mount.baseCommitId, message: "Add a release note",
      delta: [{ op: "put", path: "RELEASE.txt", sha256: blob.json["sha256"], mode: 0o100644 }],
    })
    expect(committed.status).toBe(201)
    const commitId = String(committed.json["commitId"])
    expect((await api(author, "POST", "/api/sandboxes/" + fork.id + "/commit", { sha: commitId, message: "Add a release note", author: "", branch: "" })).status).toBe(201)

    const created = await cli(author, ["changeset", "create", fork.id, "Add", "a", "release", "note"])
    expect([created.code, created.stderr.includes("[smithers.sh]")]).toEqual([0, false])
    const changeset = JSON.parse(created.stdout) as Changeset
    expect(changeset).toMatchObject({
      title: "Add a release note", status: "open", sandboxId: fork.id, branch: "release-note", baseBranch: "main",
      authorLogin: author.user.login, parentChangesetId: null, stackIndex: 0, mergedAt: null,
      repo: { org: "acme", repo: "tools" }, storageSnapshot: { headCommitId: commitId, sandboxId: fork.id },
    })

    // A token is not a person: neither the author nor a maintainer can merge from here.
    const mainBefore = (await hubApi("GET", "/repos/acme/tools/refs/main")).json["commitId"]
    for (const who of [author, will]) {
      const merged = await cli(who, ["changeset", "merge", changeset.id])
      expect([merged.code, merged.stdout]).toEqual([1, ""])
      expect(merged.stderr).toContain("Sign in as a person to merge this changeset.")
    }
    expect((await hubApi("GET", "/repos/acme/tools/refs/main")).json["commitId"]).toBe(mainBefore)
    const listed = (await api(author, "GET", "/api/repos/acme/tools/changesets")).json["changesets"] as ReadonlyArray<Changeset>
    expect(listed.filter(entry => entry.id === changeset.id).map(entry => entry.status)).toEqual(["open"])
  }, 180_000)

  // 6
  it("points a gift holder at the sign-in page without contacting any hub or accepting a credential", async () => {
    const nowhere = "http://127.0.0.1:" + await closedPort()
    const owner = await person()
    const told = await cli(owner, ["gift"], { url: null, env: { SMITHERS_HUB_URL: nowhere } })
    expect([told.code, told.stdout]).toEqual([0, "Sign in to redeem or check your team gift at https://smithers.sh/cloud?gift=1\n"])

    const refused = await Promise.all([
      cli(owner, ["gift", "ABCD-1234"], { url: null }),
      cli(owner, ["gift", "--token", "pasted-credential"], { url: null }),
      cli(owner, ["gift"]),
    ])
    for (const attempt of refused) {
      expect([attempt.code, attempt.stdout]).toEqual([1, ""])
      expect(attempt.stderr).toContain("Usage: smithers-sh gift")
      expect(attempt.stderr.includes("pasted-credential")).toBe(false)
    }
  }, 120_000)

  // 7
  it("follows a sandbox from a terminal that is not interactive and exits cleanly when the sandbox stops", async () => {
    const owner = await person()
    const sandbox = await scratch(owner)
    const viewer = follow(owner, ["attach", "--sandbox", sandbox.id])
    await viewer.seen("local sandbox")
    expect(viewer.stdout()).toContain(sandbox.id)

    // The same person types in a browser tab; the command line shows it as it happens.
    const term = await tab(owner, sandbox.id)
    term.type("echo live-$((6*7))\r")
    await viewer.seen("live-42")
    term.type("echo more-$((7*7))\r")
    await viewer.seen("more-49")

    expect((await stop(owner, sandbox.id)).status).toBe(200)
    expect(await viewer.exited).toBe(0)
    expect(viewer.stderr()).not.toContain("[smithers.sh]")
    expect(viewer.stdout().includes(owner.token)).toBe(false)
  }, 120_000)

  // 8
  it("says in one line why it could not attach: no sign-in, an unknown sandbox, a stopped one or a repository the hub does not host", async () => {
    const owner = await person()
    const retired = await scratch(owner)
    expect(((await stop(owner, retired.id)).json["sandbox"] as Sandbox).status).toBe("stopped")

    const [anonymous, missing, stopped, unlisted] = await Promise.all([
      cli(null, ["attach"]),
      cli(owner, ["attach", "--sandbox", "sb-missing"]),
      cli(owner, ["attach", "--sandbox", retired.id]),
      cli(owner, ["attach", "--repo", "acme/elsewhere"]),
    ])
    expect(anonymous.stderr).toContain("Sign in with GitHub to use sandboxes.")
    expect(missing.stderr).toContain("[smithers.sh] Terminal connection failed.")
    expect(stopped.stderr).toContain("[smithers.sh] Terminal connection failed.")
    expect(unlisted.stderr).toContain("Repository not added.")
    for (const attempt of [anonymous, missing, stopped, unlisted]) expect([attempt.code, attempt.stdout]).toEqual([1, ""])
    // None of it opened or revived anything.
    expect(await scratchIds(owner)).toEqual([])
    expect((await read(owner, retired.id)).status).toBe("stopped")
  }, 120_000)

  // 9
  it("takes its credential from --token before the environment and its hub from --url before the environment", async () => {
    const [ann, ben] = [await person(), await person()]
    const [hers, his] = [await scratch(ann), await scratch(ben)]
    const nowhere = "http://127.0.0.1:" + await closedPort()
    const mentions = (run: { readonly stdout: string }) => [run.stdout.includes(hers.id), run.stdout.includes(his.id)]

    const [fromEnvironment, flagWins, slashed, hubFromEnvironment, hubFlagWins, unreachable] = await Promise.all([
      cli(ann, ["ls"]),
      cli(ann, ["ls", "--token", ben.token]),
      cli(ann, ["ls"], { url: hub.url + "/" }),
      cli(ann, ["ls"], { url: null, env: { SMITHERS_HUB_URL: hub.url } }),
      cli(ann, ["ls"], { env: { SMITHERS_HUB_URL: nowhere } }),
      cli(ann, ["ls"], { url: nowhere }),
    ])
    expect([fromEnvironment.code, mentions(fromEnvironment)]).toEqual([0, [true, false]])
    expect([flagWins.code, mentions(flagWins)]).toEqual([0, [false, true]])
    expect(flagWins.stdout.includes(ben.token) || flagWins.stderr.includes(ben.token)).toBe(false)
    expect([slashed.code, mentions(slashed)]).toEqual([0, [true, false]])
    expect([hubFromEnvironment.code, mentions(hubFromEnvironment)]).toEqual([0, [true, false]])
    expect([hubFlagWins.code, mentions(hubFlagWins)]).toEqual([0, [true, false]])
    expect([unreachable.code, unreachable.stdout]).toEqual([1, ""])
  }, 120_000)

  // 10
  it("shows a reader a repository's shared main, by name in any spelling, while a maintainer works in it", async () => {
    const reader = await person()
    const boss = await tab(will, mainId)
    const viewer = follow(reader, ["attach", "Acme/Tools.git"])
    await viewer.seen("local sandbox")
    expect(viewer.stdout()).toContain(mainId)

    boss.type("echo main-$((20+1))\r")
    await viewer.seen("main-21")
    await expect.poll(async () => {
      const lease = await leaseOf(reader, mainId)
      return [lease.driver?.label, lease.viewers.map(entry => entry.label)]
    }, { timeout: 15_000 }).toEqual(["will", [reader.user.login]])
    const listing = await cli(reader, ["ls", "--repo", "acme/tools"])
    expect(listing.lines[0]).toBe(mainId + "\tacme/tools:main\tready\tdriver=will")
    // Reading cost the reader nothing and gave them no way to run anything there.
    const session = await api(reader, "GET", "/api/session")
    expect((session.json["quota"] as Quota).activeSandboxes).toBe(0)
    expect((await api(reader, "POST", "/api/sandboxes/" + mainId + "/exec", { command: "echo nope" })).json["code"]).toBe("main_maintainer_only")

    await viewer.quit()
    boss.socket.close()
    await expect.poll(async () => leaseOf(reader, mainId), { timeout: 15_000 }).toEqual({ driver: null, viewers: [], acquiredAt: null })
  }, 120_000)

  // 11
  it("returns to the same scratch sandbox on the next attach and replays what happened there", async () => {
    const owner = await person()
    const first = follow(owner, ["attach"])
    await first.seen("local sandbox")
    const id = /sb-[0-9a-f]{8}/.exec(first.stdout())?.[0] ?? ""
    expect(await scratchIds(owner)).toEqual([id])

    const term = await tab(owner, id)
    term.type("echo first-visit-$((3*7))\r")
    await first.seen("first-visit-21")
    await first.quit()
    term.socket.close()

    const second = follow(owner, ["attach"])
    await second.seen("first-visit-21")
    expect(second.stdout()).toContain(id)
    await second.quit()
    expect(await scratchIds(owner)).toEqual([id])
    expect((await api(owner, "GET", "/api/session")).json["quota"]).toMatchObject({ activeSandboxes: 1, forksToday: 0 })
  }, 120_000)

  // 12
  it("pairs from a browser session: the page's own command line, with the minted token, opens that person's sandbox", async () => {
    const login = "pat-" + ++serial
    const signedIn = await api(null, "GET", "/auth/github?login=" + login)
    expect([signedIn.status, signedIn.headers.get("location")]).toEqual([302, "/app"])
    const cookie = (signedIn.headers.getSetCookie()[0] ?? "").split(";")[0] ?? ""
    const minted = await api(null, "POST", "/api/tokens", {}, { cookie })
    expect(minted.status).toBe(200)
    expect(minted.json["cliAttachExample"]).toBe("SMITHERS_TOKEN=<token> smithers-sh attach --url " + hub.url)
    const paired: Person = { user: minted.json["user"] as User, token: String(minted.json["token"]) }
    expect(paired.user).toMatchObject({ id: "dev:" + login, login, role: "user" })

    // SMITHERS_TOKEN=<token> smithers-sh attach --url <hub>
    const viewer = follow(paired, ["attach"])
    await viewer.seen("local sandbox")
    const id = /sb-[0-9a-f]{8}/.exec(viewer.stdout())?.[0] ?? ""
    await viewer.quit()

    // The browser session sees the sandbox the command line opened, owned by the same person.
    const mine = (await api(null, "GET", "/api/sandboxes?kind=empty", undefined, { cookie })).json["sandboxes"] as ReadonlyArray<Sandbox>
    expect(mine.map(sandbox => [sandbox.id, sandbox.ownerId, sandbox.ownerLogin])).toEqual([[id, "dev:" + login, login]])
    await expect.poll(async () => (await leaseOf(paired, id)).driver, { timeout: 15_000 }).toBeNull()
    expect((await cli(paired, ["ls"])).lines).toContain(id + "\tempty:scratch\tready\tno driver")
  }, 120_000)
})

describe("an agent on the stdio bridge", () => {
  // 13
  it("completes the MCP handshake, discovers the SDK and leaves when its input ends", async () => {
    const agent = agentFor(await person())
    expect(await agent.ask({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } })).toEqual({
      jsonrpc: "2.0", id: 1,
      result: { protocolVersion: "2025-03-26", serverInfo: { name: "smithers-code-mode", version: "0.1.0" }, capabilities: { tools: {} } },
    })
    // Blank lines between messages are not messages.
    agent.say("")
    agent.say("   ")
    expect(await agent.ask({ jsonrpc: "2.0", method: "notifications/initialized" })).toEqual({ jsonrpc: "2.0", id: null, result: {} })

    const listed = await agent.ask({ jsonrpc: "2.0", id: "tools", method: "tools/list" })
    const tools = (listed["result"] as { readonly tools: ReadonlyArray<{ readonly name: string }> }).tools
    expect([listed["id"], tools.map(tool => tool.name)]).toEqual(["tools", ["smithers_search", "smithers_execute"]])
    const searched = await agent.ask({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "smithers_search", arguments: { query: "fork" } } })
    const text = (searched["result"] as { readonly content: ReadonlyArray<{ readonly text: string }> }).content[0]?.text ?? ""
    expect(text).toContain("smithers.sandboxes.fork(sourceSandboxId: string, branch?: string): Promise<Sandbox>")
    expect(text).not.toContain("smithers.terminal.screen")
    expect(await agent.ask({ jsonrpc: "2.0", id: 4, method: "prompts/list" }))
      .toEqual({ jsonrpc: "2.0", id: 4, error: { code: -32601, message: "Method not found: prompts/list" } })

    expect(await agent.finish()).toEqual({ code: 0, unread: [] })
  }, 60_000)

  // 14
  it("opens a sandbox and runs a command for its person, who then finds the same sandbox and file", async () => {
    const owner = await person()
    const agent = agentFor(owner)
    const ran = await execute(agent, `
      const sandbox = await smithers.sandboxes.open({ kind: "empty" });
      console.log("opened", sandbox.id);
      const made = await smithers.terminal.exec(sandbox.id, "echo agent-$((6*7)) > made.txt; cat made.txt");
      const who = await smithers.hub.whoami();
      return { id: sandbox.id, owner: sandbox.ownerLogin, exitCode: made.exitCode, output: made.output, login: who.user.login, active: who.quota.activeSandboxes };
    `)
    expect(ran.failed).toBe(false)
    const value = ran.value as { readonly id: string }
    expect(value).toEqual({ id: value.id, owner: owner.user.login, exitCode: 0, output: "agent-42\n", login: owner.user.login, active: 1 })
    expect(ran.logs).toEqual(["opened " + value.id])

    expect(await scratchIds(owner)).toEqual([value.id])
    expect((await exec(owner, value.id, "cat made.txt")).output).toBe("agent-42\n")
    // The agent opens the same sandbox again, never a second one.
    const again = await execute(agent, "return (await smithers.sandboxes.open({ kind: \"empty\" })).id")
    expect([again.failed, again.value]).toEqual([false, value.id])
    expect((await agent.finish()).code).toBe(0)
  }, 120_000)

  // 15
  it("passes the hub's refusal through for a missing or forged credential and a parse error for a line that is not JSON", async () => {
    const owner = await person()
    const ping = { jsonrpc: "2.0", id: 9, method: "ping" }
    const unauthorized = { error: "UnauthorizedError", message: "Sign in with GitHub to use sandboxes." }

    const anonymous = bridge({ SMITHERS_HUB_URL: hub.url })
    expect(await anonymous.ask(ping)).toEqual(unauthorized)
    const forged = bridge({ SMITHERS_HUB_URL: hub.url, SMITHERS_TOKEN: owner.token.slice(0, -4) + "AAAA" })
    expect(await forged.ask(ping)).toEqual(unauthorized)
    // A credential signed for another hub is nobody here.
    const foreign = bridge({ SMITHERS_HUB_URL: hub.url, SMITHERS_TOKEN: (await signIn(owner.user.login, "maintainer", "some-other-hub-secret")).token })
    expect(await foreign.ask(ping)).toEqual(unauthorized)

    const agent = agentFor(owner)
    expect(await agent.ask("{not json")).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
    expect(await agent.ask(ping)).toEqual({ jsonrpc: "2.0", id: 9, result: {} })
    for (const each of [anonymous, forged, foreign, agent]) expect((await each.finish()).code).toBe(0)
  }, 60_000)

  // 16
  it("reports an unreachable hub as a JSON-RPC error on every line and keeps reading", async () => {
    const agent = bridge({ SMITHERS_HUB_URL: "http://127.0.0.1:" + await closedPort(), SMITHERS_TOKEN: (await person()).token })
    for (const id of [1, 2]) {
      const answer = await agent.ask({ jsonrpc: "2.0", id, method: "ping" })
      const error = answer["error"] as { readonly code: number; readonly message: string }
      expect([answer["jsonrpc"], answer["id"], error.code, "result" in answer]).toEqual(["2.0", null, -32603, false])
      expect(error.message.length).toBeGreaterThan(0)
    }
    expect(await agent.finish()).toEqual({ code: 0, unread: [] })
  }, 60_000)

  // 17
  it("finds Code Mode from the hub address with or without a trailing slash, and from an explicit MCP address before either", async () => {
    const owner = await person()
    const nowhere = "http://127.0.0.1:" + await closedPort()
    const whoami = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "smithers_execute", arguments: { code: "return (await smithers.hub.whoami()).user.login" } } }
    const loginFrom = (answer: Record<string, unknown>) => {
      const text = (answer["result"] as { readonly content: ReadonlyArray<{ readonly text: string }> }).content[0]?.text ?? "{}"
      return (JSON.parse(text) as { readonly result?: unknown }).result
    }
    const addressed = [
      bridge({ SMITHERS_HUB_URL: hub.url + "/", SMITHERS_TOKEN: owner.token }),
      bridge({ SMITHERS_MCP_URL: hub.url + "/api/mcp", SMITHERS_HUB_URL: nowhere, SMITHERS_TOKEN: owner.token }),
      bridge({ SMITHERS_MCP_URL: hub.url + "/api/mcp", SMITHERS_TOKEN: owner.token }),
    ]
    for (const agent of addressed) {
      expect(loginFrom(await agent.ask(whoami))).toBe(owner.user.login)
      expect((await agent.finish()).code).toBe(0)
    }
    // The explicit address is used as given: the health route is not Code Mode.
    const misdirected = bridge({ SMITHERS_MCP_URL: hub.url + "/api/health", SMITHERS_HUB_URL: hub.url, SMITHERS_TOKEN: owner.token })
    expect(await misdirected.ask(whoami)).toEqual({ error: "not_found", message: "Route not found: POST /api/health" })
    expect((await misdirected.finish()).code).toBe(0)
  }, 120_000)

  // 18
  it("runs inside a sandbox with the hub address the sandbox was given and a token its person minted", async () => {
    const owner = await person()
    const sandbox = await scratch(owner)
    const minted = await api(owner, "POST", "/api/tokens", {})
    expect(minted.status).toBe(200)
    const token = String(minted.json["token"])

    const message = JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "smithers_execute", arguments: {
      code: "const me = await smithers.hub.whoami(); const mine = await smithers.sandboxes.list({ kind: \"empty\" }); return { login: me.user.login, sandboxes: mine.map(s => s.id) }",
    } } })
    const pipe = (credential: string) => "unset SMITHERS_MCP_URL SMITHERS_TOKEN; printf '%s\\n' '" + message + "' | " + credential + "\"" + process.execPath + "\" \"" + bridgeScript + "\""
    const inside = await exec(owner, sandbox.id, pipe("SMITHERS_TOKEN='" + token + "' "), 45_000)
    expect(inside.exitCode).toBe(0)
    const answer = JSON.parse(inside.output.trim()) as { readonly id: number; readonly result: { readonly isError?: boolean; readonly content: ReadonlyArray<{ readonly text: string }> } }
    expect([answer.id, answer.result.isError === true]).toEqual([5, false])
    expect(JSON.parse(answer.result.content[0]?.text ?? "{}")).toEqual({ result: { login: owner.user.login, sandboxes: [sandbox.id] }, logs: [] })
    // The command's output never carries the token it was run with.
    expect(inside.output.includes(token)).toBe(false)

    // A process in the sandbox holds no credential of its own.
    const bare = await exec(owner, sandbox.id, pipe(""), 45_000)
    expect([bare.exitCode, JSON.parse(bare.output.trim())]).toEqual([0, { error: "UnauthorizedError", message: "Sign in with GitHub to use sandboxes." }])
  }, 120_000)

  // 19
  it("types into its person's terminal, where an attached tab sees the result, and is refused in anyone else's", async () => {
    const [owner, stranger] = [await person(), await person()]
    const sandbox = await scratch(owner)
    const term = await tab(owner, sandbox.id)
    const [agent, intruder] = [agentFor(owner), agentFor(stranger)]
    const id = JSON.stringify(sandbox.id)

    const sent = await execute(agent, "await smithers.terminal.send(" + id + ", \"echo typed-$((40+2))\\r\"); return \"sent\"")
    expect([sent.failed, sent.value]).toEqual([false, "sent"])
    await term.seen("typed-42\n")
    await expect.poll(async () => String((await execute(agent, "return await smithers.terminal.screen(" + id + ")")).value).includes("typed-42"), { timeout: 20_000 }).toBe(true)

    const refused = await execute(intruder, "await smithers.terminal.send(" + id + ", \"echo intruder-$((1+1))\\r\"); return \"sent\"")
    expect(refused.failed).toBe(true)
    expect(refused.error).toContain("read-only access")
    const ran = await execute(intruder, "return await smithers.terminal.exec(" + id + ", \"echo intruder-$((1+1))\")")
    expect([ran.failed, ran.error.includes("read-only access")]).toEqual([true, true])
    // Nothing the stranger's agent tried reached the shell.
    term.type("echo end-$((5+5))\r")
    await term.seen("end-10\n")
    expect(term.output()).not.toContain("intruder-2")
    term.socket.close()
    for (const each of [agent, intruder]) expect((await each.finish()).code).toBe(0)
  }, 120_000)

  // 20
  it("stops the fork it made, which frees its person's quota, and cannot stop a repository's shared main", async () => {
    const owner = await person()
    const agent = agentFor(owner)
    const worked = await execute(agent, `
      const base = await smithers.sandboxes.open({ kind: "empty" });
      const fork = await smithers.sandboxes.fork(base.id, "agent try");
      await smithers.terminal.exec(fork.id, "echo scratch-work > draft.txt");
      const before = (await smithers.hub.whoami()).quota;
      const stopped = await smithers.sandboxes.stop(fork.id);
      const after = (await smithers.hub.whoami()).quota;
      const listed = (await smithers.sandboxes.list({ kind: "empty" })).map(sandbox => sandbox.id);
      return { base: base.id, fork: fork.id, branch: fork.branch, parent: fork.parentSandboxId, before: [before.activeSandboxes, before.forksToday],
        stopped: stopped.status, after: [after.activeSandboxes, after.forksToday], listed };
    `, 45_000)
    expect([worked.failed, worked.error]).toEqual([false, ""])
    const value = worked.value as { readonly base: string; readonly fork: string }
    expect(value).toEqual({
      base: value.base, fork: value.fork, branch: "agent-try", parent: value.base,
      before: [2, 1], stopped: "stopped", after: [1, 1], listed: [value.base],
    })
    // The person sees what the agent did, and a stopped sandbox does not run again.
    expect((await read(owner, value.fork)).status).toBe("stopped")
    expect((await api(owner, "POST", "/api/sandboxes/" + value.fork + "/exec", { command: "cat draft.txt" })).json["error"]).toBe("sandbox_stopped")
    expect((await exec(owner, value.base, "ls | wc -l")).output.trim()).toBe("0")

    const main = await execute(agent, "return await smithers.sandboxes.stop(" + JSON.stringify(mainId) + ")")
    expect([main.failed, main.error]).toEqual([true, "The main branch sandbox cannot be stopped."])
    expect((await read(owner, mainId)).status).toBe("ready")
    expect((await agent.finish()).code).toBe(0)
  }, 120_000)
})
