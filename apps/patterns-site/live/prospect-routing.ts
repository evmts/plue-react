import * as Schema from "effect/Schema"
import { researchFlow } from "./research.ts"

const Text = Schema.String.check(Schema.isPattern(/^(?=.*[\p{L}\p{N}])[^\p{Cc}\p{Zl}\p{Zp}]+$/u), Schema.isMaxLength(400))
const Domain = Schema.String.check(Schema.isPattern(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/i), Schema.isMaxLength(253))
// Nullable links are required, so a misspelled field is an error instead of a missed account.
export const Data = Schema.Struct({
  owners: Schema.Array(Schema.Struct({ id: Text, active: Schema.Boolean })).check(Schema.isMaxLength(100)),
  accounts: Schema.Array(Schema.Struct({ id: Text, name: Text, domain: Schema.NullOr(Domain), owner: Schema.NullOr(Text) })).check(Schema.isMaxLength(100)),
  territories: Schema.Array(Schema.Struct({ id: Text, region: Text, owner: Text })).check(Schema.isMaxLength(100)),
  prospects: Schema.Array(Schema.Struct({
    id: Text, name: Text, account: Schema.NullOr(Text), domain: Schema.NullOr(Domain), region: Schema.NullOr(Text)
  })).check(Schema.isMinLength(1), Schema.isMaxLength(100))
})

const key = (value: string) => value.normalize("NFKC").replace(/\p{Cf}/gu, "").trim().replace(/\s+/g, " ").toLowerCase()
const site = (value: string) => value.toLowerCase().replace(/^www\./, "")

/** Account ownership beats territory. A linked account that can't be routed goes to review, never to a territory. */
export function assess({ owners, accounts, territories, prospects }: typeof Data.Type) {
  const routes = prospects.map(prospect => {
    const { id, name } = prospect
    const review = (reason: string) => ({ prospect: id, name, decision: "review" as const, owner: null, basis: null, reason })
    const route = (ownerId: string, basis: "account" | "territory", source: string) => {
      const found = owners.filter(owner => key(owner.id) === key(ownerId))
      if (!found.length) return review("Owner " + ownerId + " of " + source + " is not listed")
      if (found.length > 1) return review("Owner " + ownerId + " of " + source + " is listed twice")
      if (!found[0].active) return review("Owner " + ownerId + " of " + source + " is inactive")
      return { prospect: id, name, decision: "route" as const, owner: found[0].id, basis, reason: source }
    }
    const domain = prospect.domain === null ? null : site(prospect.domain)
    if (prospects.filter(other => key(other.id) === key(id)).length > 1) return review("Prospect ID " + id + " is listed twice")
    if (domain !== null && prospects.filter(other => other.domain !== null && site(other.domain) === domain).length > 1) {
      return review("More than one prospect uses " + domain)
    }
    const byId = prospect.account === null ? [] : accounts.filter(account => key(account.id) === key(prospect.account!))
    if (prospect.account !== null && !byId.length) return review("Account " + prospect.account + " is not listed")
    const byDomain = domain === null ? [] : accounts.filter(account => account.domain !== null && site(account.domain) === domain)
    const linked = [...new Set([...byId, ...byDomain])]
    if (linked.length > 1) return review("Accounts conflict: " + linked.map(account => account.id).join(", "))
    if (linked.length) {
      const [account] = linked
      // A domain can lead to an account whose ID another record also claims.
      if (accounts.filter(other => key(other.id) === key(account.id)).length > 1) return review("Account ID " + account.id + " is listed twice")
      return account.owner === null ? review("Account " + account.id + " has no owner") : route(account.owner, "account", "account " + account.id)
    }
    const namesakes = accounts.filter(account => key(account.name) === key(name))
    if (namesakes.length) return review("Name matches account " + namesakes.map(account => account.id).join(", ") + "; confirm the link")
    if (prospect.region === null) return review("No account or region")
    const rules = territories.filter(territory => key(territory.region) === key(prospect.region!))
    if (!rules.length) return review("No territory covers " + prospect.region)
    if (rules.length > 1) return review("Territories conflict: " + rules.map(rule => rule.id).join(", "))
    if (territories.filter(other => key(other.id) === key(rules[0].id)).length > 1) return review("Territory ID " + rules[0].id + " is listed twice")
    return route(rules[0].owner, "territory", "territory " + rules[0].id)
  })
  return { decision: routes.every(item => item.decision === "route") ? "routed" as const : "review" as const, routes }
}
export function evaluate(data: typeof Data.Type) {
  const { routes } = assess(data)
  const routed = routes.filter(item => item.decision === "route")
  return [routed.length + " of " + routes.length + " prospects have a proposed owner",
    ...routes.filter(item => item.decision === "review").map(item => ["Review", item.prospect, item.name, item.reason].join(" · ")),
    ...routed.map(item => ["Route", item.prospect, item.name, item.owner, item.reason].join(" · ")),
    "Next: " + (routed.length < routes.length ? "resolve the reviews, then update the CRM." : "update the CRM.") + " No CRM changes made."].join("\n")
}
export const { flow, trigger, layer, run } = researchFlow("prospect-routing", "Sales prospect routing", Data, evaluate)
export default flow
