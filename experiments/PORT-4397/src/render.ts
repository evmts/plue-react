/**
 * Plain-text answers for a terminal or a log.
 *
 * Every operation is printed through `Permission.formatError`, so a line shows
 * what the run would fail with, and text from a policy cannot forge a line.
 */
import { Capability, Permission } from "@smthrs/capability"
import type { Cause, Change, Difference, Explanation, Repair, Report } from "./preflight.ts"

/** One escaped, bounded field, by way of the package's own renderer. */
const safe = (text: string): string =>
  Permission.formatError(Permission.permissionDenied(Capability.make("jj:status", ""), text)).slice(
    "permission_denied: jj:status:: ".length
  )

const causeText = (cause: Cause): string => {
  switch (cause.kind) {
    case "rule":
      return `${cause.ruleset === 0 ? "configured" : `ruleset ${cause.ruleset}`} rule ${cause.index + 1}, ${
        cause.rule.effect
      } ${safe(Capability.format(cause.rule.pattern))}`
    case "silence":
      return "no rule matches"
    case "ceiling":
      return "outside the capability ceiling"
    case "path":
      return "the path is not canonical"
  }
}

const verb = { allow: "allows", ask: "asks", deny: "denies" } as const

const others = (actions: ReadonlyArray<string>): string =>
  actions.length > 1 ? ` (and ${actions.length - 1} more actions)` : ""

/** One line per declared capability, and one per way it stops. */
export const renderReport = (report: Report): string =>
  report.claims.flatMap((claim) => [
    `${claim.status.toUpperCase().padEnd(10)} ${safe(claim.declared)}`,
    ...claim.stops.map((stop) =>
      `           ${verb[stop.decision]} at ${safe(Capability.format(stop.example))}${others(stop.actions)}: ${
        causeText(stop.cause)
      }`
    )
  ]).join("\n")

const side = (explanation: Explanation): string => `${explanation.decision} (${causeText(explanation.cause)})`

const changeLine = (change: Change): string =>
  `${safe(Capability.format(change.example))}${others(change.actions)}: ${side(change.from)} -> ${side(change.to)}`

/** One line per kind of change, then whether that is all of them. */
export const renderDifference = (difference: Difference): string =>
  [
    ...difference.changes.map(changeLine),
    !difference.complete
      ? "UNDECIDED: the search stopped early, so other changes may exist."
      : difference.changes.length === 0
      ? "No operation is decided differently."
      : "No other kind of change exists."
  ].join("\n")

/** The missing grants, what each one overrides, and what no grant fixes. */
export const renderRepair = (repair: Repair): string =>
  [
    ...repair.grants.flatMap((grant) => [
      `ADD        allow ${safe(Capability.format(grant.pattern))}`,
      ...grant.overrides.map((change) => `           overrides ${changeLine(change)}`)
    ]),
    repair.grants.length === 0
      ? ""
      : repair.at === undefined
      ? "           add as a ruleset after configured policy: no place inside it keeps every denial"
      : `           insert as configured rule ${repair.at + 1}: there they lift no denial`,
    renderReport({ ...repair.remaining, claims: repair.remaining.claims.filter((claim) => claim.status !== "clear") })
  ].filter((line) => line !== "").join("\n")
