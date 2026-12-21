/**
 * Connector operations for SendGrid, WordPress, LinkedIn, YouTube and Google Analytics.
 *
 * @since 1.0.0
 */

import { check, type Example, type Fields, int, list, obj, type Operation, type Reply, seg, str } from "./Contract.ts"

const only = (input: Fields, allowed: ReadonlyArray<string>): void =>
  check(Object.keys(input).every((key) => allowed.includes(key)))

const ok = (reply: Reply): void => check(reply.status >= 200 && reply.status < 300)

const strings = (value: unknown): ReadonlyArray<string> => {
  const items = list(value).map((item) => str(item))
  check(items.length > 0)
  return items
}

const email = (value: unknown): string => {
  const address = str(value)
  check(/^[^\s@<>,;]+@[^\s@<>,;]+$/.test(address))
  return address
}

const videoIds = (value: unknown): ReadonlyArray<string> => {
  const ids = [...new Set(strings(value))]
  check(ids.length <= 50 && ids.every((id) => /^[\w-]+$/.test(id)))
  return ids
}

const names = (value: unknown): ReadonlyArray<string> => list(value ?? []).map((header) => str(obj(header).name))

/** Labels row cells by header position; a missing cell is null, so "0" stays distinct. */
const label = (headers: ReadonlyArray<string>, values: unknown): Fields => {
  const cells = list(values ?? [])
  return Object.fromEntries(
    headers.map((name, index): readonly [string, string | null] => {
      const cell = cells[index]
      const value = cell === undefined ? undefined : obj(cell).value
      return [name, typeof value === "string" ? value : null]
    })
  )
}

/**
 * Send mail, draft or publish posts, list videos, or run an analytics report.
 *
 * @since 1.0.0
 * @category operations
 */
export const operations: ReadonlyArray<Operation> = [
  {
    // Input: to (nonempty list of emails), from (email), subject, text. No other keys.
    // Output: status "accepted" (202, delivery unconfirmed) with optional messageId,
    // or status "rejected" (400) with errors (list of messages).
    service: "sendgrid",
    name: "sendEmail",
    kind: "write",
    request: (input) => {
      only(input, ["to", "from", "subject", "text"])
      return {
        method: "POST",
        path: "/v3/mail/send",
        encoding: "json",
        body: {
          personalizations: [{ to: strings(input.to).map((address) => ({ email: email(address) })) }],
          from: { email: email(input.from) },
          subject: str(input.subject),
          content: [{ type: "text/plain", value: str(input.text) }]
        }
      }
    },
    decode: (reply) => {
      if (reply.status === 400) {
        return { status: "rejected", errors: list(obj(reply.body).errors).map((error) => str(obj(error).message)) }
      }
      check(reply.status === 202)
      const messageId = reply.headers?.["x-message-id"]
      return messageId ? { status: "accepted", messageId } : { status: "accepted" }
    }
  },
  {
    // Input: title, content; optional status, which must be "draft". No other keys.
    // Output: id, status (as reported), outcome "created" when draft or "uncertain"
    // when the site reports any other status; optional link.
    service: "wordpress",
    name: "createDraft",
    kind: "write",
    request: (input) => {
      only(input, ["title", "content", "status"])
      check(input.status === undefined || input.status === "draft")
      return {
        method: "POST",
        path: "/wp-json/wp/v2/posts",
        encoding: "json",
        body: { title: str(input.title), content: str(input.content), status: "draft" }
      }
    },
    decode: (reply) => {
      ok(reply)
      const body = obj(reply.body)
      const id = int(body.id)
      check(id > 0)
      const status = str(body.status)
      const base = { id, status, outcome: status === "draft" ? "created" : "uncertain" }
      const link = body.link
      return typeof link === "string" && link.length > 0 ? { ...base, link } : base
    }
  },
  {
    // Input: author (urn:li:person:* or urn:li:organization:*), commentary (plain text,
    // reserved little-text characters are escaped so punctuation posts literally);
    // optional visibility PUBLIC (default) | CONNECTIONS | LOGGED_IN. No other keys.
    // Output: outcome "created" with id from x-restli-id, or outcome "uncertain" when a
    // success carries no identifier (reconcile before any further attempt).
    service: "linkedin",
    name: "createPost",
    kind: "write",
    request: (input) => {
      only(input, ["author", "commentary", "visibility"])
      const author = str(input.author)
      check(/^urn:li:(person|organization):[\w-]+$/.test(author))
      const visibility = input.visibility === undefined ? "PUBLIC" : str(input.visibility)
      check(["PUBLIC", "CONNECTIONS", "LOGGED_IN"].includes(visibility))
      return {
        method: "POST",
        path: "/rest/posts",
        headers: { "X-Restli-Protocol-Version": "2.0.0" },
        encoding: "json",
        body: {
          author,
          commentary: str(input.commentary).replace(/[\\|{}@[\]()<>#*_~]/g, "\\$&"),
          visibility,
          distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
          lifecycleState: "PUBLISHED",
          isReshareDisabledByAuthor: false
        }
      }
    },
    decode: (reply) => {
      ok(reply)
      const id = reply.headers?.["x-restli-id"]
      return id ? { outcome: "created", id } : { outcome: "uncertain" }
    }
  },
  {
    // Input: ids (list of 1 to 50 video ids; duplicates collapse). No other keys.
    // Output: videos (id, title, channelId in requested order), unavailable (requested
    // ids not returned; absence does not establish deletion).
    service: "youtube",
    name: "listVideos",
    kind: "read",
    request: (input) => {
      only(input, ["ids"])
      return {
        method: "GET",
        path: "/youtube/v3/videos",
        query: { part: "snippet", id: videoIds(input.ids).join(",") }
      }
    },
    decode: (reply, input) => {
      check(reply.status === 200)
      const found = new Map<string, Fields>()
      for (const item of list(obj(reply.body).items)) {
        const video = obj(item)
        const snippet = obj(video.snippet)
        const id = str(video.id)
        const title = snippet.title
        check(typeof title === "string")
        found.set(id, { id, title, channelId: str(snippet.channelId) })
      }
      const ids = videoIds(input.ids)
      return {
        videos: ids.flatMap((id) => {
          const video = found.get(id)
          return video ? [video] : []
        }),
        unavailable: ids.filter((id) => !found.has(id))
      }
    }
  },
  {
    // Input: property (numeric GA4 property id), dateRanges (nonempty list of
    // { startDate, endDate }), metrics (nonempty list of names); optional dimensions
    // (nonempty list of names). No other keys.
    // Output: dimensionHeaders, metricHeaders (names in reply order), rows (dimensions and
    // metrics keyed by header name, values as text, null when missing), rowCount (total,
    // may exceed rows.length).
    service: "google-analytics",
    name: "runReport",
    kind: "read",
    request: (input) => {
      only(input, ["property", "dateRanges", "metrics", "dimensions"])
      const property = str(input.property)
      check(/^\d+$/.test(property))
      const dateRanges = list(input.dateRanges).map((item) => {
        const range = obj(item)
        return { startDate: str(range.startDate), endDate: str(range.endDate) }
      })
      check(dateRanges.length > 0)
      const body = { dateRanges, metrics: strings(input.metrics).map((name) => ({ name })) }
      return {
        method: "POST",
        path: `/v1beta/properties/${seg(property)}:runReport`,
        encoding: "json",
        body: input.dimensions === undefined
          ? body
          : { ...body, dimensions: strings(input.dimensions).map((name) => ({ name })) }
      }
    },
    decode: (reply) => {
      check(reply.status === 200)
      const body = obj(reply.body)
      const dimensionHeaders = names(body.dimensionHeaders)
      const metricHeaders = names(body.metricHeaders)
      check(metricHeaders.length > 0)
      const rows = list(body.rows ?? []).map((item) => {
        const row = obj(item)
        return {
          dimensions: label(dimensionHeaders, row.dimensionValues),
          metrics: label(metricHeaders, row.metricValues)
        }
      })
      return {
        dimensionHeaders,
        metricHeaders,
        rows,
        rowCount: body.rowCount === undefined ? rows.length : int(body.rowCount)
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
    input: {
      to: ["dana+launch@example.com"],
      from: "updates@example.org",
      subject: "Re: Launch — are we ready? (v2.0!)",
      text: "Hi Dana,\n\nThe launch checklist is complete.\n"
    },
    request: {
      method: "POST",
      path: "/v3/mail/send",
      encoding: "json",
      body: {
        personalizations: [{ to: [{ email: "dana+launch@example.com" }] }],
        from: { email: "updates@example.org" },
        subject: "Re: Launch — are we ready? (v2.0!)",
        content: [{ type: "text/plain", value: "Hi Dana,\n\nThe launch checklist is complete.\n" }]
      }
    },
    reply: { status: 202, body: null, headers: { "x-message-id": "Kq3vX9TtSkGZb1nM0aPw7A" } },
    expected: { status: "accepted", messageId: "Kq3vX9TtSkGZb1nM0aPw7A" }
  },
  {
    input: { title: "Launch", content: "<p>We are live next week.</p>" },
    request: {
      method: "POST",
      path: "/wp-json/wp/v2/posts",
      encoding: "json",
      body: { title: "Launch", content: "<p>We are live next week.</p>", status: "draft" }
    },
    reply: {
      status: 201,
      body: {
        id: 1842,
        status: "draft",
        link: "https://blog.example.com/?p=1842",
        title: { raw: "Launch", rendered: "Launch" },
        type: "post"
      },
      headers: { "content-type": "application/json; charset=UTF-8" }
    },
    expected: { id: 1842, status: "draft", outcome: "created", link: "https://blog.example.com/?p=1842" }
  },
  {
    input: {
      author: "urn:li:organization:5515715",
      commentary: "Launch day (v2.0) — café & crew, 100% ready! #1 🚀",
      visibility: "PUBLIC"
    },
    request: {
      method: "POST",
      path: "/rest/posts",
      headers: { "X-Restli-Protocol-Version": "2.0.0" },
      encoding: "json",
      body: {
        author: "urn:li:organization:5515715",
        commentary: "Launch day \\(v2.0\\) — café & crew, 100% ready! \\#1 🚀",
        visibility: "PUBLIC",
        distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
        lifecycleState: "PUBLISHED",
        isReshareDisabledByAuthor: false
      }
    },
    reply: { status: 201, body: null, headers: { "x-restli-id": "urn:li:share:7301234567890123456" } },
    expected: { outcome: "created", id: "urn:li:share:7301234567890123456" }
  },
  {
    input: { ids: ["Ab3dEf9hIjk", "Zx8yWv7uTsr", "Qm2nLp4oKji"] },
    request: {
      method: "GET",
      path: "/youtube/v3/videos",
      query: { part: "snippet", id: "Ab3dEf9hIjk,Zx8yWv7uTsr,Qm2nLp4oKji" }
    },
    reply: {
      status: 200,
      body: {
        kind: "youtube#videoListResponse",
        items: [
          {
            kind: "youtube#video",
            id: "Qm2nLp4oKji",
            snippet: {
              title: "Closing keynote",
              channelId: "UCk3v9XwQ1aTz8LmN0pRs2bE",
              publishedAt: "2026-11-02T17:00:00Z"
            }
          },
          {
            kind: "youtube#video",
            id: "Ab3dEf9hIjk",
            snippet: {
              title: "Opening remarks",
              channelId: "UCk3v9XwQ1aTz8LmN0pRs2bE",
              publishedAt: "2026-11-01T09:00:00Z"
            }
          }
        ],
        pageInfo: { totalResults: 2, resultsPerPage: 2 }
      }
    },
    expected: {
      videos: [
        { id: "Ab3dEf9hIjk", title: "Opening remarks", channelId: "UCk3v9XwQ1aTz8LmN0pRs2bE" },
        { id: "Qm2nLp4oKji", title: "Closing keynote", channelId: "UCk3v9XwQ1aTz8LmN0pRs2bE" }
      ],
      unavailable: ["Zx8yWv7uTsr"]
    }
  },
  {
    input: {
      property: "314159265",
      dateRanges: [{ startDate: "2026-12-01", endDate: "2026-12-07" }],
      metrics: ["sessions", "activeUsers"],
      dimensions: ["country"]
    },
    request: {
      method: "POST",
      path: "/v1beta/properties/314159265:runReport",
      encoding: "json",
      body: {
        dateRanges: [{ startDate: "2026-12-01", endDate: "2026-12-07" }],
        metrics: [{ name: "sessions" }, { name: "activeUsers" }],
        dimensions: [{ name: "country" }]
      }
    },
    reply: {
      status: 200,
      body: {
        dimensionHeaders: [{ name: "country" }],
        metricHeaders: [
          { name: "activeUsers", type: "TYPE_INTEGER" },
          { name: "sessions", type: "TYPE_INTEGER" }
        ],
        rows: [{ dimensionValues: [{ value: "Canada" }], metricValues: [{ value: "12" }, { value: "0" }] }],
        rowCount: 1,
        kind: "analyticsData#runReport"
      }
    },
    expected: {
      dimensionHeaders: ["country"],
      metricHeaders: ["activeUsers", "sessions"],
      rows: [{ dimensions: { country: "Canada" }, metrics: { activeUsers: "12", sessions: "0" } }],
      rowCount: 1
    }
  }
]
