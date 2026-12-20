const { chromium } = require("playwright"),
  fs = require("fs")
const site = require("node:path").resolve(__dirname, "../site"),
  url = "https://flows.smithers.sh/"
async function start() {
  const b = await chromium.launch({ executablePath: process.env.TOUR_CHROMIUM })
  const p = await b.newPage({
    viewport: { width: 1440, height: 738 },
    deviceScaleFactor: 4 / 3,
    permissions: ["clipboard-read", "clipboard-write"],
    colorScheme: "light"
  })
  p.setDefaultTimeout(10000)
  p.on("pageerror", (e) => {
    console.error("Page error", e.message)
    process.exitCode = 1
  })
  // Catch popups too. The signed-in planning example must stop before network access.
  await p.context().route("**/*", (r) => {
    const u = new URL(r.request().url()),
      path = u.pathname
    const f =
      path === "/smithers-runtime.mjs"
        ? "runtime.mjs"
        : u.host === "flows.smithers.sh"
          ? site + (path === "/" ? "/index.html" : path)
          : path.endsWith("gguf")
            ? "qwen.gguf"
            : path.endsWith(".wasm")
              ? "wllama.wasm"
              : path.endsWith("index.min.js")
                ? "index.min.js"
                : "no-file"
    if (fs.existsSync(f)) return r.fulfill({ path: f, headers: { "access-control-allow-origin": "*" } })
    return r.abort()
  })
  return { b, p, url }
}
module.exports = { start, url }
