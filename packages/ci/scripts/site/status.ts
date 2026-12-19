import { Html, HtmlServer } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import manifest from "../../package.json" with { type: "json" }
import { responseStyles } from "./theme.ts"

type Verdict = "passing" | "degraded" | "unknown"
type Snapshot = {
  overall: Verdict
  components: Record<"preview" | "defaultInstall" | "site" | "cloud", Verdict>
  at: number | null
  checks: Array<{ name: string; ok: number | null; ms: number | null }>
}

const headline = {
  passing: "All availability checks passed",
  degraded: "Some checks failed",
  unknown: "Current results incomplete or unavailable"
}

// Like the static guides, use the catalog's Effect UI renderer. No browser JS
// or call to a second host is required to read the most recent probe results.
export async function renderStatus(report: Snapshot) {
  const { preview, defaultInstall, site, cloud } = report.components
  const result = { passing: "passed", degraded: "failed", unknown: "unknown" }
  const page = Html.component({ name: "CIStatus", model: Schema.Struct({}), message: Schema.Never }).make({
    init: () => ({}),
    update: ($) => $.model,
    view: (h) =>
      h.main.children(
        h.a.attr("href", "/").children("← Smithers CI"),
        h.h1.children("Smithers CI and Cloud status"),
        h.h2.class("component-" + preview).children("Pinned preview checks " + result[preview]),
        ...(preview === "passing" ?
          [
            h.p.children(
              h.a.attr("href", "/docs/getting-started/quickstart").children("Run locally on Linux with bubblewrap"),
              h.code.children("npx --yes smithers-ci@" + manifest.version + " --commits 10 --json")
            )
          ] :
          []),
        h.ul.children(
          h.li.class("component-" + defaultInstall).children("Default npm install " + result[defaultInstall]),
          h.li.class("component-" + cloud).children("Cloud checks " + result[cloud]),
          h.li.class("component-" + site).children("Site checks " + result[site])
        ),
        h.h2.class(report.overall).children(headline[report.overall]),
        h.p.children(
          report.at === null ?
            "No verified check time." :
            "Last check at " + new Date(report.at).toISOString().slice(0, 19).replace("T", " ") + " UTC."
        ),
        h.table.children(
          h.thead.children(
            h.tr.children(...["Check", "Result", "Time"].map((label) => h.th.attr("scope", "col").children(label)))
          ),
          h.tbody.children(...report.checks.map(({ name, ok, ms }) =>
            h.tr.children(
              h.th.attr("scope", "row").children(name === "measurement" ? "Summary storage readable" : name),
              h.td.children(ok === null ? "Unknown" : ok ? "Passed" : "Failed"),
              h.td.children(ms === null ? "—" : ms + " ms")
            )
          ))
        ),
        h.p.children(
          "Refresh for the latest results. Missing checks and results five minutes old or older show as unknown."
        ),
        h.p.children(
          "Local and self-hosted CI are free. Smithers Cloud is available by private waitlist. The sign-in checks confirm that anonymous requests are refused. They don’t test waitlist notifications or builds."
        ),
        h.nav.children(
          h.a.attr("href", "/docs#report-issue").children("Report an issue"),
          " · ",
          h.a.attr("href", "mailto:support@smithers.sh").children("Email support"),
          " · ",
          h.a.attr("href", "/contact").children("Contact form"),
          " · ",
          h.a.attr("href", "/api/status").children("View JSON")
        )
      )
  })
  const { html } = await Effect.runPromise(HtmlServer.renderToHtml(page, {}, { static: true }))
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Smithers CI and Cloud status</title>
<style>
${responseStyles}
h2 { font-size: 1.2rem; margin: 0; color: var(--warning) }
.passing, .component-passing { color: var(--green) }
.degraded, .component-degraded { color: var(--bad) }
code { display: block; margin-top: .35rem; font: .9rem var(--mono); overflow-wrap: anywhere }
table { border-collapse: collapse; width: 100%; text-align: left; font-variant-numeric: tabular-nums }
th, td { padding: .65rem .25rem; border-bottom: 1px solid var(--line); overflow-wrap: anywhere }
tbody th { font-weight: 400 }
tbody th::first-letter { text-transform: uppercase }
tr > :last-child { text-align: right; color: var(--muted) }
@media (max-width: 26rem) { th, td { padding: .55rem .2rem } table { font-size: .88rem } }
</style></head><body class="response">${html}</body></html>`
}
