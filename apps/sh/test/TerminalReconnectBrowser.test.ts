import { chromium, expect as browserExpect, type WebSocketRoute } from "@playwright/test"
import { createServer } from "vite"
import type { Socket } from "node:net"
import { resolve } from "node:path"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { describe, expect, it } from "vitest"
import { TERMINAL_HANDSHAKE_TIMEOUT_MS } from "../src/ui/TerminalMount.ts"
import { startLocalServer } from "../src/server/LocalServer.ts"

/** Real browser and HTTP/WebSocket transport; the proxy drops a real connection. */
describe("terminal reconnect in Chromium", () => {
  it("reattaches the same live shell, replaces replay, and keeps a separate viewer read-only", async () => {
    const api = await startLocalServer({ port: 0, publicApprovedRepositories: "acme/terminal", repositoryProvisioners: "will", auth: { allowDevLogin: true } })
    const bridges = new Set<Socket>()
    let hangNextUpgrade = false
    let heldUpgrade: Socket | undefined
    const cacheDir = await mkdtemp(resolve(tmpdir(), "sh-reconnect-vite-"))
    const vite = await createServer({ configFile: false, cacheDir, plugins: [{ name: "terminal-renderer-fault", transform(code, id) {
      if (!id.split("?")[0]?.endsWith("/src/ui/main.ts")) return
      return `import { makeFallbackSurface } from "./TerminalMount.ts";\n` + code.replace("const root =", `
        const terminalTest = window;
        terminalTest.surfaceAttempts = 0;
        terminalTest.measuredSizes = [];
        const surfaceFault = new URLSearchParams(location.search).get("surfaceFault");
        registerTerminalSurfaceFactory((container, options) => {
          terminalTest.surfaceAttempts++;
          const fault = surfaceFault;
          if (terminalTest.surfaceAttempts === 1 && fault === "sync") throw new Error("injected renderer failure");
          if (terminalTest.surfaceAttempts === 1 && fault === "async") return Promise.reject(new Error("injected renderer failure"));
          const surface = makeFallbackSurface(container, options);
          return { ...surface, onResize: (listener) => surface.onResize((cols, rows) => { terminalTest.measuredSizes.push({cols, rows}); listener(cols, rows); }) };
        });
        const root =`)
    } }], root: resolve(import.meta.dirname, ".."), logLevel: "error", server: { port: 0, hmr: false, proxy: {
      "/api": { target: api.url, ws: true, configure: (proxy) => {
        proxy.on("proxyReqWs", (_request, incoming, socket) => {
          if (incoming.url?.startsWith("/api/sandboxes/")) {
            bridges.add(socket); socket.on("close", () => bridges.delete(socket))
            if (hangNextUpgrade) { hangNextUpgrade = false; heldUpgrade = socket; socket.cork() }
          }
        })
      } }, "/auth": { target: api.url },
    } } })
    await vite.listen()
    const url = vite.resolvedUrls!.local[0]!
    const browser = await chromium.launch({ headless: true })
    const page = await browser.newPage()
    page.setDefaultTimeout(10_000)
    await page.addInitScript(() => {
      const native = window.WebSocket
      const observed = window as unknown as { terminalSockets: WebSocket[]; terminalCommands: string[]; terminalResizes: Array<{cols:number;rows:number}> }
      observed.terminalSockets = []
      observed.terminalCommands = []
      observed.terminalResizes = []
      window.WebSocket = class extends native {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols)
          if (String(url).includes("/api/sandboxes/")) observed.terminalSockets.push(this)
        }
        override send(data: Parameters<WebSocket["send"]>[0]) {
          if (typeof data === "string") { try { const message = JSON.parse(data); if (message.type === "claim_driver" || message.type === "release_driver") observed.terminalCommands.push(message.type); if (message.type === "resize") observed.terminalResizes.push({cols:message.cols,rows:message.rows}) } catch { /* Ignore non-control frames. */ } }
          super.send(data)
        }
      }
    })
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    const socketUrls: string[] = []
    page.on("websocket", (socket) => { if (socket.url().includes("/api/sandboxes/")) socketUrls.push(socket.url()) })
    try {
      const login = await page.request.get(new URL("/auth/github?login=will&role=maintainer&returnTo=%2F", url).href, { maxRedirects: 0 })
      expect(login.status()).toBe(302)
      const provision = await page.request.post(new URL("/api/hub/v1/repos", url).href, { data: { org: "acme", name: "terminal", visibility: "public" } })
      expect(provision.status()).toBe(201)
      await page.goto(new URL("/acme/terminal", url).href)
      await page.locator(".sh-section-title").filter({ hasText: "live" }).waitFor()
      await page.getByRole("button", { name: "Release", exact: true }).waitFor()
      const terminal = page.locator(".sh-terminal-host pre")
      const sizes = () => page.evaluate(() => {
        const observed = window as unknown as { terminalResizes: Array<{cols:number;rows:number}>; measuredSizes: Array<{cols:number;rows:number}> }
        return { sent: observed.terminalResizes, measured: observed.measuredSizes.at(-1) }
      })
      await browserExpect.poll(async () => (await sizes()).sent.length).toBe(1)
      expect((await sizes()).sent[0]).toEqual((await sizes()).measured)
      const beforeViewer = (await sizes()).measured
      await page.getByRole("button", { name: "Release", exact: true }).click()
      await page.getByRole("button", { name: "Drive", exact: true }).waitFor()
      await page.setViewportSize({ width: 1100, height: 730 })
      await browserExpect.poll(async () => (await sizes()).measured).not.toEqual(beforeViewer)
      expect((await sizes()).sent).toHaveLength(1)
      await page.getByRole("button", { name: "Drive", exact: true }).click()
      await browserExpect.poll(async () => (await sizes()).sent.length).toBe(2)
      expect((await sizes()).sent[1]).toEqual((await sizes()).measured)
      await page.getByRole("button", { name: "Release", exact: true }).waitFor()
      await terminal.pressSequentially("mkdir -p nested; cd nested; export RECONNECT_VALUE=kept; printf '\\nBEFORE_%s_MARKER\\n' DROP")
      await terminal.press("Enter")
      await browserExpect(terminal).toContainText("BEFORE_DROP_MARKER")
      const active = await (await page.request.get(new URL("/api/sandboxes?org=acme&repo=terminal", url).href)).json()
      expect(active.sandboxes).toHaveLength(1)
      const sandboxId = active.sandboxes[0].id as string
      expect(socketUrls).toHaveLength(1)
      expect(bridges.size).toBe(1)
      for (const socket of bridges) socket.destroy()
      await page.getByRole("button", { name: "Reconnect", exact: true }).waitFor()
      expect(await page.getByRole("button", { name: "Release", exact: true }).count()).toBe(0)
      // Offline keystrokes are dropped and never replayed after reconnect.
      await terminal.pressSequentially("printf 'OFFLINE_INPUT_MUST_NOT_RUN\\n'")
      await terminal.press("Enter")
      const beforeOffline = (await sizes()).measured
      await page.setViewportSize({ width: 1050, height: 650 })
      await browserExpect.poll(async () => (await sizes()).measured).not.toEqual(beforeOffline)
      expect((await sizes()).sent).toHaveLength(2)
      await page.getByRole("button", { name: "Reconnect", exact: true }).click()
      await page.getByRole("button", { name: "Release", exact: true }).waitFor()
      expect(socketUrls).toHaveLength(2)
      await browserExpect.poll(async () => (await sizes()).sent.length).toBe(3)
      expect((await sizes()).sent[2]).toEqual((await sizes()).measured)
      expect(new URL(socketUrls[1]!).pathname).toBe(`/api/sandboxes/${sandboxId}/ws`)
      expect((await terminal.innerText()).match(/BEFORE_DROP_MARKER/g)).toHaveLength(1)
      expect(await page.evaluate(() => (window as unknown as { terminalCommands: string[] }).terminalCommands)).toEqual(["release_driver", "claim_driver"])
      // Faulty late frames from the actual retired socket have no remaining listeners.
      await page.evaluate(() => {
        const retired = (window as unknown as { terminalSockets: WebSocket[] }).terminalSockets[0]!
        retired.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "output", data: "STALE_FRAME_MUST_NOT_RENDER" }) }))
        retired.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "lease", lease: { driver: null, viewers: [], acquiredAt: null }, youAreDriver: false, canDrive: false }) }))
        retired.dispatchEvent(new CloseEvent("close", { code: 1006 }))
      })
      expect(await terminal.innerText()).not.toContain("STALE_FRAME_MUST_NOT_RENDER")
      await browserExpect(page.getByRole("button", { name: "Release", exact: true })).toBeVisible()
      await terminal.pressSequentially("printf '\\nAFTER_DROP:%s:%s\\n' \"$RECONNECT_VALUE\" \"$PWD\"")
      await terminal.press("Enter")
      await browserExpect(terminal).toContainText("AFTER_DROP:kept:")
      await browserExpect(terminal).toContainText("/nested")
      expect(await terminal.innerText()).not.toContain("OFFLINE_INPUT_MUST_NOT_RUN")
      const after = await (await page.request.get(new URL("/api/sandboxes?org=acme&repo=terminal", url).href)).json()
      expect(after.sandboxes.map((entry: { id: string }) => entry.id)).toEqual([sandboxId])
      const viewer = await browser.newPage()
      viewer.setDefaultTimeout(10_000)
      await viewer.goto(new URL("/auth/github?login=alice&role=user&returnTo=%2Facme%2Fterminal", url).href)
      await viewer.locator(".sh-section-title").filter({ hasText: "live" }).waitFor()
      expect(await viewer.getByRole("button", { name: "Drive", exact: true }).count()).toBe(0)
      expect(await viewer.getByRole("button", { name: "Release", exact: true }).count()).toBe(0)
      const viewerTerminal = viewer.locator(".sh-terminal-host pre")
      await viewerTerminal.pressSequentially("touch viewer-forbidden")
      await viewerTerminal.press("Enter")
      await terminal.pressSequentially("test ! -e viewer-forbidden && printf '\\nVIEWER_%s\\n' RESTRICTED")
      await terminal.press("Enter")
      await browserExpect(terminal).toContainText("VIEWER_RESTRICTED")
      await browserExpect(viewerTerminal).toContainText("VIEWER_RESTRICTED")
      expect(errors).toEqual([])
      await viewer.close()
      // A real upstream replay is held at the transport boundary: opening TCP/WS
      // and receiving a lease cannot make the renderer ready before that replay.
      const waiting = await browser.newPage()
      waiting.setDefaultTimeout(10_000)
      await waiting.request.get(new URL("/auth/github?login=will&role=maintainer&returnTo=%2F", url).href, { maxRedirects: 0 })
      const held: { route?: WebSocketRoute; messages: Array<string | Buffer> } = { messages: [] }
      await waiting.routeWebSocket("**/api/sandboxes/*/ws", (route) => {
        held.route = route
        const server = route.connectToServer()
        server.onMessage((data) => held.messages.push(data))
      })
      await waiting.goto(new URL("/acme/terminal/main-acme-terminal", url).href)
      await browserExpect.poll(() => held.messages.some((message) => JSON.parse(String(message)).type === "replay")).toBe(true)
      await browserExpect.poll(() => held.messages.some((message) => JSON.parse(String(message)).type === "lease")).toBe(true)
      expect(await waiting.locator(".sh-section-title").filter({ hasText: "live" }).count()).toBe(0)
      expect(await waiting.getByRole("button", { name: "Release", exact: true }).count()).toBe(0)
      const heldLease = held.messages.find((message) => JSON.parse(String(message)).type === "lease")!
      held.route!.send(heldLease)
      expect(await waiting.getByRole("button", { name: "Drive", exact: true }).count()).toBe(0)
      expect(await waiting.getByRole("button", { name: "Release", exact: true }).count()).toBe(0)
      held.route!.send(held.messages.find((message) => JSON.parse(String(message)).type === "replay")!)
      await waiting.locator(".sh-section-title").filter({ hasText: "live" }).waitFor()
      await waiting.close()
      for (const fault of ["close-before-replay", "error-before-replay", "ended-before-replay", "durable-stop", "durable-stopping"]) {
        const recovering = await browser.newPage()
        recovering.setDefaultTimeout(10_000)
        await recovering.request.get(new URL("/auth/github?login=will&role=maintainer&returnTo=%2F", url).href, { maxRedirects: 0 })
        let first = true
        await recovering.routeWebSocket("**/api/sandboxes/*/ws", (route) => {
          const server = route.connectToServer()
          if (!first) return
          first = false
          let failed = false
          server.onMessage(() => {
            if (failed) return
            failed = true
            if (fault === "close-before-replay") route.close({ code: 1011, reason: "injected transport failure" })
            else if (fault === "durable-stop") route.close({ code: 1000, reason: "Sandbox stopped" })
            else if (fault === "durable-stopping") route.close({ code: 1000, reason: "Sandbox stopping" })
            else if (fault === "ended-before-replay") {
              route.send(JSON.stringify({ type: "output", data: "EXITED_SESSION_SCREEN" }))
              route.send(JSON.stringify({ type: "status", status: "stopped", message: "Terminal session ended." }))
            } else route.send(JSON.stringify({ type: "error", code: "not_ready", message: "Terminal unavailable. Reconnect to try again." }))
          })
        })
        await recovering.goto(new URL("/acme/terminal/main-acme-terminal", url).href)
        if (fault === "ended-before-replay") {
          await recovering.getByRole("alert").filter({ hasText: "Terminal session ended." }).waitFor()
          await recovering.getByRole("button", { name: "Reconnect", exact: true }).waitFor()
          expect(await recovering.getByRole("button", { name: "Release", exact: true }).count()).toBe(0)
          expect(await recovering.locator(".sh-section-title").filter({ hasText: "live" }).count()).toBe(0)
          await browserExpect(recovering.locator(".sh-terminal-host pre")).toContainText("EXITED_SESSION_SCREEN")
          await recovering.close()
          continue
        }
        if (fault === "durable-stopping") {
          await recovering.getByRole("status").filter({ hasText: "Stopping" }).waitFor()
          expect(await recovering.getByRole("button", { name: "Reconnect", exact: true }).count()).toBe(0)
          expect(await recovering.locator(".sh-terminal-host").count()).toBe(0)
          await recovering.close()
          continue
        }
        if (fault === "durable-stop") {
          await recovering.getByRole("alert").filter({ hasText: "Terminal session ended." }).waitFor()
          expect(await recovering.getByRole("button", { name: "Reconnect", exact: true }).count()).toBe(0)
          await recovering.close()
          continue
        }
        await recovering.getByRole("button", { name: "Reconnect", exact: true }).waitFor().catch(async (error) => { throw new Error(`${fault}: ${String(error)}; ${await recovering.locator(".sh-section-title").allTextContents()}`) })
        expect(await recovering.locator(".sh-section-title").filter({ hasText: "live" }).count()).toBe(0)
        if (fault === "error-before-replay") await recovering.getByRole("alert").filter({ hasText: "Terminal unavailable. Reconnect to try again." }).waitFor()
        await recovering.getByRole("button", { name: "Reconnect", exact: true }).click()
        await recovering.locator(".sh-section-title").filter({ hasText: "live" }).waitFor()
        await recovering.close()
      }
      const opening = await browser.newPage()
      opening.setDefaultTimeout(10_000)
      await opening.clock.install()
      await opening.request.get(new URL("/auth/github?login=will&role=maintainer&returnTo=%2F", url).href, { maxRedirects: 0 })
      hangNextUpgrade = true
      await opening.goto(new URL("/acme/terminal/main-acme-terminal", url).href)
      await browserExpect.poll(() => heldUpgrade !== undefined).toBe(true)
      expect(await opening.locator(".sh-section-title").filter({ hasText: "live" }).count()).toBe(0)
      await opening.clock.fastForward(TERMINAL_HANDSHAKE_TIMEOUT_MS)
      await opening.getByRole("alert").filter({ hasText: "Terminal connection timed out. Reconnect to try again." }).waitFor()
      await opening.getByRole("button", { name: "Reconnect", exact: true }).click()
      await opening.locator(".sh-section-title").filter({ hasText: "live" }).waitFor()
      await opening.close()
      const hung = await browser.newPage()
      hung.setDefaultTimeout(10_000)
      await hung.clock.install()
      await hung.addInitScript(() => {
        const Native = window.WebSocket
        const observed = window as unknown as { deadlineSockets: WebSocket[] }
        observed.deadlineSockets = []
        window.WebSocket = class extends Native {
          constructor(url: string | URL, protocols?: string | string[]) { super(url, protocols); if (String(url).includes("/api/sandboxes/")) observed.deadlineSockets.push(this) }
        }
      })
      await hung.request.get(new URL("/auth/github?login=will&role=maintainer&returnTo=%2F", url).href, { maxRedirects: 0 })
      const stalled: { messages: Array<string | Buffer> } = { messages: [] }
      let firstStall = true
      await hung.routeWebSocket("**/api/sandboxes/*/ws", (route) => {
        const server = route.connectToServer()
        if (!firstStall) return
        firstStall = false
        server.onMessage((message) => stalled.messages.push(message))
      })
      await hung.goto(new URL("/acme/terminal/main-acme-terminal", url).href)
      await browserExpect.poll(() => stalled.messages.some((message) => JSON.parse(String(message)).type === "replay")).toBe(true)
      expect(await hung.getByRole("button", { name: "Reconnect", exact: true }).count()).toBe(0)
      await hung.clock.fastForward(TERMINAL_HANDSHAKE_TIMEOUT_MS)
      await hung.getByRole("alert").filter({ hasText: "Terminal connection timed out. Reconnect to try again." }).waitFor()
      await hung.getByRole("button", { name: "Reconnect", exact: true }).click()
      await hung.locator(".sh-section-title").filter({ hasText: "live" }).waitFor()
      await hung.evaluate(() => {
        const observed = window as unknown as { deadlineSockets: WebSocket[] }
        observed.deadlineSockets[0]!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "replay", data: "TIMED_OUT_LATE_FRAME", cols: 80, rows: 24 }) }))
      })
      expect(await hung.locator(".sh-terminal-host pre").innerText()).not.toContain("TIMED_OUT_LATE_FRAME")
      expect(await hung.evaluate(() => (window as unknown as { deadlineSockets: WebSocket[] }).deadlineSockets.length)).toBe(2)
      await hung.clock.fastForward(TERMINAL_HANDSHAKE_TIMEOUT_MS + 1)
      // The successful attachment cancels its deadline: no later timeout or auto-redial.
      expect(await hung.getByRole("button", { name: "Reconnect", exact: true }).count()).toBe(0)
      await hung.locator(".sh-section-title").filter({ hasText: "live" }).waitFor()
      await hung.close()
      for (const fault of ["sync", "async"]) {
        const recovering = await browser.newPage()
        recovering.setDefaultTimeout(10_000)
        const login = await recovering.request.get(new URL("/auth/github?login=will&role=maintainer&returnTo=%2F", url).href, { maxRedirects: 0 })
        expect(login.status()).toBe(302)
        const attempts: string[] = []
        recovering.on("websocket", (socket) => { if (socket.url().includes("/api/sandboxes/")) attempts.push(socket.url()) })
        await recovering.goto(new URL(`/acme/terminal/main-acme-terminal?surfaceFault=${fault}`, url).href)
        await recovering.getByRole("alert").filter({ hasText: "Could not open terminal. Reconnect to try again." }).waitFor()
        expect(attempts).toEqual([])
        await recovering.getByRole("button", { name: "Reconnect", exact: true }).click()
        await recovering.locator(".sh-section-title").filter({ hasText: "live" }).waitFor()
        expect(await recovering.evaluate(() => (window as unknown as { surfaceAttempts: number }).surfaceAttempts)).toBe(2)
        expect(attempts).toHaveLength(1)
        await recovering.close()
      }
    } finally {
      await browser.close()
      await vite.close()
      await rm(cacheDir, { recursive: true, force: true })
      await api.close()
    }
  }, 60_000)
})
