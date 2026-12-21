/**
 * Connector operations for Notion, Google Calendar, Telegram, Outlook and Jira.
 *
 * @since 1.0.0
 */

import { check, int, list, obj, opt, seg, str } from "./Contract.ts"
import type { Example, Fields, Operation } from "./Contract.ts"

const defined = <T>(source: Readonly<Record<string, T | undefined>>): Record<string, T> => {
  const out: Record<string, T> = {}
  for (const [key, value] of Object.entries(source)) if (value !== undefined) out[key] = value
  return out
}
const maybe = (value: unknown): Fields | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? obj(value) : undefined
const txt = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)
const numOpt = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined)
const pos = (value: unknown): number => {
  const n = int(value)
  check(n > 0)
  return n
}
const optPos = (value: unknown): number | undefined => (value === undefined ? undefined : pos(value))
const stamp = (value: unknown): string => {
  const s = str(value)
  check(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(s) && Number.isFinite(Date.parse(s)))
  return s
}
const when = (value: unknown): Fields | undefined => {
  const o = maybe(value)
  if (o === undefined) return undefined
  if (typeof o.dateTime === "string") return { dateTime: o.dateTime }
  return typeof o.date === "string" ? { date: o.date } : undefined
}
const pageTitle = (page: Fields): string | undefined => {
  for (const value of Object.values(maybe(page.properties) ?? {})) {
    const prop = maybe(value)
    if (prop?.type === "title" && Array.isArray(prop.title)) {
      const title = list(prop.title).map((part: unknown) => txt(maybe(part)?.plain_text) ?? "").join("")
      return title.length > 0 ? title : undefined
    }
  }
  return undefined
}

/**
 * Search pages, list events or messages, send a message, or create a Jira issue.
 *
 * @since 1.0.0
 * @category operations
 */
export const operations: ReadonlyArray<Operation> = [
  // notion searchPages — in: query (title text), cursor?
  // out: pages[{ id, url, title?, lastEditedTime? }], hasMore, nextCursor?
  {
    service: "notion",
    name: "searchPages",
    kind: "read",
    request: (input) => ({
      method: "POST",
      path: "/v1/search",
      body: defined<unknown>({
        query: str(input.query),
        filter: { property: "object", value: "page" },
        start_cursor: opt(input.cursor)
      }),
      encoding: "json"
    }),
    decode: (reply) => {
      const body = obj(reply.body)
      const pages = list(body.results)
        .map(obj)
        .filter((page) => page.object === "page")
        .map((page) =>
          defined<unknown>({
            id: str(page.id),
            url: str(page.url),
            title: pageTitle(page),
            lastEditedTime: txt(page.last_edited_time)
          })
        )
      const hasMore = body.has_more === true
      const nextCursor = txt(body.next_cursor)
      check(!hasMore || nextCursor !== undefined)
      return defined<unknown>({ pages, hasMore, nextCursor })
    }
  },
  // google-calendar listEvents — in: calendarId, timeMin, timeMax (RFC 3339 with offset, overlap window),
  // expandRecurring? (boolean), pageToken?
  // out: events[{ id, status?, title?, start?, end?, recurringEventId?, originalStart?, htmlLink? }], nextPageToken?
  // start/end/originalStart are { dateTime } for timed events or { date } for all-day events
  {
    service: "google-calendar",
    name: "listEvents",
    kind: "read",
    request: (input) => {
      const calendar = seg(input.calendarId)
      const timeMin = stamp(input.timeMin)
      const timeMax = stamp(input.timeMax)
      check(Date.parse(timeMin) < Date.parse(timeMax))
      const expand = input.expandRecurring
      check(expand === undefined || typeof expand === "boolean")
      return {
        method: "GET",
        path: `/calendar/v3/calendars/${calendar}/events`,
        query: defined({
          timeMin,
          timeMax,
          singleEvents: expand === true ? "true" : undefined,
          pageToken: opt(input.pageToken)
        })
      }
    },
    decode: (reply) => {
      const body = obj(reply.body)
      const events = list(body.items)
        .map(obj)
        .map((event) =>
          defined<unknown>({
            id: str(event.id),
            status: txt(event.status),
            title: txt(event.summary),
            start: when(event.start),
            end: when(event.end),
            recurringEventId: txt(event.recurringEventId),
            originalStart: when(event.originalStartTime),
            htmlLink: txt(event.htmlLink)
          })
        )
      return defined<unknown>({ events, nextPageToken: txt(body.nextPageToken) })
    }
  },
  // telegram sendMessage — in: chatId (integer or @handle), text (max 4096 chars),
  // replyToMessageId? (positive integer), topicId? (positive integer forum topic)
  // out: messageId, date (unix seconds), chat { id, type?, title?, username? }, text?, topicId?, replyToMessageId?
  {
    service: "telegram",
    name: "sendMessage",
    kind: "write",
    request: (input) => {
      const chat = input.chatId
      check(
        typeof chat === "number"
          ? Number.isSafeInteger(chat) && chat !== 0
          : typeof chat === "string" && /^@\w+$/.test(chat)
      )
      const message = str(input.text)
      check(Array.from(message).length <= 4096)
      const replyTo = optPos(input.replyToMessageId)
      return {
        method: "POST",
        path: "/sendMessage",
        body: defined<unknown>({
          chat_id: chat,
          text: message,
          message_thread_id: optPos(input.topicId),
          reply_parameters: replyTo === undefined ? undefined : { message_id: replyTo }
        }),
        encoding: "json"
      }
    },
    decode: (reply) => {
      const body = obj(reply.body)
      check(body.ok === true)
      const message = obj(body.result)
      const chat = obj(message.chat)
      return defined<unknown>({
        messageId: int(message.message_id),
        date: int(message.date),
        chat: defined<unknown>({
          id: int(chat.id),
          type: txt(chat.type),
          title: txt(chat.title),
          username: txt(chat.username)
        }),
        text: txt(message.text),
        topicId: numOpt(message.message_thread_id),
        replyToMessageId: numOpt(maybe(message.reply_to_message)?.message_id)
      })
    }
  },
  // microsoft-outlook listMessages — in: mailbox (user id or address), folder? (id or well-known name),
  // pageSize? (1-1000), fields? (property names), conversationId?, skip? (non-negative integer)
  // out: messages[{ id, conversationId?, subject?, receivedAt?, from? }], nextLink?
  {
    service: "microsoft-outlook",
    name: "listMessages",
    kind: "read",
    request: (input) => {
      const mailbox = seg(input.mailbox)
      const folder = input.folder === undefined ? "" : `/mailFolders/${seg(input.folder)}`
      const pageSize = optPos(input.pageSize)
      check(pageSize === undefined || pageSize <= 1000)
      const fields = input.fields === undefined
        ? undefined
        : list(input.fields).map((field) => {
          const name = str(field)
          check(/^[A-Za-z]\w*$/.test(name))
          return name
        })
      check(fields === undefined || fields.length > 0)
      const conversation = opt(input.conversationId)
      const skip = input.skip === undefined ? undefined : int(input.skip)
      check(skip === undefined || skip >= 0)
      return {
        method: "GET",
        path: `/v1.0/users/${mailbox}${folder}/messages`,
        query: defined({
          $top: pageSize === undefined ? undefined : String(pageSize),
          $select: fields?.join(","),
          $filter: conversation === undefined ? undefined : `conversationId eq '${conversation.replace(/'/g, "''")}'`,
          $skip: skip === undefined ? undefined : String(skip)
        })
      }
    },
    decode: (reply) => {
      const body = obj(reply.body)
      const messages = list(body.value)
        .map(obj)
        .map((message) =>
          defined<unknown>({
            id: str(message.id),
            conversationId: txt(message.conversationId),
            subject: txt(message.subject),
            receivedAt: txt(message.receivedDateTime),
            from: txt(maybe(maybe(message.from)?.emailAddress)?.address)
          })
        )
      return defined<unknown>({ messages, nextLink: txt(body["@odata.nextLink"]) })
    }
  },
  // jira-software createIssue — in: projectKey, issueType (name), summary, description? (plain text),
  // labels? (strings without whitespace), assigneeId? (account id), parentKey? (required for sub-tasks)
  // out: id, key, url
  {
    service: "jira-software",
    name: "createIssue",
    kind: "write",
    request: (input) => {
      const issueType = str(input.issueType)
      const parent = opt(input.parentKey)
      check(parent !== undefined || !/^sub-?task$/i.test(issueType.trim()))
      const description = opt(input.description)
      const labels = input.labels === undefined
        ? undefined
        : list(input.labels).map((label) => {
          const name = str(label)
          check(!/\s/.test(name))
          return name
        })
      const assignee = opt(input.assigneeId)
      return {
        method: "POST",
        path: "/rest/api/3/issue",
        body: {
          fields: defined<unknown>({
            project: { key: str(input.projectKey) },
            issuetype: { name: issueType },
            summary: str(input.summary),
            description: description === undefined
              ? undefined
              : {
                type: "doc",
                version: 1,
                content: description
                  .split(/\r?\n/)
                  .filter((line) => line.trim().length > 0)
                  .map((line) => ({ type: "paragraph", content: [{ type: "text", text: line }] }))
              },
            labels,
            assignee: assignee === undefined ? undefined : { accountId: assignee },
            parent: parent === undefined ? undefined : { key: parent }
          })
        },
        encoding: "json"
      }
    },
    decode: (reply) => {
      const body = obj(reply.body)
      return { id: str(body.id), key: str(body.key), url: str(body.self) }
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
    input: { query: "Launch plan" },
    request: {
      method: "POST",
      path: "/v1/search",
      body: { query: "Launch plan", filter: { property: "object", value: "page" } },
      encoding: "json"
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        object: "list",
        results: [
          {
            object: "page",
            id: "59833787-2cf9-4fdf-8782-e53db20768a5",
            created_time: "2026-11-30T10:12:00.000Z",
            last_edited_time: "2026-12-17T18:04:00.000Z",
            archived: false,
            url: "https://www.notion.so/Launch-plan-598337872cf94fdf8782e53db20768a5",
            properties: {
              Status: { id: "%5DqT%3A", type: "status", status: { id: "a1", name: "Draft", color: "gray" } },
              Name: {
                id: "title",
                type: "title",
                title: [{
                  type: "text",
                  text: { content: "Launch plan", link: null },
                  plain_text: "Launch plan",
                  href: null
                }]
              }
            }
          },
          {
            object: "page",
            id: "c02fc1d3-db8b-45c5-a222-27595b15aea7",
            created_time: "2026-12-02T08:30:00.000Z",
            last_edited_time: "2026-12-18T09:41:00.000Z",
            archived: false,
            url: "https://www.notion.so/Launch-plan-c02fc1d3db8b45c5a22227595b15aea7",
            properties: {
              Status: { id: "%5DqT%3A", type: "status", status: { id: "a1", name: "Draft", color: "gray" } },
              Name: {
                id: "title",
                type: "title",
                title: [
                  { type: "text", text: { content: "Launch ", link: null }, plain_text: "Launch ", href: null },
                  { type: "text", text: { content: "plan", link: null }, plain_text: "plan", href: null }
                ]
              }
            }
          }
        ],
        next_cursor: null,
        has_more: false,
        type: "page_or_database",
        page_or_database: {}
      }
    },
    expected: {
      pages: [
        {
          id: "59833787-2cf9-4fdf-8782-e53db20768a5",
          url: "https://www.notion.so/Launch-plan-598337872cf94fdf8782e53db20768a5",
          title: "Launch plan",
          lastEditedTime: "2026-12-17T18:04:00.000Z"
        },
        {
          id: "c02fc1d3-db8b-45c5-a222-27595b15aea7",
          url: "https://www.notion.so/Launch-plan-c02fc1d3db8b45c5a22227595b15aea7",
          title: "Launch plan",
          lastEditedTime: "2026-12-18T09:41:00.000Z"
        }
      ],
      hasMore: false
    }
  },
  {
    input: {
      calendarId: "primary",
      timeMin: "2026-12-18T09:00:00-08:00",
      timeMax: "2026-12-18T10:00:00-08:00",
      expandRecurring: true
    },
    request: {
      method: "GET",
      path: "/calendar/v3/calendars/primary/events",
      query: {
        timeMin: "2026-12-18T09:00:00-08:00",
        timeMax: "2026-12-18T10:00:00-08:00",
        singleEvents: "true"
      }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=UTF-8" },
      body: {
        kind: "calendar#events",
        summary: "Work",
        timeZone: "America/Los_Angeles",
        items: [
          {
            kind: "calendar#event",
            id: "4d2k9s1p0q_20261218T165000Z",
            status: "confirmed",
            htmlLink: "https://www.google.com/calendar/event?eid=NGQyazlzMXAwcQ",
            summary: "Design sync",
            start: { dateTime: "2026-12-18T08:50:00-08:00", timeZone: "America/Los_Angeles" },
            end: { dateTime: "2026-12-18T09:15:00-08:00", timeZone: "America/Los_Angeles" },
            recurringEventId: "4d2k9s1p0q",
            originalStartTime: { dateTime: "2026-12-18T08:50:00-08:00", timeZone: "America/Los_Angeles" }
          },
          {
            kind: "calendar#event",
            id: "7hq2m5v8c3",
            status: "confirmed",
            summary: "Office closed",
            start: { date: "2026-12-18" },
            end: { date: "2026-12-19" }
          }
        ]
      }
    },
    expected: {
      events: [
        {
          id: "4d2k9s1p0q_20261218T165000Z",
          status: "confirmed",
          title: "Design sync",
          start: { dateTime: "2026-12-18T08:50:00-08:00" },
          end: { dateTime: "2026-12-18T09:15:00-08:00" },
          recurringEventId: "4d2k9s1p0q",
          originalStart: { dateTime: "2026-12-18T08:50:00-08:00" },
          htmlLink: "https://www.google.com/calendar/event?eid=NGQyazlzMXAwcQ"
        },
        {
          id: "7hq2m5v8c3",
          status: "confirmed",
          title: "Office closed",
          start: { date: "2026-12-18" },
          end: { date: "2026-12-19" }
        }
      ]
    }
  },
  {
    input: { chatId: -1001234567890, text: "Your order is ready", replyToMessageId: 17, topicId: 8 },
    request: {
      method: "POST",
      path: "/sendMessage",
      body: {
        chat_id: -1001234567890,
        text: "Your order is ready",
        message_thread_id: 8,
        reply_parameters: { message_id: 17 }
      },
      encoding: "json"
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: {
        ok: true,
        result: {
          message_id: 18,
          message_thread_id: 8,
          from: { id: 7000000001, is_bot: true, first_name: "Orders", username: "orders_desk_bot" },
          chat: { id: -1001234567890, title: "Order desk", type: "supergroup", is_forum: true },
          date: 1797613200,
          reply_to_message: {
            message_id: 17,
            message_thread_id: 8,
            from: { id: 520011, is_bot: false, first_name: "Mina" },
            chat: { id: -1001234567890, title: "Order desk", type: "supergroup", is_forum: true },
            date: 1797613140,
            text: "Is my order ready?",
            is_topic_message: true
          },
          text: "Your order is ready",
          is_topic_message: true
        }
      }
    },
    expected: {
      messageId: 18,
      date: 1797613200,
      chat: { id: -1001234567890, type: "supergroup", title: "Order desk" },
      text: "Your order is ready",
      topicId: 8,
      replyToMessageId: 17
    }
  },
  {
    input: {
      mailbox: "ana@contoso.com",
      folder: "Inbox",
      pageSize: 2,
      fields: ["id", "conversationId", "subject", "receivedDateTime"],
      conversationId: "c17"
    },
    request: {
      method: "GET",
      path: "/v1.0/users/ana%40contoso.com/mailFolders/Inbox/messages",
      query: {
        $top: "2",
        $select: "id,conversationId,subject,receivedDateTime",
        $filter: "conversationId eq 'c17'"
      }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; odata.metadata=minimal" },
      body: {
        "@odata.context":
          "https://graph.microsoft.com/v1.0/$metadata#users('ana%40contoso.com')/mailFolders('Inbox')/messages(id,conversationId,subject,receivedDateTime)",
        value: [
          {
            "@odata.etag": "W/\"CQAAABYAAAC4ofQHEIqCSbQPot83AFcbAAAnjjuZ\"",
            id: "AAMkAGI1AAAoZCfHAAA=",
            conversationId: "c17",
            subject: "Renewal",
            receivedDateTime: "2026-12-18T16:42:10Z"
          },
          {
            "@odata.etag": "W/\"CQAAABYAAAC4ofQHEIqCSbQPot83AFcbAAAnjjuY\"",
            id: "AAMkAGI1AAAoZCfGAAA=",
            conversationId: "c17",
            subject: "Renewal",
            receivedDateTime: "2026-12-17T11:05:44Z"
          }
        ],
        "@odata.nextLink":
          "https://graph.microsoft.com/v1.0/users/ana%40contoso.com/mailFolders/Inbox/messages?%24top=2&%24select=id%2cconversationId%2csubject%2creceivedDateTime&%24filter=conversationId+eq+%27c17%27&%24skip=2"
      }
    },
    expected: {
      messages: [
        {
          id: "AAMkAGI1AAAoZCfHAAA=",
          conversationId: "c17",
          subject: "Renewal",
          receivedAt: "2026-12-18T16:42:10Z"
        },
        {
          id: "AAMkAGI1AAAoZCfGAAA=",
          conversationId: "c17",
          subject: "Renewal",
          receivedAt: "2026-12-17T11:05:44Z"
        }
      ],
      nextLink:
        "https://graph.microsoft.com/v1.0/users/ana%40contoso.com/mailFolders/Inbox/messages?%24top=2&%24select=id%2cconversationId%2csubject%2creceivedDateTime&%24filter=conversationId+eq+%27c17%27&%24skip=2"
    }
  },
  {
    input: {
      projectKey: "WEB",
      issueType: "Sub-task",
      summary: "Add checkout labels",
      description: "Label each checkout step.\nCover guest checkout.",
      labels: ["checkout", "ux"],
      assigneeId: "5b10ac8d82e05b22cc7d4ef5",
      parentKey: "WEB-72"
    },
    request: {
      method: "POST",
      path: "/rest/api/3/issue",
      body: {
        fields: {
          project: { key: "WEB" },
          issuetype: { name: "Sub-task" },
          summary: "Add checkout labels",
          description: {
            type: "doc",
            version: 1,
            content: [
              { type: "paragraph", content: [{ type: "text", text: "Label each checkout step." }] },
              { type: "paragraph", content: [{ type: "text", text: "Cover guest checkout." }] }
            ]
          },
          labels: ["checkout", "ux"],
          assignee: { accountId: "5b10ac8d82e05b22cc7d4ef5" },
          parent: { key: "WEB-72" }
        }
      },
      encoding: "json"
    },
    reply: {
      status: 201,
      headers: { "content-type": "application/json;charset=UTF-8" },
      body: { id: "10073", key: "WEB-73", self: "https://acme.atlassian.net/rest/api/3/issue/10073" }
    },
    expected: { id: "10073", key: "WEB-73", url: "https://acme.atlassian.net/rest/api/3/issue/10073" }
  }
]
