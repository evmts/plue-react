import { spawn, type ChildProcess } from "node:child_process"
import { fileURLToPath } from "node:url"
import { ProcessReaper } from "@smthrs/platform-node"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DatabaseSync } from "node:sqlite"
import { Effect } from "effect"
import { WebSocket } from "ws"
import { describe, expect, it } from "vitest"
import { startLocalServer } from "../src/server/LocalServer.ts"
import { makeFetchHubClient } from "../src/client/HubClient.ts"
import { signUserToken } from "../worker/Auth.ts"

const ready = (socket: WebSocket) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("Local driver lease timed out")), 10_000)
  socket.on("message", (raw) => { const message = JSON.parse(String(raw)); if (message.type === "lease" && message.youAreDriver) { clearTimeout(timer); resolve() } })
  socket.once("error", (error) => { clearTimeout(timer); reject(error) })
})
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error } }

describe("durable local Stop", () => {
  it("preserves dirty files and stops owned shell/exec children before durable receipt and quota release", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sh-local-stop-"))
    let server = await startLocalServer({ port: 0, dataDir: directory })
    let socket: WebSocket | undefined
    try {
      const token = await Effect.runPromise(signUserToken({ id: "gh:local-owner", login: "local-owner", role: "user", avatarUrl: "" }, server.auth.sessionSecret))
      let client = makeFetchHubClient({ baseUrl: server.url, token })
      const opened = await Effect.runPromise(client.openSandbox({ kind: "empty" }))
      expect(opened.quota.activeSandboxes).toBe(1)
      const id = opened.sandbox.id, cwd = join(directory, id)
      socket = new WebSocket(client.wsUrlFor(id, "header"), { headers: { authorization: `Bearer ${token}` } })
      await ready(socket)
      const bytes = Buffer.from([0, 255, 195, 169, 10])
      socket.send(JSON.stringify({ type: "input", data: "mkdir -p draft; printf '\\000\\377\\303\\251\\n' > draft/file.bin; chmod 751 draft/file.bin; ln -s draft/file.bin link; mkfifo events; printf '%s' $$ > shell.pid; (trap '' TERM; while :; do printf x >> heartbeat; sleep 0.05; done) & printf '%s' $! > child.pid\n" }))
      await expect.poll(() => readFile(join(cwd, "draft/file.bin"))).toEqual(bytes)
      await expect.poll(async () => Number(await readFile(join(cwd, "child.pid"), "utf8"))).toBeGreaterThan(1)
      const shellPid = Number(await readFile(join(cwd, "shell.pid"), "utf8")), childPid = Number(await readFile(join(cwd, "child.pid"), "utf8"))
      const executing = Effect.runPromise(Effect.result(client.execSandbox(id, "trap '' TERM; printf '%s' $$ > exec.pid; while :; do printf y >> exec-heartbeat; sleep 0.05; done", 60_000)))
      await expect.poll(async () => Number(await readFile(join(cwd, "exec.pid"), "utf8"))).toBeGreaterThan(1)
      const execPid = Number(await readFile(join(cwd, "exec.pid"), "utf8"))
      const stopped = await Effect.runPromise(client.stopSandbox(id))
      await executing
      expect(stopped.quota.activeSandboxes).toBe(0)
      expect(await Effect.runPromise(client.getSandbox(id))).toMatchObject({ status: "stopped" })
      await expect.poll(() => [shellPid, childPid, execPid].every((pid) => !alive(pid))).toBe(true)
      expect(await readFile(join(cwd, "draft/file.bin"))).toEqual(bytes)
      expect((await stat(join(cwd, "draft/file.bin"))).mode & 0o777).toBe(0o751)
      const metadata = await Effect.runPromise(client.getSandbox(id))
      const database = new DatabaseSync(join(directory, "application.sqlite"))
      const row = database.prepare("SELECT value FROM changeset_flow_journal WHERE key=?").get("sandbox-stop/receipt/" + metadata.stopOperationId)!
      const receipt = JSON.parse(String(row.value))
      database.close()
      expect(receipt).toMatchObject({ sandboxId: id, operationId: metadata.stopOperationId, checkpointKind: "local", computeStopped: true })
      const manifest = await readFile(join(directory, ".stop-checkpoints", metadata.stopOperationId + ".json"), "utf8")
      expect(receipt.checkpointId).toBe("local:" + createHash("sha256").update(manifest).digest("hex"))
      expect(JSON.parse(manifest).entries.find((entry: { path: string }) => entry.path === "draft/file.bin")).toMatchObject({ kind: "file", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") })
      expect(JSON.stringify(receipt)).not.toContain("draft/file.bin")
      const duplicate = await Effect.runPromise(client.stopSandbox(id))
      expect(duplicate.quota.activeSandboxes).toBe(0)
      expect((await readdir(join(directory, ".stop-checkpoints"))).filter((path) => path.endsWith(".json"))).toHaveLength(1)
      await server.close()
      server = await startLocalServer({ port: 0, dataDir: directory })
      client = makeFetchHubClient({ baseUrl: server.url, token })
      expect(await Effect.runPromise(client.getSandbox(id))).toMatchObject({ status: "stopped", stopOperationId: metadata.stopOperationId })
      expect(await readFile(join(cwd, "draft/file.bin"))).toEqual(bytes)
      expect((await Effect.runPromise(client.listSandboxes())).quota.activeSandboxes).toBe(0)
      const blocked = await fetch(`${server.url}/api/sandboxes/${id}/exec`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ command: "printf should-not-run" }) })
      expect(blocked.status).toBe(409)
    } finally {
      socket?.close()
      await server.close()
      await rm(directory, { recursive: true, force: true })
    }
  }, 60_000)
  it("keeps quota charged on a real checkpoint filesystem failure and completes the same Stop after repair", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sh-local-stop-fault-"))
    const server = await startLocalServer({ port: 0, dataDir: directory })
    try {
      const token = await Effect.runPromise(signUserToken({ id: "gh:fault-owner", login: "fault-owner", role: "user", avatarUrl: "" }, server.auth.sessionSecret))
      const client = makeFetchHubClient({ baseUrl: server.url, token })
      const { sandbox } = await Effect.runPromise(client.openSandbox({ kind: "empty" }))
      expect((await Effect.runPromise(client.execSandbox(sandbox.id, "printf draft > saved.txt"))).exitCode).toBe(0)
      const obstacle = join(directory, ".stop-checkpoints")
      await writeFile(obstacle, "disposable checkpoint path obstruction")
      const first = await fetch(`${server.url}/api/sandboxes/${sandbox.id}/stop`, { method: "POST", headers: { authorization: `Bearer ${token}` } })
      expect(first.status).toBe(503)
      const pending = await Effect.runPromise(client.getSandbox(sandbox.id))
      expect(pending.status).toBe("stopping")
      expect((await Effect.runPromise(client.listSandboxes())).quota.activeSandboxes).toBe(1)
      expect(await readFile(join(directory, sandbox.id, "saved.txt"), "utf8")).toBe("draft")
      const db = new DatabaseSync(join(directory, "application.sqlite"))
      expect(db.prepare("SELECT value FROM changeset_flow_journal WHERE key=?").get("sandbox-stop/receipt/" + pending.stopOperationId)).toBeUndefined()
      db.close()
      await rm(obstacle)
      const completed = await Promise.all([Effect.runPromise(client.stopSandbox(sandbox.id)), Effect.runPromise(client.stopSandbox(sandbox.id))])
      expect(completed.map((response) => response.quota.activeSandboxes)).toEqual([0, 0])
      expect(await Effect.runPromise(client.getSandbox(sandbox.id))).toMatchObject({ status: "stopped", stopOperationId: pending.stopOperationId })
      expect(await readFile(join(directory, sandbox.id, "saved.txt"), "utf8")).toBe("draft")
      expect((await readdir(obstacle)).filter((path) => path.endsWith(".json"))).toHaveLength(1)
    } finally { await server.close(); await rm(directory, { recursive: true, force: true }) }
  }, 60_000)

  it("accounts for real prior process groups after server SIGKILL and refuses a live unrelated group", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sh-local-owner-death-"))
    const entry = fileURLToPath(new URL("../src/server/LocalServer.ts", import.meta.url))
    const child = spawn(process.execPath, ["--import=vibelang/register", entry], { cwd: fileURLToPath(new URL("../", import.meta.url)), env: { ...process.env, PORT: "0", SMITHERS_SH_DATA_DIR: directory, GITHUB_CLIENT_ID: "", GITHUB_CLIENT_SECRET: "", AUTH_DEV_MODE: "true" }, stdio: ["ignore", "pipe", "pipe"] })
    child.stderr.resume()
    let restarted: Awaited<ReturnType<typeof startLocalServer>> | undefined
    let socket: WebSocket | undefined
    let unrelated: ChildProcess | undefined
    try {
      const initialUrl = await new Promise<string>((resolve, reject) => {
        let output = ""
        const timer = setTimeout(() => reject(new Error("Disposable server startup timed out")), 30_000)
        child.stdout.on("data", (chunk) => { output += String(chunk); const match = /smithers.sh local hub listening at (http:\/\/[^\s]+)/.exec(output); if (match) { clearTimeout(timer); resolve(match[1]!) } })
        child.once("error", (error) => { clearTimeout(timer); reject(error) })
        child.once("exit", () => { clearTimeout(timer); reject(new Error("Disposable server exited before startup")) })
      })
      const login = await fetch(initialUrl + "/auth/github?login=crash-owner&role=user", { redirect: "manual" })
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!
      const opened = await fetch(initialUrl + "/api/sandboxes/open", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ kind: "empty" }) })
      const { sandbox } = await opened.json() as { sandbox: { id: string } }
      const cwd = join(directory, sandbox.id)
      socket = new WebSocket(initialUrl.replace(/^http/, "ws") + `/api/sandboxes/${sandbox.id}/ws`, { headers: { cookie } })
      await ready(socket)
      socket.send(JSON.stringify({ type: "input", data: "printf crash-draft > preserved.txt; printf '%s' $$ > shell.pid; (trap '' TERM; while :; do printf x >> heartbeat; sleep 0.05; done) & printf '%s' $! > child.pid\n" }))
      await expect.poll(async () => Number(await readFile(join(cwd, "child.pid"), "utf8"))).toBeGreaterThan(1)
      const pids = [Number(await readFile(join(cwd, "shell.pid"), "utf8")), Number(await readFile(join(cwd, "child.pid"), "utf8"))]
      const database = new DatabaseSync(join(directory, "application.sqlite"))
      const recorded = database.prepare("SELECT identity_json FROM local_process_owners WHERE sandbox_id=?").all(sandbox.id)
      expect(recorded).toHaveLength(1)
      expect(JSON.parse(String(recorded[0]!.identity_json))).toMatchObject({ ownerPid: child.pid, pgid: expect.any(Number) })
      database.close()
      const died = new Promise<void>((resolve) => child.once("exit", () => resolve()))
      child.kill("SIGKILL")
      await died
      restarted = await startLocalServer({ port: 0, dataDir: directory })
      const stop = (id: string) => fetch(`${restarted!.url}/api/sandboxes/${id}/stop`, { method: "POST", headers: { cookie } })
      const first = await stop(sandbox.id)
      if (first.status === 200) expect(pids.every((pid) => !alive(pid))).toBe(true)
      else {
        expect(first.status).toBe(503)
        const list = await (await fetch(restarted.url + "/api/sandboxes", { headers: { cookie } })).json()
        expect(list.quota.activeSandboxes).toBe(1)
        expect(list.sandboxes.find((entry: { id: string }) => entry.id === sandbox.id).status).toBe("stopping")
      }
      await expect.poll(() => pids.every((pid) => !alive(pid)), { timeout: 10_000 }).toBe(true)
      expect((await stop(sandbox.id)).status).toBe(200)
      expect(await readFile(join(cwd, "preserved.txt"), "utf8")).toBe("crash-draft")
      const fresh = await (await fetch(restarted.url + "/api/sandboxes/open", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ kind: "empty" }) })).json()
      unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" })
      const system = ProcessReaper.systemFor(process.platform)
      const db = new DatabaseSync(join(directory, "application.sqlite"))
      db.prepare("INSERT INTO local_process_owners (id,sandbox_id,identity_json) VALUES (?,?,?)").run("unrelated-group-probe", fresh.sandbox.id, JSON.stringify({ ownerPid: child.pid, ownerStartedAtMs: 0, bootedAtMs: system.bootedAtMs(), pgid: unrelated.pid, groupStartedAtMs: 0 }))
      expect((await stop(fresh.sandbox.id)).status).toBe(503)
      expect(alive(unrelated.pid!)).toBe(true)
      const gone = new Promise<void>((resolve) => unrelated!.once("exit", () => resolve()))
      unrelated.kill("SIGKILL")
      await gone
      expect((await stop(fresh.sandbox.id)).status).toBe(200)
      expect(db.prepare("SELECT id FROM local_process_owners").all()).toEqual([])
      const unknown = await (await fetch(restarted.url + "/api/sandboxes/open", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ kind: "empty" }) })).json()
      db.prepare("INSERT INTO local_process_owners (id,sandbox_id,identity_json) VALUES (?,?,?)").run("incomplete-launch-probe", unknown.sandbox.id, JSON.stringify({ ownerPid: child.pid, ownerStartedAtMs: 0, bootedAtMs: system.bootedAtMs() }))
      const unaccounted = await stop(unknown.sandbox.id)
      expect(unaccounted.status).toBe(503)
      expect(await unaccounted.json()).toMatchObject({ error: "local_compute_identity_missing" })
      // Test-only repair of an intentionally incomplete record; production never
      // guesses a process identity or signals an unrelated group to bypass it.
      db.prepare("DELETE FROM local_process_owners WHERE id=?").run("incomplete-launch-probe")
      expect((await stop(unknown.sandbox.id)).status).toBe(200)
      db.close()
    } finally {
      socket?.terminate()
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      unrelated?.kill("SIGKILL")
      await restarted?.close()
      await rm(directory, { recursive: true, force: true })
    }
  }, 60_000)

})
