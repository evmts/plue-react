import { renderRepoPrompt } from "./RepoPrompt.ts"
import { cloudSalesEnabled } from "../protocol/CloudAccess.ts"
import type { Html } from "@effect/ui/html"

const SOURCE_URL = "https://github.com/smithersai/smithers"
export const CI_URL = "https://ci.smithers.sh/"
export const PATTERNS_URL = "https://patterns.smithers.sh"
export const FLOWS_GUIDE_URL = "/docs/durable-flows/"

export const LANDING_TAGLINE = "Optimizing agentic workflows"
export const LANDING_TITLE = `Smithers · ${LANDING_TAGLINE}`
export const CI_DESCRIPTION = "Reuse checks when their inputs haven’t changed. Run likely failures first based on past pull requests."

/** The hosted sandbox preview's import envelope (README: 100 files, 4 MiB in total). */
export const HOSTED_ENVELOPE = "Public GitHub repositories under 100 files and 4 MiB."

export const PROJECTS = [
  {
    id: "flows", name: "Smithers Flows", href: FLOWS_GUIDE_URL,
    description: "Resume workflows from the last completed step.",
    icon: "M3 9h6v6H3zM15 3h6v6h-6zM15 15h6v6h-6zM9 12h3V6h3m-3 6v6h3",
  },
  {
    id: "vibe", name: "VibeLang", href: "https://vibelang.sh",
    description: "Customize the syntax of your TypeScript project.",
    icon: "M2 12h3l3-8 4 16 4-16 3 8h3",
  },
  {
    id: "agent", name: "Smithers Agents", href: "/docs/local-quickstart/",
    description: "Build agents with tools and human approvals.",
    icon: "M8 4V2h8v2M5 7h14v13H5zM2 11v5m20-5v5M9 12v2m6-2v2",
  },
  {
    id: "zmux", name: "zmux", href: "https://smithersai.github.io/zmux/",
    description: "Share persistent terminal sessions with agents.",
    icon: "M4 6l6 6-6 6m9 0h7",
  },
  {
    id: "factory", name: "Smithers Factory", href: "https://factory.smithers.sh",
    description: "Build software from editable prompts.",
    icon: "M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
  },
  {
    id: "patterns", name: "Patterns", href: PATTERNS_URL,
    description: "Explore visual recipes for coordinating agents.",
    icon: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  },
] as const

/** The Smithers box-drawing wordmark, matching @smthrs/ui Wordmark.tsx geometry. */
const WORDMARK: ReadonlyArray<string> = [
  "███████╗███╗   ███╗██╗████████╗██╗  ██╗███████╗██████╗ ███████╗",
  "██╔════╝████╗ ████║██║╚══██╔══╝██║  ██║██╔════╝██╔══██╗██╔════╝",
  "███████╗██╔████╔██║██║   ██║   ███████║█████╗  ██████╔╝███████╗",
  "╚════██║██║╚██╔╝██║██║   ██║   ██╔══██║██╔══╝  ██╔══██╗╚════██║",
  "███████║██║ ╚═╝ ██║██║   ██║   ██║  ██║███████╗██║  ██║███████║",
  "╚══════╝╚═╝     ╚═╝╚═╝   ╚═╝   ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚══════╝",
]

const INK: Readonly<Record<string, string>> = {
  "█": "M0 0h10v18H0z",
  "═": "M0 5h10v2H0zM0 11h10v2H0z",
  "║": "M2 0h2v18H2zM7 0h2v18H7z",
  "╔": "M2 5h8v2H4v11H2zM7 11h3v2H9v5H7z",
  "╗": "M0 5h9v13H7V7H0zM0 11h4v7H2v-5H0z",
  "╚": "M2 0h2v11h6v2H2zM7 0h2v5h1v2H7z",
  "╝": "M7 0h2v13H0v-2h7zM2 0h2v7H0V5h2z",
}

export const renderWordmark = <Msg>(h: Html.H<Msg>) =>
  h.svg
    .class("landing-wordmark")
    .attr("aria-hidden", "true")
    .attr("viewBox", `0 0 ${WORDMARK[0]!.length * 10} ${WORDMARK.length * 18}`)
    .attr("width", "608")
    .attr("height", "104")
    .children(
      WORDMARK.map((line, row) =>
        h.g.key(`row-${row}`).children(
          [...line].flatMap((cell, col) => {
            const d = INK[cell]
            return d
              ? [
                  h.path
                    .key(`c-${row}-${col}`)
                    .attr("d", d)
                    .attr("transform", `translate(${col * 10} ${row * 18})`),
                ]
              : []
          }),
        ),
      ),
    )

export const renderLanding = <Msg>(h: Html.H<Msg>) =>
  h.div.class("landing").children(
    h.header.class("landing-header").children(
      h.h1.class("landing-title").attr("aria-label", "Smithers").children(renderWordmark(h)),
      h.p.class("landing-tagline").children(LANDING_TAGLINE),
      h.nav.class("landing-top").attr("aria-label", "Site").children(
        h.a.attr("href", "/pricing").attr("target", "_self").children(cloudSalesEnabled(import.meta.env.SH_CLOUD_SALES) ? "Pricing" : "Waitlist"),
        h.a.attr("href", "/docs").attr("target", "_self").children("Docs"),
        h.a.attr("href", SOURCE_URL).children("GitHub"),
      ),
    ),
    h.main.class("landing-grid").children(
      h.a.class("landing-ci").attr("href", CI_URL).attr("aria-label", "Smithers CI").children(
        h.span.class("landing-label").children("Featured"),
        h.h2.children("Smithers CI"),
        h.p.children(CI_DESCRIPTION),
        h.span.class("landing-open").children("Explore Smithers CI"),
      ),
      renderRepoPrompt(h),
      h.h2.class("landing-section").children("Smithers ecosystem"),
      PROJECTS.map(({ id, name, href, description, icon }) =>
        h.a.key(id).class("landing-project").attr("href", href).attr("target", "_self").attr("aria-label", name).children(
          h.svg.class(`project-icon icon-${id}`).attr("aria-hidden", "true").attr("viewBox", "0 0 24 24")
            .children(h.path.attr("d", icon)),
          h.h3.children(name),
          h.p.children(description),
        ),
      ),
    ),
  )
