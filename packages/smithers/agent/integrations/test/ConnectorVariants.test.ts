import { describe, expect, it } from "vitest"
import { examples, operations } from "../src/connectors/Catalog.ts"
import type { Fields } from "../src/connectors/Contract.ts"

// Exercise the real request builders and decoders without dispatching provider calls.
const connector = (service: string) => {
  const index = operations.findIndex((op) => op.service === service)
  const op = operations[index]
  const sample = examples[index]
  if (!op || !sample) throw new Error(`Missing fixture for ${service}`)
  return {
    input: sample.input,
    request: op.request,
    reply: op.decode,
    decode: (body: unknown, input: Fields = sample.input) => op.decode({ status: sample.reply.status, body }, input)
  }
}

describe("payments, orders and files", () => {
  it("reads expanded and absent Stripe payment intents without losing refund amounts", () => {
    const { input, decode } = connector("stripe")
    const charge = { id: input.chargeId, amount: 200, amount_refunded: 50, currency: "usd", refunded: false }
    expect(decode(charge)).toStrictEqual({ ...charge, payment_intent: null })
    expect(decode({ ...charge, payment_intent: { id: "pi_1" } })).toStrictEqual({ ...charge, payment_intent: "pi_1" })
  })

  it("distinguishes a missing Shopify order from a failed query", () => {
    const { decode } = connector("shopify")
    const id = "gid://shopify/Order/730441"
    const data = { order: null }
    expect(decode({ data, errors: [] })).toStrictEqual({ found: false, id })
    expect(() => decode({ data, errors: [{ message: "denied" }] })).toThrow("Invalid field")
    expect(decode({ data: { order: { id, name: "#1" } } })).toMatchObject({
      found: true,
      displayFinancialStatus: null,
      displayFulfillmentStatus: null
    })
  })

  it("reports a missing Figma node as null", () => {
    const { request, decode } = connector("figma-trigger-beta")
    expect(request({ fileKey: "f", nodeId: "12:6" }).query).toStrictEqual({ ids: "12:6" })
    expect(decode({ name: "file", version: "1", lastModified: "2026-01-01", nodes: {} }).node).toBeNull()
  })

  it("leaves Slides case matching unspecified and treats an empty replacement receipt as zero", () => {
    const { request, decode } = connector("google-slides")
    const presentationId = "deck"
    expect(request({ presentationId, text: "old", replaceText: "new" }).body).toStrictEqual({
      requests: [{ replaceAllText: { containsText: { text: "old" }, replaceText: "new" } }]
    })
    expect(decode({ presentationId, replies: [{}] })).toStrictEqual({ presentationId, occurrencesChanged: 0 })
  })

  it("keeps Dropbox continuation separate from a fresh listing and preserves deleted entries", () => {
    const { request, decode } = connector("dropbox")
    expect(request({ path: "" }).body).toStrictEqual({ path: "" })
    expect(request({ cursor: "c" })).toMatchObject({ path: "/2/files/list_folder/continue", body: { cursor: "c" } })
    expect(() => request({ path: "", cursor: "c" })).toThrow("Invalid field")
    const entries = [{ ".tag": "deleted", name: "draft" }]
    expect(decode({ entries, cursor: "d", has_more: false })).toStrictEqual({
      entries: [{ type: "deleted", name: "draft" }],
      cursor: "d",
      hasMore: false
    })
  })
})

describe("documents and discussions", () => {
  it("reads an entire quoted sheet, excluding headers and blank rows, and accepts open-ended ranges", () => {
    const { request, decode } = connector("google-sheets")
    const input = { spreadsheetId: "s", sheetName: "O'Neil", keyColumn: "id" }
    const tab = "'O''Neil'"
    const range = (a1Range: string, values: Array<Array<string>>) => ({
      dataFilters: [{ a1Range }],
      valueRange: { values }
    })
    const data = range(tab, [["id"], [], ["42"]])
    const header = tab + "!1:1"
    expect(decode({ valueRanges: [range(header, [["id"]]), data] }, input)).toStrictEqual({
      columns: ["id"],
      rows: [{ rowNumber: 3, values: { id: "42" } }],
      count: 1
    })
    expect(() => decode({ valueRanges: [range(header, []), data] }, input)).toThrow("Invalid field")
    expect(request({ ...input, range: "B2:D" }).body).toMatchObject({
      dataFilters: [{ a1Range: tab + "!B1:D1" }, { a1Range: tab + "!B2:D" }]
    })
  })

  it("reads Gmail message identifiers without payloads and skips non-string labels", () => {
    const { decode } = connector("gmail")
    const message = { id: "m", threadId: "t" }
    expect(decode({ id: "t", messages: [{ ...message, labelIds: [null, "INBOX"] }] }).messages)
      .toStrictEqual([{ ...message, labelIds: ["INBOX"] }])
  })

  it("handles Slack replies with no text, page size or continuation", () => {
    const { request, decode } = connector("slack")
    expect(request({ channelId: "C81", ts: "1720000000.001200" }).query).not.toHaveProperty("limit")
    expect(decode({ ok: true, messages: [{ ts: "2", bot_id: "b" }] })).toStrictEqual({
      messages: [{ ts: "2", text: "", author: "b" }],
      hasMore: false,
      replyCount: 1
    })
  })

  it("keeps personal Drive requests unscoped and tolerates sparse file metadata", () => {
    const { request, decode } = connector("google-drive")
    const query = request({ folderId: "root", query: "draft" }).query
    expect(query).not.toHaveProperty("corpora")
    expect(query).not.toHaveProperty("driveId")
    expect(decode({ files: [{ id: "f" }] }).files).toStrictEqual([{ id: "f", name: "", mimeType: "" }])
  })

  it("omits unknown GitHub author, base and merge status instead of asserting false", () => {
    const { decode } = connector("github")
    expect(decode({ number: 42, title: "update", head: { sha: "abc" }, user: null }))
      .toStrictEqual({ number: 42, title: "update", headSha: "abc" })
  })
})

describe("scheduling and messaging", () => {
  it("keeps untitled Notion pages and rejects a missing continuation cursor", () => {
    const { decode } = connector("notion")
    const page = { object: "page", id: "a", url: "https://example.org/a" }
    const properties = { name: { type: "title", title: [{}] } }
    const results = [page, { ...page, id: "b", properties }]
    expect(decode({ results, has_more: true, next_cursor: "n" })).toStrictEqual({
      pages: [{ id: "a", url: page.url }, { id: "b", url: page.url }],
      hasMore: true,
      nextCursor: "n"
    })
    expect(() => decode({ results, has_more: true })).toThrow("Invalid field")
  })

  it("drops incomplete event times in a sparse calendar reply", () => {
    expect(connector("google-calendar").decode({ items: [{ id: "a", start: {}, end: {} }] }).events)
      .toStrictEqual([{ id: "a" }])
  })

  it("addresses Telegram by username without inventing a reply or topic", () => {
    const { request, decode } = connector("telegram")
    expect(request({ chatId: "@channel", text: "Hi" }).body).toStrictEqual({ chat_id: "@channel", text: "Hi" })
    expect(decode({ ok: true, result: { message_id: 1, date: 2, chat: { id: 3 } } })).toStrictEqual({
      messageId: 1,
      date: 2,
      chat: { id: 3 }
    })
  })

  it("uses mailbox-wide Outlook paging and rejects negative offsets", () => {
    const { request } = connector("microsoft-outlook")
    expect(request({ mailbox: "me", skip: 0 })).toMatchObject({
      path: "/v1.0/users/me/messages",
      query: { $skip: "0" }
    })
    expect(request({ mailbox: "me" }).query).toStrictEqual({})
    expect(() => request({ mailbox: "me", skip: -1 })).toThrow("Invalid field")
  })

  it("allows minimal Jira tasks but requires a parent on subtasks", () => {
    const { request } = connector("jira-software")
    const input = { projectKey: "WEB", summary: "Edit", issueType: "Task" }
    expect(request(input).body).toStrictEqual({
      fields: { project: { key: "WEB" }, summary: "Edit", issuetype: { name: "Task" } }
    })
    expect(() => request({ ...input, issueType: "Sub-task" })).toThrow("Invalid field")
  })
})

describe("collaboration", () => {
  it("reads a legacy Google Doc or a tree of tabs, including unstyled paragraphs", () => {
    const { request, decode } = connector("google-docs")
    const doc = { documentId: "d", title: "Notes" }
    const body = { content: [{ paragraph: { elements: [{}, { textRun: { content: "Hi" } }] } }] }
    expect(request({ documentId: "d" })).not.toHaveProperty("query")
    expect(decode({ ...doc, body }).tabs).toStrictEqual([{ paragraphs: [{ text: "Hi" }] }])
    const tab = (tabId: string) => ({ tabProperties: { tabId, title: tabId }, documentTab: { body } })
    expect(decode({ ...doc, tabs: [{ ...tab("a"), childTabs: [tab("b")] }] }).tabs)
      .toMatchObject([{ tabId: "a" }, { tabId: "b" }])
  })

  it("looks up HubSpot by contact ID without adding an email hint or paging token", () => {
    const { request, decode } = connector("hubspot")
    expect(request({ contactId: "512" }).query).toStrictEqual({ associations: "deals" })
    expect(decode({ id: "512", properties: {} })).toStrictEqual({ contactId: "512", properties: {}, dealIds: [] })
  })

  it("keeps omitted Airtable typecast and creation time out of the request and receipt", () => {
    const { input, request, decode } = connector("airtable")
    expect(request({ ...input, typecast: undefined }).body).toStrictEqual({ fields: input.fields })
    expect(decode({ id: input.recordId, fields: input.fields })).toStrictEqual({
      recordId: input.recordId,
      fields: input.fields
    })
  })

  it("finishes a Teams thread without a continuation or timestamps", () => {
    const { decode } = connector("microsoft-teams")
    const message = { id: "b", replyToId: "a", body: { content: "ok", contentType: "text" } }
    expect(decode({ value: [message] })).toStrictEqual({
      replies: [{ id: "b", replyToId: "a", content: "ok", contentType: "text" }]
    })
  })
})

describe("infrastructure and support", () => {
  it("requests the latest S3 object and preserves empty bytes without headers", () => {
    const { request, decode } = connector("aws-s3")
    expect(request({ bucket: "report-archive", key: "draft" })).not.toHaveProperty("query")
    const bytes = new Uint8Array()
    expect(decode(bytes)).toStrictEqual({ bytes, size: 0 })
  })

  it("keeps unfinished BigQuery reports distinct from completed empty reports", () => {
    const { request, decode } = connector("google-bigquery")
    expect(request({ projectId: "retail-east", reportDate: "2026-12-01" }).body).not.toHaveProperty(
      "maximumBytesBilled"
    )
    expect(decode({ jobComplete: false })).toStrictEqual({ jobComplete: false })
    expect(decode({ jobComplete: true })).toStrictEqual({ jobComplete: true, rows: [] })
  })

  it("omits an absent Datadog filter and applies Discord's default page size", () => {
    expect(connector("datadog").request({ page: 0 }).query).toStrictEqual({ page: "0" })
    expect(connector("discord").request({ channelId: "123" }).query).toStrictEqual({ limit: "50" })
  })

  it("keeps all PostgreSQL results without a limit, preserving large string IDs", () => {
    const { decode } = connector("postgres")
    const ids = ["9007199254740993", "9007199254740994"]
    const rows = ids.map((order_id) => ({ order_id, quantity: 1 }))
    expect(decode(rows, { account: "north", since: "2026-12-01" }))
      .toStrictEqual({ rows: ids.map((orderId) => ({ orderId, quantity: 1 })), count: 2 })
  })

  it("decodes SharePoint UTF-8 filenames without losing bytes on malformed metadata", () => {
    const { decode, reply, input } = connector("microsoft-sharepoint")
    const bytes = new Uint8Array([42])
    const file = (name: string) =>
      reply(
        { status: 200, body: bytes, headers: { "content-disposition": "attachment; filename*=UTF-8''" + name } },
        input
      )
    const base = { bytes, size: 1, itemId: input.itemId }
    expect(decode(bytes)).toStrictEqual(base)
    expect(file("caf%C3%A9.pdf")).toStrictEqual({ ...base, name: "café.pdf" })
    expect(file("bad%FF.pdf")).toStrictEqual(base)
  })

  it("returns a null Zendesk subject when omitted", () => {
    const { input, decode } = connector("zendesk")
    expect(decode({ ticket: { id: input.id, status: "open", tags: [] } })).toMatchObject({
      subject: null,
      assigneeId: null,
      groupId: null
    })
  })
})

describe("project receipts", () => {
  it("keeps an unassigned Asana task without a workspace", () => {
    expect(connector("asana").decode({ data: { gid: "12", name: "Check", assignee: null } })).toStrictEqual({
      id: "12",
      name: "Check"
    })
  })

  it("requires a date for ClickUp time flags and honors the returned precision", () => {
    const { request, decode } = connector("clickup")
    const input = { listId: 840, name: "Review" }
    expect(request(input).body).toStrictEqual({ name: "Review" })
    expect(() => request({ ...input, dueDateTime: true })).toThrow("Invalid field")
    expect(request({ ...input, dueDate: 123, dueDateTime: true }).body).toMatchObject({
      due_date: 123,
      due_date_time: true
    })
    const task = { id: "c", name: "Review", list: { id: "840" } }
    expect(decode(task)).toStrictEqual({ ...input, id: "c", assignees: [] })
    expect(decode({ ...task, due_date: "123", due_date_time: true })).toMatchObject({ dueDate: 123, dueDateTime: true })
  })

  it("does not invent a Trello position", () => {
    const { input, decode } = connector("trello")
    expect(decode({ id: input.cardId, idList: input.listId })).toStrictEqual({ id: input.cardId, listId: input.listId })
  })

  it("reads a rendered Confluence page only at the requested version", () => {
    const { decode } = connector("confluence")
    const input = { pageId: "3091", bodyFormat: "view", version: 3 }
    const page = { id: "3091", title: "Notes", version: { number: 3 }, body: { view: { value: "hello" } } }
    expect(decode(page, input)).toMatchObject({ body: "hello", format: "view", readable: true })
    expect(() => decode(page, { ...input, version: 2 })).toThrow("Invalid field")
  })

  it("does not treat malformed GitLab pagination headers as a cursor", () => {
    const { input, reply } = connector("gitlab")
    const headers = JSON.parse("{\"x-next-page\":false}")
    expect(reply({ status: 200, body: [], headers }, input)).toStrictEqual({ pipelines: [] })
  })
})

describe("publishing and reporting", () => {
  it("distinguishes SendGrid rejection from acceptance without a message ID", () => {
    const { input, reply } = connector("sendgrid")
    expect(reply({ status: 400, body: { errors: [{ message: "bad recipient" }] } }, input)).toStrictEqual({
      status: "rejected",
      errors: ["bad recipient"]
    })
    expect(reply({ status: 202, body: null }, input)).toStrictEqual({ status: "accepted" })
  })

  it("requests WordPress drafts only and marks unexpected post status uncertain", () => {
    const { input, request, decode } = connector("wordpress")
    expect(request({ ...input, status: "draft" }).body).toMatchObject({ status: "draft" })
    expect(() => request({ ...input, status: "publish" })).toThrow("Invalid field")
    expect(decode({ id: 2, status: "pending" })).toStrictEqual({ id: 2, status: "pending", outcome: "uncertain" })
  })

  it("makes the default LinkedIn visibility explicit in the request", () => {
    const { input, request } = connector("linkedin")
    expect(request({ author: input.author, commentary: "Hi" }).body).toMatchObject({ visibility: "PUBLIC" })
  })

  it("keeps Analytics zero values distinct from missing cells and counts returned rows", () => {
    const { input, request, decode } = connector("google-analytics")
    expect(request({ ...input, dimensions: undefined }).body).not.toHaveProperty("dimensions")
    const metricHeaders = [{ name: "views" }, { name: "clicks" }]
    expect(decode({ metricHeaders })).toMatchObject({ rowCount: 0, rows: [] })
    const rows = [{ metricValues: [{ value: "0" }] }, {}]
    expect(decode({ metricHeaders, rows })).toMatchObject({
      rowCount: 2,
      rows: [{ metrics: { views: "0", clicks: null } }, { metrics: { views: null, clicks: null } }]
    })
  })
})
