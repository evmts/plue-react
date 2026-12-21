/**
 * Connector operations for Google Docs, HubSpot, Airtable, Teams and Excel.
 *
 * @since 1.0.0
 */

import { check, int, list, obj, opt, seg, str } from "./Contract.ts"
import type { Example, Fields, Operation, Request } from "./Contract.ts"

const text = (value: unknown): string => {
  check(typeof value === "string")
  return value
}

const flag = (value: unknown): boolean | undefined => {
  check(value === undefined || typeof value === "boolean")
  return value
}

const count = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): string | undefined => {
  if (value === undefined) return undefined
  const n = int(value)
  check(n >= min && n <= max)
  return String(n)
}

const get = (path: string, pairs: ReadonlyArray<readonly [string, string | undefined]>): Request => {
  const query: Record<string, string> = {}
  for (const [key, value] of pairs) if (value !== undefined) query[key] = value
  return Object.keys(query).length === 0 ? { method: "GET", path } : { method: "GET", path, query }
}

const paragraphs = (content: unknown): ReadonlyArray<Fields> =>
  list(content).flatMap((item) => {
    const raw = obj(item).paragraph
    if (raw === undefined) return []
    const paragraph = obj(raw)
    const style = paragraph.paragraphStyle === undefined ? undefined : obj(paragraph.paragraphStyle).namedStyleType
    const joined = list(paragraph.elements)
      .map((element) => {
        const run = obj(element).textRun
        return run === undefined ? "" : text(obj(run).content)
      })
      .join("")
    return [{ text: joined, ...(typeof style === "string" ? { style } : {}) }]
  })

const tabs = (value: unknown): ReadonlyArray<Fields> =>
  list(value).flatMap((item) => {
    const tab = obj(item)
    const props = obj(tab.tabProperties)
    const own: Fields = {
      tabId: str(props.tabId),
      title: text(props.title),
      paragraphs: paragraphs(obj(obj(tab.documentTab).body).content)
    }
    return [own, ...(tab.childTabs === undefined ? [] : tabs(tab.childTabs))]
  })

/**
 * Read documents, deal associations, replies and table rows, or update an Airtable record.
 *
 * @since 1.0.0
 * @category operations
 */
export const operations: ReadonlyArray<Operation> = [
  // Input: documentId (required), includeTabsContent (optional boolean; without it only the first tab is returned).
  // Output: documentId, title, tabs[{ tabId?, title?, paragraphs[{ text, style? }] }] (child tabs flattened in order).
  {
    service: "google-docs",
    name: "readDocument",
    kind: "read",
    request: (input) => {
      const all = flag(input.includeTabsContent)
      return get(`/v1/documents/${seg(input.documentId)}`, [
        ["includeTabsContent", all === undefined ? undefined : String(all)]
      ])
    },
    decode: (reply) => {
      const doc = obj(reply.body)
      return {
        documentId: str(doc.documentId),
        title: text(doc.title),
        tabs: doc.tabs === undefined ? [{ paragraphs: paragraphs(obj(doc.body).content) }] : tabs(doc.tabs)
      }
    }
  },
  // Input: exactly one of contactId or email (required).
  // Output: contactId, properties, dealIds (deduplicated, empty when none), after? (more associations exist).
  {
    service: "hubspot",
    name: "getContactDealAssociations",
    kind: "read",
    request: (input) => {
      const contactId = opt(input.contactId)
      const email = opt(input.email)
      check((contactId === undefined) !== (email === undefined))
      return get(`/crm/v3/objects/contacts/${seg(contactId ?? email)}`, [
        ["associations", "deals"],
        ["idProperty", email === undefined ? undefined : "email"]
      ])
    },
    decode: (reply) => {
      const contact = obj(reply.body)
      const deals = contact.associations === undefined ? undefined : obj(contact.associations).deals
      const page = deals === undefined ? undefined : obj(deals)
      const ids = page === undefined ? [] : list(page.results).map((result) => str(obj(result).id))
      const next = page === undefined || page.paging === undefined ? undefined : obj(page.paging).next
      const after = next === undefined ? undefined : str(obj(next).after)
      return {
        contactId: str(contact.id),
        properties: obj(contact.properties),
        dealIds: ids.filter((id, index) => ids.indexOf(id) === index),
        ...(after === undefined ? {} : { after })
      }
    }
  },
  // Input: baseId, tableId, recordId, fields (non-empty object of changes) (required), typecast (optional boolean).
  // Output: recordId, fields (all available fields after the partial update), createdTime?.
  {
    service: "airtable",
    name: "updateRecord",
    kind: "write",
    request: (input) => {
      const path = `/v0/${seg(input.baseId)}/${seg(input.tableId)}/${seg(input.recordId)}`
      const fields = obj(input.fields)
      check(Object.keys(fields).length > 0)
      const typecast = flag(input.typecast)
      return {
        method: "PATCH",
        path,
        body: { fields, ...(typecast === undefined ? {} : { typecast }) },
        encoding: "json"
      }
    },
    decode: (reply, input) => {
      const record = obj(reply.body)
      const recordId = str(record.id)
      check(recordId === input.recordId)
      return {
        recordId,
        fields: obj(record.fields),
        ...(typeof record.createdTime === "string" ? { createdTime: record.createdTime } : {})
      }
    }
  },
  // Input: teamId, channelId, messageId (required), limit (optional integer 1-50), skipToken (optional, from a prior output).
  // Output: replies[{ id, replyToId, content, contentType, createdDateTime? }], skipToken? (next page exists).
  {
    service: "microsoft-teams",
    name: "listReplies",
    kind: "read",
    request: (input) =>
      get(
        `/v1.0/teams/${seg(input.teamId)}/channels/${seg(input.channelId)}/messages/${seg(input.messageId)}/replies`,
        [
          ["$top", count(input.limit, 1, 50)],
          ["$skiptoken", opt(input.skipToken)]
        ]
      ),
    decode: (reply) => {
      const page = obj(reply.body)
      const next = page["@odata.nextLink"]
      const token = typeof next === "string" ? /[?&](?:\$|%24)skiptoken=([^&#]+)/i.exec(next)?.[1] : undefined
      return {
        replies: list(page.value).map((item) => {
          const message = obj(item)
          const body = obj(message.body)
          return {
            id: str(message.id),
            replyToId: str(message.replyToId),
            content: text(body.content),
            contentType: str(body.contentType),
            ...(typeof message.createdDateTime === "string" ? { createdDateTime: message.createdDateTime } : {})
          }
        }),
        ...(token === undefined ? {} : { skipToken: decodeURIComponent(token) })
      }
    }
  },
  // Input: workbookId, worksheetId, tableId (required), limit (optional positive integer), skip (optional integer >= 0).
  // Output: rows[{ index (zero-based), values (grid of cells with provider types preserved) }].
  {
    service: "microsoft-excel",
    name: "listTableRows",
    kind: "read",
    request: (input) =>
      get(
        `/v1.0/me/drive/items/${seg(input.workbookId)}/workbook/worksheets/${seg(input.worksheetId)}/tables/${
          seg(input.tableId)
        }/rows`,
        [
          ["$top", count(input.limit, 1)],
          ["$skip", count(input.skip, 0)]
        ]
      ),
    decode: (reply) => ({
      rows: list(obj(reply.body).value).map((item) => {
        const row = obj(item)
        const index = int(row.index)
        check(index >= 0)
        return { index, values: list(row.values).map((cells) => list(cells)) }
      })
    })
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
    input: { documentId: "1kT9vQx2LmN8pRs4UwY6zAb3CdE5fGh7JiK0lMnOpQrS", includeTabsContent: true },
    request: {
      method: "GET",
      path: "/v1/documents/1kT9vQx2LmN8pRs4UwY6zAb3CdE5fGh7JiK0lMnOpQrS",
      query: { includeTabsContent: "true" }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=UTF-8" },
      body: {
        documentId: "1kT9vQx2LmN8pRs4UwY6zAb3CdE5fGh7JiK0lMnOpQrS",
        title: "Project plan",
        revisionId: "ALBJ4LtXq0c9",
        suggestionsViewMode: "SUGGESTIONS_INLINE",
        tabs: [
          {
            tabProperties: { tabId: "t.0", title: "Overview", index: 0 },
            documentTab: {
              body: {
                content: [
                  { endIndex: 1, sectionBreak: { sectionStyle: { sectionType: "CONTINUOUS" } } },
                  {
                    startIndex: 1,
                    endIndex: 10,
                    paragraph: {
                      elements: [{ startIndex: 1, endIndex: 10, textRun: { content: "Overview\n", textStyle: {} } }],
                      paragraphStyle: { namedStyleType: "HEADING_1", direction: "LEFT_TO_RIGHT" }
                    }
                  },
                  {
                    startIndex: 10,
                    endIndex: 32,
                    paragraph: {
                      elements: [
                        { startIndex: 10, endIndex: 32, textRun: { content: "Kickoff is scheduled.\n", textStyle: {} } }
                      ],
                      paragraphStyle: { namedStyleType: "NORMAL_TEXT", direction: "LEFT_TO_RIGHT" }
                    }
                  }
                ]
              }
            }
          },
          {
            tabProperties: { tabId: "t.k3x9q2m7w1", title: "Notes", index: 1 },
            documentTab: {
              body: {
                content: [
                  { endIndex: 1, sectionBreak: { sectionStyle: { sectionType: "CONTINUOUS" } } },
                  {
                    startIndex: 1,
                    endIndex: 18,
                    paragraph: {
                      elements: [
                        { startIndex: 1, endIndex: 11, textRun: { content: "Due date: ", textStyle: {} } },
                        { startIndex: 11, endIndex: 18, textRun: { content: "Friday\n", textStyle: { bold: true } } }
                      ],
                      paragraphStyle: { namedStyleType: "NORMAL_TEXT", direction: "LEFT_TO_RIGHT" }
                    }
                  }
                ]
              }
            }
          }
        ]
      }
    },
    expected: {
      documentId: "1kT9vQx2LmN8pRs4UwY6zAb3CdE5fGh7JiK0lMnOpQrS",
      title: "Project plan",
      tabs: [
        {
          tabId: "t.0",
          title: "Overview",
          paragraphs: [
            { text: "Overview\n", style: "HEADING_1" },
            { text: "Kickoff is scheduled.\n", style: "NORMAL_TEXT" }
          ]
        },
        {
          tabId: "t.k3x9q2m7w1",
          title: "Notes",
          paragraphs: [{ text: "Due date: Friday\n", style: "NORMAL_TEXT" }]
        }
      ]
    }
  },
  {
    input: { email: "lee@example.org" },
    request: {
      method: "GET",
      path: "/crm/v3/objects/contacts/lee%40example.org",
      query: { associations: "deals", idProperty: "email" }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json;charset=utf-8" },
      body: {
        id: "512",
        properties: {
          createdate: "2026-03-02T09:14:11.120Z",
          email: "lee@example.org",
          firstname: "Lee",
          hs_object_id: "512",
          lastmodifieddate: "2026-11-30T17:45:02.418Z",
          lastname: "Park"
        },
        createdAt: "2026-03-02T09:14:11.120Z",
        updatedAt: "2026-11-30T17:45:02.418Z",
        archived: false,
        associations: {
          deals: {
            results: [
              { id: "9001", type: "contact_to_deal" },
              { id: "9001", type: "contact_to_deal_unlabeled" },
              { id: "9002", type: "contact_to_deal" }
            ],
            paging: {
              next: {
                after: "9003",
                link: "https://api.hubapi.com/crm/v3/objects/contacts/512/associations/deals?after=9003"
              }
            }
          }
        }
      }
    },
    expected: {
      contactId: "512",
      properties: {
        createdate: "2026-03-02T09:14:11.120Z",
        email: "lee@example.org",
        firstname: "Lee",
        hs_object_id: "512",
        lastmodifieddate: "2026-11-30T17:45:02.418Z",
        lastname: "Park"
      },
      dealIds: ["9001", "9002"],
      after: "9003"
    }
  },
  {
    input: {
      baseId: "app4Jq8Zr1Lm2Nx9P",
      tableId: "tblW3k7Tn5Vb0Hs2Y",
      recordId: "recD6f1Gh8Jk3Lp4Q",
      fields: { Seats: 12 },
      typecast: true
    },
    request: {
      method: "PATCH",
      path: "/v0/app4Jq8Zr1Lm2Nx9P/tblW3k7Tn5Vb0Hs2Y/recD6f1Gh8Jk3Lp4Q",
      body: { fields: { Seats: 12 }, typecast: true },
      encoding: "json"
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        id: "recD6f1Gh8Jk3Lp4Q",
        createdTime: "2026-05-14T16:02:45.000Z",
        fields: { Account: "Northwind", Seats: 12, Owner: "Lee" }
      }
    },
    expected: {
      recordId: "recD6f1Gh8Jk3Lp4Q",
      createdTime: "2026-05-14T16:02:45.000Z",
      fields: { Account: "Northwind", Seats: 12, Owner: "Lee" }
    }
  },
  {
    input: {
      teamId: "fbe2bf47-16c8-47cf-b4a5-4b9b187c508b",
      channelId: "19:4a95f7d8db4c4e7fae857bcebe0623e6@thread.tacv2",
      messageId: "1760000000000",
      limit: 1
    },
    request: {
      method: "GET",
      path:
        "/v1.0/teams/fbe2bf47-16c8-47cf-b4a5-4b9b187c508b/channels/19%3A4a95f7d8db4c4e7fae857bcebe0623e6%40thread.tacv2/messages/1760000000000/replies",
      query: { $top: "1" }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json;odata.metadata=minimal;odata.streaming=true;charset=utf-8" },
      body: {
        "@odata.context":
          "https://graph.microsoft.com/v1.0/$metadata#teams('fbe2bf47-16c8-47cf-b4a5-4b9b187c508b')/channels('19%3A4a95f7d8db4c4e7fae857bcebe0623e6%40thread.tacv2')/messages('1760000000000')/replies",
        "@odata.count": 1,
        "@odata.nextLink":
          "https://graph.microsoft.com/v1.0/teams/fbe2bf47-16c8-47cf-b4a5-4b9b187c508b/channels/19:4a95f7d8db4c4e7fae857bcebe0623e6@thread.tacv2/messages/1760000000000/replies?$top=1&$skiptoken=MSwwLDE3NjAwMDAwMDAxMjM%3D",
        value: [
          {
            id: "1760000000123",
            replyToId: "1760000000000",
            etag: "1760000000123",
            messageType: "message",
            createdDateTime: "2025-10-09T08:53:20.123Z",
            lastModifiedDateTime: "2025-10-09T08:53:20.123Z",
            lastEditedDateTime: null,
            deletedDateTime: null,
            subject: null,
            summary: null,
            importance: "normal",
            locale: "en-us",
            from: {
              application: null,
              device: null,
              user: {
                id: "8ea0e38b-efb3-4757-924a-5f94061cf8c2",
                displayName: "Jo Alvarez",
                userIdentityType: "aadUser"
              }
            },
            body: { contentType: "html", content: "<p>Jo will prepare the notes instead of Kai.</p>" },
            attachments: [],
            mentions: [],
            reactions: []
          }
        ]
      }
    },
    expected: {
      replies: [
        {
          id: "1760000000123",
          replyToId: "1760000000000",
          content: "<p>Jo will prepare the notes instead of Kai.</p>",
          contentType: "html",
          createdDateTime: "2025-10-09T08:53:20.123Z"
        }
      ],
      skipToken: "MSwwLDE3NjAwMDAwMDAxMjM="
    }
  },
  {
    input: { workbookId: "01BYE5RZ6QN3ZWBTUFOFD3GSPGOHDJD36K", worksheetId: "Sales", tableId: "Orders", limit: 50 },
    request: {
      method: "GET",
      path: "/v1.0/me/drive/items/01BYE5RZ6QN3ZWBTUFOFD3GSPGOHDJD36K/workbook/worksheets/Sales/tables/Orders/rows",
      query: { $top: "50" }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json;odata.metadata=minimal;odata.streaming=true;charset=utf-8" },
      body: {
        "@odata.context":
          "https://graph.microsoft.com/v1.0/$metadata#users('48d31887-5fad-4d73-a9f5-3c356e68a038')/drive/items('01BYE5RZ6QN3ZWBTUFOFD3GSPGOHDJD36K')/workbook/worksheets('Sales')/tables('Orders')/rows",
        value: [
          {
            "@odata.id":
              "/users('48d31887-5fad-4d73-a9f5-3c356e68a038')/drive/items('01BYE5RZ6QN3ZWBTUFOFD3GSPGOHDJD36K')/workbook/worksheets('Sales')/tables('Orders')/rows/itemAt(index=0)",
            index: 0,
            values: [["A7", 3, false]]
          },
          {
            "@odata.id":
              "/users('48d31887-5fad-4d73-a9f5-3c356e68a038')/drive/items('01BYE5RZ6QN3ZWBTUFOFD3GSPGOHDJD36K')/workbook/worksheets('Sales')/tables('Orders')/rows/itemAt(index=1)",
            index: 1,
            values: [["A8", 5, true]]
          }
        ]
      }
    },
    expected: {
      rows: [
        { index: 0, values: [["A7", 3, false]] },
        { index: 1, values: [["A8", 5, true]] }
      ]
    }
  }
]
