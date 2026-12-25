/**
 * Loopback stand-ins for the outside services, written for this experiment.
 *
 * One HTTP server on 127.0.0.1 answers for seven services. Each keeps its own
 * state, applies a write exactly when the request says so, and can then lose
 * the answer, refuse, rate limit or answer late. `ledger` lists every effect a
 * person outside could now see, so a test can count duplicates and gaps
 * without trusting what any arm reports about itself.
 *
 * These are models of documented behaviour, not the services. README.md lists
 * which behaviours were read from a published SDK and which are assumptions.
 */
import { createHmac } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

export type FaultKind =
  /** The write lands, then the connection dies before the answer. */
  | "lost-reply"
  /** The connection dies before the service reads the write. The caller sees the same thing. */
  | "lost-request"
  /** The write lands, then the service answers 500. */
  | "error-after"
  /** 429 with Retry-After, until that time has passed. */
  | "rate-limit"
  /** 403 for every write to this service. */
  | "forbidden"

export interface Fault {
  readonly service: string
  /** Which write request to this service, counted from 1. `forbidden` ignores it. */
  readonly at: number
  readonly kind: FaultKind
}

export interface WorldOptions {
  readonly faults?: ReadonlyArray<Fault>
  readonly latencyMs?: number
  /** How long a new ticket stays invisible to search. */
  readonly searchLagMs?: number
  /** Copies and delays for each delivery event, by event number. Empty means the event never arrives. */
  readonly echoes?: (n: number) => ReadonlyArray<number>
  /** Runs when a write arrives. Returning true loses it: the service never handles it and never answers. */
  readonly onArrived?: (n: number) => boolean
  /** Runs after a write lands and before it is answered. A test can kill the caller here. */
  readonly onLanded?: (entry: Entry, n: number) => void | Promise<void>
}

export interface Entry {
  readonly service: string
  readonly kind: "create" | "update" | "send" | "remove"
  readonly id: string
  /** What a person at the other end sees. */
  readonly content: unknown
  readonly atMs: number
}

interface Issue {
  readonly id: string
  readonly key: string
  readonly fields: Record<string, unknown>
  readonly visibleAt: number
  revision: number
}

interface Row {
  fields: Record<string, unknown>
  revision: number
}

interface Card {
  readonly name: string
  idList: string
  revision: number
}

const readBody = async (request: IncomingMessage): Promise<string> => {
  const chunks: Array<Buffer> = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

type Answer = readonly [status: number, body?: unknown, headers?: Record<string, string>]

export class World {
  readonly ledger: Array<Entry> = []
  readonly issues = new Map<string, Issue>()
  readonly linear = new Map<string, { identifier: string; input: Record<string, unknown> }>()
  readonly rows = new Map<string, Row>()
  readonly cards = new Map<string, Card>()
  topic = "Website relaunch weekly"
  /** The number the next ticket or message gets. */
  number = 40
  /** Every request that reached a service, applied or not. */
  requests = 0
  origin = ""
  /** Where the mail service reports deliveries, and the secret both sides sign with. */
  door: { readonly url: string; readonly secret: string } | undefined

  readonly #options: WorldOptions
  readonly #server: Server
  readonly #writes = new Map<string, number>()
  readonly #limitedUntil = new Map<string, number>()
  readonly #started = Date.now()
  readonly #echoing = new Set<Promise<void>>()
  #landed = 0
  #arrived = 0
  #echo = 0

  constructor(options: WorldOptions = {}) {
    this.#options = options
    this.#server = createServer((request, response) => {
      this.#serve(request, response).catch(() => response.destroy())
    })
    this.cards.set("card-relaunch", { name: "Website relaunch", idList: "list-doing", revision: 1 })
    this.rows.set("app1/tblMeetings/rec1", {
      fields: { Name: "Website relaunch weekly", Status: "Open", Tickets: "", Notes: "Kept by Priya" },
      revision: 1
    })
  }

  async start(): Promise<this> {
    await new Promise<void>((done) => this.#server.listen(0, "127.0.0.1", done))
    this.origin = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`
    return this
  }

  async stop(): Promise<void> {
    await this.echoesDelivered()
    this.#server.closeAllConnections()
    await new Promise<void>((done) => this.#server.close(() => done()))
  }

  async echoesDelivered(): Promise<void> {
    while (this.#echoing.size > 0) await Promise.all(this.#echoing)
  }

  /** A person at the service changes something the job also wants to change. */
  someoneEdits(service: "trello" | "airtable" | "jira-software", id?: string): void {
    if (service === "trello") {
      const card = this.cards.get("card-relaunch")!
      card.idList = "list-blocked"
      card.revision++
    } else if (service === "airtable") {
      const row = this.rows.get("app1/tblMeetings/rec1")!
      row.fields = { ...row.fields, Status: "On hold (Priya)" }
      row.revision++
    } else {
      const issue = this.issues.get(id!)!
      issue.fields.summary = `${String(issue.fields.summary)} (edited by Priya)`
      issue.revision++
    }
  }

  #record(service: string, kind: Entry["kind"], id: string, content: unknown): Entry {
    const entry = { service, kind, id, content, atMs: Date.now() - this.#started }
    this.ledger.push(entry)
    return entry
  }

  #send(service: string, id: string, content: unknown, echo?: { url: string; type: string; body: string }): Entry {
    if (echo !== undefined && this.door !== undefined) {
      const signature = createHmac("sha256", this.door.secret).update(`${echo.url}
${echo.body}`).digest("hex")
      const delays = this.#options.echoes?.(++this.#echo) ?? [5]
      for (const delay of delays) {
        const delivery = sleep(delay).then(() =>
          fetch(echo.url, {
            method: "POST",
            headers: { "content-type": echo.type, "x-signature-256": signature },
            body: echo.body
          }).then((answer) => answer.arrayBuffer(), () => undefined)
        ).then(() => {
          this.#echoing.delete(delivery)
        })
        this.#echoing.add(delivery)
      }
    }
    return this.#record(service, "send", id, content)
  }

  async #serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", this.origin)
    if (url.pathname === "/landed") return reply(response, [200, this.ledger.length])
    this.requests++
    const [, service = "", ...rest] = url.pathname.split("/")
    const path = "/" + rest.join("/")
    const text = await readBody(request)
    const form = request.headers["content-type"]?.includes("urlencoded") === true
    const body = text === "" ? {} : form ? Object.fromEntries(new URLSearchParams(text)) : JSON.parse(text)
    await sleep(this.#options.latencyMs ?? 0)

    const query = service === "linear" && !String(body.query).trimStart().startsWith("mutation")
    const write = request.method !== "GET" && !query
    let fault: FaultKind | undefined
    if (write && this.#options.onArrived?.(++this.#arrived) === true) return void response.destroy()
    if (write) {
      const n = (this.#writes.get(service) ?? 0) + 1
      this.#writes.set(service, n)
      fault = this.#options.faults?.find((item) =>
        item.service === service && (item.at === n || item.kind === "forbidden")
      )?.kind
      if (fault === "rate-limit") this.#limitedUntil.set(service, Date.now() + 900)
    }
    if (write && fault === "forbidden" && request.method !== "DELETE") return reply(response, [403])
    if (write && Date.now() < (this.#limitedUntil.get(service) ?? 0)) {
      return reply(response, [429, undefined, { "retry-after": "1" }])
    }
    if (fault === "lost-request") return void response.destroy()

    const before = this.ledger.length
    const answer = this.#apply(service, request.method ?? "GET", path, url.searchParams, body)
    for (const entry of this.ledger.slice(before)) await this.#options.onLanded?.(entry, ++this.#landed)
    if (fault === "lost-reply") return void response.destroy()
    if (fault === "error-after") return reply(response, [500])
    return reply(response, answer)
  }

  #apply(service: string, method: string, path: string, query: URLSearchParams, body: any): Answer {
    switch (service) {
      case "jira-software": return this.#jira(method, path, query, body)
      case "linear": return this.#linear(body)
      case "airtable": return this.#airtable(method, path, body)
      case "trello": return this.#trello(method, path, body)
      case "telegram": {
        const id = this.number++
        this.#send(service, String(id), {
          chat: body.chat_id,
          text: body.text,
          ...(body.reply_parameters === undefined ? {} : { replyTo: `message ${body.reply_parameters.message_id}` })
        })
        return [200, {
          ok: true,
          result: { message_id: id, date: 1_800_000_000, chat: { id: body.chat_id, type: "supergroup" }, text: body.text }
        }]
      }
      case "zoom": return [200, { meeting_id: "uuid-42", meeting_topic: this.topic, can_download: true }]
      case "twilio": {
        const sid = "SM" + (this.number++).toString(16).padStart(32, "a")
        this.#send(service, sid, { to: body.To, text: body.Body }, typeof body.StatusCallback !== "string" ? undefined : {
          url: body.StatusCallback,
          type: "application/x-www-form-urlencoded",
          body: new URLSearchParams({ MessageSid: sid, MessageStatus: "sent" }).toString()
        })
        return [201, { sid, status: "queued" }]
      }
      case "sendgrid": {
        const id = `mail-${this.number++}`
        const key = body.custom_args?.smithers_effect
        const content = { to: body.personalizations[0].to, subject: body.subject, text: body.content[0].value }
        this.#send(service, id, content, this.door === undefined || key === undefined ? undefined : {
          url: this.door.url,
          type: "application/json",
          body: JSON.stringify([{ event: "processed", sg_message_id: id, smithers_effect: key }])
        })
        return [202, undefined, { "x-message-id": id }]
      }
      default: return [404]
    }
  }

  #jira(method: string, path: string, query: URLSearchParams, body: any): Answer {
    if (method === "POST" && path === "/rest/api/3/issue") {
      const id = String(10_000 + this.number)
      const key = `${body.fields.project.key}-${this.number++}`
      this.issues.set(id, {
        id,
        key,
        fields: { ...body.fields },
        visibleAt: Date.now() + (this.#options.searchLagMs ?? 0),
        revision: 1
      })
      this.#record("jira-software", "create", id, { key, summary: body.fields.summary, assignee: body.fields.assignee })
      return [201, { id, key, self: `${this.origin}/jira-software/rest/api/3/issue/${id}` }]
    }
    if (method === "GET" && path === "/rest/api/3/search/jql") {
      const label = /^labels = "([^"]+)"$/.exec(query.get("jql") ?? "")?.[1]
      const issues = [...this.issues.values()]
        .filter((issue) => Date.now() >= issue.visibleAt && (issue.fields.labels as Array<string>)?.includes(label!))
        .map((issue) => ({ id: issue.id, key: issue.key, self: `${this.origin}/jira-software/rest/api/3/issue/${issue.id}` }))
      return [200, { issues, isLast: true }]
    }
    const id = path.split("/").pop()!
    const issue = this.issues.get(id)
    if (issue === undefined) return [404]
    if (method === "GET") {
      return [200, { id, key: issue.key, fields: { ...issue.fields, updated: `revision ${issue.revision}` } }]
    }
    if (method === "DELETE") {
      this.issues.delete(id)
      this.#record("jira-software", "remove", id, { key: issue.key })
      return [204]
    }
    return [405]
  }

  /** The client may choose the issue id. A second create with the same id is refused, not repeated. */
  #linear(body: any): Answer {
    const issue = (id: string) => {
      const row = this.linear.get(id)
      return row === undefined ? null : { id, identifier: row.identifier, title: row.input.title, url: `https://linear.example/${row.identifier}` }
    }
    if (!String(body.query).trimStart().startsWith("mutation")) return [200, { data: { issue: issue(body.variables.id) } }]
    if (/issueDelete/.test(body.query)) {
      this.linear.delete(body.variables.id)
      this.#record("linear", "remove", body.variables.id, {})
      return [200, { data: { issueDelete: { success: true } } }]
    }
    const input = body.variables.input
    const id = input.id ?? `00000000-0000-4000-8000-${String(this.number).padStart(12, "0")}`
    if (this.linear.has(id)) return [200, { errors: [{ message: "Entity already exists" }], data: null }]
    this.linear.set(id, { identifier: `ENG-${this.number++}`, input })
    this.#record("linear", "create", id, { summary: input.title })
    return [200, { data: { issueCreate: { success: true, issue: issue(id) } } }]
  }

  #airtable(method: string, path: string, body: any): Answer {
    const [, , base, table, record] = path.split("/")
    const id = `${base}/${table}/${record}`
    const row = this.rows.get(id)
    if (row === undefined) return [404]
    if (method === "PATCH") {
      const next = { ...row.fields, ...body.fields }
      if (JSON.stringify(next) !== JSON.stringify(row.fields)) {
        row.fields = next
        row.revision++
      }
      this.#record("airtable", "update", record!, body.fields)
    }
    return [200, { id: record, createdTime: "2026-12-01T09:00:00.000Z", fields: row.fields }]
  }

  #trello(method: string, path: string, body: any): Answer {
    const id = path.split("/").pop()!
    const card = this.cards.get(id)
    if (card === undefined) return [404]
    if (method === "PUT") {
      card.idList = body.idList
      card.revision++
      this.#record("trello", "update", id, { list: body.idList })
    }
    return [200, { id, name: card.name, idList: card.idList, pos: 1024, shortUrl: `https://trello.example/c/${id}` }]
  }
}

const reply = (response: ServerResponse, [status, body, headers]: Answer): void => {
  response.writeHead(status, { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers })
  response.end(body === undefined ? undefined : JSON.stringify(body))
}
