/**
 * Connector operations for Stripe, Shopify, Figma, Google Slides and Dropbox.
 *
 * @since 1.0.0
 */

import { check, int, list, obj, opt, seg, str } from "./Contract.ts"
import type { Example, Fields, Operation } from "./Contract.ts"

const bool = (value: unknown): boolean => {
  check(typeof value === "boolean")
  return value
}

const nullable = (value: unknown): string | null => value === undefined || value === null ? null : str(value)

const orderQuery = "query($id: ID!) { order(id: $id) { id name displayFinancialStatus displayFulfillmentStatus } }"

const orderGid = (input: Fields): string => {
  const id = str(input.orderId)
  check(/^\d+$/.test(id))
  return `gid://shopify/Order/${id}`
}

const nodeId = (input: Fields): string => {
  const id = str(input.nodeId)
  check(!id.includes(","))
  return id
}

const dropboxEntry = (value: unknown): Fields => {
  const entry = obj(value)
  const path = entry.path_display ?? entry.path_lower
  return {
    type: str(entry[".tag"]),
    name: str(entry.name),
    ...(path === undefined ? {} : { path: str(path) }),
    ...(entry.id === undefined ? {} : { id: str(entry.id) }),
    ...(entry.rev === undefined ? {} : { rev: str(entry.rev) }),
    ...(entry.size === undefined ? {} : { size: int(entry.size) })
  }
}

/**
 * Retrieve charges, orders and design nodes, replace slide text, or list a folder.
 *
 * @since 1.0.0
 * @category operations
 */
export const operations: ReadonlyArray<Operation> = [
  // Input: chargeId (required).
  // Output: id, amount, amount_refunded (minor units), currency, refunded, payment_intent (id or null).
  {
    service: "stripe",
    name: "retrieveCharge",
    kind: "read",
    request: (input) => ({ method: "GET", path: `/v1/charges/${seg(input.chargeId)}` }),
    decode: (reply, input) => {
      const charge = obj(reply.body)
      const intent = charge.payment_intent
      const id = str(charge.id)
      check(id === str(input.chargeId))
      return {
        id,
        amount: int(charge.amount),
        amount_refunded: int(charge.amount_refunded),
        currency: str(charge.currency),
        refunded: bool(charge.refunded),
        payment_intent: intent === undefined || intent === null
          ? null
          : typeof intent === "string"
          ? str(intent)
          : str(obj(intent).id)
      }
    }
  },
  // Input: orderId (required, digits). Path is relative to the host-pinned Admin API version base.
  // Output: found, id (gid); when found also name, displayFinancialStatus (nullable), displayFulfillmentStatus (nullable).
  // found false means not accessible to this app (e.g. outside the order window), not proof of absence.
  {
    service: "shopify",
    name: "getOrder",
    kind: "read",
    request: (input) => ({
      method: "POST",
      path: "/graphql.json",
      body: { query: orderQuery, variables: { id: orderGid(input) } },
      encoding: "json"
    }),
    decode: (reply, input) => {
      const id = orderGid(input)
      const body = obj(reply.body)
      const data = obj(body.data)
      if (data.order === null) {
        check(body.errors === undefined || list(body.errors).length === 0)
        return { found: false, id }
      }
      const order = obj(data.order)
      check(str(order.id) === id)
      return {
        found: true,
        id,
        name: str(order.name),
        displayFinancialStatus: nullable(order.displayFinancialStatus),
        displayFulfillmentStatus: nullable(order.displayFulfillmentStatus)
      }
    }
  },
  // Input: fileKey (required), nodeId (required, single API-form id such as 12:6), version (optional version id).
  // Output: fileKey, name, version, lastModified, node (node document object, or null when absent in that version).
  {
    service: "figma-trigger-beta",
    name: "getFileNodes",
    kind: "read",
    request: (input) => {
      const query: Record<string, string> = { ids: nodeId(input) }
      const version = opt(input.version)
      if (version !== undefined) query.version = version
      return { method: "GET", path: `/v1/files/${seg(input.fileKey)}/nodes`, query }
    },
    decode: (reply, input) => {
      const body = obj(reply.body)
      const entry = obj(body.nodes)[nodeId(input)]
      return {
        fileKey: str(input.fileKey),
        name: str(body.name),
        version: str(body.version),
        lastModified: str(body.lastModified),
        node: entry === undefined || entry === null ? null : obj(obj(entry).document)
      }
    }
  },
  // Input: presentationId (required), text (required, non-empty search), replaceText (required, may be empty), matchCase (optional boolean).
  // Output: presentationId, occurrencesChanged (0 when the tag is missing).
  {
    service: "google-slides",
    name: "replaceAllText",
    kind: "write",
    request: (input) => {
      const text = input.text
      const replaceText = input.replaceText
      check(typeof text === "string" && text.length > 0)
      check(typeof replaceText === "string")
      return {
        method: "POST",
        path: `/v1/presentations/${seg(input.presentationId)}:batchUpdate`,
        body: {
          requests: [
            {
              replaceAllText: {
                containsText: {
                  text,
                  ...(input.matchCase === undefined ? {} : { matchCase: bool(input.matchCase) })
                },
                replaceText
              }
            }
          ]
        },
        encoding: "json"
      }
    },
    decode: (reply) => {
      const body = obj(reply.body)
      const result = obj(list(body.replies)[0]).replaceAllText
      const changed = result === undefined ? undefined : obj(result).occurrencesChanged
      return {
        presentationId: str(body.presentationId),
        occurrencesChanged: changed === undefined ? 0 : int(changed)
      }
    }
  },
  // Input: either path (required for the first page; "" is the root, else /…, id:… or ns:…) with optional recursive boolean,
  // or cursor alone (continuation of a previous page).
  // Output: entries [{ type, name, path?, id?, rev?, size? }], cursor, hasMore.
  {
    service: "dropbox",
    name: "listFolder",
    kind: "read",
    request: (input) => {
      if (input.cursor !== undefined) {
        check(input.path === undefined && input.recursive === undefined)
        return {
          method: "POST",
          path: "/2/files/list_folder/continue",
          body: { cursor: str(input.cursor) },
          encoding: "json"
        }
      }
      const path = input.path
      check(typeof path === "string" && /^($|\/.|id:.|ns:.)/.test(path))
      return {
        method: "POST",
        path: "/2/files/list_folder",
        body: {
          path,
          ...(input.recursive === undefined ? {} : { recursive: bool(input.recursive) })
        },
        encoding: "json"
      }
    },
    decode: (reply) => {
      const body = obj(reply.body)
      return {
        entries: list(body.entries).map(dropboxEntry),
        cursor: str(body.cursor),
        hasMore: bool(body.has_more)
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
    input: { chargeId: "ch_sample42" },
    request: { method: "GET", path: "/v1/charges/ch_sample42" },
    reply: {
      status: 200,
      headers: { "content-type": "application/json", "request-id": "req_sample42" },
      body: {
        id: "ch_sample42",
        object: "charge",
        amount: 10000,
        amount_captured: 10000,
        amount_refunded: 2500,
        captured: true,
        created: 1780000000,
        currency: "usd",
        customer: "cus_sample3",
        livemode: false,
        paid: true,
        payment_intent: "pi_sample42",
        refunded: false,
        status: "succeeded"
      }
    },
    expected: {
      id: "ch_sample42",
      amount: 10000,
      amount_refunded: 2500,
      currency: "usd",
      refunded: false,
      payment_intent: "pi_sample42"
    }
  },
  {
    input: { orderId: "730441" },
    request: {
      method: "POST",
      path: "/graphql.json",
      body: {
        query: "query($id: ID!) { order(id: $id) { id name displayFinancialStatus displayFulfillmentStatus } }",
        variables: { id: "gid://shopify/Order/730441" }
      },
      encoding: "json"
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        data: {
          order: {
            id: "gid://shopify/Order/730441",
            name: "#1052",
            displayFinancialStatus: "PAID",
            displayFulfillmentStatus: "UNFULFILLED"
          }
        },
        extensions: {
          cost: {
            requestedQueryCost: 1,
            actualQueryCost: 1,
            throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 1999, restoreRate: 100 }
          }
        }
      }
    },
    expected: {
      found: true,
      id: "gid://shopify/Order/730441",
      name: "#1052",
      displayFinancialStatus: "PAID",
      displayFulfillmentStatus: "UNFULFILLED"
    }
  },
  {
    input: { fileKey: "kY7sampleCheckout42", nodeId: "12:6", version: "780" },
    request: {
      method: "GET",
      path: "/v1/files/kY7sampleCheckout42/nodes",
      query: { ids: "12:6", version: "780" }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        name: "Checkout",
        lastModified: "2026-05-04T10:15:00Z",
        thumbnailUrl: "https://example.invalid/thumbnails/sample.png",
        version: "780",
        role: "viewer",
        editorType: "figma",
        nodes: {
          "12:6": {
            document: {
              id: "12:6",
              name: "Payment",
              type: "FRAME",
              children: [{ id: "12:7", name: "Total", type: "TEXT", characters: "Total due" }]
            },
            components: {},
            componentSets: {},
            schemaVersion: 0,
            styles: {}
          }
        }
      }
    },
    expected: {
      fileKey: "kY7sampleCheckout42",
      name: "Checkout",
      version: "780",
      lastModified: "2026-05-04T10:15:00Z",
      node: {
        id: "12:6",
        name: "Payment",
        type: "FRAME",
        children: [{ id: "12:7", name: "Total", type: "TEXT", characters: "Total due" }]
      }
    }
  },
  {
    input: {
      presentationId: "1AbcSampleDeck42",
      text: "{{period}}",
      replaceText: "Q3",
      matchCase: true
    },
    request: {
      method: "POST",
      path: "/v1/presentations/1AbcSampleDeck42:batchUpdate",
      body: {
        requests: [
          {
            replaceAllText: {
              containsText: { text: "{{period}}", matchCase: true },
              replaceText: "Q3"
            }
          }
        ]
      },
      encoding: "json"
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json; charset=UTF-8" },
      body: {
        presentationId: "1AbcSampleDeck42",
        replies: [{ replaceAllText: { occurrencesChanged: 2 } }],
        writeControl: { requiredRevisionId: "rev-sample-9" }
      }
    },
    expected: { presentationId: "1AbcSampleDeck42", occurrencesChanged: 2 }
  },
  {
    input: { path: "/Delivery/May", recursive: true },
    request: {
      method: "POST",
      path: "/2/files/list_folder",
      body: { path: "/Delivery/May", recursive: true },
      encoding: "json"
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: {
        entries: [
          {
            ".tag": "folder",
            name: "Archive",
            path_lower: "/delivery/may/archive",
            path_display: "/Delivery/May/Archive",
            id: "id:sampleFolderAAAAAAAAAAB"
          },
          {
            ".tag": "file",
            name: "Receipt.pdf",
            path_lower: "/delivery/may/receipt.pdf",
            path_display: "/Delivery/May/Receipt.pdf",
            id: "id:sampleFileAAAAAAAAAAAC",
            client_modified: "2026-05-03T09:00:00Z",
            server_modified: "2026-05-03T09:00:05Z",
            rev: "015f9a8b3c0000000000008",
            size: 4200,
            is_downloadable: true,
            content_hash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
          }
        ],
        cursor: "AAFsampleCursor42",
        has_more: true
      }
    },
    expected: {
      entries: [
        {
          type: "folder",
          name: "Archive",
          path: "/Delivery/May/Archive",
          id: "id:sampleFolderAAAAAAAAAAB"
        },
        {
          type: "file",
          name: "Receipt.pdf",
          path: "/Delivery/May/Receipt.pdf",
          id: "id:sampleFileAAAAAAAAAAAC",
          rev: "015f9a8b3c0000000000008",
          size: 4200
        }
      ],
      cursor: "AAFsampleCursor42",
      hasMore: true
    }
  }
]
