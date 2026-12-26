import { expect, test } from "./fixtures.ts"

/** The policy from the shared contract. The page works under this one or it doesn't work. */
const POLICY = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self' ws://127.0.0.1:*",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
]

/** Each example's tool calls and typed answer. The calls run for real, so an answer appears only if its calls did. */
const EXAMPLES = [
  { title: "Typed answer", calls: [], answer: `{"customer":"Ana","items":[{"name":"flat white","quantity":2},{"name":"croissant","quantity":1}]}` },
  {
    title: "Tool call",
    calls: [{ input: "notes/launch.md", result: "Done", output: "Day: Thursday" }],
    answer: `{"answer":"Thursday","file":"notes/launch.md"}`,
  },
  {
    title: "Failed call",
    calls: [
      { input: "config/server.json", result: "Failed", output: "File not found" },
      { input: "config/server.jsonc", result: "Done", output: "8443" },
    ],
    answer: `{"answer":"8443","file":"config/server.jsonc"}`,
  },
] as const

test.describe("the demo", () => {
  test("opens under the strict policy and says that its model is scripted", async ({ page, origin, playground }) => {
    const response = await page.request.get(origin)
    expect(response.status()).toBe(200)
    const policy = (response.headers()["content-security-policy"] ?? "").split(";").map((part) => part.trim()).filter((part) => part !== "")
    expect([...policy].sort()).toEqual([...POLICY].sort())

    await expect(page.getByRole("main")).toHaveCount(1)
    await expect(playground.heading).toHaveCount(1)
    await expect(playground.heading).toBeVisible()
    await expect(page.getByRole("main").getByText(/scripted model/i).first()).toBeVisible()
    await playground.expectState("idle")
    await expect(playground.button("Run")).toBeEnabled()
    await expect(playground.button("Stop")).toHaveCount(0)
    await expect(playground.alert).toHaveCount(0)
    // A visitor's own words would look answered by a model, and no model is here.
    await expect(page.getByRole("textbox")).toHaveCount(0)
    await expect(page.getByRole("link", { name: "Docs" })).toHaveAttribute("href", /^https:\/\/\S+\/docs$/)
  })

  test("lists the examples this suite checks", async ({ playground }) => {
    await expect(playground.examples.getByRole("radio")).toHaveText(EXAMPLES.map(({ title }) => title))
  })

  for (const { title, calls, answer } of EXAMPLES) {
    test(`runs "${title}" to its answer, and runs it again`, async ({ playground }) => {
      await playground.examples.getByRole("radio", { name: title }).check()
      let first: string | undefined
      for (const button of ["Run", "Run again"] as const) {
        await playground.button(button).click()
        await playground.expectState("done")
        await expect(playground.button("Run again")).toBeVisible()
        await expect(playground.button("Stop")).toHaveCount(0)
        await expect(playground.alert).toHaveCount(0)
        await expect(playground.log).toContainText(answer)
        await expect(playground.log.getByRole("group")).toHaveCount(calls.length)
        // The script is fixed, so the second run shows the same events, and shows them once.
        const shown = await playground.log.innerText()
        first ??= shown
        expect(shown).toBe(first)
      }
      for (const [index, { input, result, output }] of calls.entries()) {
        const call = playground.log.getByRole("group").nth(index)
        await expect(call).toContainText("read")
        await expect(call).toContainText(input)
        await expect(call).toContainText(result)
        await call.locator("summary").click()
        await expect(call.getByText(output)).toBeVisible()
      }
    })
  }

  test("sends nothing once the page has loaded", async ({ page, playground, server, watch }) => {
    await page.waitForLoadState("networkidle")
    const served = server.requests.length
    expect(served).toBeGreaterThan(0)
    const examples = playground.examples.getByRole("radio")
    for (let index = 0; index < await examples.count(); index++) {
      await examples.nth(index).check()
      await playground.complete()
    }
    // The browser may still read the files it already has. Nothing may reach a server, this one included.
    expect(server.requests.slice(served), "requests that reached the site").toEqual([])
    expect(watch.requests.filter((request) => !request.includes(` ${server.origin}/`)), "requests to anyone else").toEqual([])
    expect(watch.sockets).toEqual([])
  })
})
