/**
 * What this prototype knows about each outside service beyond the catalog's one
 * operation: what a reply will look like before the call is made, how to put a
 * name tag on a write, how to find the write again, and how to take it back.
 *
 * Arm B (the improved current stack) and arm C (change sets) use this same
 * file, so neither gets better provider knowledge than the other.
 */
import { createHash } from "node:crypto"

export type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [key: string]: Json }

/** A request as the connector catalog builds it. */
export interface Request {
  readonly method: "GET" | "POST" | "PATCH" | "PUT" | "REPORT" | "EVENT"
  readonly path: string
  readonly query?: Readonly<Record<string, string>>
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: unknown
  readonly encoding?: "json" | "form"
  readonly bytes?: boolean
}

export interface Reply {
  readonly status: number
  readonly body: unknown
  readonly headers?: Readonly<Record<string, string>>
}

/** The parts of a reply only the service can choose, such as a ticket's key. */
export type Values = Readonly<Record<string, string>>

/** Makes up values for a reply. A long draw can be recognised anywhere it turns up; a short one looks real. */
export interface Draw {
  readonly digits: () => string
  readonly word: (length: number) => string
}

/** Requests the catalog has no operation for: look something up, or take it back. */
export interface Outside {
  readonly ask: (
    service: string,
    request: { readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE"; readonly path: string; readonly query?: Readonly<Record<string, string>>; readonly body?: unknown }
  ) => Promise<{ readonly status: number; readonly body: any }>
  /** Delivery reports that carried this write's name tag. */
  readonly reports: (key: string) => Promise<ReadonlyArray<string>>
  /** Where a service can post delivery reports. */
  readonly door: string
}

export interface Written {
  readonly key: string
  readonly request: Request
  readonly before: Json
  readonly values: Values
}

/**
 * How a write whose answer was lost can be settled.
 * - `search`: the service can be searched for the name tag. "Not there" is only believed after its index has caught up.
 * - `id`: the write chose its own id, so it can be read back at once.
 * - `state`: the write sets a value, so reading the value settles it.
 * - `report`: the service posts a report that carries the name tag. A missing report proves nothing.
 * - `none`: no way to tell.
 */
export type Proof = "search" | "id" | "state" | "report" | "none"

export interface Service {
  readonly service: string
  readonly proof: Proof
  /** Whether it can be taken back once it is out. */
  readonly recall: boolean
  /** Writes with the same target keep the order the program made them in. */
  readonly target: (request: Request) => string | undefined
  readonly invent: (request: Request, draw: Draw) => Values
  readonly reply: (request: Request, values: Values, before: Json) => Reply
  readonly read: (reply: Reply) => Values
  readonly tag: (request: Request, key: string, door: string) => Request
  /** What is there now. The write is compared with it for the approval, the pre-flight check and undo. */
  readonly before: (outside: Outside, request: Request) => Promise<Json>
  /** The part of `before` this write replaces. */
  readonly replaces: (request: Request, before: Json) => Json
  readonly find: (outside: Outside, written: Omit<Written, "values">) => Promise<ReadonlyArray<Values>>
  readonly undo?: (outside: Outside, written: Written) => Promise<"undone" | "changed since">
  readonly explain: (request: Request, before: Json) => { readonly title: string; readonly lines: ReadonlyArray<string> }
}

const object = (value: unknown): Record<string, any> =>
  typeof value === "object" && value !== null ? value as Record<string, any> : {}
const body = (request: Request) => object(request.body)
const ok = (status: number) => status >= 200 && status < 300
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

const need = async (asked: Promise<{ readonly status: number; readonly body: any }>, what: string): Promise<any> => {
  const reply = await asked
  if (!ok(reply.status)) throw new Error(`${what} answered ${reply.status}`)
  return reply.body
}

const nothing = async (): Promise<Json> => null

export const uuidOf = (key: string): string => {
  const hex = createHash("sha256").update(`linear\n${key}`).digest("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

const labelOf = (key: string) => `smithers-${key.slice(0, 20)}`

const paragraphs = (doc: unknown): string =>
  (object(doc).content ?? []).map((block: any) => (block.content ?? []).map((part: any) => part.text ?? "").join("")).join(" ")

const jira: Service = {
  service: "jira-software",
  proof: "search",
  recall: true,
  target: () => undefined,
  invent: (request, draw) => {
    const number = draw.digits()
    const id = draw.digits()
    return { number, id, key: `${body(request).fields.project.key}-${number}`, self: `https://${draw.word(12)}.example/rest/api/3/issue/${id}` }
  },
  reply: (_, values) => ({ status: 201, body: { id: values.id, key: values.key, self: values.self } }),
  read: ({ body }) => {
    const issue = object(body)
    return { number: String(issue.key).split("-").pop()!, id: String(issue.id), key: String(issue.key), self: String(issue.self) }
  },
  tag: (request, key) => {
    const fields = body(request).fields
    return { ...request, body: { fields: { ...fields, labels: [...(fields.labels ?? []), labelOf(key)] } } }
  },
  before: nothing,
  replaces: () => null,
  find: async (outside, { key }) => {
    const found = await need(
      outside.ask("jira-software", { method: "GET", path: "/rest/api/3/search/jql", query: { jql: `labels = "${labelOf(key)}"` } }),
      "Jira search"
    )
    return found.issues.map((issue: unknown) => jira.read({ status: 200, body: issue }))
  },
  undo: async (outside, { request, values }) => {
    const path = `/rest/api/3/issue/${values.id}`
    const found = await outside.ask("jira-software", { method: "GET", path })
    if (found.status === 404) return "undone"
    const now = object((await need(Promise.resolve(found), "Jira")).fields)
    const wrote = body(request).fields
    if (now.summary !== wrote.summary || !same(now.description, wrote.description) || !same(now.assignee, wrote.assignee)) {
      return "changed since"
    }
    await need(outside.ask("jira-software", { method: "DELETE", path }), "Jira delete")
    return "undone"
  },
  explain: (request) => {
    const fields = body(request).fields
    return {
      title: `Create ${String(fields.issuetype.name).toLowerCase()} in ${fields.project.key}: ${fields.summary}`,
      lines: [
        ...(fields.assignee === undefined ? [] : [`Assigned to ${fields.assignee.accountId}`]),
        ...(fields.description === undefined ? [] : [paragraphs(fields.description)])
      ]
    }
  }
}

const LINEAR_ISSUE = "query($id: String!) { issue(id: $id) { id identifier title url } }"
const LINEAR_DELETE = "mutation($id: String!) { issueDelete(id: $id) { success } }"

const linear: Service = {
  service: "linear",
  proof: "id",
  recall: true,
  target: () => undefined,
  invent: (_, draw) => {
    const number = draw.digits()
    return { id: `${draw.word(8)}-${draw.word(12)}`, number, identifier: `ENG-${number}`, url: `https://linear.example/${draw.word(9)}/ENG-${number}` }
  },
  reply: (request, values) => ({
    status: 200,
    body: { data: { issueCreate: { success: true, issue: { id: values.id, identifier: values.identifier, url: values.url, title: body(request).variables.input.title } } } }
  }),
  read: ({ body }) => {
    const issue = object(object(object(body).data).issueCreate).issue ?? object(object(body).data).issue
    return { id: issue.id, number: String(issue.identifier).split("-").pop()!, identifier: issue.identifier, url: issue.url }
  },
  tag: (request, key) => {
    const { query, variables } = body(request)
    return { ...request, body: { query, variables: { input: { ...variables.input, id: uuidOf(key) } } } }
  },
  before: nothing,
  replaces: () => null,
  find: async (outside, { key }) => {
    const found = await need(outside.ask("linear", { method: "POST", path: "/graphql", body: { query: LINEAR_ISSUE, variables: { id: uuidOf(key) } } }), "Linear")
    return found.data.issue === null ? [] : [linear.read({ status: 200, body: found })]
  },
  undo: async (outside, { key, request }) => {
    const found = await need(outside.ask("linear", { method: "POST", path: "/graphql", body: { query: LINEAR_ISSUE, variables: { id: uuidOf(key) } } }), "Linear")
    if (found.data.issue === null) return "undone"
    if (found.data.issue.title !== body(request).variables.input.title) return "changed since"
    await need(outside.ask("linear", { method: "POST", path: "/graphql", body: { query: LINEAR_DELETE, variables: { id: uuidOf(key) } } }), "Linear delete")
    return "undone"
  },
  explain: (request) => {
    const input = body(request).variables.input
    return { title: `Create Linear issue: ${input.title}`, lines: input.description === undefined ? [] : [input.description] }
  }
}

const pick = (from: Record<string, any>, keys: ReadonlyArray<string>) => Object.fromEntries(keys.map((key) => [key, from[key] ?? null]))

const airtable: Service = {
  service: "airtable",
  proof: "state",
  recall: true,
  target: (request) => request.path,
  invent: () => ({}),
  reply: (request, _, before) => ({
    status: 200,
    body: { ...object(before), fields: { ...object(object(before).fields), ...body(request).fields } }
  }),
  read: () => ({}),
  tag: (request) => request,
  before: (outside, request) => need(outside.ask("airtable", { method: "GET", path: request.path }), "Airtable"),
  replaces: (request, before) => pick(object(object(before).fields), Object.keys(body(request).fields)),
  find: async (outside, { request }) =>
    same(airtable.replaces(request, await airtable.before(outside, request)), body(request).fields) ? [{}] : [],
  undo: async (outside, { request, before }) => {
    const now = airtable.replaces(request, await airtable.before(outside, request))
    const was = airtable.replaces(request, before)
    if (same(now, was)) return "undone"
    if (!same(now, body(request).fields)) return "changed since"
    await need(outside.ask("airtable", { method: "PATCH", path: request.path, body: { fields: was } }), "Airtable")
    return "undone"
  },
  explain: (request, before) => {
    const was = object(airtable.replaces(request, before))
    return {
      title: `Update Airtable record ${request.path.split("/").pop()}`,
      lines: Object.entries(body(request).fields).map(([name, value]) => `${name}: ${JSON.stringify(was[name])} -> ${JSON.stringify(value)}`)
    }
  }
}

const trello: Service = {
  service: "trello",
  proof: "state",
  recall: true,
  target: (request) => request.path,
  invent: (request, draw) => typeof body(request).pos === "number" ? {} : { pos: draw.digits() },
  reply: (request, values, before) => ({
    status: 200,
    body: { ...object(before), idList: body(request).idList, pos: body(request).pos ?? Number(values.pos) }
  }),
  read: ({ body }) => ({ pos: String(object(body).pos) }),
  tag: (request) => request,
  before: (outside, request) => need(outside.ask("trello", { method: "GET", path: request.path }), "Trello"),
  replaces: (_, before) => ({ list: object(before).idList ?? null }),
  find: async (outside, { request }) => {
    const card = object(await trello.before(outside, request))
    return card.idList === body(request).idList ? [trello.read({ status: 200, body: card })] : []
  },
  undo: async (outside, { request, before }) => {
    const now = object(await trello.before(outside, request)).idList
    const was = object(before).idList
    if (now === was) return "undone"
    if (now !== body(request).idList) return "changed since"
    await need(outside.ask("trello", { method: "PUT", path: request.path, body: { idList: was } }), "Trello")
    return "undone"
  },
  explain: (request, before) => ({
    title: `Move Trello card "${object(before).name}"`,
    lines: [`List: ${object(before).idList} -> ${body(request).idList}`]
  })
}

const telegram: Service = {
  service: "telegram",
  proof: "none",
  recall: false,
  target: (request) => String(body(request).chat_id),
  invent: (request, draw) => ({
    id: draw.digits(),
    date: draw.digits(),
    ...(typeof body(request).chat_id === "number" ? {} : { chat: draw.digits() })
  }),
  reply: (request, values) => ({
    status: 200,
    body: { ok: true, result: { message_id: Number(values.id), date: Number(values.date), chat: { id: Number(values.chat ?? body(request).chat_id), type: "supergroup" }, text: body(request).text } }
  }),
  read: ({ body }) => {
    const message = object(object(body).result)
    return { id: String(message.message_id), date: String(message.date), chat: String(object(message.chat).id) }
  },
  tag: (request) => request,
  before: nothing,
  replaces: () => null,
  find: async () => [],
  explain: (request) => ({ title: `Send Telegram message to chat ${body(request).chat_id}`, lines: String(body(request).text).split("\n") })
}

const sendgrid: Service = {
  service: "sendgrid",
  proof: "report",
  recall: false,
  target: (request) => JSON.stringify(body(request).personalizations),
  invent: (_, draw) => ({ id: draw.word(22) }),
  reply: (_, values) => ({ status: 202, body: null, headers: { "x-message-id": values.id! } }),
  read: ({ headers }) => ({ id: String(headers?.["x-message-id"] ?? "") }),
  tag: (request, key) => ({ ...request, body: { ...body(request), custom_args: { smithers_effect: key } } }),
  before: nothing,
  replaces: () => null,
  find: async (outside, { key }) => (await outside.reports(key)).map((id) => ({ id })),
  explain: (request) => {
    const mail = body(request)
    return {
      title: `Email ${mail.personalizations[0].to.map((to: any) => to.email).join(", ")}: ${mail.subject}`,
      lines: String(mail.content[0].value).split("\n")
    }
  }
}

const twilio: Service = {
  service: "twilio",
  proof: "report",
  recall: false,
  target: (request) => body(request).To,
  invent: (_, draw) => ({ sid: `SM${draw.word(32)}` }),
  reply: (_, values) => ({ status: 201, body: { sid: values.sid, status: "queued" } }),
  read: ({ body }) => ({ sid: String(object(body).sid) }),
  tag: (request, key, door) => ({ ...request, body: { ...body(request), StatusCallback: `${door}?effect=${key}` } }),
  before: nothing,
  replaces: () => null,
  find: async (outside, { key }) => (await outside.reports(key)).map((sid) => ({ sid })),
  explain: (request) => ({ title: `Text ${body(request).To}`, lines: [String(body(request).Body)] })
}

export const services: ReadonlyMap<string, Service> = new Map(
  [jira, linear, airtable, trello, telegram, sendgrid, twilio].map((service) => [service.service, service])
)
