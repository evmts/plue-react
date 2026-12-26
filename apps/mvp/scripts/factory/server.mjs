import { createServer } from "node:http"
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { once } from "node:events"
import icons from "@iconify-json/lucide/icons.json" with { type: "json" }

const read = (path) => readFileSync(new URL(path, import.meta.url))
const site = "../../../../packages/ci/scripts/site/"
const symbols = [
  ...new Set(
    "menu book-marked git-fork git-compare tag circle-play bell settings square-terminal panel-top chevrons-right file folder-open git-pull-request-draft circle-help inbox search layers layers-3 git-branch git-commit-horizontal git-pull-request git-merge boxes box blocks package file-text file-code-2 folder folder-closed brackets code-xml book-open history workflow activity files clock-3 clock timer database command circle-check check check-check circle-dot chevron-down chevron-right chevron-left plus minus play x arrow-up-right arrow-right arrow-left refresh-cw rotate-ccw copy cpu network settings-2 plug sun moon panel-left panel-right terminal sparkles maximize-2 minimize-2 bot binary list-filter pencil circle-alert circle-dashed loader-circle triangle-alert diff list-tree text-search coins zap fingerprint shield-check repeat-2 square-pen eye external-link arrow-down download filter server square-code laptop monitor".split(
      " "
    )
  )
]
  .map((name) => {
    const svg = icons.icons[name] ?? icons.icons[icons.aliases?.[name]?.parent]
    return (
      '<symbol id="i-' +
      name +
      '" viewBox="0 0 24 24">' +
      svg.body.replaceAll('stroke-width="2"', 'stroke-width="1.75"') +
      "</symbol>"
    )
  })
  .join("")
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Factory · Smithers</title><link rel="icon" href="/icon.svg"><link rel="stylesheet" href="/style.css"></head>
<body><svg style="position:absolute;width:0;height:0;overflow:hidden" aria-hidden="true">${symbols}</svg>
<template id="logo">${read(site + "mark.svg")}</template><div id="app">Opening Factory…</div><dialog id="modal"></dialog>
<div id="toast" role="status"></div><script type="module" src="/ui.js"></script></body></html>`
const assets = new Map([
  ["/", ["text/html", page]],
  ["/style.css", ["text/css", read("web/style.css")]],
  ["/ui.js", ["text/javascript", read("web/ui.js")]],
  ["/art.js", ["text/javascript", read("web/art.js")]],
  ["/icon.svg", ["image/svg+xml", read("../../../site/public/favicon.svg")]],
  ...["Geist", "GeistMono"].map((name) => [
    "/" + name + ".woff2",
    ["font/woff2", read(site + "fonts/" + name + ".woff2")]
  ])
])
async function parse(req) {
  const chunks = []
  let length = 0
  for await (const part of req) {
    length += part.length
    if (length > 65536) throw new Error("Request too large")
    chunks.push(part)
  }
  return JSON.parse(Buffer.concat(chunks).toString())
}

/** Local reviewer surface. Only same-origin browser requests can access repository data. */
export async function listen(app, port) {
  const reviewer = randomBytes(32).toString("hex")
  const config = {
    mcpServers: {
      smithers: {
        command: process.execPath,
        args: [fileURLToPath(new URL("./main.mjs", import.meta.url)), "mcp", "--repo", app.repo.root]
      }
    }
  }
  const server = createServer(async (req, res) => {
    const host = "127.0.0.1:" + server.address().port
    const send = (code, data, type = "application/json") => {
      res.writeHead(code, {
        "Content-Type": type,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Content-Security-Policy":
          "default-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'"
      })
      res.end(type === "application/json" ? JSON.stringify(data) : data)
    }
    try {
      if (req.headers.host !== host) return send(403, { error: "Local access only" })
      const asset = req.url.startsWith("/?") ? "/" : req.url
      if (req.method === "GET" && assets.has(asset)) {
        const [type, body] = assets.get(asset)
        return send(200, body, type)
      }
      if (
        req.method !== "POST" ||
        req.headers.origin !== "http://" + host ||
        req.headers["content-type"] !== "application/json"
      )
        return send(403, { error: "Use the local workspace" })
      const body = await parse(req)
      if (req.url === "/api/state") return send(200, { ...app.state(), github: app.repo.github, config })
      if (req.url === "/api/source") return send(200, app.repo.browse(body.path, body.base, body.query))
      if (req.url === "/api/run") return send(200, app.details(body.request))
      if (req.url === "/api/mcp") {
        const result = await app.rpc(JSON.stringify(body))
        return send(200, result ? JSON.parse(result) : null)
      }
      if (req.url === "/api/action" && ["create", "amend", "rebuild", "approve"].includes(body.tag)) {
        if (body.tag === "approve" && req.headers["x-factory-reviewer"] !== reviewer) {
          return send(403, { error: "Open the private review link from the server terminal to accept a revision." })
        }
        await app.gui(body.tag, body.fields)
        return send(200, { ok: true })
      }
      send(404, { error: "Unknown request" })
    } catch (e) {
      send(400, { error: String(e.detail ?? e.message).slice(0, 500) })
    }
  })
  server.listen(port, "127.0.0.1")
  await once(server, "listening")
  return { server, reviewUrl: "http://127.0.0.1:" + server.address().port + "/#review=" + reviewer }
}
export async function serve(app, port) {
  const { server, reviewUrl } = await listen(app, port)
  console.log("Smithers Factory · private reviewer link\n" + reviewUrl)
  const close = () => server.close()
  process.once("SIGINT", close)
  process.once("SIGTERM", close)
  await once(server, "close")
}
