import { Effect } from "effect"
import { afterEach, describe, expect, it } from "vitest"
import { WebSocket } from "ws"
import { makeFetchHubClient } from "../src/client/HubClient.ts"
import type { TerminalServerMessage } from "../src/protocol/Schemas.ts"
import { startLocalServer } from "../src/server/LocalServer.ts"
import { signUserToken } from "../worker/Auth.ts"

const waitForMsg = (
  ws: WebSocket,
  predicate: (msg: TerminalServerMessage) => boolean,
  timeoutMs = 5_000,
): Promise<TerminalServerMessage> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for WS message")), timeoutMs)
    const onMsg = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString("utf8")) as TerminalServerMessage
      if (predicate(parsed)) {
        clearTimeout(timer)
        ws.off("message", onMsg)
        resolve(parsed)
      }
    }
    ws.on("message", onMsg)
  })

describe("Local / Bare-Metal Server End-to-End (HTTP + Real Shell + Real WebSocket Multiplayer + MCP)", () => {
  let closeServer: (() => Promise<void>) | null = null

  afterEach(async () => {
    if (closeServer) {
      await closeServer()
      closeServer = null
    }
  })

  it("runs a real sandbox shell, multiplayer driver/viewer WebSockets, and Code Mode MCP over HTTP", async () => {
    const srv = await startLocalServer({ port: 0, publicApprovedRepositories: "smithersai/smithers", repositoryProvisioners: "will" })
    closeServer = srv.close

    const maintainerToken = await Effect.runPromise(
      signUserToken(
        { id: "gh:1", login: "will", avatarUrl: "", role: "maintainer" },
        srv.auth.sessionSecret,
      ),
    )
    const viewerToken = await Effect.runPromise(
      signUserToken(
        { id: "gh:2", login: "alice", avatarUrl: "", role: "user" },
        srv.auth.sessionSecret,
      ),
    )

    const maintainerClient = makeFetchHubClient({ baseUrl: srv.url, token: maintainerToken })
    const viewerClient = makeFetchHubClient({ baseUrl: srv.url, token: viewerToken })

    const provisioned = await fetch(`${srv.url}/api/hub/v1/repos`, {
      method: "POST", headers: { authorization: `Bearer ${maintainerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ org: "smithersai", name: "smithers", visibility: "public" }),
    })
    expect(provisioned.status).toBe(201)

    // Open smithersai/smithers main sandbox
    const { sandbox: mainSb } = await Effect.runPromise(
      maintainerClient.openSandbox({ kind: "repo", org: "smithersai", repo: "smithers" }),
    )
    expect(mainSb.isMain).toBe(true)

    // Real shell execution in sandbox
    const execRes = await Effect.runPromise(
      maintainerClient.execSandbox(mainSb.id, "echo hello-smithers-sh"),
    )
    expect(execRes.exitCode).toBe(0)
    expect(execRes.output.trim()).toBe("hello-smithers-sh")

    // Connect two real WebSockets: maintainer drives, non-maintainer views live
    const driverWs = new WebSocket(maintainerClient.wsUrlFor(mainSb.id, "header"), { headers: { authorization: `Bearer ${maintainerToken}` } })
    const driverLease = await waitForMsg(driverWs, (m) => m.type === "lease")
    expect(driverLease).toMatchObject({ type: "lease", youAreDriver: true, canDrive: true })

    const viewerWs = new WebSocket(viewerClient.wsUrlFor(mainSb.id, "header"), { headers: { authorization: `Bearer ${viewerToken}` } })
    const viewerLease = await waitForMsg(viewerWs, (m) => m.type === "lease")
    expect(viewerLease).toMatchObject({ type: "lease", youAreDriver: false, canDrive: false })

    // Driver types a real shell command; viewer sees the live terminal output
    const viewerSeesMarker = waitForMsg(
      viewerWs,
      (m) => m.type === "output" && m.data.includes("LIVE_MARKER_42"),
    )
    driverWs.send(JSON.stringify({ type: "input", data: "echo LIVE_MARKER_42\n" }))
    await viewerSeesMarker

    // Send each key separately, then observe both the local echo and shell
    // output in the live viewer and a new viewer's retained scrollback.
    const credential = "sh1.syntheticPayload.syntheticSignature"
    let live = ""
    const seen = waitForMsg(viewerWs, (message) => {
      if (message.type === "output") live += message.data
      return live.includes("END-OUTPUT")
    })
    for (const data of `echo ${credential}; printf 'END-%s\\n' OUTPUT\n`)
      driverWs.send(JSON.stringify({ type: "input", data }))
    await seen
    const reconnected = new WebSocket(viewerClient.wsUrlFor(mainSb.id, "header"), { headers: { authorization: `Bearer ${viewerToken}` } })
    const replay = await waitForMsg(reconnected, (message) => message.type === "replay")
    reconnected.close()
    if (replay.type !== "replay") throw new Error("Missing scrollback")
    for (const output of [live, replay.data]) {
      expect(output).not.toMatch(/syntheticPayload|syntheticSignature/)
      expect(output.match(/\[redacted credential\]/g)).toHaveLength(2)
    }

    // Viewer attempting to type gets rejected with `not_driver`
    const viewerErr = waitForMsg(viewerWs, (m) => m.type === "error")
    viewerWs.send(JSON.stringify({ type: "input", data: "echo hacker\n" }))
    expect(await viewerErr).toMatchObject({ type: "error", code: "not_driver" })

    driverWs.close()
    viewerWs.close()

    // External agent attaches via Smithers Code Mode MCP over HTTP
    const mcpRes = await fetch(`${srv.url}/api/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${maintainerToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "smithers_execute",
          arguments: {
            code: `
              const fork = await smithers.sandboxes.fork(${JSON.stringify(mainSb.id)}, "mcp/demo");
              const r = await smithers.terminal.exec(fork.id, "printf ok");
              return { id: fork.id, out: r.output };
            `,
          },
        },
      }),
    })
    expect(mcpRes.ok).toBe(true)
    const mcpJson = (await mcpRes.json()) as {
      result: { content: Array<{ text: string }> }
    }
    const parsed = JSON.parse(mcpJson.result.content[0]!.text) as {
      result: { id: string; out: string }
    }
    expect(parsed.result.out).toBe("ok")
  })
})
