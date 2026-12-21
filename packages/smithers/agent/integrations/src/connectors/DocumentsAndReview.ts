/**
 * Connector operations for Google Sheets, Gmail, Slack, Google Drive and GitHub.
 *
 * @since 1.0.0
 */

import { check, int, list, obj, opt, seg, str } from "./Contract.ts"
import type { Example, Fields, Operation } from "./Contract.ts"

const text = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined)
const flag = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined)
const arr = (v: unknown): ReadonlyArray<unknown> => (Array.isArray(v) ? v : [])
const cell = (v: unknown): string =>
  typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : ""

/** Builds a record from entries, dropping undefined values so no optional key is ever undefined. */
const pick = <T>(entries: ReadonlyArray<readonly [string, T | undefined]>): Readonly<Record<string, T>> => {
  const out: Array<[string, T]> = []
  for (const [k, v] of entries) if (v !== undefined) out.push([k, v])
  return Object.fromEntries(out)
}

/** Resolves the header and data A1 ranges, always pinned to the selected tab. */
const a1 = (input: Fields): { readonly header: string; readonly data: string; readonly first: number } => {
  const tab = str(input.sheetName)
  const quoted = `'${tab.replace(/'/g, "''")}'`
  const range = opt(input.range)
  if (range === undefined) return { header: `${quoted}!1:1`, data: quoted, first: 1 }
  const bang = range.lastIndexOf("!")
  const prefix = range.slice(0, Math.max(bang, 0))
  check(bang < 0 || prefix === tab || prefix === quoted)
  const m = /^([A-Z]{1,3})([1-9]\d{0,6}):([A-Z]{1,3})(\d{0,7})$/.exec(range.slice(bang + 1))
  check(m)
  const from = str(m[1])
  const row = str(m[2])
  const to = str(m[3])
  return { header: `${quoted}!${from}1:${to}1`, data: `${quoted}!${from}${row}:${to}${m[4] ?? ""}`, first: Number(row) }
}

/**
 * Read sheet rows, email threads, discussion replies and pull requests, or search files.
 *
 * @since 1.0.0
 * @category operations
 */
export const operations: ReadonlyArray<Operation> = [
  // google-sheets readRows
  // in: spreadsheetId, sheetName, keyColumn (header name); optional range ("A2:D50" or "Tab!A2:D50", same tab only), keyValue
  // out: columns (unique header names), rows [{ rowNumber, values }] (ALL key matches, or all non-empty rows without keyValue), count
  {
    service: "google-sheets",
    name: "readRows",
    kind: "read",
    request: (input) => {
      str(input.keyColumn)
      opt(input.keyValue)
      const r = a1(input)
      return {
        method: "POST",
        path: `/v4/spreadsheets/${seg(input.spreadsheetId)}/values:batchGetByDataFilter`,
        body: {
          dataFilters: [{ a1Range: r.header }, { a1Range: r.data }],
          majorDimension: "ROWS",
          valueRenderOption: "FORMATTED_VALUE"
        },
        encoding: "json"
      }
    },
    decode: (reply, input) => {
      const r = a1(input)
      const key = str(input.keyColumn)
      const want = opt(input.keyValue)
      const found = list(obj(reply.body).valueRanges).map(obj)
      const values = (range: string): ReadonlyArray<ReadonlyArray<unknown>> => {
        const hit = found.find((v) => arr(v.dataFilters).some((f) => obj(f).a1Range === range))
        check(hit)
        return arr(obj(hit.valueRange).values).map(list)
      }
      const columns = (values(r.header)[0] ?? []).map(cell)
      check(new Set(columns).size === columns.length)
      const at = columns.indexOf(key)
      check(at >= 0)
      const rows = values(r.data).flatMap((row, i) => {
        const rowNumber = r.first + i
        const match = want === undefined ? row.length > 0 : cell(row[at]) === want
        return rowNumber > 1 && match
          ? [{
            rowNumber,
            values: Object.fromEntries(columns.map((name, j): [string, string] => [name, cell(row[j])]))
          }]
          : []
      })
      return { columns, rows, count: rows.length }
    }
  },
  // gmail getThread
  // in: mailbox ("me" or address), threadId
  // out: threadId, messages [{ id, threadId, labelIds, from?, to?, subject?, date?, rfcMessageId?, references?, snippet? }] in provider order
  {
    service: "gmail",
    name: "getThread",
    kind: "read",
    request: (input) => ({
      method: "GET",
      path: `/gmail/v1/users/${seg(input.mailbox)}/threads/${seg(input.threadId)}`,
      query: { format: "full" }
    }),
    decode: (reply) => {
      const body = obj(reply.body)
      const messages = list(body.messages).map((item) => {
        const m = obj(item)
        const headers = arr(obj(m.payload ?? {}).headers).map(obj)
        const head = (name: string): string | undefined =>
          text(headers.find((h) => text(h.name)?.toLowerCase() === name)?.value)
        return pick<unknown>([
          ["id", str(m.id)],
          ["threadId", str(m.threadId)],
          ["labelIds", arr(m.labelIds).flatMap((l) => (typeof l === "string" ? [l] : []))],
          ["from", head("from")],
          ["to", head("to")],
          ["subject", head("subject")],
          ["date", head("date")],
          ["rfcMessageId", head("message-id")],
          ["references", head("references")],
          ["snippet", text(m.snippet)]
        ])
      })
      return { threadId: str(body.id), messages }
    }
  },
  // slack listReplies (conversations.replies)
  // in: channelId, ts (parent timestamp, kept verbatim); optional cursor, limit (integer 1..1000)
  // out: messages [{ ts, text, author?, threadTs? }] parent included, replyCount, hasMore, nextCursor?; throws on ok:false
  {
    service: "slack",
    name: "listReplies",
    kind: "read",
    request: (input) => {
      const ts = str(input.ts)
      check(/^\d+\.\d+$/.test(ts))
      const limit = input.limit === undefined ? undefined : int(input.limit)
      check(limit === undefined || (limit >= 1 && limit <= 1000))
      return {
        method: "GET",
        path: "/api/conversations.replies",
        query: pick<string>([
          ["channel", str(input.channelId)],
          ["ts", ts],
          ["cursor", opt(input.cursor)],
          ["limit", limit === undefined ? undefined : String(limit)]
        ])
      }
    },
    decode: (reply, input) => {
      const body = obj(reply.body)
      if (body.ok !== true) throw new Error(`Slack error: ${text(body.error) ?? "unknown"}`)
      const messages = list(body.messages).map((item) => {
        const m = obj(item)
        return pick<unknown>([
          ["ts", str(m.ts)],
          ["text", typeof m.text === "string" ? m.text : ""],
          ["author", text(m.user) ?? text(m.bot_id)],
          ["threadTs", text(m.thread_ts)]
        ])
      })
      return pick<unknown>([
        ["messages", messages],
        ["replyCount", messages.filter((m) => m.ts !== input.ts).length],
        ["hasMore", body.has_more === true],
        ["nextCursor", text(obj(body.response_metadata ?? {}).next_cursor)]
      ])
    }
  },
  // google-drive searchFiles
  // in: folderId (search scope), query (text); optional driveId (shared drive), pageToken
  // out: files [{ id, name, mimeType, modifiedTime? }] never trashed, incompleteSearch, nextPageToken?
  {
    service: "google-drive",
    name: "searchFiles",
    kind: "read",
    request: (input) => {
      const folder = str(input.folderId)
      check(/^[\w-]+$/.test(folder))
      const term = str(input.query).replace(/\\/g, "\\\\").replace(/'/g, "\\'")
      const driveId = opt(input.driveId)
      return {
        method: "GET",
        path: "/drive/v3/files",
        query: pick<string>([
          ["q", `'${folder}' in parents and fullText contains '${term}' and trashed = false`],
          ["fields", "nextPageToken,incompleteSearch,files(id,name,mimeType,trashed,modifiedTime)"],
          ["supportsAllDrives", "true"],
          ["includeItemsFromAllDrives", "true"],
          ["corpora", driveId === undefined ? undefined : "drive"],
          ["driveId", driveId],
          ["pageToken", opt(input.pageToken)]
        ])
      }
    },
    decode: (reply) => {
      const body = obj(reply.body)
      const files = list(body.files)
        .map(obj)
        .filter((f) => f.trashed !== true)
        .map((f) =>
          pick<unknown>([
            ["id", str(f.id)],
            ["name", text(f.name) ?? ""],
            ["mimeType", text(f.mimeType) ?? ""],
            ["modifiedTime", text(f.modifiedTime)]
          ])
        )
      return pick<unknown>([
        ["files", files],
        ["incompleteSearch", body.incompleteSearch === true],
        ["nextPageToken", text(body.nextPageToken)]
      ])
    }
  },
  // github getPullRequest
  // in: owner, repo, number (positive integer)
  // out: number, title, headSha, state?, draft?, merged?, headRef?, baseRef?, author?, htmlUrl?, updatedAt?
  {
    service: "github",
    name: "getPullRequest",
    kind: "read",
    request: (input) => {
      const number = int(input.number)
      check(number > 0)
      return {
        method: "GET",
        path: `/repos/${seg(input.owner)}/${seg(input.repo)}/pulls/${number}`,
        headers: { accept: "application/vnd.github+json" }
      }
    },
    decode: (reply) => {
      const body = obj(reply.body)
      const head = obj(body.head)
      return pick<unknown>([
        ["number", int(body.number)],
        ["title", str(body.title)],
        ["headSha", str(head.sha)],
        ["state", text(body.state)],
        ["draft", flag(body.draft)],
        ["merged", flag(body.merged)],
        ["headRef", text(head.ref)],
        ["baseRef", text(obj(body.base ?? {}).ref)],
        ["author", text(obj(body.user ?? {}).login)],
        ["htmlUrl", text(body.html_url)],
        ["updatedAt", text(body.updated_at)]
      ])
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
    input: {
      spreadsheetId: "1AbcSheet",
      sheetName: "Leads",
      keyColumn: "Lead ID",
      range: "Leads!A2:D50",
      keyValue: "L17"
    },
    request: {
      method: "POST",
      path: "/v4/spreadsheets/1AbcSheet/values:batchGetByDataFilter",
      body: {
        dataFilters: [{ a1Range: "'Leads'!A1:D1" }, { a1Range: "'Leads'!A2:D50" }],
        majorDimension: "ROWS",
        valueRenderOption: "FORMATTED_VALUE"
      },
      encoding: "json"
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=UTF-8" },
      body: {
        spreadsheetId: "1AbcSheet",
        valueRanges: [
          {
            valueRange: {
              range: "Leads!A1:D1",
              majorDimension: "ROWS",
              values: [["Lead ID", "Name", "Status", "Owner"]]
            },
            dataFilters: [{ a1Range: "'Leads'!A1:D1" }]
          },
          {
            valueRange: {
              range: "Leads!A2:D50",
              majorDimension: "ROWS",
              values: [
                ["L11", "Bo Chen", "Won", "Sam"],
                ["L12", "Cy Diaz", "New", "Kim"],
                [],
                ["L13", "Di Evans", "Lost", "Sam"],
                ["L14", "Ed Fox", "New", "Kim"],
                ["L15", "Fay Gold", "Qualified", "Sam"],
                ["L17", "Ada Park", "New", "Sam"],
                ["L18", "Gus Hale", "New", "Kim"],
                ["L19", "Hal Ives", "Won", "Sam"],
                ["L20", "Ivy Jones", "New", "Kim"],
                ["L17", "A. Park", "New"]
              ]
            },
            dataFilters: [{ a1Range: "'Leads'!A2:D50" }]
          }
        ]
      }
    },
    expected: {
      columns: ["Lead ID", "Name", "Status", "Owner"],
      rows: [
        { rowNumber: 8, values: { "Lead ID": "L17", Name: "Ada Park", Status: "New", Owner: "Sam" } },
        { rowNumber: 12, values: { "Lead ID": "L17", Name: "A. Park", Status: "New", Owner: "" } }
      ],
      count: 2
    }
  },
  {
    input: { mailbox: "me", threadId: "t42" },
    request: { method: "GET", path: "/gmail/v1/users/me/threads/t42", query: { format: "full" } },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=UTF-8" },
      body: {
        id: "t42",
        historyId: "88120",
        messages: [
          {
            id: "m101",
            threadId: "t42",
            labelIds: ["INBOX", "UNREAD"],
            snippet: "Can we talk about the renewal terms?",
            internalDate: "1797268320000",
            payload: {
              mimeType: "text/plain",
              headers: [
                { name: "From", value: "Dana Lee <dana@customer.example>" },
                { name: "To", value: "sales@acme.example" },
                { name: "Subject", value: "Renewal" },
                { name: "Date", value: "Mon, 14 Dec 2026 09:12:00 -0800" },
                { name: "Message-ID", value: "<CAF101@mail.customer.example>" }
              ],
              body: { size: 36, data: "Q2FuIHdlIHRhbGsgYWJvdXQgdGhlIHJlbmV3YWwgdGVybXM_" }
            }
          },
          {
            id: "m102",
            threadId: "t42",
            labelIds: ["SENT"],
            snippet: "Happy to. Does Thursday work?",
            internalDate: "1797271920000",
            payload: {
              mimeType: "text/plain",
              headers: [
                { name: "From", value: "Acme Sales <sales@acme.example>" },
                { name: "To", value: "Dana Lee <dana@customer.example>" },
                { name: "Subject", value: "Re: Renewal" },
                { name: "Date", value: "Mon, 14 Dec 2026 10:12:00 -0800" },
                { name: "Message-Id", value: "<CAF102@mail.acme.example>" },
                { name: "References", value: "<CAF101@mail.customer.example>" }
              ],
              body: { size: 28, data: "SGFwcHkgdG8uIERvZXMgVGh1cnNkYXkgd29yaz8" }
            }
          }
        ]
      }
    },
    expected: {
      threadId: "t42",
      messages: [
        {
          id: "m101",
          threadId: "t42",
          labelIds: ["INBOX", "UNREAD"],
          from: "Dana Lee <dana@customer.example>",
          to: "sales@acme.example",
          subject: "Renewal",
          date: "Mon, 14 Dec 2026 09:12:00 -0800",
          rfcMessageId: "<CAF101@mail.customer.example>",
          snippet: "Can we talk about the renewal terms?"
        },
        {
          id: "m102",
          threadId: "t42",
          labelIds: ["SENT"],
          from: "Acme Sales <sales@acme.example>",
          to: "Dana Lee <dana@customer.example>",
          subject: "Re: Renewal",
          date: "Mon, 14 Dec 2026 10:12:00 -0800",
          rfcMessageId: "<CAF102@mail.acme.example>",
          references: "<CAF101@mail.customer.example>",
          snippet: "Happy to. Does Thursday work?"
        }
      ]
    }
  },
  {
    input: { channelId: "C81", ts: "1720000000.001200", limit: 3 },
    request: {
      method: "GET",
      path: "/api/conversations.replies",
      query: { channel: "C81", ts: "1720000000.001200", limit: "3" }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        ok: true,
        messages: [
          {
            type: "message",
            user: "U204",
            text: "Deploy is blocked on the cart migration",
            ts: "1720000000.001200",
            thread_ts: "1720000000.001200",
            reply_count: 4
          },
          {
            type: "message",
            user: "U311",
            text: "Looking into it now",
            ts: "1720000060.000300",
            thread_ts: "1720000000.001200"
          },
          {
            type: "message",
            subtype: "bot_message",
            bot_id: "B77",
            text: "Migration job finished",
            ts: "1720000120.000900",
            thread_ts: "1720000000.001200"
          }
        ],
        has_more: true,
        response_metadata: { next_cursor: "bmV4dF90czoxNzIwMDAwMTgwMDAxMTAw" }
      }
    },
    expected: {
      messages: [
        {
          ts: "1720000000.001200",
          text: "Deploy is blocked on the cart migration",
          author: "U204",
          threadTs: "1720000000.001200"
        },
        { ts: "1720000060.000300", text: "Looking into it now", author: "U311", threadTs: "1720000000.001200" },
        { ts: "1720000120.000900", text: "Migration job finished", author: "B77", threadTs: "1720000000.001200" }
      ],
      replyCount: 2,
      hasMore: true,
      nextCursor: "bmV4dF90czoxNzIwMDAwMTgwMDAxMTAw"
    }
  },
  {
    input: { folderId: "F12", query: "Release notes", driveId: "0ADrive9" },
    request: {
      method: "GET",
      path: "/drive/v3/files",
      query: {
        q: "'F12' in parents and fullText contains 'Release notes' and trashed = false",
        fields: "nextPageToken,incompleteSearch,files(id,name,mimeType,trashed,modifiedTime)",
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
        corpora: "drive",
        driveId: "0ADrive9"
      }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=UTF-8" },
      body: {
        incompleteSearch: false,
        files: [
          {
            id: "D1active",
            name: "Release notes",
            mimeType: "application/vnd.google-apps.document",
            trashed: false,
            modifiedTime: "2026-12-17T18:30:00.000Z"
          },
          {
            id: "D2trashed",
            name: "Release notes",
            mimeType: "application/vnd.google-apps.document",
            trashed: true,
            modifiedTime: "2026-11-02T08:00:00.000Z"
          }
        ]
      }
    },
    expected: {
      files: [
        {
          id: "D1active",
          name: "Release notes",
          mimeType: "application/vnd.google-apps.document",
          modifiedTime: "2026-12-17T18:30:00.000Z"
        }
      ],
      incompleteSearch: false
    }
  },
  {
    input: { owner: "acme", repo: "cart", number: 42 },
    request: { method: "GET", path: "/repos/acme/cart/pulls/42", headers: { accept: "application/vnd.github+json" } },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        id: 190233411,
        number: 42,
        state: "open",
        title: "Add coupon validation",
        draft: false,
        merged: false,
        html_url: "https://github.com/acme/cart/pull/42",
        user: { login: "octo-dev", id: 5512 },
        head: { ref: "coupon-validation", sha: "b1f2c3d4e5a697887766554433221100ffeeddcc" },
        base: { ref: "main", sha: "00112233445566778899aabbccddeeff00112233" },
        created_at: "2026-12-16T11:20:45Z",
        updated_at: "2026-12-18T16:04:11Z"
      }
    },
    expected: {
      number: 42,
      title: "Add coupon validation",
      headSha: "b1f2c3d4e5a697887766554433221100ffeeddcc",
      state: "open",
      draft: false,
      merged: false,
      headRef: "coupon-validation",
      baseRef: "main",
      author: "octo-dev",
      htmlUrl: "https://github.com/acme/cart/pull/42",
      updatedAt: "2026-12-18T16:04:11Z"
    }
  }
]
