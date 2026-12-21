/**
 * Connector operations for PostgreSQL, Supabase, Discord, SharePoint and Zendesk.
 *
 * @since 1.0.0
 */

import { check, type Example, type Fields, int, list, obj, type Operation, type Request, seg, str } from "./Contract.ts"

const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/

const positive = (value: unknown): number => {
  const n = int(value)
  check(n > 0)
  return n
}

const snowflake = (value: unknown): string => {
  const id = str(value)
  check(/^\d{1,20}$/.test(id))
  return id
}

const nullableInt = (value: unknown): number | null => value === null || value === undefined ? null : int(value)

const reportParams = (input: Fields) => {
  const account = str(input.account)
  const since = str(input.since)
  check(DATE.test(since))
  return input.limit === undefined ? { account, since } : { account, since, limit: positive(input.limit) }
}

const pageSize = (value: unknown): number => {
  const limit = value === undefined ? 50 : int(value)
  check(limit >= 1 && limit <= 100)
  return limit
}

const fileName = (value: string | undefined): string | undefined => {
  const star = value?.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
  if (star !== undefined) {
    try {
      return decodeURIComponent(star.trim())
    } catch {
      return undefined
    }
  }
  return value?.match(/filename="?([^";]+)"?/i)?.[1]?.trim()
}

/**
 * Run a report, read customers and messages, download a file, or retrieve a ticket.
 *
 * @since 1.0.0
 * @category operations
 */
export const operations: ReadonlyArray<Operation> = [
  // Input: account (text), since (ISO date or date-time), limit? (positive integer).
  // Output: rows [{ orderId (text, never a number), quantity (integer), createdAt? }], count.
  // The host-bound openOrders report owns the SQL and its sort (timestamp, then id).
  {
    service: "postgres",
    name: "runReport",
    kind: "read",
    request: (input) => ({ method: "REPORT", path: "/openOrders", body: reportParams(input) }),
    decode: (reply, input) => {
      const params = reportParams(input)
      const body = reply.body
      const all = list(Array.isArray(body) ? body : obj(body).rows)
      const rows = all.slice(0, "limit" in params ? params.limit : all.length).map((entry) => {
        const row = obj(entry)
        const createdAt = row.created_at
        return {
          orderId: str(row.order_id),
          quantity: int(row.quantity),
          ...(typeof createdAt === "string" ? { createdAt } : {})
        }
      })
      return { rows, count: rows.length }
    }
  },
  // Input: id (positive integer customer id).
  // Output: customers (zero or one visible row, table-defined fields, id matches the request).
  // An empty list means "not visible", never "does not exist".
  {
    service: "supabase",
    name: "getCustomer",
    kind: "read",
    request: (input) => ({
      method: "GET",
      path: "/rest/v1/customers",
      query: { id: `eq.${positive(input.id)}`, select: "*", limit: "1" }
    }),
    decode: (reply, input) => {
      const id = positive(input.id)
      const customers = list(reply.body).map((entry) => {
        const row = obj(entry)
        check(row.id === id)
        return row
      })
      return { customers }
    }
  },
  // Input: channelId (snowflake text), limit? (integer 1-100, default 50), before? (message snowflake).
  // Output: messages [{ id, channelId, authorId, authorName, timestamp, content, textVisible }], partial.
  // partial is true when any message text is blank, which may mean missing message-content access.
  {
    service: "discord",
    name: "listMessages",
    kind: "read",
    request: (input): Request => {
      const channel = seg(snowflake(input.channelId))
      const limit = String(pageSize(input.limit))
      return {
        method: "GET",
        path: `/api/v10/channels/${channel}/messages`,
        query: input.before === undefined ? { limit } : { limit, before: snowflake(input.before) }
      }
    },
    decode: (reply, input) => {
      const channelId = snowflake(input.channelId)
      const messages = list(reply.body).map((entry) => {
        const message = obj(entry)
        const author = obj(message.author)
        const content = message.content
        check(typeof content === "string" && message.channel_id === channelId)
        return {
          id: str(message.id),
          channelId,
          authorId: str(author.id),
          authorName: str(author.username),
          timestamp: str(message.timestamp),
          content,
          textVisible: content.trim().length > 0
        }
      })
      return { messages, partial: messages.some((message) => !message.textVisible) }
    }
  },
  // Input: driveId (library drive id), itemId (file id).
  // Output: itemId, bytes (Uint8Array), size, mediaType?, name?.
  // The trusted file host follows the redirect, and no download link is returned.
  {
    service: "microsoft-sharepoint",
    name: "downloadFile",
    kind: "read",
    request: (input) => ({
      method: "GET",
      path: `/v1.0/drives/${seg(input.driveId)}/items/${seg(input.itemId)}/content`,
      bytes: true
    }),
    decode: (reply, input) => {
      const bytes = reply.body
      check(bytes instanceof Uint8Array)
      const headers = reply.headers ?? {}
      const mediaType = headers["content-type"]?.split(";")[0]?.trim()
      const name = fileName(headers["content-disposition"])
      return {
        itemId: str(input.itemId),
        bytes,
        size: bytes.byteLength,
        ...(mediaType ? { mediaType } : {}),
        ...(name ? { name } : {})
      }
    }
  },
  // Input: id (positive integer ticket id).
  // Output: id, subject (text or null), status, tags (full current set), assigneeId and groupId (integer or null).
  {
    service: "zendesk",
    name: "getTicket",
    kind: "read",
    request: (input) => ({ method: "GET", path: `/api/v2/tickets/${positive(input.id)}` }),
    decode: (reply, input) => {
      const ticket = obj(obj(reply.body).ticket)
      const id = int(ticket.id)
      check(id === positive(input.id))
      const subject = ticket.subject ?? null
      check(subject === null || typeof subject === "string")
      return {
        id,
        subject,
        status: str(ticket.status),
        tags: list(ticket.tags).map((tag) => str(tag)),
        assigneeId: nullableInt(ticket.assignee_id),
        groupId: nullableInt(ticket.group_id)
      }
    }
  }
]

/**
 * Offline requests and replies paired by index with this module’s operations.
 *
 * @since 1.0.0
 * @category examples
 */
export const examples: ReadonlyArray<Example> = [
  {
    input: { account: "north", since: "2026-12-01", limit: 1 },
    request: {
      method: "REPORT",
      path: "/openOrders",
      body: { account: "north", since: "2026-12-01", limit: 1 }
    },
    reply: {
      status: 200,
      body: {
        rows: [{ order_id: "90071992547409931", quantity: 2, created_at: "2026-12-03T09:15:00Z" }]
      }
    },
    expected: {
      rows: [{ orderId: "90071992547409931", quantity: 2, createdAt: "2026-12-03T09:15:00Z" }],
      count: 1
    }
  },
  {
    input: { id: 42 },
    request: {
      method: "GET",
      path: "/rest/v1/customers",
      query: { id: "eq.42", select: "*", limit: "1" }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8", "content-range": "0-0/*" },
      body: [{ id: 42, name: "Arbor", active: true }]
    },
    expected: { customers: [{ id: 42, name: "Arbor", active: true }] }
  },
  {
    input: { channelId: "123456789012345678", limit: 3 },
    request: {
      method: "GET",
      path: "/api/v10/channels/123456789012345678/messages",
      query: { limit: "3" }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: [
        {
          id: "223456789012345703",
          channel_id: "123456789012345678",
          author: { id: "323456789012345601", username: "mods" },
          timestamp: "2026-12-18T14:07:11.000000+00:00",
          content: ""
        },
        {
          id: "223456789012345702",
          channel_id: "123456789012345678",
          author: { id: "323456789012345602", username: "rowan" },
          timestamp: "2026-12-18T14:05:40.000000+00:00",
          content: "Friday, after the final checks."
        },
        {
          id: "223456789012345701",
          channel_id: "123456789012345678",
          author: { id: "323456789012345603", username: "juniper" },
          timestamp: "2026-12-18T14:03:02.000000+00:00",
          content: "When is the release?"
        }
      ]
    },
    expected: {
      messages: [
        {
          id: "223456789012345703",
          channelId: "123456789012345678",
          authorId: "323456789012345601",
          authorName: "mods",
          timestamp: "2026-12-18T14:07:11.000000+00:00",
          content: "",
          textVisible: false
        },
        {
          id: "223456789012345702",
          channelId: "123456789012345678",
          authorId: "323456789012345602",
          authorName: "rowan",
          timestamp: "2026-12-18T14:05:40.000000+00:00",
          content: "Friday, after the final checks.",
          textVisible: true
        },
        {
          id: "223456789012345701",
          channelId: "123456789012345678",
          authorId: "323456789012345603",
          authorName: "juniper",
          timestamp: "2026-12-18T14:03:02.000000+00:00",
          content: "When is the release?",
          textVisible: true
        }
      ],
      partial: true
    }
  },
  {
    input: { driveId: "L7", itemId: "I58" },
    request: { method: "GET", path: "/v1.0/drives/L7/items/I58/content", bytes: true },
    reply: {
      status: 200,
      headers: {
        "content-type": "application/pdf",
        "content-disposition": "attachment; filename=\"Q4-forecast.pdf\""
      },
      body: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 10, 37, 37, 69, 79, 70])
    },
    expected: {
      itemId: "I58",
      bytes: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 10, 37, 37, 69, 79, 70]),
      size: 14,
      mediaType: "application/pdf",
      name: "Q4-forecast.pdf"
    }
  },
  {
    input: { id: 741 },
    request: { method: "GET", path: "/api/v2/tickets/741" },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        ticket: {
          id: 741,
          subject: "Renewal invoice question",
          status: "open",
          tags: ["renewal", "vip"],
          assignee_id: null,
          group_id: 12,
          updated_at: "2026-12-18T16:20:00Z"
        }
      }
    },
    expected: {
      id: 741,
      subject: "Renewal invoice question",
      status: "open",
      tags: ["renewal", "vip"],
      assigneeId: null,
      groupId: 12
    }
  }
]
