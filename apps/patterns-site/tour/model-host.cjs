module.exports = async function startModelHost(p) {
  const fs = require("node:fs")
  const http = require("http")
  const { startStudioWithMcp } = await import("./studio-host.mjs")
  const host = await startStudioWithMcp("runtime.mjs")
  const server = http.createServer(async (req, res) => {
    // Redirected model downloads have an opaque origin. Only the public weights allow it.
    res.setHeader("Access-Control-Allow-Origin", req.url === "/qwen.gguf" ? "*" : host.url)
    res.setHeader("Access-Control-Allow-Headers", "content-type")
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
    if (req.method === "OPTIONS") return res.writeHead(204).end()
    if (req.url === "/qwen.gguf") {
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": fs.statSync("qwen.gguf").size
      })
      return fs.createReadStream("qwen.gguf").pipe(res)
    }
    if (req.url === "/v1/chat/completions" && req.headers.origin === host.url) {
      try {
        let all = ""
        for await (const chunk of req) all += chunk
        const { messages } = JSON.parse(all)
        let content = await p.evaluate(
          async (m) =>
            (await import("/local-model.mjs")).complete({
              system: m[0].content,
              prompt: m[1].content,
              limit: 45,
              signal: new AbortController().signal
            }),
          messages
        )
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ choices: [{ message: { content } }] }))
        return
      } catch (e) {
        console.log(e.message)
      }
    }
    res.writeHead(404).end()
  })
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok))
  const base = "http://127.0.0.1:" + server.address().port
  await p.route("http://127.0.0.1:**/*", (r) => r.continue())
  await p.route("**/*.gguf", (r) =>
    r.fulfill({ status: 302, headers: { location: base + "/qwen.gguf", "access-control-allow-origin": "*" } })
  )
  return { host, base, server }
}
