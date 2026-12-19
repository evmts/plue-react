import { mkdtemp, rm } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { WebSocket } from "ws"
import { makeFetchHubClient, type HubClientService } from "../src/client/HubClient.ts"
import type { Sandbox, TerminalClientMessage, TerminalServerMessage, User } from "../src/protocol/Schemas.ts"
import { TerminalKey } from "../src/protocol/TerminalInput.ts"
import { startLocalServer } from "../src/server/LocalServer.ts"
import { signUserToken } from "../worker/Auth.ts"

// One real local hub for every journey: the production router, coordinator and line editor,
// /bin/sh behind each terminal, real WebSockets and SQLite on disk. Each journey signs in fresh
// people so quotas and leases never leak between them. Commands print computed markers
// (`echo done-$((40+2))`), so the shell's output is distinguishable from the echo of what was typed.

type Frame<K extends TerminalServerMessage["type"]> = Extract<TerminalServerMessage, { type: K }>
interface Person { readonly user: User; readonly token: string; readonly client: HubClientService }

let hub: Awaited<ReturnType<typeof startLocalServer>>
let dataDir: string
let serial = 0
const sockets: WebSocket[] = []
const count = (text: string, needle: string) => text.split(needle).length - 1

const person = async (role: User["role"] = "user"): Promise<Person> => {
  const id = ++serial
  const user: User = { id: "gh:journey-" + id, login: role + "-" + id, avatarUrl: "", role }
  const token = await Effect.runPromise(signUserToken(user, hub.auth.sessionSecret))
  return { user, token, client: makeFetchHubClient({ baseUrl: hub.url, token }) }
}
const scratch = async (who: Person) => (await Effect.runPromise(who.client.openSandbox({ kind: "empty" }))).sandbox
const exec = (who: Person, sandboxId: string, command: string, timeoutMs?: number) =>
  Effect.runPromise(who.client.execSandbox(sandboxId, command, timeoutMs))
const sessionCookie = (who: Person) => ({ cookie: "smithers_sh_session=" + who.token, origin: hub.url })

// Raw HTTP, so a journey controls every header and may send a body that is not JSON.
const call = (who: Person | null, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) =>
  new Promise<{ readonly status: number; readonly json: Record<string, unknown> }>((resolve, reject) => {
    const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body)
    const request = http.request(hub.url + path, {
      method,
      headers: {
        ...(who ? { authorization: "Bearer " + who.token } : {}),
        ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }),
        ...extra,
      },
    }, response => {
      const chunks: Buffer[] = []
      response.on("data", (chunk: Buffer) => { chunks.push(chunk) })
      response.on("end", () => {
        let json: Record<string, unknown> = {}
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"))
          if (parsed !== null && typeof parsed === "object") json = parsed as Record<string, unknown>
        } catch { /* Not a JSON body. */ }
        resolve({ status: response.statusCode ?? 0, json })
      })
    })
    request.on("error", reject)
    request.end(payload)
  })

// A terminal tab. Every wait is driven by an arriving frame; nothing sleeps.
const attach = async (who: Person, sandboxId: string) => {
  const socket = new WebSocket(who.client.wsUrlFor(sandboxId), { headers: { authorization: "Bearer " + who.token } })
  sockets.push(socket)
  const frames: TerminalServerMessage[] = []
  const watchers = new Set<() => void>()
  socket.on("message", raw => {
    frames.push(JSON.parse(raw.toString("utf8")) as TerminalServerMessage)
    for (const watcher of [...watchers]) watcher()
  })
  socket.on("error", () => { /* A dropped tab surfaces as a timed-out wait with the terminal tail. */ })
  const closed = new Promise<void>(resolve => { socket.once("close", () => resolve()) })
  const of = <K extends TerminalServerMessage["type"]>(type: K) => frames.filter((frame): frame is Frame<K> => frame.type === type)
  const output = () => of("output").map(frame => frame.data).join("")
  const until = <T>(label: string, read: () => T | undefined | false) => new Promise<T>((resolve, reject) => {
    const check = () => {
      const value = read()
      if (value === undefined || value === false) return false
      clearTimeout(timer)
      watchers.delete(check)
      resolve(value)
      return true
    }
    const timer = setTimeout(() => {
      watchers.delete(check)
      reject(new Error("Timed out waiting for " + label + ". Terminal tail: " + JSON.stringify(output().slice(-300))))
    }, 15_000)
    if (!check()) watchers.add(check)
  })
  const send = (message: TerminalClientMessage) => { socket.send(JSON.stringify(message)) }
  const tab = {
    socket, closed, output, until, send,
    type: (data: string) => { send({ type: "input", data }) },
    seen: (text: string) => until(JSON.stringify(text), () => output().includes(text)),
    times: (text: string, wanted: number) => until(wanted + " of " + JSON.stringify(text), () => count(output(), text) === wanted),
    lease: () => of("lease").at(-1)!,
    replay: () => of("replay")[0]!,
    errors: () => of("error"),
    refusal: (code: string) => until("error " + code, () => of("error").find(frame => frame.code === code)),
    // The server handles a tab's frames in order, so the pong proves everything sent before it was processed.
    sync: () => {
      const ts = ++serial
      send({ type: "ping", ts })
      return until("pong " + ts, () => of("pong").some(frame => frame.ts === ts))
    },
  }
  await until("the first lease frame", () => of("lease")[0])
  return tab
}

// A refused WebSocket handshake: the HTTP status, or "reset" when the hub drops the connection unanswered.
const handshake = (path: string, headers: Record<string, string> = {}) => new Promise<number | "reset">(resolve => {
  const socket = new WebSocket(hub.url.replace(/^http/, "ws") + path, { headers })
  sockets.push(socket)
  socket.on("unexpected-response", (request, response) => {
    resolve(response.statusCode ?? 0)
    response.resume()
    request.destroy()
  })
  socket.on("error", () => resolve("reset"))
  socket.on("open", () => resolve(101))
})

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "sh-terminal-journeys-"))
  hub = await startLocalServer({
    port: 0, host: "127.0.0.1", dataDir, publicApprovedRepositories: "", repositoryProvisioners: "",
    auth: { sessionSecret: "journey-signing-secret-" + process.pid },
  })
}, 60_000)

afterAll(async () => {
  for (const socket of sockets) {
    try { socket.terminate() } catch { /* Already closed. */ }
  }
  await hub?.close()
  if (dataDir) await rm(dataDir, { recursive: true, force: true })
}, 60_000)

describe("typing in a sandbox terminal", () => {
  it("fixes a mistyped command in place before running it", async () => {
    const owner = await person()
    const term = await attach(owner, (await scratch(owner)).id)
    expect(term.lease()).toMatchObject({ youAreDriver: true, canDrive: true })
    term.type("ecko hllo-$((2*21))x")
    term.type(TerminalKey.backspace)
    term.type(TerminalKey.home + TerminalKey.right.repeat(2) + TerminalKey.delete + "h")
    term.type(TerminalKey.right.repeat(3) + "e")
    term.type(TerminalKey.end + "\r")
    await term.seen("hello-42\n")
    // The repaint after the inserted "e" leaves the cursor 13 cells from the end; End repaints with none.
    expect(term.output()).toContain("\r\x1b[2Kecho hello-$((2*21))\x1b[13D")
    expect(term.output()).toContain("\r\x1b[2Kecho hello-$((2*21))\r\nhello-42\n")
  })

  it("recalls earlier commands and returns to the half-typed draft", async () => {
    const owner = await person()
    const term = await attach(owner, (await scratch(owner)).id)
    term.type("echo first-$((1+1))\r")
    await term.seen("first-2\n")
    term.type("echo second-$((2+2))\r")
    await term.seen("second-4\n")
    term.type("echo draft-$((3+3))")
    term.type(TerminalKey.up + TerminalKey.up)
    term.type(TerminalKey.down.repeat(3))
    term.type("\r")
    await term.seen("draft-6\n")
    expect(term.output()).toContain("\r\x1b[2Kecho first-$((1+1))")
    expect(term.output()).toContain("\r\x1b[2Kecho draft-$((3+3))\r\ndraft-6\n")
    // History is now first, second, draft. Three ups reach the oldest; running it appends it again.
    term.type(TerminalKey.up.repeat(3) + "\r")
    await term.times("first-2\n", 2)
    term.type(TerminalKey.up.repeat(2) + "\r")
    await term.times("draft-6\n", 2)
    expect(count(term.output(), "second-4\n")).toBe(1)
  })

  it("discards the line on Ctrl-C and never offers it from history", async () => {
    const owner = await person()
    const term = await attach(owner, (await scratch(owner)).id)
    term.type("echo keep-$((5+5))\r")
    await term.seen("keep-10\n")
    term.type("echo discard-$((6+6))")
    term.type(TerminalKey.interrupt)
    await term.seen("^C\r\n")
    // More ups than there is history: the only entry is the command that ran.
    term.type(TerminalKey.up.repeat(5) + "\r")
    await term.times("keep-10\n", 2)
    term.type("echo end-$((7+7))\r")
    await term.seen("end-14\n")
    term.type(TerminalKey.up.repeat(9) + "\r")
    await term.times("keep-10\n", 3)
    term.type(TerminalKey.up + TerminalKey.up + "\r")
    await term.times("end-14\n", 2)
    expect(term.output()).not.toContain("discard-12")
  })

  it("erases a whole emoji with one backspace", async () => {
    const owner = await person()
    const term = await attach(owner, (await scratch(owner)).id)
    term.type("echo 'a😀b")
    term.type(TerminalKey.backspace + TerminalKey.backspace)
    term.type("é😀'-$((4+5))\r")
    await term.seen("aé😀-9\n")
    expect(term.output()).toContain("\r\x1b[2Kecho 'aé😀'-$((4+5))\r\n")
  })

  it("runs each line of a pasted CRLF script exactly once", async () => {
    const owner = await person()
    const term = await attach(owner, (await scratch(owner)).id)
    term.type("n=$((n+1))\r\nn=$((n+1))\r\nn=$((n+1))\r\necho count-$n\r\n")
    await term.seen("count-3\n")
    // A CRLF split between two reads is still one line ending.
    term.type("n=$((n+1))\r")
    term.type("\necho count-$n\r\n")
    await term.seen("count-4\n")
    term.type("n=$((n+1))\nn=$((n+1))\recho count-$n\n")
    await term.seen("count-6\n")
    expect(term.output()).not.toMatch(/count-[57-9]/)
  })

  it("ignores function and navigation keys it does not bind", async () => {
    const owner = await person()
    const term = await attach(owner, (await scratch(owner)).id)
    // F5, F1 in application mode, Ctrl-Right, Page Up and a bracketed-paste marker.
    term.type("echo f\x1b[15~n\x1bOP-\x1b[1;5C\x1b[5~$((9+9))\x1b[200~\r")
    await term.seen("fn-18\n")
    expect(term.output()).toContain("echo fn-$((9+9))\r\nfn-18\n")
    expect(term.output()).not.toMatch(/\x1b|~/)
  })

  it("clamps the driver's resize requests and ignores a viewer's", async () => {
    const [owner, stranger] = [await person(), await person()]
    const sandbox = await scratch(owner)
    const term = await attach(owner, sandbox.id)
    expect(term.replay()).toMatchObject({ cols: 120, rows: 36 })
    expect(term.replay().data).toContain("local sandbox")
    const size = async () => {
      const { cols, rows } = (await attach(stranger, sandbox.id)).replay()
      return [cols, rows]
    }
    term.send({ type: "resize", cols: 5000, rows: 1 })
    await term.sync()
    expect(await size()).toEqual([400, 4])
    term.send({ type: "resize", cols: 99.9, rows: 30.2 })
    await term.sync()
    const watcher = await attach(stranger, sandbox.id)
    expect(watcher.replay()).toMatchObject({ cols: 99, rows: 30 })
    watcher.send({ type: "resize", cols: 50, rows: 50 })
    await watcher.sync()
    expect(await size()).toEqual([99, 30])
    term.send({ type: "resize", cols: -3, rows: 1e9 })
    await term.sync()
    expect(await size()).toEqual([10, 200])
  })
})

describe("sharing a sandbox terminal", () => {
  it("lets a maintainer take the keyboard and hand it back", async () => {
    const [owner, maintainer] = [await person(), await person("maintainer")]
    const sandbox = await scratch(owner)
    const term = await attach(owner, sandbox.id)
    const boss = await attach(maintainer, sandbox.id)
    expect(boss.lease()).toMatchObject({ youAreDriver: false, canDrive: true, lease: { driver: { id: owner.user.id, label: owner.user.login } } })
    boss.send({ type: "claim_driver" })
    await boss.until("the maintainer to drive", () => boss.lease().youAreDriver)
    await term.until("the owner to be demoted", () => term.lease().lease.driver?.id === maintainer.user.id && !term.lease().youAreDriver)
    expect(term.lease().lease.viewers.map(viewer => viewer.id)).toEqual([owner.user.id])
    term.type("echo owner-should-not-run\r")
    expect(await term.refusal("not_driver")).toMatchObject({ message: "Read-only: " + maintainer.user.login + " is driving." })
    term.send({ type: "claim_driver" })
    expect(await term.refusal("driver_busy")).toMatchObject({ message: "Driven by " + maintainer.user.login + "." })
    boss.type("echo boss-$((3*3))\r")
    await Promise.all([term.seen("boss-9\n"), boss.seen("boss-9\n")])
    boss.send({ type: "release_driver" })
    await term.until("an empty seat", () => term.lease().lease.driver === null)
    term.type("x")
    await term.until("the prompt to take control", () => term.errors().some(frame => frame.message === "Click Drive to take control of this terminal."))
    term.send({ type: "claim_driver" })
    await term.until("the owner to drive again", () => term.lease().youAreDriver)
    term.type("echo owner-$((4*4))\r")
    await boss.seen("owner-16\n")
    expect(boss.output()).not.toContain("owner-should-not-run")
  })

  it("shows a signed-in stranger the terminal read-only", async () => {
    const [owner, stranger] = [await person(), await person()]
    const sandbox = await scratch(owner)
    const term = await attach(owner, sandbox.id)
    term.type("echo before-$((1+2))\r")
    await term.seen("before-3\n")
    const watcher = await attach(stranger, sandbox.id)
    expect(watcher.lease()).toMatchObject({ youAreDriver: false, canDrive: false })
    expect(watcher.replay().data).toContain("before-3\n")
    term.type("echo live-$((2+3))\r")
    await watcher.seen("live-5\n")
    watcher.type("echo intruder-$((1+1))\r")
    expect(await watcher.refusal("not_driver")).toMatchObject({ message: "Read-only: " + owner.user.login + " is driving." })
    watcher.send({ type: "claim_driver" })
    expect(await watcher.refusal("read_only")).toMatchObject({ message: "You have read-only access to this sandbox. Fork it to drive your own copy." })
    for (const action of ["exec", "stop"]) {
      const refused = await call(stranger, "POST", "/api/sandboxes/" + sandbox.id + "/" + action, { command: "echo intruder-$((1+1))" })
      expect([action, refused.status, refused.json.code]).toEqual([action, 403, "sandbox_read_only"])
    }
    term.type("echo end-$((5+5))\r")
    await watcher.seen("end-10\n")
    expect(term.lease().youAreDriver).toBe(true)
    expect(watcher.output()).not.toContain("intruder-2")
  })

  it("frees the driver's seat when the driver disconnects", async () => {
    const [owner, maintainer] = [await person(), await person("maintainer")]
    const sandbox = await scratch(owner)
    const boss = await attach(maintainer, sandbox.id)
    const term = await attach(owner, sandbox.id)
    expect(boss.lease().youAreDriver).toBe(true)
    expect(term.lease()).toMatchObject({ youAreDriver: false, canDrive: true })
    term.send({ type: "claim_driver" })
    await term.refusal("driver_busy")
    boss.socket.close()
    await boss.closed
    await term.until("the seat to be vacated", () => term.lease().lease.driver === null)
    expect(term.lease().lease.viewers.map(viewer => viewer.id)).toEqual([owner.user.id])
    term.send({ type: "claim_driver" })
    await term.until("the owner to drive", () => term.lease().youAreDriver)
    const recorded = async () => (await Effect.runPromise(owner.client.getSandbox(sandbox.id))).lease
    await expect.poll(async () => (await recorded()).driver?.id).toBe(owner.user.id)
    term.socket.close()
    await term.closed
    await expect.poll(recorded).toEqual({ driver: null, viewers: [], acquiredAt: null })
  })

  it("replays at most the last 65,536 characters to a late joiner", async () => {
    const owner = await person()
    const sandbox = await scratch(owner)
    const term = await attach(owner, sandbox.id)
    term.type("i=0; while [ $i -lt 1500 ]; do printf 'row-%04d-%s\\n' $i abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz; i=$((i+1)); done; echo cap-$((1+1))\r")
    await term.seen("cap-2\n")
    expect(count(term.output(), "\n")).toBeGreaterThanOrEqual(1501)
    const { data } = (await attach(owner, sandbox.id)).replay()
    expect(data.length).toBe(65_536)
    expect(data.endsWith("row-1499-abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyz\ncap-2\n")).toBe(true)
    expect(data).not.toContain("row-0000-")
    expect(data).not.toContain("local sandbox")
  })
})

describe("running commands over HTTP", () => {
  it("shares one workspace between the terminal and exec, keeping exec output private", async () => {
    const owner = await person()
    const sandbox = await scratch(owner)
    const term = await attach(owner, sandbox.id)
    term.type("echo from-terminal > shared.txt; echo wrote-$((1+1))\r")
    await term.seen("wrote-2\n")
    const read = await exec(owner, sandbox.id, "cat shared.txt; echo from-exec > back.txt; echo warn-$((3+4)) >&2; exit 7")
    expect(read.exitCode).toBe(7)
    expect(read.output).toContain("from-terminal\n")
    expect(read.output).toContain("warn-7\n")
    term.type("tr a-z A-Z < back.txt\r")
    await term.seen("FROM-EXEC\n")
    const where = await exec(owner, sandbox.id, "printf '%s|%s' \"$SMITHERS_SANDBOX_ID\" \"$(basename \"$PWD\")\"")
    expect(where).toMatchObject({ exitCode: 0, output: sandbox.id + "|" + sandbox.id })
    expect(term.output()).not.toContain("warn-7")
  })

  it("stops a command at its time limit and leaves the sandbox usable", async () => {
    const owner = await person()
    const sandbox = await scratch(owner)
    const started = Date.now()
    const timedOut = await call(owner, "POST", "/api/sandboxes/" + sandbox.id + "/exec",
      { command: "echo $$ > pid.txt; sleep 30; echo late > late.txt", timeoutMs: 1500 })
    expect([timedOut.status, timedOut.json.error]).toEqual([500, "exec_failed"])
    expect(Date.now() - started).toBeLessThan(20_000)
    // The response waits for the process group to be gone, so the shell cannot still write its file.
    const after = await exec(owner, sandbox.id, "ls; kill -0 $(cat pid.txt) 2>/dev/null; echo alive-$?")
    expect(after.output).toContain("pid.txt\n")
    expect(after.output).not.toContain("late.txt")
    expect(after.output).toContain("alive-1\n")
    expect(await exec(owner, sandbox.id, "echo ok-$((6*7))")).toMatchObject({ exitCode: 0, output: "ok-42\n" })
  })

  it("runs overlapping commands concurrently without mixing their output", async () => {
    const owner = await person()
    const sandbox = await scratch(owner)
    // The reader blocks on the pipe until the writer opens it, so both must be running at once.
    const results = await Promise.all([
      exec(owner, sandbox.id, "mkfifo gate 2>/dev/null; cat gate", 20_000),
      exec(owner, sandbox.id, "mkfifo gate 2>/dev/null; echo through-gate > gate; echo sent", 20_000),
      ...[1, 2, 3, 4].map(n => exec(owner, sandbox.id, "printf 'job-%s:%s' " + n + " $((" + n + "*" + n + "))", 20_000)),
    ])
    expect(results.map(result => [result.exitCode, result.output])).toEqual([
      [0, "through-gate\n"], [0, "sent\n"], [0, "job-1:1"], [0, "job-2:4"], [0, "job-3:9"], [0, "job-4:16"],
    ])
  })
})

describe("sandbox records", () => {
  it("forks a scratch sandbox into a separate workspace, visibly and within quota", async () => {
    const [owner, stranger, maintainer] = [await person(), await person(), await person("maintainer")]
    const sandbox = await scratch(owner)
    await exec(owner, sandbox.id, "echo original > notes.txt")
    const forked = await call(owner, "POST", "/api/sandboxes/" + sandbox.id + "/fork", { branch: "try me!" })
    expect(forked.status).toBe(201)
    const fork = forked.json.sandbox as Sandbox
    expect(fork).toMatchObject({
      kind: "empty", repo: null, branch: "try-me", isMain: false, parentSandboxId: sandbox.id,
      ownerId: owner.user.id, ownerLogin: owner.user.login, status: "ready",
    })
    expect(fork.id).not.toBe(sandbox.id)
    expect(forked.json.quota).toMatchObject({ activeSandboxes: 2, maxSandboxes: 2, forksToday: 1, unlimited: false })
    await exec(owner, fork.id, "echo edited-in-fork > notes.txt")
    expect((await exec(owner, sandbox.id, "cat notes.txt")).output).toBe("original\n")

    const full = await call(owner, "POST", "/api/sandboxes/" + fork.id + "/fork", {})
    expect([full.status, full.json.error, full.json.metric, full.json.current, full.json.limit]).toEqual([429, "QuotaExceededError", "activeSandboxes", 2, 2])
    const listed = async (who: Person) => {
      const { sandboxes, quota } = await Effect.runPromise(who.client.listSandboxes({ kind: "empty" }))
      return { ids: sandboxes.map(entry => entry.id).filter(id => id === sandbox.id || id === fork.id).sort(), quota }
    }
    expect((await listed(owner)).ids).toEqual([sandbox.id, fork.id].sort())
    expect((await listed(maintainer)).ids).toEqual([sandbox.id, fork.id].sort())
    // Another person neither sees nor forks it, and the refusal costs them nothing.
    expect((await call(stranger, "POST", "/api/sandboxes/" + sandbox.id + "/fork", {})).status).toBe(403)
    expect(await listed(stranger)).toMatchObject({ ids: [], quota: { activeSandboxes: 0, forksToday: 0 } })
  })

  it("records commits on the sandbox with defaults from the signed-in driver", async () => {
    const [owner, stranger] = [await person(), await person()]
    const sandbox = await scratch(owner)
    const route = "/api/sandboxes/" + sandbox.id + "/commit"
    const [first, second] = ["a".repeat(40), "b".repeat(40)]
    const before = Date.now()
    const recorded = await call(owner, "POST", route, { sha: first, message: "first", author: "", branch: "" })
    expect(recorded.status).toBe(201)
    const commit = recorded.json.commit as { readonly timestamp: number }
    expect(commit).toMatchObject({ sha: first, message: "first", author: owner.user.login, branch: "scratch" })
    expect(commit.timestamp).toBeGreaterThanOrEqual(before)
    expect(commit.timestamp).toBeLessThanOrEqual(Date.now())
    // Recording the same commit again is not a second commit.
    const again = await call(owner, "POST", route, { sha: first, message: "first", author: "", branch: "" })
    expect([again.status, (again.json.sandbox as Sandbox).commits.length]).toEqual([201, 1])
    const explicit = { sha: second, message: "second", author: "pair", branch: "topic", timestamp: 1_700_000_000_000 }
    expect((await call(owner, "POST", route, explicit)).json.commit).toEqual(explicit)
    const stored = await Effect.runPromise(owner.client.getSandbox(sandbox.id))
    expect(stored.headCommit).toEqual(explicit)
    expect(stored.commits.map(entry => entry.sha)).toEqual([first, second])

    const denied = await call(stranger, "POST", route, explicit)
    expect([denied.status, denied.json.code]).toEqual([403, "sandbox_read_only"])
    expect((await call(owner, "POST", route, "{sha")).status).toBe(400)
    const missing = await call(owner, "POST", "/api/sandboxes/sb-missing/commit", explicit)
    expect([missing.status, missing.json.error, missing.json.sandboxId]).toEqual([404, "SandboxNotFoundError", "sb-missing"])
    expect((await Effect.runPromise(owner.client.getSandbox(sandbox.id))).commits).toHaveLength(2)
  })

  it("refuses changesets from scratch work and merges without a maintainer's own browser session", async () => {
    const [owner, stranger, maintainer] = [await person(), await person(), await person("maintainer")]
    const sandbox = await scratch(owner)
    const scratchOnly = await call(owner, "POST", "/api/changesets", { sandboxId: sandbox.id, title: "Scratch work" })
    expect([scratchOnly.status, scratchOnly.json.error]).toEqual([409, "ChangesetConflictError"])
    expect(scratchOnly.json.message).toMatch(/^Empty scratch sandboxes do not belong to a repository\./)
    const outsider = await call(stranger, "POST", "/api/changesets", { sandboxId: sandbox.id, title: "Not mine" })
    expect([outsider.status, outsider.json.code]).toEqual([403, "sandbox_read_only"])
    expect((await call(owner, "POST", "/api/changesets", { sandboxId: "sb-missing", title: "x" })).status).toBe(404)
    expect((await call(owner, "POST", "/api/changesets", "{")).status).toBe(400)
    const unlisted = await call(owner, "GET", "/api/repos/acme/app/changesets")
    expect([unlisted.status, unlisted.json.code]).toEqual([403, "repository_not_added"])
    expect((await call(owner, "GET", "/api/repos/%zz/app/changesets")).status).toBe(400)

    const merge = "/api/changesets/cs-missing/merge"
    const refusedAs = async (headers: Record<string, string>, who: Person | null = null) => {
      const refused = await call(who, "POST", merge, undefined, headers)
      return [refused.status, refused.json.code ?? refused.json.error]
    }
    // A bearer token, another site's page and a request without an origin are not a person at the keyboard.
    expect(await refusedAs({}, maintainer)).toEqual([403, "person_session_required"])
    expect(await refusedAs({ ...sessionCookie(maintainer), "sec-fetch-site": "cross-site" })).toEqual([403, "person_session_required"])
    expect(await refusedAs({ ...sessionCookie(maintainer), origin: "https://evil.test" })).toEqual([403, "person_session_required"])
    expect(await refusedAs({ cookie: sessionCookie(maintainer).cookie })).toEqual([403, "person_session_required"])
    expect(await refusedAs(sessionCookie(owner))).toEqual([403, "maintainer_required"])
    // Only a maintainer's same-origin session gets far enough to learn the changeset does not exist.
    expect(await refusedAs(sessionCookie(maintainer))).toEqual([404, "ChangesetNotFoundError"])
    expect((await call(null, "POST", "/api/changesets/%zz/merge", undefined, sessionCookie(maintainer))).status).toBe(400)
  })
})

describe("malformed traffic", () => {
  it("answers malformed and unauthorized HTTP requests with precise errors and keeps serving", async () => {
    const owner = await person()
    const sandbox = await scratch(owner)
    // Change the first signature character; the last one carries padding bits that do not affect the bytes.
    const signature = owner.token.indexOf(".") + 1
    const tampered = owner.token.slice(0, signature) + (owner.token[signature] === "A" ? "B" : "A") + owner.token.slice(signature + 1)
    const answers: ReadonlyArray<readonly [string, Awaited<ReturnType<typeof call>>, number, Record<string, unknown>]> = [
      ["open with a broken body", await call(owner, "POST", "/api/sandboxes/open", "{not json"), 400, { error: "bad_request", message: "Invalid JSON request body" }],
      ["exec with a broken body", await call(owner, "POST", "/api/sandboxes/" + sandbox.id + "/exec", "command=ls"), 400, { error: "bad_request" }],
      ["bad percent-encoding", await call(owner, "GET", "/api/sandboxes/%zz"), 400, { error: "bad_request", message: "Invalid sandbox identifier encoding." }],
      ["unknown route", await call(owner, "GET", "/api/nope"), 404, { error: "not_found", message: "Route not found: GET /api/nope" }],
      ["unsupported method", await call(owner, "DELETE", "/api/sandboxes/" + sandbox.id), 404, { error: "not_found" }],
      ["unknown sandbox", await call(owner, "GET", "/api/sandboxes/sb-missing"), 404, { error: "SandboxNotFoundError", sandboxId: "sb-missing" }],
      ["no credentials", await call(null, "GET", "/api/sandboxes"), 401, { error: "UnauthorizedError", message: "Sign in with GitHub to use sandboxes." }],
      ["tampered signature", await call(null, "GET", "/api/sandboxes", undefined, { authorization: "Bearer " + tampered }), 401, { error: "UnauthorizedError" }],
      ["token in the query string", await call(null, "GET", "/api/sandboxes?token=" + owner.token), 401, { error: "UnauthorizedError" }],
      ["repository without a name", await call(owner, "POST", "/api/sandboxes/open", { kind: "repo" }), 403, { code: "invalid_repo", message: "Repository org and name are required." }],
      ["repository not hosted", await call(owner, "POST", "/api/sandboxes/open", { kind: "repo", org: "acme", repo: "app" }), 403, { code: "repository_not_added" }],
      ["health", await call(null, "GET", "/api/health"), 200, { ok: true, service: "smithers-sh" }],
    ]
    for (const [name, answer, status, body] of answers) {
      expect([name, answer.status]).toEqual([name, status])
      expect(answer.json, name).toMatchObject(body)
    }
    const session = await call(owner, "GET", "/api/session")
    expect(session.status).toBe(200)
    expect(session.json).toMatchObject({ authenticated: true, user: owner.user, quota: { activeSandboxes: 1, forksToday: 0 } })
    expect(await exec(owner, sandbox.id, "echo still-$((2+2))")).toMatchObject({ exitCode: 0, output: "still-4\n" })
  })

  it("survives garbage WebSocket frames without losing the session", async () => {
    const owner = await person()
    const term = await attach(owner, (await scratch(owner)).id)
    term.type("echo half-")
    for (const frame of [
      "not json", "", "null", "[1,2,3]", "42", '"input"', '{"type":"explode"}', '{"type":"input"}', '{"type":"input","data":5}',
      '{"type":"input","data":null}', '{"data":"echo injected\\r"}', '{"type":"ping"}', Buffer.from([0xff, 0x00, 0xfe, 0x7b]),
    ]) term.socket.send(frame)
    await term.sync()
    // The half-typed line is intact, the seat is still held and nothing was reported or executed.
    term.type("typed-$((1+1))\r")
    await term.seen("half-typed-2\n")
    expect(term.output()).toContain("echo half-typed-$((1+1))\r\nhalf-typed-2\n")
    expect(term.lease().youAreDriver).toBe(true)
    expect(term.errors()).toEqual([])
    expect(term.output()).not.toContain("injected")
    expect(term.socket.readyState).toBe(WebSocket.OPEN)
  })

  it("refuses WebSocket handshakes that are unauthenticated, misaddressed or for a stopped sandbox", async () => {
    const owner = await person()
    const sandbox = await scratch(owner)
    const bearer = { authorization: "Bearer " + owner.token }
    const path = (id: string) => "/api/sandboxes/" + id + "/ws"
    expect(await handshake(path(sandbox.id))).toBe(401)
    expect(await handshake(path(sandbox.id) + "?token=" + owner.token)).toBe(401)
    expect(await handshake(path(sandbox.id), { authorization: "Bearer " + owner.token.slice(0, -2) })).toBe(401)
    expect(await handshake(path("sb-missing"), bearer)).toBe(404)
    expect(await handshake(path("%zz"), bearer)).toBe(400)
    expect(await handshake("/api/sandboxes/" + sandbox.id + "/exec", bearer)).toBe("reset")
    expect(await handshake("/api/terminal", bearer)).toBe("reset")

    const retiree = await person()
    const stopping = await scratch(retiree)
    expect((await exec(retiree, stopping.id, "echo ran-$((1+1))")).output).toBe("ran-2\n")
    expect((await Effect.runPromise(retiree.client.stopSandbox(stopping.id))).sandbox.status).toBe("stopped")
    expect(await handshake(path(stopping.id), { authorization: "Bearer " + retiree.token })).toBe(409)

    // None of the refusals disturbed the hub: the owner still gets a terminal and the seat.
    const term = await attach(owner, sandbox.id)
    expect(term.lease()).toMatchObject({ youAreDriver: true, canDrive: true })
    term.type("echo open-$((8+8))\r")
    await term.seen("open-16\n")
  })
})
