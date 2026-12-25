import { once } from "node:events"
import { createServer } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { LOCAL_LIMITS } from "../src/limits.ts"
import { AGENT_NAME } from "./bridge.ts"
import { BRIDGE_PORT, expect, test } from "./fixtures.ts"
import { Playground } from "./playground.ts"

/** Chromium's own report of a connection that failed or was cut, which no page can keep out of the console. */
const SOCKET_FAILED = /WebSocket connection to 'ws:\/\/127\.0\.0\.1:\d+\/v1' failed/

/** The same code with one character changed: well formed, and never the right one. */
const wrong = (typed: string): string => `${typed.slice(0, -1)}${typed.endsWith("a") ? "b" : "a"}`

/** Sends one message and waits for its answer: the fixture agent repeats it. */
const converse = async (playground: Playground, words: string): Promise<void> => {
  await playground.message.fill(words)
  await playground.complete()
  await expect(playground.log).toContainText(`You said: `)
  await expect(playground.log).toContainText(`${words}.`)
}

/** Starts a run that says a number every 50 ms until it is stopped, and waits until some have arrived. */
const startSlowRun = async (playground: Playground): Promise<void> => {
  await playground.message.fill("slow")
  await playground.start.click()
  await expect(playground.log).toContainText("3 ")
  await playground.expectState("running")
}

test.describe("pairing", () => {
  test("connects by a typed code, runs prompts and disconnects", async ({ playground, startBridge, watch }) => {
    const bridge = await startBridge()
    await expect(playground.message).toHaveCount(0)
    await playground.pair((await bridge.offer()).typed)
    await playground.expectConnected()
    expect(watch.sockets).toEqual([`ws://127.0.0.1:${bridge.port}/v1`])
    await expect(playground.region).toContainText(AGENT_NAME)

    await converse(playground, "hello from the page")
    await expect(playground.log).toContainText("Read a file")
    await converse(playground, "a second message")

    await playground.button("Disconnect").click()
    await expect(playground.message).toHaveCount(0)
    await expect(playground.button("Connect your agent")).toBeVisible()
    await expect(playground.alert).toHaveCount(0)
    // The demo is back, in the same visit.
    await expect(playground.examples).toBeVisible()
    await playground.complete()
  })

  test("connects by the link, and only when the visitor presses Connect", async ({ page, origin, startBridge, watch }) => {
    const bridge = await startBridge()
    const { code, links, typed } = await bridge.offer()
    const link = links.find((one) => one.startsWith(`${origin}/`))
    if (link === undefined) throw new Error(`the bridge printed no link for ${origin}: ${links}`)
    await page.goto(link)
    const playground = new Playground(page)
    await expect(playground.dialog).toBeVisible()
    // The port it will connect to is on show with the code before the visitor agrees to it.
    await expect(playground.code).toHaveValue(typed)
    await expect(page).toHaveURL(`${origin}/`)
    await sleep(1_000)
    expect(watch.sockets, "connections before Connect").toEqual([])
    await expect(playground.button("Disconnect")).toHaveCount(0)

    await playground.connect.click()
    await playground.expectConnected()
    await expect(page).toHaveURL(`${origin}/`)
    expect(watch.requests.filter((request) => request.includes(code)), "requests that carried the code").toEqual([])
    await converse(playground, "hello")
  })

  test("a link pasted over the open page connects nothing before Connect", async ({ page, origin, playground, watch }) => {
    watch.allowProblem(SOCKET_FAILED)
    // Counts bare TCP connections, so a probe that isn't a WebSocket is seen as well.
    const port = BRIDGE_PORT + 10
    let connections = 0
    const listener = createServer((socket) => {
      connections++
      socket.on("error", () => undefined).destroy()
    }).listen(port, "127.0.0.1")
    await once(listener, "listening")
    try {
      await page.goto(`${origin}/#connect=${port}.aaaaaaaaaaaa`)
      await expect(playground.dialog).toBeVisible()
      await expect(page).toHaveURL(`${origin}/`)
      await sleep(1_000)
      expect(connections).toBe(0)
      await playground.connect.click()
      await playground.expectFailure("bridge_unreachable")
      expect(connections).toBeGreaterThan(0)
    } finally {
      listener.close()
    }
  })

  test("leaves no code behind in the history or in the browser's storage", async ({ page, origin, startBridge }) => {
    const { code, typed } = await (await startBridge()).offer()
    await page.goto(`${origin}/#connect=${typed}`)
    const playground = new Playground(page)
    await playground.connect.click()
    await playground.expectConnected()
    const session = await page.context().newCDPSession(page)
    const { entries } = await session.send("Page.getNavigationHistory")
    expect(entries.map(({ url }) => url).filter((url) => url.includes(code)), "history entries that hold the code").toEqual([])
    await page.goto("about:blank")
    await page.goBack()
    await expect(page).toHaveURL(`${origin}/`)
    await expect(playground.dialog).toHaveCount(0)
    await playground.expectState("idle")
    const kept = await page.evaluate(async () =>
      JSON.stringify([location.href, history.state, { ...localStorage }, { ...sessionStorage }, document.cookie, await indexedDB.databases(), await caches.keys()])
    )
    expect(kept).not.toContain(code)
    expect(await page.context().cookies()).toEqual([])
  })
})

test.describe("pairing that fails", () => {
  test("a wrong code is refused, and the right one then works", async ({ playground, startBridge }) => {
    const { typed } = await (await startBridge()).offer()
    await playground.pair(wrong(typed))
    await playground.expectFailure("bridge_refused")
    await expect(playground.dialog).toBeVisible()
    await playground.code.fill(typed)
    await expect(playground.alert).toHaveCount(0)
    await playground.connect.click()
    await playground.expectConnected()
    await converse(playground, "hello")
  })

  test("a used code is refused, and the bridge's next one works", async ({ playground, startBridge }) => {
    const bridge = await startBridge()
    const { typed } = await bridge.offer()
    await playground.pair(typed)
    await playground.expectConnected()
    await playground.button("Disconnect").click()
    const next = await bridge.offer(1)
    expect(next.typed).not.toBe(typed)
    await playground.pair(typed)
    await playground.expectFailure("bridge_refused")
    await playground.code.fill(next.typed)
    await playground.connect.click()
    await playground.expectConnected()
    await converse(playground, "hello")
  })

  test("text that is no code is refused without a connection", async ({ page, origin, playground, watch }) => {
    await page.goto(`${origin}/#connect=evil.example/x`)
    await expect(page).toHaveURL(`${origin}/`)
    await expect(playground.dialog).toHaveCount(0)
    await playground.pair("evil.example/x")
    await playground.expectFailure("bridge_refused")
    expect(watch.sockets).toEqual([])
  })

  test("without a bridge it says so, and connects once there is one", async ({ playground, startBridge, watch }) => {
    watch.allowProblem(SOCKET_FAILED)
    await playground.pair(`${BRIDGE_PORT + test.info().parallelIndex}.aaaaaaaaaaaa`)
    await playground.expectFailure("bridge_unreachable")
    const { typed } = await (await startBridge()).offer()
    await playground.code.fill(typed)
    await playground.connect.click()
    await playground.expectConnected()
    await converse(playground, "hello")
  })

  test("a bridge that wasn't told of this page's origin turns it away", async ({ playground, startBridge, watch }) => {
    test.skip(process.env.BASE_URL !== undefined, "the deployment's origin may be the one the bridge always accepts")
    watch.allowProblem(SOCKET_FAILED)
    const { typed } = await (await startBridge({ pageOrigin: false })).offer()
    await playground.pair(typed)
    await playground.expectFailure("bridge_unreachable")
    await expect(playground.button("Disconnect")).toHaveCount(0)
  })

  test("a second tab is refused, and the first keeps its agent", async ({ context, origin, playground, startBridge }) => {
    const { typed } = await (await startBridge()).offer()
    await playground.pair(typed)
    await playground.expectConnected()
    await startSlowRun(playground)
    const second = new Playground(await context.newPage())
    await second.page.goto(origin)
    await second.pair(typed)
    await second.expectFailure("bridge_refused")
    // The demo needs no agent, so the second tab still has it.
    await second.page.keyboard.press("Escape")
    await second.complete()
    await playground.expectState("running")
    await playground.button("Stop").click()
    await playground.expectState("cancelled")
    await converse(playground, "still here")
  })
})

test.describe("a local run", () => {
  test.beforeEach(async ({ playground, startBridge }) => {
    const { typed } = await (await startBridge()).offer()
    await playground.pair(typed)
    await playground.expectConnected()
  })

  test("streams, stops in the middle, and runs again", async ({ playground }) => {
    await startSlowRun(playground)
    // Still running, and more has arrived since.
    await expect(playground.log).toContainText("9 ")
    await playground.expectState("running")
    await playground.button("Stop").click()
    await playground.expectState("cancelled")
    await expect(playground.alert).toHaveCount(0)
    const stopped = await playground.log.innerText()
    await sleep(500)
    expect(await playground.log.innerText(), "nothing arrives after Stop").toBe(stopped)
    await converse(playground, "hello again")
  })

  for (const [name, prompt, code] of [
    ["the agent process exits", "crash", "agent_failed"],
    ["the agent answers with an error", "error", "agent_failed"],
    ["the run reaches its step limit", `steps ${LOCAL_LIMITS.steps + 50}`, "limit_steps"],
    ["the run reaches its output limit", `flood ${2 * LOCAL_LIMITS.outputBytes / 1024}`, "limit_output"],
    ["the message is over its limit", "x".repeat(LOCAL_LIMITS.inputBytes + 1), "limit_input"],
  ] as const) {
    test(`says so when ${name}, and answers the next message`, async ({ page, playground }, info) => {
      await playground.message.fill(prompt)
      await playground.start.click()
      await playground.expectState("failed", 20_000)
      await playground.expectFailure(code)
      // An agent's own error text can hold paths and logins, so the page shows the code's words only.
      expect(await page.locator("body").innerText()).not.toContain(info.outputPath("folder"))
      await expect(playground.button("Disconnect")).toBeVisible()
      await converse(playground, "hello again")
    })
  }

  test("tells the agent no when it asks for a permission", async ({ playground }) => {
    await playground.message.fill("permission")
    await playground.complete()
    await expect(playground.log).toContainText("chose reject_once")
  })

})

test.describe("a bridge that goes away", () => {
  test("in the middle of a run: says so, and a restarted one connects without a reload", async ({ playground, startBridge, watch }) => {
    watch.allowProblem(SOCKET_FAILED)
    const first = await startBridge()
    await playground.pair((await first.offer()).typed)
    await playground.expectConnected()
    await startSlowRun(playground)
    await first.kill()
    await playground.expectState("failed")
    await playground.expectFailure("bridge_lost")
    await expect(playground.button("Connect your agent")).toBeVisible()
    await expect(playground.message).toHaveCount(0)

    const second = await startBridge()
    await playground.pair((await second.offer()).typed)
    await playground.expectConnected()
    await expect(playground.alert).toHaveCount(0)
    await converse(playground, "hello again")
  })

  test("the page goes away instead: a reload ends the run, and the bridge's next code pairs again", async ({ page, playground, startBridge }) => {
    const bridge = await startBridge()
    await playground.pair((await bridge.offer()).typed)
    await playground.expectConnected()
    await startSlowRun(playground)
    await page.reload()
    await playground.expectState("idle")
    await expect(playground.alert).toHaveCount(0)
    await expect(playground.message).toHaveCount(0)
    await playground.pair((await bridge.offer(1)).typed)
    await playground.expectConnected()
    await converse(playground, "hello again")
  })

  test("between runs: says so, and the demo still runs", async ({ playground, startBridge, watch }) => {
    watch.allowProblem(SOCKET_FAILED)
    const bridge = await startBridge()
    await playground.pair((await bridge.offer()).typed)
    await playground.expectConnected()
    await converse(playground, "hello")
    await bridge.kill()
    await playground.expectFailure("bridge_lost")
    await expect(playground.examples).toBeVisible()
    await playground.complete()
  })
})
