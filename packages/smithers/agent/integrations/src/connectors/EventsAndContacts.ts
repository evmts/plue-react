/**
 * Connector operations for Intercom, QuickBooks, Typeform, Calendly and Twilio.
 *
 * @since 1.0.0
 */

import { check, list, num, obj, opt, seg, str } from "./Contract.ts"
import type { Example, Fields, Operation } from "./Contract.ts"

const E164 = /^\+[1-9]\d{1,14}$/
const ACCOUNT_SID = /^AC[0-9a-fA-F]{32}$/
const INVITEE_EVENTS: ReadonlyArray<string> = ["invitee.created", "invitee.canceled"]

/** Treats provider null as absent. */
function some(value: unknown): unknown {
  return value === null ? undefined : value
}

function phone(value: unknown): string {
  const text = str(value)
  check(E164.test(text))
  return text
}

/**
 * Search contacts, read invoices, consume verified form and invitee events, or send SMS.
 *
 * @since 1.0.0
 * @category operations
 */
export const operations: ReadonlyArray<Operation> = [
  // Input: email (required, sent verbatim), startingAfter (optional cursor).
  // Output: contacts [{ id, email, role }] (never merged), nextCursor (only when the provider supplies one).
  {
    service: "intercom",
    name: "searchContacts",
    kind: "read",
    request: (input) => {
      const email = str(input.email)
      const cursor = opt(input.startingAfter)
      const query = { field: "email", operator: "=", value: email }
      return {
        method: "POST",
        path: "/contacts/search",
        body: cursor === undefined ? { query } : { query, pagination: { starting_after: cursor } },
        encoding: "json"
      }
    },
    decode: (reply) => {
      const body = obj(reply.body)
      const contacts = list(body.data).map((item) => {
        const contact = obj(item)
        return { id: str(contact.id), email: str(contact.email), role: str(contact.role) }
      })
      const pages = some(body.pages)
      const next = pages === undefined ? undefined : some(obj(pages).next)
      const cursor = next === undefined ? undefined : opt(some(obj(next).starting_after))
      return cursor === undefined ? { contacts } : { contacts, nextCursor: cursor }
    }
  },
  // Input: realmId (required text), invoiceId (required text).
  // Output: id, totalAmount, balance (outstanding), docNumber (display number, when present), currency (when present).
  {
    service: "quickbooks-online",
    name: "getInvoice",
    kind: "read",
    request: (input) => ({
      method: "GET",
      path: `/v3/company/${seg(input.realmId)}/invoice/${seg(input.invoiceId)}`
    }),
    decode: (reply, input) => {
      const invoice = obj(obj(reply.body).Invoice)
      const id = str(invoice.Id)
      check(id === str(input.invoiceId))
      const docNumber = opt(some(invoice.DocNumber))
      const currencyRef = some(invoice.CurrencyRef)
      const currency = currencyRef === undefined ? undefined : str(obj(currencyRef).value)
      return {
        id,
        totalAmount: num(invoice.TotalAmt),
        balance: num(invoice.Balance),
        ...(docNumber === undefined ? {} : { docNumber }),
        ...(currency === undefined ? {} : { currency })
      }
    }
  },
  // Input: formId (required, configured form scope).
  // Output: eventId, formId, token (stable per response, dedupe key), answers [{ fieldId, type, value }]
  // (omitted answers stay absent, false and 0 are kept), submittedAt (when present).
  {
    service: "typeform-trigger",
    name: "receiveFormResponse",
    kind: "event",
    request: (input) => ({
      method: "EVENT",
      path: "/formResponse",
      body: { formId: str(input.formId) }
    }),
    decode: (reply, input) => {
      const body = obj(reply.body)
      check(body.event_type === "form_response")
      const response = obj(body.form_response)
      const formId = str(response.form_id)
      check(formId === str(input.formId))
      const rawAnswers = some(response.answers)
      const answers = (rawAnswers === undefined ? [] : list(rawAnswers)).map((item) => {
        const answer = obj(item)
        const type = str(answer.type)
        const value = answer[type]
        check(value !== undefined)
        return { fieldId: str(obj(answer.field).id), type, value }
      })
      const submittedAt = opt(some(response.submitted_at))
      return {
        eventId: str(body.event_id),
        formId,
        token: str(response.token),
        answers,
        ...(submittedAt === undefined ? {} : { submittedAt })
      }
    }
  },
  // Input: organization (required URI, configured scope), user (optional URI, narrows scope to one user).
  // Output: type ("invitee.created" | "invitee.canceled"), inviteeUri, eventUri, rescheduled (false when absent).
  {
    service: "calendly",
    name: "receiveInviteeChange",
    kind: "event",
    request: (input) => {
      const organization = str(input.organization)
      const user = opt(input.user)
      return {
        method: "EVENT",
        path: "/invitee",
        body: user === undefined
          ? { events: INVITEE_EVENTS, organization, scope: "organization" }
          : { events: INVITEE_EVENTS, organization, user, scope: "user" }
      }
    },
    decode: (reply) => {
      const body = obj(reply.body)
      const type = str(body.event)
      check(INVITEE_EVENTS.includes(type))
      const payload = obj(body.payload)
      return {
        type,
        inviteeUri: str(payload.uri),
        eventUri: str(payload.event),
        rescheduled: payload.rescheduled === true
      }
    }
  },
  // Input: accountSid, to (E.164), from (E.164), body (text, at most 1600 chars); all required.
  // Output: sid, status (provider status; "queued" is not delivery proof).
  {
    service: "twilio",
    name: "sendSms",
    kind: "write",
    request: (input) => {
      const accountSid = str(input.accountSid)
      check(ACCOUNT_SID.test(accountSid))
      const text = str(input.body)
      check(text.length <= 1600)
      return {
        method: "POST",
        path: `/2010-04-01/Accounts/${seg(accountSid)}/Messages.json`,
        body: { To: phone(input.to), From: phone(input.from), Body: text },
        encoding: "form"
      }
    },
    decode: (reply) => {
      const message = obj(reply.body)
      return { sid: str(message.sid), status: str(message.status) }
    }
  }
]

// Synthetic identifiers and fictional numbers for offline fixtures only.
const sampleAccount = "AC" + "0".repeat(32)
/**
 * Offline requests and replies paired by index with this module’s operations.
 *
 * @since 1.0.0
 * @category examples
 */
export const examples: ReadonlyArray<Example> = [
  {
    input: { email: "dana+billing@example.com" },
    request: {
      method: "POST",
      path: "/contacts/search",
      body: { query: { field: "email", operator: "=", value: "dana+billing@example.com" } },
      encoding: "json"
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: {
        type: "list",
        total_count: 3,
        data: [
          {
            type: "contact",
            id: "6512f0a1c3e4a9b7d8f01234",
            external_id: null,
            role: "lead",
            email: "dana+billing@example.com",
            name: null
          },
          {
            type: "contact",
            id: "6512f0b7c3e4a9b7d8f05678",
            external_id: "cust_8841",
            role: "user",
            email: "dana+billing@example.com",
            name: "Dana Reyes"
          }
        ],
        pages: {
          type: "pages",
          page: 1,
          per_page: 2,
          total_pages: 2,
          next: { page: 2, starting_after: "WzE3MDk2NTM0MDAwMDAsIjY1MTJmMGI3IiwyXQ==" }
        }
      }
    },
    expected: {
      contacts: [
        { id: "6512f0a1c3e4a9b7d8f01234", email: "dana+billing@example.com", role: "lead" },
        { id: "6512f0b7c3e4a9b7d8f05678", email: "dana+billing@example.com", role: "user" }
      ],
      nextCursor: "WzE3MDk2NTM0MDAwMDAsIjY1MTJmMGI3IiwyXQ=="
    }
  },
  {
    input: { realmId: "9130347596842386", invoiceId: "17" },
    request: { method: "GET", path: "/v3/company/9130347596842386/invoice/17" },
    reply: {
      status: 200,
      headers: { "content-type": "application/json;charset=UTF-8" },
      body: {
        Invoice: {
          Id: "17",
          SyncToken: "2",
          DocNumber: "1008",
          TxnDate: "2026-11-30",
          DueDate: "2026-12-30",
          CustomerRef: { value: "4", name: "Harbor Street Bakery" },
          CurrencyRef: { value: "USD", name: "United States Dollar" },
          TotalAmt: 120,
          Balance: 20
        },
        time: "2026-12-19T10:14:22.118-08:00"
      }
    },
    expected: { id: "17", docNumber: "1008", totalAmount: 120, balance: 20, currency: "USD" }
  },
  {
    input: { formId: "lT4Z3j" },
    request: { method: "EVENT", path: "/formResponse", body: { formId: "lT4Z3j" } },
    reply: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: {
        event_id: "01JFC8Q2M7X4T9B6ZKDHW3NV5R",
        event_type: "form_response",
        form_response: {
          form_id: "lT4Z3j",
          token: "a3a12ec67a1365927098a606107fac15",
          landed_at: "2026-12-19T15:02:11Z",
          submitted_at: "2026-12-19T15:03:40Z",
          definition: {
            id: "lT4Z3j",
            title: "Onboarding survey",
            fields: [
              { id: "k9Xb2QpL", type: "yes_no", title: "Subscribe to updates?" },
              { id: "Zr8mVt4c", type: "number", title: "How many seats?" },
              { id: "Hq3nLw7d", type: "short_text", title: "Anything else?" }
            ]
          },
          answers: [
            { type: "boolean", boolean: false, field: { id: "k9Xb2QpL", type: "yes_no", ref: "subscribe" } },
            { type: "number", number: 0, field: { id: "Zr8mVt4c", type: "number", ref: "seats" } }
          ]
        }
      }
    },
    expected: {
      eventId: "01JFC8Q2M7X4T9B6ZKDHW3NV5R",
      formId: "lT4Z3j",
      token: "a3a12ec67a1365927098a606107fac15",
      submittedAt: "2026-12-19T15:03:40Z",
      answers: [
        { fieldId: "k9Xb2QpL", type: "boolean", value: false },
        { fieldId: "Zr8mVt4c", type: "number", value: 0 }
      ]
    }
  },
  {
    input: { organization: "https://api.calendly.com/organizations/BBDHEFGA3KLMNOPQ" },
    request: {
      method: "EVENT",
      path: "/invitee",
      body: {
        events: ["invitee.created", "invitee.canceled"],
        organization: "https://api.calendly.com/organizations/BBDHEFGA3KLMNOPQ",
        scope: "organization"
      }
    },
    reply: {
      status: 200,
      headers: { "content-type": "application/json" },
      body: {
        created_at: "2026-12-19T16:20:05.000000Z",
        created_by: "https://api.calendly.com/users/FDCA72KJHG5TREWQ",
        event: "invitee.canceled",
        payload: {
          uri: "https://api.calendly.com/scheduled_events/GBGBDCAADAEDCRZ2/invitees/AFKJ45HGTY67PLMN",
          event: "https://api.calendly.com/scheduled_events/GBGBDCAADAEDCRZ2",
          email: "morgan@example.com",
          name: "Morgan Lee",
          status: "canceled",
          rescheduled: true,
          cancellation: { canceled_by: "Morgan Lee", reason: "Moving to Thursday", canceler_type: "invitee" },
          created_at: "2026-12-12T09:41:17.000000Z",
          updated_at: "2026-12-19T16:20:04.000000Z"
        }
      }
    },
    expected: {
      type: "invitee.canceled",
      inviteeUri: "https://api.calendly.com/scheduled_events/GBGBDCAADAEDCRZ2/invitees/AFKJ45HGTY67PLMN",
      eventUri: "https://api.calendly.com/scheduled_events/GBGBDCAADAEDCRZ2",
      rescheduled: true
    }
  },
  {
    input: {
      accountSid: sampleAccount,
      to: "+12025550121",
      from: "+12025550122",
      body: "Your order #1008 has shipped."
    },
    request: {
      method: "POST",
      path: `/2010-04-01/Accounts/${sampleAccount}/Messages.json`,
      body: { To: "+12025550121", From: "+12025550122", Body: "Your order #1008 has shipped." },
      encoding: "form"
    },
    reply: {
      status: 201,
      headers: { "content-type": "application/json" },
      body: {
        sid: "sample-message",
        account_sid: sampleAccount,
        to: "+12025550121",
        from: "+12025550122",
        body: "Your order #1008 has shipped.",
        status: "queued",
        direction: "outbound-api",
        num_segments: "1",
        error_code: null,
        error_message: null,
        date_created: "Sat, 19 Dec 2026 16:45:12 +0000"
      }
    },
    expected: { sid: "sample-message", status: "queued" }
  }
]
