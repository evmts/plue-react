import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { WebSocket } from "ws"
import { describe, expect, it } from "vitest"
import { startLocalServer } from "../src/server/LocalServer.ts"
describe("live stopped terminal HTTP boundary", () => {
  it("keeps obstructed checkpoints charged and quiesced, then retains dirty drafts after explicit repair", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "sh-stop-socket-"))
    const server = await startLocalServer({ port: 0, dataDir, auth: { allowDevLogin: true } })
    let socket: WebSocket | undefined
    try {
      const login = await fetch(server.url + "/auth/github?login=will", { redirect: "manual" })
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!
      const request = (path: string, body?: unknown) => fetch(server.url + path, { method: body === undefined ? "GET" : "POST", headers: { cookie, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      const opened = await request("/api/sandboxes/open", { kind: "empty" })
      expect(opened.status).toBe(201)
      const { sandbox } = await opened.json() as {
        sandbox: {
          id: string
        }
      }
      socket = new WebSocket(server.url.replace(/^http/, "ws") + `/api/sandboxes/${sandbox.id}/ws`, { headers: { cookie } })
      const attached = await new Promise<{
        canDrive: boolean
      }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Driver attachment did not settle")), 5000)
        socket!.on("message", data => {
          const frame = JSON.parse(data.toString()); if (frame.type === "lease") {
            clearTimeout(timer)
            resolve(frame)
          }
        })
        socket!.on("error", reject)
      })
      expect(attached.canDrive).toBe(true)
      const draft = join(dataDir, sandbox.id, "retained-draft.txt")
      await writeFile(draft, "retained draft")
      const obstruction = join(dataDir, ".stop-checkpoints")
      await writeFile(obstruction, "disposable checkpoint obstruction")
      const disconnected = new Promise<void>((resolve, reject) => { const timer = setTimeout(() => reject(new Error("Stopped driver stayed attached")), 5000); socket!.once("close", () => { clearTimeout(timer); resolve() }) })
      const stopped = await request(`/api/sandboxes/${sandbox.id}/stop`, {})
      expect(stopped.status).toBe(503)
      await disconnected
      expect(await readFile(draft, "utf8")).toBe("retained draft")
      expect((await request(`/api/sandboxes/${sandbox.id}/stop`, {})).status).toBe(503)
      expect((await request(`/api/sandboxes/${sandbox.id}/exec`, { command: "printf forbidden" })).status).toBe(409)
      const rejected = new WebSocket(server.url.replace(/^http/, "ws") + `/api/sandboxes/${sandbox.id}/ws`, { headers: { cookie } })
      const status = await new Promise<number>((resolve, reject) => { rejected.once("unexpected-response", (_request, response) => { response.resume(); resolve(response.statusCode!) }); rejected.once("open", () => reject(new Error("Stopped socket reattached"))); rejected.once("error", () => { }) })
      rejected.terminate()
      expect(status).toBe(409)
      const metadata = await request(`/api/sandboxes/${sandbox.id}`)
      expect(metadata.status).toBe(200)
      expect(await metadata.json()).toMatchObject({ sandbox: { status: "stopping" } })
      await rm(obstruction)
      const repaired = await request(`/api/sandboxes/${sandbox.id}/stop`, {})
      expect(repaired.status).toBe(200)
      expect(await repaired.json()).toMatchObject({ sandbox: { status: "stopped" }, quota: { activeSandboxes: 0 } })
      expect(await readFile(draft, "utf8")).toBe("retained draft")
      const pristineResponse=await request("/api/sandboxes/open",{kind:"empty"})
      const pristine=await pristineResponse.json() as {sandbox:{id:string}}
      expect(pristine.sandbox.id).not.toBe(sandbox.id)
      socket=new WebSocket(server.url.replace(/^http/,"ws")+`/api/sandboxes/${pristine.sandbox.id}/ws`,{headers:{cookie}})
      await new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error("Pristine runtime did not attach")),5000);socket!.on("message",data=>{if(JSON.parse(data.toString()).type==="lease"){clearTimeout(timer);resolve()}});socket!.on("error",reject)})
      const stoppedPristine=await request(`/api/sandboxes/${pristine.sandbox.id}/stop`,{})
      expect(stoppedPristine.status).toBe(200)
      expect(await stoppedPristine.json()).toMatchObject({sandbox:{status:"stopped"},quota:{activeSandboxes:0}})
      expect((await request(`/api/sandboxes/${pristine.sandbox.id}/stop`,{})).status).toBe(200)
    }
    finally {
      socket?.terminate()
      await server.close()
      await rm(dataDir, { recursive: true, force: true })
    }
  }, 30000)
})
