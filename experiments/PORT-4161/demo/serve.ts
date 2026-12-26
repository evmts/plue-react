// node demo/serve.ts --repo=<bare repository> [--port=4161] [--commits=20]
// Serves the page, a git route that is GitProxy.uploadPack, and the stand-in provider's grep, over a 40 ms link.
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { stripTypeScriptTypes } from "node:module"
import { parseArgs } from "node:util"
import { grepBody, serverGrep } from "../bench/arms.ts"
import { connect } from "../bench/host.ts"
import { git, startProvider } from "../bench/provider.ts"

const { values } = parseArgs({
  options: {
    repo: { type: "string" },
    port: { type: "string", default: "4161" },
    commits: { type: "string", default: "20" }
  }
})
if (values.repo === undefined) throw new Error("--repo=<bare git repository> is required")
const provider = await startProvider(values.repo)
const { proxy } = await connect(provider.origin)
const commit = (rev: string) => git(values.repo!, "rev-parse", rev).toString().trim()
const commits = { old: commit(`HEAD~${values.commits}`), head: commit("HEAD") }
provider.use({ rttMs: 40, mbitPerSecond: 50 })

const root = new URL("../", import.meta.url)
const server = createServer(async (request, response) => {
  const url = new URL(request.url!, "http://127.0.0.1")
  const parts: Array<Buffer> = []
  for await (const part of request) parts.push(part as Buffer)
  const body = Buffer.concat(parts)
  const reply = (status: number, type: string, content: string | Uint8Array) =>
    response.writeHead(status, { "content-type": type }).end(content)
  try {
    if (url.pathname === "/") return reply(200, "text/html", await readFile(new URL("demo/index.html", root)))
    if (/^\/(src|demo)\/\w+\.ts$/.test(url.pathname)) {
      const source = await readFile(new URL(`.${url.pathname}`, root), "utf8")
      return reply(200, "text/javascript", stripTypeScriptTypes(source))
    }
    if (url.pathname === "/commits") return reply(200, "application/json", JSON.stringify(commits))
    if (url.pathname === "/provider") {
      provider.refuse(url.searchParams.get("refuse") === "true" ? 503 : undefined)
      return reply(204, "text/plain", "")
    }
    if (url.pathname === "/grep") {
      const found = await serverGrep(
        provider.origin,
        grepBody(url.searchParams.get("ref")!, url.searchParams.get("pattern")!, ["-F"])
      ).catch(() => undefined)
      return found === undefined
        ? reply(503, "text/plain", "")
        : reply(200, "application/json", JSON.stringify(found))
    }
    if (url.pathname.startsWith("/repo/")) {
      const headers = new Headers()
      for (const name of ["git-protocol", "content-type", "accept"]) {
        const value = request.headers[name]
        if (typeof value === "string") headers.set(name, value)
      }
      const answer = await proxy(
        new Request(url, { method: request.method!, headers, ...(body.length > 0 ? { body } : {}) })
      )
      response.writeHead(answer.status, Object.fromEntries(answer.headers))
      if (answer.body !== null) for await (const chunk of answer.body) response.write(chunk)
      return response.end()
    }
    if (url.pathname === "/report") {
      console.log(body.toString())
      return reply(204, "text/plain", "")
    }
    return reply(404, "text/plain", "")
  } catch {
    return response.headersSent ? response.destroy() : reply(500, "text/plain", "")
  }
})
server.listen(Number(values.port), "127.0.0.1", () => {
  console.log(`http://127.0.0.1:${values.port}/`)
})
