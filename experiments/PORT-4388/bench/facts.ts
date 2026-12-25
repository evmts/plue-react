/** The host facts a plugin loads against: the app's own row schemas, and one flow. */
import type { Load } from "@smthrs/plugin"
// The original schema, resolved by the bundler from the checkout.
import { BUG_REPORT_ROW } from "original/apps/mvp/src/features/bugs/contract.ts"
import { OBSERVED_SESSION_ROW } from "original/apps/mvp/src/features/fleet/globalSchema.ts"
import { AGENT_RUN_ROW } from "original/apps/mvp/src/features/fleet/schema.ts"

/** What this bench's host implements and knows. */
export const hostFacts = (api: string): Load.HostFacts => ({
  api,
  points: ["views", "slots", "commands", "keybindings"],
  catalog: new Map([
    [
      "app/navigate",
      {
        capabilities: [],
        minimum: "anyone",
        personOnly: false,
        system: true,
        payload: { type: "object", properties: { to: { type: "string" } }, required: ["to"] }
      }
    ]
  ]),
  queries: new Map([
    ["core/agent-runs", AGENT_RUN_ROW as never],
    ["core/bug-reports", BUG_REPORT_ROW as never],
    ["core/fleet-sessions", OBSERVED_SESSION_ROW as never]
  ]),
  tierCap: { "built-in": () => true, repository: () => true, personal: () => true }
})
