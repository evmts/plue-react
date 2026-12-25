/**
 * A synthetic provider on loopback. Each write names its own fault as
 * "[fault] job N", so every design under test meets the same faults. Only this
 * file reads that text. The real services were never contacted.
 *
 * Faults act on the first write of a job; later writes behave.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { pathToFileURL } from "node:url"

interface Item {
  readonly id: string
  readonly job: string
  readonly marks: ReadonlyArray<string>
  readonly visibleAt: number
}

export const start = async () => {
  const items: Array<Item> = []
  const ids = new Set<string>()
  const cards = new Map<string, { list: string; writes: number; clobbered: boolean; takenOver: boolean }>()
  const first = new Map<string, number>()
  const writes = new Map<string, number>()
  let requests = 0
  let serial = 0

  const read = async (req: IncomingMessage): Promise<string> => {
    let text = ""
    for await (const chunk of req) text += chunk
    return text
  }
  const json = (res: ServerResponse, status: number, value: unknown, headers = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers })
    res.end(JSON.stringify(value))
  }
  const card = (id: string) => {
    let found = cards.get(id)
    if (found === undefined) cards.set(id, found = { list: "todo", writes: 0, clobbered: false, takenOver: false })
    return found
  }

  /** Runs one write under its job's fault. `apply(visibleAfter)` performs it and answers the success body. */
  const fault = (job: string, res: ServerResponse, apply: (visibleAfter: number) => [number, unknown]) => {
    const count = (writes.get(job) ?? 0) + 1
    writes.set(job, count)
    const since = first.get(job) ?? Date.now()
    first.set(job, since)
    const [, name = "ok", amount = "0"] = /^\[([a-z-]+)(?::(\d+))?\]/.exec(job) ?? []
    const ms = Number(amount)
    const drop = () => res.destroy()
    if (name === "outage" && Date.now() - since < ms) return json(res, 503, {})
    if (count > 1 || name === "outage") return json(res, ...apply(0))
    switch (name) {
      case "drop-before": return drop()
      case "drop-after": apply(0); return drop()
      case "503-before": return json(res, 503, {})
      case "503-after": apply(0); return json(res, 503, {})
      case "late": setTimeout(() => apply(0), ms).unref(); return // the client gives up first
      case "lag": apply(ms); return drop()
      case "throttle": return json(res, 429, {}, { "retry-after": "1" })
      case "refuse": return json(res, 400, {})
      default: return json(res, ...apply(0))
    }
  }
  const visible = (mark: string) => items.find((i) => i.marks.includes(mark) && i.visibleAt <= Date.now())

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://provider")
    if (url.pathname === "/__truth") {
      const effects: Record<string, number> = {}
      for (const item of items) effects[item.job] = (effects[item.job] ?? 0) + 1
      return json(res, 200, { effects, cards: Object.fromEntries(cards), requests })
    }
    requests++
    const text = await read(req)
    if (url.pathname === "/graphql") {
      const { query, variables } = JSON.parse(text)
      const shape = (id: string, title: string) => ({ id, title, identifier: `ENG-${id.slice(0, 4)}`, url: "https://linear.invalid" })
      if (query.startsWith("query")) {
        const hit = visible(variables.id)
        return json(res, 200, { data: { issue: hit ? shape(hit.id, hit.job) : null } })
      }
      const input = variables.input
      return fault(input.title, res, () => {
        const id = input.id ?? `linear-${++serial}`
        if (ids.has(id)) return [200, { errors: [{ message: "id already used" }] }]
        ids.add(id)
        items.push({ id, job: input.title, marks: [id], visibleAt: 0 })
        return [200, { data: { issueCreate: { success: true, issue: shape(id, input.title) } } }]
      })
    }
    if (url.pathname === "/rest/api/3/issue") {
      const { fields } = JSON.parse(text)
      return fault(fields.summary, res, (visibleAfter) => {
        const id = `${++serial}`
        items.push({ id, job: fields.summary, marks: fields.labels ?? [], visibleAt: Date.now() + visibleAfter })
        return [201, { id, key: `OPS-${id}`, self: "https://jira.invalid" }]
      })
    }
    if (url.pathname === "/rest/api/3/search/jql") {
      const mark = /labels = "([^"]+)"/.exec(url.searchParams.get("jql") ?? "")?.[1] ?? ""
      const hit = visible(mark)
      return json(res, 200, { issues: hit ? [{ id: hit.id, key: `OPS-${hit.id}`, self: "https://jira.invalid" }] : [] })
    }
    if (url.pathname.startsWith("/1/cards/")) {
      const id = decodeURIComponent(url.pathname.slice(9))
      const state = card(id)
      if (req.method === "GET") return json(res, 200, { id, idList: state.list })
      const { idList } = JSON.parse(text)
      const move = (): [number, unknown] => {
        // Undoing a teammate's later move is damage the user sees.
        if (state.takenOver) state.clobbered = true
        state.list = idList
        state.writes++
        return [200, { id, idList }]
      }
      if (id.startsWith("[taken-over]") && state.writes === 0) {
        move()
        state.list = "teammate"
        state.takenOver = true
        return res.destroy()
      }
      return fault(id, res, move)
    }
    if (url.pathname === "/sendMessage") {
      const { text: message } = JSON.parse(text)
      return fault(message, res, () => {
        items.push({ id: `${++serial}`, job: message, marks: [], visibleAt: 0 })
        return [200, { ok: true, result: { message_id: serial, date: 1, chat: { id: 1 } } }]
      })
    }
    if (url.pathname.endsWith("/Messages.json")) {
      const form = new URLSearchParams(text)
      const job = form.get("Body")!
      return fault(job, res, () => {
        const sid = `SM${++serial}`
        items.push({ id: sid, job, marks: [], visibleAt: 0 })
        const hook = form.get("StatusCallback")
        if (hook) {
          setTimeout(() => {
            fetch(hook, { method: "POST", body: new URLSearchParams({ MessageSid: sid, MessageStatus: "sent" }) })
              .catch(() => {})
          }, 300)
        }
        return [201, { sid, status: "queued" }]
      })
    }
    return json(res, 404, {})
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}`, close: () => { server.closeAllConnections(); server.close() } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { url } = await start()
  process.send?.(url)
  process.on("disconnect", () => process.exit(0))
}
