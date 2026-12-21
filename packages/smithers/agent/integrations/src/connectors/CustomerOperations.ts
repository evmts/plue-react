/**
 * Connector operations for OneDrive, Zoom, Salesforce, Linear and WhatsApp Business.
 *
 * @since 1.0.0
 */

import { check, type Example, type Fields, list, obj, type Operation, opt, seg, str } from "./Contract.ts"

const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined

const put = (key: string, value: unknown): Fields => value === undefined || value === null ? {} : { [key]: value }

const soft = (value: unknown): Fields => (value === undefined || value === null ? {} : obj(value))

const uuid = (value: unknown): string => {
  const id = str(value)
  check(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
  return id
}

const optUuid = (value: unknown): string | undefined => (value === undefined ? undefined : uuid(value))

// Only the opaque token is taken from Graph paging links; the link itself is never followed.
const deltaToken = (link: unknown): string | undefined => {
  if (typeof link !== "string") return undefined
  const match = /[?&]token=([^&#]+)/.exec(link) ?? /\(token=(?:'|%27)([^')]+?)(?:'|%27)\)/i.exec(link)
  return match === null ? undefined : decodeURIComponent(str(match[1]))
}

// Zoom requires double encoding for occurrence UUIDs containing "/".
const occurrence = (value: unknown): string => {
  const id = str(value)
  for (const char of id) check(char >= " " && char !== "\u007f" && char !== "\\")
  return seg(id.includes("/") ? encodeURIComponent(id) : id)
}

const opportunityFields: ReadonlyArray<string> = ["StageName", "Amount", "CloseDate", "OwnerId"]

const fieldNames = (input: Fields): ReadonlyArray<string> => {
  if (input["fields"] === undefined) return opportunityFields
  const names = list(input["fields"]).map((field) => {
    const name = str(field)
    check(/^[A-Za-z][A-Za-z0-9_]*$/.test(name))
    return name
  })
  check(names.length > 0)
  return [...new Set(names)]
}

const issueCreate =
  "mutation IssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier title url state { id name } assignee { id } } } }"

/**
 * List drive changes, read transcripts and opportunities, create issues, or send a text.
 *
 * @since 1.0.0
 * @category operations
 */
export const operations: ReadonlyArray<Operation> = [
  // Input: driveId (required), folderId (optional), cursor (optional, the cursor returned by a prior call;
  // rejected when its driveId/folderId differ from the current target, so a switched target starts fresh).
  // Output: items [{ id, type "file"|"folder"|"other", deleted, name?, eTag?, createdDateTime?,
  // lastModifiedDateTime?, parentId? }], cursor { driveId, folderId?, token }, more (true = call again with cursor).
  {
    service: "microsoft-onedrive",
    name: "listDriveDelta",
    kind: "read",
    request: (input) => {
      const drive = seg(input["driveId"])
      const folder = opt(input["folderId"])
      const cursor = input["cursor"] === undefined ? undefined : obj(input["cursor"])
      check(cursor === undefined || (cursor["driveId"] === input["driveId"] && cursor["folderId"] === folder))
      return {
        method: "GET",
        path: folder === undefined
          ? `/v1.0/drives/${drive}/root/delta`
          : `/v1.0/drives/${drive}/items/${seg(folder)}/delta`,
        ...(cursor === undefined ? {} : { query: { token: str(cursor["token"]) } })
      }
    },
    decode: (reply, input) => {
      const body = obj(reply.body)
      const next = deltaToken(body["@odata.nextLink"])
      const token = next ?? deltaToken(body["@odata.deltaLink"])
      check(token !== undefined)
      return {
        items: list(body["value"]).map((raw) => {
          const item = obj(raw)
          return {
            id: str(item["id"]),
            type: item["folder"] != null ? "folder" : item["file"] != null ? "file" : "other",
            deleted: item["deleted"] != null,
            ...put("name", text(item["name"])),
            ...put("eTag", text(item["eTag"])),
            ...put("createdDateTime", text(item["createdDateTime"])),
            ...put("lastModifiedDateTime", text(item["lastModifiedDateTime"])),
            ...put("parentId", text(soft(item["parentReference"])["id"]))
          }
        }),
        cursor: { driveId: str(input["driveId"]), ...put("folderId", opt(input["folderId"])), token },
        more: next !== undefined
      }
    }
  },
  // Input: exactly one of meetingId (latest occurrence) or occurrenceUuid (a particular session).
  // Output: canDownload, topic?, meetingUuid?, restrictionReason? (e.g. "NOT_READY"),
  // transcriptCreatedTime?.
  {
    service: "zoom",
    name: "getMeetingTranscript",
    kind: "read",
    request: (input) => {
      check((input["meetingId"] === undefined) !== (input["occurrenceUuid"] === undefined))
      const id = input["meetingId"] === undefined ? occurrence(input["occurrenceUuid"]) : seg(input["meetingId"])
      return { method: "GET", path: `/v2/meetings/${id}/transcript` }
    },
    decode: (reply) => {
      const body = obj(reply.body)
      const canDownload = body["can_download"]
      check(typeof canDownload === "boolean")
      return {
        canDownload,
        ...put("topic", text(body["meeting_topic"])),
        ...put("meetingUuid", text(body["meeting_id"])),
        ...put("restrictionReason", text(body["download_restriction_reason"])),
        ...put("transcriptCreatedTime", text(body["transcript_created_time"]))
      }
    }
  },
  // Input: opportunityId (required, 15 or 18 character 006 ID), fields (optional list of field API names;
  // default StageName, Amount, CloseDate, OwnerId).
  // Output: id, stageName?, amount?, closeDate?, ownerId?, other (any further requested fields with values).
  {
    service: "salesforce",
    name: "getOpportunity",
    kind: "read",
    request: (input) => {
      const id = str(input["opportunityId"])
      check(/^006[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/.test(id))
      return {
        method: "GET",
        path: `/services/data/v62.0/sobjects/Opportunity/${seg(id)}`,
        query: { fields: fieldNames(input).join(",") }
      }
    },
    decode: (reply, input) => {
      const body = obj(reply.body)
      const amount = body["Amount"]
      return {
        id: str(body["Id"]),
        ...put("stageName", text(body["StageName"])),
        ...put("amount", typeof amount === "number" && Number.isFinite(amount) ? amount : undefined),
        ...put("closeDate", text(body["CloseDate"])),
        ...put("ownerId", text(body["OwnerId"])),
        other: fieldNames(input).reduce<Fields>(
          (
            acc,
            name
          ) => (name === "Id" || opportunityFields.includes(name) ? acc : { ...acc, ...put(name, body[name]) }),
          {}
        )
      }
    }
  },
  // Input: teamId (required UUID), title (required), description (optional), stateId (optional UUID; omitted lets
  // Linear pick the team default, e.g. Triage), assigneeId (optional UUID).
  // Output: success, and when created id, title?, identifier?, url?, stateName?, assigneeId?.
  // Throws when the GraphQL reply carries errors.
  {
    service: "linear",
    name: "createIssue",
    kind: "write",
    request: (input) => ({
      method: "POST",
      path: "/graphql",
      encoding: "json",
      body: {
        query: issueCreate,
        variables: {
          input: {
            teamId: uuid(input["teamId"]),
            title: str(input["title"]),
            ...put("description", opt(input["description"])),
            ...put("stateId", optUuid(input["stateId"])),
            ...put("assigneeId", optUuid(input["assigneeId"]))
          }
        }
      }
    }),
    decode: (reply) => {
      const body = obj(reply.body)
      check(body["errors"] === undefined || body["errors"] === null || list(body["errors"]).length === 0)
      const result = obj(obj(body["data"])["issueCreate"])
      const success = result["success"]
      check(typeof success === "boolean")
      const issue = soft(result["issue"])
      check(!success || text(issue["id"]) !== undefined)
      return {
        success,
        ...put("id", text(issue["id"])),
        ...put("title", text(issue["title"])),
        ...put("identifier", text(issue["identifier"])),
        ...put("url", text(issue["url"])),
        ...put("stateName", text(soft(issue["state"])["name"])),
        ...put("assigneeId", text(soft(issue["assignee"])["id"]))
      }
    }
  },
  // Input: phoneNumberId (required, digits), to (required, digits with optional +), body (required, max 4096
  // characters), previewUrl (optional boolean).
  // Output: messageId (wamid..., acceptance only, not delivery), waId?, messageStatus?.
  {
    service: "whatsapp-business-cloud",
    name: "sendText",
    kind: "write",
    request: (input) => {
      const phone = str(input["phoneNumberId"])
      check(/^\d+$/.test(phone))
      const to = str(input["to"])
      check(/^\+?\d{5,20}$/.test(to))
      const message = str(input["body"])
      check(message.length <= 4096)
      const preview = input["previewUrl"]
      check(preview === undefined || typeof preview === "boolean")
      return {
        method: "POST",
        path: `/v24.0/${seg(phone)}/messages`,
        encoding: "json",
        body: {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to,
          type: "text",
          text: { body: message, ...put("preview_url", preview) }
        }
      }
    },
    decode: (reply) => {
      const body = obj(reply.body)
      const first = obj(list(body["messages"])[0])
      const contacts = body["contacts"]
      const contact = soft(contacts === undefined || contacts === null ? undefined : list(contacts)[0])
      return {
        messageId: str(first["id"]),
        ...put("waId", text(contact["wa_id"])),
        ...put("messageStatus", text(first["message_status"]))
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
    input: { driveId: "b!A1", folderId: "F12", cursor: { driveId: "b!A1", folderId: "F12", token: "tok-41" } },
    request: { method: "GET", path: "/v1.0/drives/b!A1/items/F12/delta", query: { token: "tok-41" } },
    reply: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: {
        "@odata.context": "https://graph.microsoft.com/v1.0/$metadata#Collection(driveItem)",
        "@odata.deltaLink": "https://graph.microsoft.com/v1.0/drives/b!A1/items/F12/delta?token=tok-42",
        value: [
          {
            id: "I47",
            name: "Budget",
            eTag: "v3",
            createdDateTime: "2026-12-01T09:00:00Z",
            lastModifiedDateTime: "2026-12-18T14:05:00Z",
            size: 1024,
            parentReference: { driveId: "b!A1", id: "F12" },
            file: { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }
          }
        ]
      }
    },
    expected: {
      items: [
        {
          id: "I47",
          type: "file",
          deleted: false,
          name: "Budget",
          eTag: "v3",
          createdDateTime: "2026-12-01T09:00:00Z",
          lastModifiedDateTime: "2026-12-18T14:05:00Z",
          parentId: "F12"
        }
      ],
      cursor: { driveId: "b!A1", folderId: "F12", token: "tok-42" },
      more: false
    }
  },
  {
    input: { occurrenceUuid: "Qx7/aB3dEfGhIjKlMnOpQr==" },
    request: { method: "GET", path: "/v2/meetings/Qx7%252FaB3dEfGhIjKlMnOpQr%253D%253D/transcript" },
    reply: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: {
        meeting_id: "Qx7/aB3dEfGhIjKlMnOpQr==",
        account_id: "acct01",
        meeting_topic: "Weekly Sync",
        host_id: "host01",
        can_download: false,
        auto_delete: false,
        download_restriction_reason: "NOT_READY"
      }
    },
    expected: {
      canDownload: false,
      topic: "Weekly Sync",
      meetingUuid: "Qx7/aB3dEfGhIjKlMnOpQr==",
      restrictionReason: "NOT_READY"
    }
  },
  {
    input: { opportunityId: "006000000000001", fields: ["StageName", "Amount", "CloseDate", "OwnerId", "Name"] },
    request: {
      method: "GET",
      path: "/services/data/v62.0/sobjects/Opportunity/006000000000001",
      query: { fields: "StageName,Amount,CloseDate,OwnerId,Name" }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: {
        attributes: { type: "Opportunity", url: "/services/data/v62.0/sobjects/Opportunity/006000000000001" },
        Id: "006000000000001",
        StageName: "Proposal",
        Amount: 12000,
        CloseDate: "2026-12-31",
        OwnerId: "005000000000001",
        Name: "Acme Renewal"
      }
    },
    expected: {
      id: "006000000000001",
      stageName: "Proposal",
      amount: 12000,
      closeDate: "2026-12-31",
      ownerId: "005000000000001",
      other: { Name: "Acme Renewal" }
    }
  },
  {
    input: {
      teamId: "9cfb482a-81e3-4154-b5b9-2c805e70a02d",
      title: "Fix missing receipts",
      description: "Receipts are missing from the December export."
    },
    request: {
      method: "POST",
      path: "/graphql",
      encoding: "json",
      body: {
        query:
          "mutation IssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier title url state { id name } assignee { id } } } }",
        variables: {
          input: {
            teamId: "9cfb482a-81e3-4154-b5b9-2c805e70a02d",
            title: "Fix missing receipts",
            description: "Receipts are missing from the December export."
          }
        }
      }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: {
        data: {
          issueCreate: {
            success: true,
            issue: {
              id: "2f6b1c1e-7a4d-4c58-9d0e-5b8a3c2d1e0f",
              identifier: "OPS-42",
              title: "Fix missing receipts",
              url: "https://linear.app/acme/issue/OPS-42/fix-missing-receipts",
              state: { id: "7d1e2f3a-4b5c-4d6e-8f70-1a2b3c4d5e6f", name: "Triage" },
              assignee: null
            }
          }
        }
      }
    },
    expected: {
      success: true,
      id: "2f6b1c1e-7a4d-4c58-9d0e-5b8a3c2d1e0f",
      title: "Fix missing receipts",
      identifier: "OPS-42",
      url: "https://linear.app/acme/issue/OPS-42/fix-missing-receipts",
      stateName: "Triage"
    }
  },
  {
    input: { phoneNumberId: "106540352242922", to: "15551230001", body: "Your order is ready.", previewUrl: false },
    request: {
      method: "POST",
      path: "/v24.0/106540352242922/messages",
      encoding: "json",
      body: {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: "15551230001",
        type: "text",
        text: { body: "Your order is ready.", preview_url: false }
      }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: {
        messaging_product: "whatsapp",
        contacts: [{ input: "15551230001", wa_id: "15551230001" }],
        messages: [{ id: "wamid.sample01" }]
      }
    },
    expected: { messageId: "wamid.sample01", waId: "15551230001" }
  }
]
