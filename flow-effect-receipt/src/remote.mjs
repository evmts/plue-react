// A fake remote: a keyed text store on loopback that keeps its own journal of every write it was asked for.
// The journal belongs to the server, so a flow cannot leave a write out of it, even one it undoes.
import { createServer } from "node:http"

export const startRemote = async (name, initial = {}, { refuseWrites = false } = {}) => {
  const state = new Map(Object.entries(initial))
  const journal = []
  const server = createServer(async (request, response) => {
    const key = decodeURIComponent(request.url.slice(1))
    const reply = (status, body = "") => response.writeHead(status).end(body)
    if (request.method === "GET") {
      if (key === "") return reply(200, JSON.stringify([...state.keys()].sort()))
      return state.has(key) ? reply(200, state.get(key)) : reply(404)
    }
    let content = ""
    for await (const chunk of request.setEncoding("utf8")) content += chunk
    const op = request.method === "DELETE" ? "delete" : state.has(key) ? "change" : "create"
    const accepted = !refuseWrites
    journal.push({ where: name, path: key, op, accepted, ...(op === "delete" ? {} : { content }) })
    if (!accepted) return reply(503)
    if (op === "delete") state.delete(key)
    else state.set(key, content)
    return reply(200)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    state,
    journal,
    url: `http://127.0.0.1:${server.address().port}/`,
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve)))
  }
}
