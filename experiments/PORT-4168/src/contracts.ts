/**
 * What each provider lets us prove about a write whose answer was lost.
 *
 * Every plan starts as the shipped catalog's own `Request`; a contract only
 * adds an identity to it. The provider behavior named here comes from memory
 * of public API documentation and was NOT checked against a live provider.
 */
import type { Connectors } from "@smthrs/integrations"

type Operation = Connectors.Operation
type Plan = Connectors.Request
type Reply = Connectors.Reply
type Fields = Connectors.Fields

interface Findable {
  readonly find: (input: Fields, identity: string) => Plan
  /** The created object as a reply the catalog's decoder accepts, or undefined for none. */
  readonly found: (reply: Reply) => Reply | undefined
}

export type Contract =
  /** The provider refuses a second object with our id, so sending again is always safe. */
  | (Findable & { readonly mode: "claim"; readonly stamp: (plan: Plan, identity: string) => Plan })
  /**
   * We can search for our marker, but the search may lag and the send may
   * still be in flight. Only a miss that starts `settleMs` after the newest
   * send counts as absence.
   */
  | (Findable & {
    readonly mode: "marker"
    readonly settleMs: number
    readonly stamp: (plan: Plan, identity: string) => Plan
  })
  /** The write sets a state we can read back and compare with what was there before. */
  | {
    readonly mode: "state"
    readonly settleMs: number
    readonly read: (input: Fields) => Plan
    readonly value: (reply: Reply) => string
    readonly wanted: (input: Fields) => string
  }
  /** Nothing to search, but the provider calls us back with our identity. */
  | { readonly mode: "callback"; readonly stamp: (plan: Plan, identity: string) => Plan }
  /** No evidence is available. */
  | { readonly mode: "opaque"; readonly check: string }

const body = (plan: Plan): Record<string, any> => plan.body as Record<string, any>

export const contracts = (options: { readonly settleMs: number; readonly callbackUrl?: string }) =>
  ({
    linear: {
      mode: "claim",
      stamp: (plan, id) => ({
        ...plan,
        body: { ...body(plan), variables: { input: { ...body(plan).variables.input, id } } }
      }),
      find: (_input, id) => ({
        method: "POST",
        path: "/graphql",
        encoding: "json",
        body: {
          query: "query($id:String!){issue(id:$id){id title identifier url state{name} assignee{id}}}",
          variables: { id }
        }
      }),
      found: (reply) => {
        const issue = (reply.body as any)?.data?.issue
        return issue ? { status: 200, body: { data: { issueCreate: { success: true, issue } } } } : undefined
      }
    },
    "jira-software": {
      mode: "marker",
      settleMs: options.settleMs,
      stamp: (plan, id) => {
        const fields = body(plan).fields
        return { ...plan, body: { fields: { ...fields, labels: [...(fields.labels ?? []), `smthrs-${id}`] } } }
      },
      find: (_input, id) => ({
        method: "GET",
        path: "/rest/api/3/search/jql",
        query: { jql: `labels = "smthrs-${id}"`, fields: "summary" }
      }),
      found: (reply) => {
        const issues = (reply.body as any)?.issues
        if (!Array.isArray(issues)) throw new Error("unreadable search")
        return issues.length > 0 ? { status: 201, body: issues[0] } : undefined
      }
    },
    trello: {
      mode: "state",
      settleMs: options.settleMs,
      read: (input) => ({ method: "GET", path: `/1/cards/${encodeURIComponent(String(input.cardId))}` }),
      value: (reply) => String((reply.body as any).idList),
      wanted: (input) => String(input.listId)
    },
    ...(options.callbackUrl === undefined ? {} : {
      twilio: {
        mode: "callback",
        stamp: (plan, id) => ({
          ...plan,
          body: { ...body(plan), StatusCallback: `${options.callbackUrl}?write=${id}` }
        })
      } satisfies Contract
    }),
    telegram: { mode: "opaque", check: "open the chat and look for the message" }
  }) satisfies Record<string, Contract> as Record<string, Contract>

export type { Fields, Operation, Plan, Reply }
