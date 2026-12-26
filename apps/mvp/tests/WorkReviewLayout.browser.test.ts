import { build } from "esbuild"
import { createServer, type Server } from "node:http"
import { fileURLToPath } from "node:url"
import { chromium, type Browser, type Page } from "playwright"
import { afterAll, beforeAll, expect, test } from "vitest"
import vibelang from "vibelang-unplugin/esbuild"

let server: Server
let browser: Browser
let origin: string
beforeAll(async () => {
  const bundle = await build({
    plugins: [vibelang()],
    entryPoints: [fileURLToPath(new URL("./fixtures/work-review.tsx", import.meta.url))],
    bundle: true, write: false, outdir: "out", format: "esm", platform: "browser", target: "es2022",
    jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' },
  })
  const text = (extension: string) => bundle.outputFiles.find((file) => file.path.endsWith(extension))!.text
  const script = text(".js")
  const page = `<!doctype html><meta name="viewport" content="width=device-width"><style>${text(".css")}</style><div id="app"></div><script type="module" src="/fixture.js"></script>`
  server = createServer((request, response) => {
    const isScript = request.url === "/fixture.js"
    response.setHeader("Content-Type", isScript ? "text/javascript" : "text/html")
    response.end(isScript ? script : page)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("No test server address")
  origin = `http://127.0.0.1:${address.port}`
  browser = await chromium.launch({ headless: true })
}, 60_000)
afterAll(async () => {
  await browser?.close()
  await new Promise<void>((resolve) => server?.close(() => resolve()))
})

const open = async (width: number, path: string, use: (page: Page) => Promise<void>, state = "filled") => {
  const page = await browser.newPage({ viewport: { width, height: 800 } })
  page.setDefaultTimeout(5_000)
  try {
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.goto(`${origin}?${new URLSearchParams({ path: `/acme/widgets/${path}`, state })}`)
    await page.locator("main .sui-page-body").waitFor()
    await use(page)
    expect(errors).toEqual([])
  } finally { await page.close() }
}

// 720 is a 1440 px window at 200% zoom.
for (const width of [320, 390, 720, 768, 1440]) {
  test(`${width}: long titles, branches and paths never widen a work or review page`, async () => {
    for (const path of ["workbench", "workbench?size=side", "stack", "stack/12", "pulls", "pull/40", "pull/40/commits", "pull/40/checks", "pull/40/files"]) {
      await open(width, path, async (page) => {
        expect.soft(await page.evaluate(() => document.documentElement.scrollWidth), path).toBeLessThanOrEqual(width)
      })
    }
  })
  test(`${width}: j moves to the next changed file with its name in view, and k moves back`, async () => {
    await open(width, "pull/40/files", async (page) => {
      const files = page.locator(".changed-file")
      const inView = async (index: number) => {
        await expect.poll(() => files.nth(index).evaluate((element) => element === document.activeElement)).toBe(true)
        const header = (await page.locator(".sui-page-header").boundingBox())!
        const name = (await files.nth(index).locator(".changed-file-name").boundingBox())!
        expect(name.y).toBeGreaterThanOrEqual(header.y + header.height)
        expect(name.y + name.height).toBeLessThanOrEqual(800)
      }
      await files.first().focus()
      await page.keyboard.press("j")
      await inView(1)
      await page.keyboard.press("k")
      await inView(0)
    })
  })
}

test("a TODO that needs an issue keeps its select beside its button on a phone", async () => {
  await open(390, "stack", async (page) => {
    const row = page.locator('.stack-needs-issue-row[data-todo="12"]')
    const select = (await row.locator("select").boundingBox())!
    const button = (await row.getByRole("button", { name: "Attach to issue" }).boundingBox())!
    expect(Math.abs(select.y + select.height / 2 - button.y - button.height / 2)).toBeLessThanOrEqual(1)
    expect(select.width).toBeGreaterThan(150)
  })
})

test("a check's status shows on a phone beside a long flow name", async () => {
  await open(390, "pull/40/checks", async (page) => {
    const status = (await page.locator("tbody tr").nth(1).locator("td").nth(1).boundingBox())!
    expect(status.x + status.width).toBeLessThanOrEqual(390)
  })
})

test("a side pane with no chat fills the workbench", async () => {
  await open(1440, "workbench?size=side", async (page) => {
    const shell = (await page.locator('[data-slot="workbench-shell"]').boundingBox())!
    const pane = (await page.locator('[data-slot="pane-frame"]').boundingBox())!
    expect(pane.width).toBe(shell.width)
  })
})

for (const width of [390, 1440]) test(`${width}: changing a pane's size from the keyboard keeps focus on its controls`, async () => {
  await open(width, "workbench", async (page) => {
    const focused = (name: string) => expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label"))).toBe(name)
    await page.getByRole("button", { name: "Maximize Plan Tree" }).focus()
    await page.keyboard.press("Enter")
    await focused("Restore Plan Tree")
    if (width === 390) {
      // A phone has no side tier: Close leaves the full pane.
      await page.getByRole("button", { name: "Close Plan Tree" }).press("Enter")
      await focused("Inspect Plan Tree")
    } else {
      await page.keyboard.press("Escape")
      await focused("Maximize Plan Tree")
    }
  })
})

test("a comparison with no files says so", async () => {
  await open(390, "pull/40/files", (page) => page.getByText("No files", { exact: true }).waitFor(), "empty")
})
