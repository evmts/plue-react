// The app as it is served, for browser tests of the control blocks. The runtime
// is compiled from these sources in memory, so a stale bundle is never tested.
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { chromium } from "playwright"
import { compileRuntime } from "./build.mjs"

const types = { html: "text/html", css: "text/css", mjs: "text/javascript", svg: "image/svg+xml", woff2: "font/woff2" }

export async function host() {
  const { outputFiles: [runtime] } = await compileRuntime(false)
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url, "http://localhost")
    const path = pathname === "/" ? "/index.html" : pathname
    if (!/^\/[a-zA-Z0-9/-]+\.\w+$/.test(path)) return res.writeHead(404).end()
    const data = path === "/smithers-runtime.mjs" ? runtime.contents : readFileSync(new URL("./site" + path, import.meta.url))
    res.writeHead(200, { "Content-Type": types[path.split(".").at(-1)] }).end(data)
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const browser = await chromium.launch()
  return {
    async open(flow, options = {}) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light", ...options })
      page.errors = []
      page.setDefaultTimeout(8000)
      page.setDefaultNavigationTimeout(30000)
      page.on("pageerror", error => page.errors.push(error.message))
      page.on("console", message => { if (message.type() === "error") page.errors.push(message.text()) })
      await page.addInitScript(raw => {
        if (localStorage.getItem("smithers.flows.welcome.v1")) return
        localStorage.setItem("smithers.flows.welcome.v1", "seen")
        localStorage.setItem("smithers.patterns.draft.v1", raw)
      }, JSON.stringify(flow))
      await page.goto("http://127.0.0.1:" + server.address().port)
      await page.waitForSelector("#world .node")
      return page
    },
    async close() {
      await browser.close()
      server.close()
    }
  }
}
